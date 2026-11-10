import { z } from "zod";
import { canMoveTo, parseMappingFile, requestLetter, SOURCES, STATUS_LABEL, type MigrationSource, type MigrationStatus } from "@/lib/domain/card-migration";
import type { CardMigration } from "@/lib/data/types";
import { AppError } from "@/lib/result";
import { audit, mustGet, type Ctx } from "./context";
import { parseCsv } from "./data-io";

const OPEN: MigrationStatus[] = ["not_started", "requested", "export_in_progress", "received", "mapping"];
const today = (ctx: Ctx) => new Intl.DateTimeFormat("en-CA", { timeZone: ctx.gym.timezone }).format(ctx.now());

export const startMigrationSchema = z.object({
  source: z.enum(["mindbody", "zen_planner", "booksy", "gymdesk", "other"]),
  processor: z.string().trim().max(120).optional(),
  cardsExpected: z.number().int().min(1).max(100_000).optional(),
});

/** Start a card-on-file migration. One open migration per gym at a time. */
export async function startCardMigration(ctx: Ctx, input: z.input<typeof startMigrationSchema>): Promise<CardMigration> {
  const a = startMigrationSchema.parse(input);
  const open = (await ctx.store.list("card_migrations", { where: { gym_id: ctx.gym.id } })).find((m) => OPEN.includes(m.status));
  if (open) throw new AppError(`You already have a migration from ${SOURCES[open.source_system].label} in progress. Finish it or mark it failed first.`, 409, "MIGRATION_OPEN");
  const mig = await ctx.store.insert("card_migrations", {
    gym_id: ctx.gym.id, source_system: a.source, source_processor: a.processor || SOURCES[a.source].processor, status: "not_started",
    requested_at: null, completed_at: null, cards_expected: a.cardsExpected ?? null, cards_imported: 0, cards_unmatched: 0,
    notes: null, created_at: ctx.now().toISOString(),
  });
  await audit(ctx, "card_migration.started", "card_migrations", mig.id, { source: a.source });
  return mig;
}

/** The request letter for this migration, filled in with the gym's details. */
export async function migrationLetter(ctx: Ctx, migrationId: string): Promise<{ text: string; fileName: string }> {
  const m = await mustGet(ctx, "card_migrations", migrationId);
  const text = requestLetter({
    gymName: ctx.gym.name, gymEmail: ctx.gym.email, gymPhone: ctx.gym.phone, source: m.source_system as MigrationSource,
    processor: m.source_processor, stripeAccountId: ctx.gym.stripe_account_id, cardsExpected: m.cards_expected, date: today(ctx),
  });
  return { text, fileName: `card-transfer-request-${m.source_system}.txt` };
}

export const migrationStatusSchema = z.object({
  migrationId: z.string().uuid(),
  status: z.enum(["not_started", "requested", "export_in_progress", "received", "mapping", "completed", "failed"]),
  note: z.string().trim().max(500).optional(),
});

/** Record a manual step (sent the letter, export started, Stripe received it, or it failed). */
export async function setMigrationStatus(ctx: Ctx, input: z.input<typeof migrationStatusSchema>): Promise<CardMigration> {
  const a = migrationStatusSchema.parse(input);
  const m = await mustGet(ctx, "card_migrations", a.migrationId);
  if (!canMoveTo(m.status, a.status)) throw new AppError(`Can't move from "${STATUS_LABEL[m.status]}" to "${STATUS_LABEL[a.status]}".`);
  if (a.status === "failed" && !a.note) throw new AppError("Add a short note saying what went wrong, so the next attempt can avoid it.");
  if (a.status === "completed") {
    const recs = await ctx.store.list("card_migration_records", { where: { migration_id: m.id } });
    if (!recs.length) throw new AppError("Upload Stripe's mapping file before marking this complete.");
  }
  const notes = a.note ? [m.notes, `${today(ctx)}: ${a.note}`].filter(Boolean).join("\n") : m.notes;
  const updated = await ctx.store.update("card_migrations", m.id, {
    status: a.status, notes,
    requested_at: a.status === "requested" ? ctx.now().toISOString() : m.requested_at,
    completed_at: a.status === "completed" ? ctx.now().toISOString() : m.completed_at,
  });
  await audit(ctx, "card_migration.status", "card_migrations", m.id, { from: m.status, to: a.status, note: a.note ?? null });
  return updated;
}

/**
 * Upload Stripe's mapping file (old customer id → new Stripe ids). Card numbers
 * are refused. Rows are stored, then matched to members straight away.
 */
export async function uploadMappingFile(ctx: Ctx, input: { migrationId: string; text: string }) {
  const m = await mustGet(ctx, "card_migrations", input.migrationId);
  if (!["requested", "export_in_progress", "received", "mapping"].includes(m.status)) {
    throw new AppError(m.status === "not_started" ? "Send the request letter first (mark it as requested), then upload Stripe's mapping file when it arrives." : `This migration is ${STATUS_LABEL[m.status].toLowerCase()}.`);
  }
  const { headers, rows } = parseCsv(input.text);
  const parsed = parseMappingFile(headers, rows);
  if (parsed.containsCardData) {
    await audit(ctx, "card_migration.card_data_refused", "card_migrations", m.id, {});
    throw new AppError(parsed.errors[0].message, 422, "CARD_DATA_REFUSED");
  }
  if (!parsed.rows.length) throw new AppError(parsed.errors[0]?.message ?? "The file has no rows.");

  const existing = new Map((await ctx.store.list("card_migration_records", { where: { migration_id: m.id } })).map((r) => [r.source_customer_id, r]));
  let added = 0;
  for (const r of parsed.rows) {
    const prev = existing.get(r.source_customer_id);
    if (prev?.status === "attached") continue;
    const values = { stripe_customer_id: r.stripe_customer_id, stripe_payment_method_id: r.stripe_payment_method_id, email: r.email, status: "pending" as const, error: null };
    if (prev) await ctx.store.update("card_migration_records", prev.id, values);
    else { await ctx.store.insert("card_migration_records", { gym_id: ctx.gym.id, migration_id: m.id, source_customer_id: r.source_customer_id, matched_member_id: null, ...values }); added++; }
  }
  await ctx.store.update("card_migrations", m.id, { status: "mapping", cards_expected: m.cards_expected ?? parsed.rows.length });
  await audit(ctx, "card_migration.mapping_uploaded", "card_migrations", m.id, { rows: parsed.rows.length, added, skipped: parsed.errors.length });
  const match = await matchCardMigration(ctx, m.id);
  return { ...match, rows: parsed.rows.length, errors: parsed.errors };
}

/**
 * Match mapping rows to members (by email, then by the old system's customer id
 * saved on import), then save the payment method. A row with only a customer id
 * links the customer and is marked matched.
 */
export async function matchCardMigration(ctx: Ctx, migrationId: string) {
  const mig = await mustGet(ctx, "card_migrations", migrationId);
  if (mig.status === "completed" || mig.status === "failed") throw new AppError(`This migration is ${STATUS_LABEL[mig.status].toLowerCase()}.`);
  const recs = await ctx.store.list("card_migration_records", { where: { migration_id: mig.id } });
  const members = await ctx.store.list("members", { where: { gym_id: ctx.gym.id } });
  const byEmail = new Map(members.filter((x) => x.email).map((x) => [x.email!.toLowerCase(), x]));
  const byRef = new Map(members.filter((x) => x.external_ref).map((x) => [x.external_ref!, x]));
  let attached = 0;
  for (const r of recs.filter((x) => x.status === "pending" || x.status === "unmatched" || x.status === "error")) {
    const m = (r.email && byEmail.get(r.email.toLowerCase())) || byRef.get(r.source_customer_id);
    if (!m) { await ctx.store.update("card_migration_records", r.id, { status: "unmatched", matched_member_id: null, error: null }); continue; }
    if (r.stripe_customer_id && m.stripe_customer_id && m.stripe_customer_id !== r.stripe_customer_id) {
      await ctx.store.update("card_migration_records", r.id, { status: "error", matched_member_id: m.id, error: `${m.first_name} ${m.last_name} already has a different Stripe customer. Ask Stripe support to move the card, or remove the old customer first.` });
      continue;
    }
    if (r.stripe_customer_id && !m.stripe_customer_id) {
      await ctx.store.update("members", m.id, { stripe_customer_id: r.stripe_customer_id });
      m.stripe_customer_id = r.stripe_customer_id;
    }
    if (!r.stripe_payment_method_id) { await ctx.store.update("card_migration_records", r.id, { status: "matched", matched_member_id: m.id, error: null }); continue; }
    const cards = await ctx.store.list("payment_methods", { where: { member_id: m.id } });
    if (!cards.some((c) => c.stripe_payment_method_id === r.stripe_payment_method_id)) {
      await ctx.store.insert("payment_methods", { gym_id: ctx.gym.id, member_id: m.id, stripe_payment_method_id: r.stripe_payment_method_id, brand: null, last4: null, exp_month: null, exp_year: null, is_default: !cards.some((c) => c.is_default), source: "migrated", created_at: ctx.now().toISOString() });
    }
    await ctx.store.update("card_migration_records", r.id, { status: "attached", matched_member_id: m.id, error: null });
    attached++;
  }
  const all = await ctx.store.list("card_migration_records", { where: { migration_id: mig.id } });
  const imported = all.filter((x) => x.status === "attached").length;
  const unmatched = all.filter((x) => x.status === "unmatched" || x.status === "error").length;
  const done = unmatched === 0 && all.length > 0;
  await ctx.store.update("card_migrations", mig.id, { cards_imported: imported, cards_unmatched: unmatched, status: done ? "completed" : "mapping", completed_at: done ? ctx.now().toISOString() : null });
  if (done) await audit(ctx, "card_migration.completed", "card_migrations", mig.id, { attached: imported });
  return { attached, unmatched, completed: done };
}

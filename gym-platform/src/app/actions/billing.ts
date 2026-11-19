"use server";
import { elevate, runAction } from "@/lib/ctx";
import type { FollowupStatus } from "@/lib/data/types";
import { AppError } from "@/lib/result";
import { getConnection, getMindbodyConnection, runBillingSync } from "@/lib/services/billing-sync";
import { importZenPlannerFile } from "@/lib/services/zenplanner-import";
import { audit } from "@/lib/services/context";
import { ensureDefaultTemplates, logContact, saveTemplate, sendOutreach, setFollowup } from "@/lib/services/outreach";
import { addManualIssue, recordPayment, reversePayment, waiveIssue } from "@/lib/services/recovery";
import { money } from "@/lib/format";

const s = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const back = (f: FormData, fallback: string) => s(f, "back") || fallback;
/** "$1,234.50" or "1234.5" → cents; NaN if it isn't a number. */
const cents = (f: FormData, k: string) => { const v = s(f, k).replace(/[$,\s]/g, ""); return /^\d+(\.\d{1,2})?$/.test(v) ? Math.round(Number(v) * 100) : NaN; };
const FOLLOWUPS: FollowupStatus[] = ["not_contacted", "contacted", "promised_to_pay", "no_response", "resolved"];

export async function sendOutreachAction(f: FormData) {
  await runAction("billing.outreach", back(f, "/app/payments?tab=failed"), async (ctx) => {
    const channel = s(f, "channel") === "email" ? "email" : "sms";
    const a = await sendOutreach(ctx, {
      issueId: s(f, "issueId"), templateId: s(f, "templateId"), channel, body: s(f, "body") || null, subject: s(f, "subject") || null,
      idempotencyKey: s(f, "idem"), overrideCooldown: f.get("override") === "on",
    });
    if (a.status === "sent") return `${channel === "sms" ? "Text" : "Email"} sent.`;
    if (a.status === "not_sent") return "Recorded but NOT sent: sending is turned off on this server (OUTREACH_SEND_ENABLED).";
    throw new AppError(`The provider rejected the message: ${a.error ?? "unknown error"}`, 502, "SEND_FAILED");
  });
}

export async function logContactAction(f: FormData) {
  await runAction("billing.outreach", back(f, "/app/payments?tab=failed"), async (ctx) => {
    await logContact(ctx, { issueId: s(f, "issueId"), channel: s(f, "channel") === "in_person" ? "in_person" : "call", note: s(f, "note") });
    return "Contact logged.";
  });
}

export async function setFollowupAction(f: FormData) {
  await runAction("billing.outreach", back(f, "/app/payments?tab=failed"), async (ctx) => {
    const fu = s(f, "followup") as FollowupStatus;
    if (!FOLLOWUPS.includes(fu)) throw new AppError("Pick a follow-up status.", 400, "BAD_REQUEST");
    await setFollowup(ctx, { issueId: s(f, "issueId"), followup: fu, notes: f.has("notes") ? s(f, "notes") : undefined, promisedOn: f.has("promised_on") ? s(f, "promised_on") : undefined });
    return fu === "resolved" ? "Marked resolved." : "Follow-up updated.";
  });
}

export async function saveTemplateAction(f: FormData) {
  await runAction("billing.templates", back(f, "/app/settings?tab=templates"), async (ctx) => {
    await saveTemplate(ctx, { id: s(f, "id") || null, name: s(f, "name"), channel: s(f, "channel") === "email" ? "email" : "sms", subject: s(f, "subject") || null, body: String(f.get("body") ?? ""), isActive: f.get("is_active") === "on" });
    return "Template saved.";
  });
}

export async function addDefaultTemplatesAction(f: FormData) {
  await runAction("billing.templates", back(f, "/app/settings?tab=templates"), async (ctx) => {
    await ensureDefaultTemplates(ctx);
    return "Default templates added.";
  });
}

export async function saveMindbodyConnectionAction(f: FormData) {
  await runAction("integrations.manage", back(f, "/app/settings?tab=integrations"), async (ctx) => {
    const mode = s(f, "sync_mode");
    if (!["off", "dry_run", "live"].includes(mode)) throw new AppError("Pick a sync mode.", 400, "BAD_REQUEST");
    const site = s(f, "site_id").slice(0, 40) || null;
    const url = s(f, "update_url");
    if (url && !/^https:\/\/\S+$/.test(url)) throw new AppError("The card-update link must start with https://", 400, "BAD_REQUEST");
    const now = ctx.now().toISOString();
    const existing = await getMindbodyConnection(ctx);
    const row = { external_site_id: site, sync_mode: mode as "off" | "dry_run" | "live", update_url: url || null, updated_at: now };
    if (existing) await ctx.store.update("integration_connections", existing.id, row);
    else await ctx.store.insert("integration_connections", { gym_id: ctx.gym.id, provider: "mindbody", status: "pending_activation", ...row, created_at: now });
    await audit(ctx, "integrations.mindbody.save", "integration_connections", existing?.id ?? null, { sync_mode: mode, site_id: site });
    return mode === "live" ? "Saved. Live sync still won't run until the Mindbody checks are verified (see below)." : "Saved.";
  });
}

export async function syncNowAction(f: FormData) {
  await runAction("integrations.manage", back(f, "/app/settings?tab=integrations"), async (ctx) => {
    const source = s(f, "source") === "mindbody" ? "mindbody" : "internal";
    // Sync writes billing_issues, which staff can't insert directly; checked above by capability.
    const run = await runBillingSync(await elevate(ctx), { source, trigger: "manual" });
    if (run.status === "failed") throw new AppError(`Sync failed: ${run.error}`, 502, "SYNC_FAILED");
    const st = run.stats as Record<string, number>;
    return `${run.mode === "dry_run" ? "Dry run done (nothing changed)" : "Sync done"}: ${st.issues_created ?? 0} new issues, ${st.issues_resolved ?? 0} resolved, ${st.members_created ?? 0} new members.`;
  });
}

// ---------------------------------------------------------------- Zen Planner (CSV export)
export async function zenPlannerImportAction(f: FormData) {
  await runAction("integrations.manage", back(f, "/app/settings?tab=integrations#zenplanner"), async (ctx) => {
    const file = f.get("file");
    const text = file instanceof File ? await file.text() : "";
    const kind = s(f, "kind") === "balances" ? "balances" : "declined";
    const mapping: Record<string, string> = {};
    for (const [k, v] of f.entries()) if (k.startsWith("map_") && typeof v === "string") mapping[k.slice(4)] = v;
    const mode = s(f, "mode") === "import" ? "live" : "dry_run";
    const { run, parsed } = await importZenPlannerFile(await elevate(ctx), {
      text, fileName: file instanceof File ? file.name : "upload.csv", kind, mapping: Object.keys(mapping).length ? mapping : undefined,
      complete: f.get("complete") === "on", mode,
    });
    if (parsed.problems.length) throw new AppError(parsed.problems.join(" "), 400, "BAD_FILE");
    if (run.status === "failed") throw new AppError(`Import failed: ${run.error}`, 500, "IMPORT_FAILED");
    const st = run.stats as Record<string, number>;
    const summary = `${st.issues_created ?? 0} new issues, ${st.issues_resolved ?? 0} resolved, ${st.members_created ?? 0} new members, ${st.members_updated ?? 0} members updated, ${parsed.skipped.length} rows skipped`;
    return mode === "live" ? `Imported: ${summary}.` : `Preview only, nothing changed: ${summary}. Check the details below, then choose the same file again and click Import.`;
  });
}

export async function saveZenPlannerConnectionAction(f: FormData) {
  await runAction("integrations.manage", back(f, "/app/settings?tab=integrations#zenplanner"), async (ctx) => {
    const url = s(f, "update_url");
    if (url && !/^https:\/\/\S+$/.test(url)) throw new AppError("The card-update link must start with https://", 400, "BAD_REQUEST");
    const now = ctx.now().toISOString();
    const existing = await getConnection(ctx, "zenplanner");
    if (existing) await ctx.store.update("integration_connections", existing.id, { update_url: url || null, updated_at: now });
    else await ctx.store.insert("integration_connections", { gym_id: ctx.gym.id, provider: "zenplanner", status: "pending_activation", sync_mode: "off", update_url: url || null, created_at: now, updated_at: now });
    return "Saved.";
  });
}

// ---------------------------------------------------------------- recording payments
export async function recordPaymentAction(f: FormData) {
  await runAction("billing.outreach", back(f, "/app/payments?tab=failed"), async (ctx) => {
    const amount = cents(f, "amount");
    if (Number.isNaN(amount)) throw new AppError("Enter the amount they paid, e.g. 149.00.", 400, "BAD_AMOUNT");
    const r = await recordPayment(ctx, { issueId: s(f, "issueId"), amountCents: amount, via: s(f, "via"), note: s(f, "note") || null });
    return r.resolved ? `Recorded ${money(amount)}. Paid in full: resolved.` : `Recorded ${money(amount)}. Still owed: ${money(r.issue.amount_cents)}.`;
  });
}

/** Managers only: reversing lowers what the gym shows as recovered. */
export async function reversePaymentAction(f: FormData) {
  await runAction("policy.override", back(f, "/app/payments?tab=failed"), async (ctx) => {
    const issue = await reversePayment(ctx, { recoveryId: s(f, "recoveryId"), reason: s(f, "reason") });
    return `Payment reversed. Owed: ${money(issue.amount_cents)}.`;
  });
}

/** Managers only: forgiving money owed is the gym's call. */
export async function waiveIssueAction(f: FormData) {
  await runAction("policy.override", back(f, "/app/payments?tab=failed"), async (ctx) => {
    await waiveIssue(ctx, { issueId: s(f, "issueId"), reason: s(f, "reason") });
    return "Closed without payment.";
  });
}

export async function addIssueAction(f: FormData) {
  await runAction("billing.outreach", "/app/payments?tab=failed", async (ctx) => {
    const amount = cents(f, "amount");
    if (Number.isNaN(amount)) throw new AppError("Enter the amount owed, e.g. 149.00.", 400, "BAD_AMOUNT");
    const issue = await addManualIssue(ctx, { memberId: s(f, "memberId"), kind: s(f, "issue_kind"), amountCents: amount, occurredOn: s(f, "occurred_on") || null, membershipName: s(f, "membership") || null, detail: s(f, "detail") || null });
    return `Added: ${money(issue.amount_cents)} owed.`;
  });
}

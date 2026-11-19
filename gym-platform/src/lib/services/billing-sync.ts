/**
 * Runs a billing sync for one gym from one source (the app's own payments, or
 * Mindbody). Callers pass a ctx whose store can write billing_issues: the cron's
 * service ctx, or elevate(ctx) after the "integrations.manage" check.
 *
 * - dry_run: reads the source, records what WOULD change in sync_runs.stats, writes nothing else.
 * - live: applies the plan. Members and issues are only created or updated, never deleted.
 * - One run at a time per gym and source.
 * - A failed read (outage, bad credentials) fails the run and changes no data.
 */
import type { BillingIssueKind, BillingSourceName, ExternalProvider, SyncRun } from "@/lib/data/types";
import { planSync, type SyncPlan } from "@/lib/domain/billing-sync";
import { env, mindbodyConfigured } from "@/lib/env";
import type { BillingSource } from "@/lib/integrations/billing-source";
import { internalSource } from "@/lib/integrations/internal-source";
import { mindbodySource } from "@/lib/integrations/mindbody/adapter";
import { createMindbodyClient } from "@/lib/integrations/mindbody/client";
import { liveSyncAllowed, unverifiedRequired } from "@/lib/integrations/mindbody/capabilities";
import { log } from "@/lib/log";
import { AppError } from "@/lib/result";
import { audit, type Ctx } from "./context";

/** A run older than this is treated as crashed and no longer blocks new runs. */
const STALE_RUN_MS = 30 * 60_000;

export interface SyncOptions {
  source: BillingSourceName;
  trigger: "cron" | "manual";
  /** Defaults: internal = live; mindbody = the gym's configured sync mode. */
  mode?: "dry_run" | "live";
  /** Tests inject a fake source. */
  sourceImpl?: BillingSource;
  /** Tests can flip the capability gate. */
  liveAllowed?: boolean;
  /** Only resolve open issues of these kinds when they're missing from the source. */
  resolveKinds?: readonly BillingIssueKind[];
  /** Extra facts to keep on the run (e.g. file name, column mapping). */
  extraStats?: Record<string, unknown>;
}

export async function getConnection(ctx: Ctx, provider: ExternalProvider) {
  return ctx.store.first("integration_connections", { where: { gym_id: ctx.gym.id, provider } });
}
export const getMindbodyConnection = (ctx: Ctx) => getConnection(ctx, "mindbody");

export async function runBillingSync(ctx: Ctx, opts: SyncOptions): Promise<SyncRun> {
  const conn = opts.source === "internal" ? null : await getConnection(ctx, opts.source);
  let mode: "dry_run" | "live" = opts.mode ?? "live";
  if (opts.source === "mindbody") {
    if (!conn || conn.sync_mode === "off") throw new AppError("Mindbody sync is off for this gym. Turn on a dry run in Settings → Integrations first.", 409, "SYNC_OFF");
    mode = opts.mode ?? conn.sync_mode;
    if (mode === "live" && !(opts.liveAllowed ?? liveSyncAllowed())) {
      throw new AppError(`Live Mindbody sync is blocked until these are verified on a sandbox: ${unverifiedRequired().map((c) => c.label).join(", ")}. Dry runs are allowed.`, 409, "UNVERIFIED");
    }
    if (!opts.sourceImpl && !mindbodyConfigured()) throw new AppError("Mindbody credentials aren't set on the server (see docs/MINDBODY_SETUP.md).", 409, "NOT_CONFIGURED");
  }

  if (opts.source === "zenplanner" && !opts.sourceImpl) throw new AppError("Zen Planner data comes from an uploaded export. Upload a file in Settings → Integrations.", 400, "NO_FILE");
  const running = await ctx.store.first("sync_runs", { where: { gym_id: ctx.gym.id, source: opts.source, status: "running" }, order: { column: "started_at", ascending: false } });
  if (running && ctx.now().getTime() - Date.parse(running.started_at) < STALE_RUN_MS) throw new AppError("A sync is already running. Try again in a few minutes.", 409, "SYNC_RUNNING");
  if (running) await ctx.store.update("sync_runs", running.id, { status: "failed", error: "Abandoned (no finish recorded)", finished_at: ctx.now().toISOString() });

  const run = await ctx.store.insert("sync_runs", { gym_id: ctx.gym.id, source: opts.source, mode, trigger: opts.trigger, status: "running", started_by: ctx.actor.userId, started_at: ctx.now().toISOString(), created_at: ctx.now().toISOString() });
  try {
    const intSrc = opts.source === "internal" ? internalSource(ctx.store, ctx.gym.id) : null;
    const source = opts.sourceImpl ?? intSrc ?? mindbodySource(createMindbodyClient({ apiKey: env.mindbodyApiKey, siteId: conn?.external_site_id || env.mindbodySiteId, username: env.mindbodyStaffUsername, password: env.mindbodyStaffPassword, baseUrl: env.mindbodyBaseUrl }), { now: ctx.now() });
    const snapshot = await source.snapshot();
    const members = await ctx.store.list("members", { where: { gym_id: ctx.gym.id } });
    const issues = await ctx.store.list("billing_issues", { where: { gym_id: ctx.gym.id, source: opts.source } });
    const txnIds = issues.filter((i) => i.status === "open" && i.transaction_id).map((i) => i.transaction_id!);
    const paid = intSrc ? await intSrc.paidTransactionIds(txnIds) : new Set<string>();
    const plan = planSync({ source: opts.source, members, issues, snapshot, paidTransactionIds: paid, resolveKinds: opts.resolveKinds });
    if (mode === "live") await applyPlan(ctx, opts.source, plan);
    const stats = { ...plan.stats, ...(opts.extraStats ?? {}), complete: snapshot.complete, warnings: snapshot.warnings, skipped_detail: plan.skipped.slice(0, 20), applied: mode === "live" };
    const done = await ctx.store.update("sync_runs", run.id, { status: "succeeded", stats, finished_at: ctx.now().toISOString() });
    if (conn) await ctx.store.update("integration_connections", conn.id, { last_sync_at: ctx.now().toISOString(), last_error: snapshot.warnings[0] ?? null, status: opts.source === "zenplanner" && mode === "live" ? "active" : conn.status === "disconnected" || conn.status === "error" ? "pending_activation" : conn.status, updated_at: ctx.now().toISOString() });
    if (opts.trigger === "manual") await audit(ctx, `billing.sync.${mode}`, "sync_runs", run.id, { source: opts.source, ...plan.stats });
    return done;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    log.error("billing.sync.failed", { gym: ctx.gym.id, source: opts.source, error: message });
    const failed = await ctx.store.update("sync_runs", run.id, { status: "failed", error: message.slice(0, 500), finished_at: ctx.now().toISOString() });
    if (conn) await ctx.store.update("integration_connections", conn.id, { last_error: message.slice(0, 500), status: "error", updated_at: ctx.now().toISOString() });
    return failed;
  }
}

async function applyPlan(ctx: Ctx, source: BillingSourceName, plan: SyncPlan): Promise<void> {
  const now = ctx.now().toISOString();
  const today = now.slice(0, 10);
  const newIds = new Map<string, string>();
  for (const c of plan.memberCreates) {
    const m = await ctx.store.insert("members", {
      gym_id: ctx.gym.id, first_name: c.client.firstName || "(no first name)", last_name: c.client.lastName || "(no last name)",
      email: c.client.email, phone: c.client.phone, source: source === "zenplanner" ? "zenplanner" : "mindbody",
      ...(source === "zenplanner" ? { zenplanner_person_id: c.client.externalId || null } : { mindbody_client_id: c.client.externalId }),
      status: c.client.active === false ? "cancelled" : "active",
      tags: [],
      // New members start opted in only where the source didn't say they opted out.
      email_opt_in: c.client.emailOptOut !== true, sms_opt_in: c.client.smsOptOut !== true,
      joined_on: today, created_at: now, updated_at: now,
    });
    newIds.set(`new:${c.ref}`, m.id);
  }
  for (const u of plan.memberUpdates) await ctx.store.update("members", u.memberId, { ...u.patch, updated_at: now });
  const memberOf = (ref: string) => newIds.get(ref) ?? ref;
  for (const i of plan.issueCreates) {
    await ctx.store.insert("billing_issues", {
      gym_id: ctx.gym.id, member_id: memberOf(i.member), source, external_key: i.externalKey, kind: i.kind, transaction_id: i.transactionId,
      amount_cents: i.amountCents, membership_name: i.membershipName, occurred_on: i.occurredOn, billing_status: i.billingStatus, detail: i.detail,
      status: "open", followup_status: "not_contacted", first_seen_at: now, last_seen_at: now, created_at: now,
    });
  }
  // This app's own charges: part payments staff recorded still count against the charge.
  const paidSoFar = new Map<string, number>();
  if (source === "internal" && plan.issueUpdates.length) {
    for (const r of await ctx.store.list("billing_recoveries", { where: { gym_id: ctx.gym.id, issue_id: { in: plan.issueUpdates.map((u) => u.issueId) } } })) paidSoFar.set(r.issue_id, (paidSoFar.get(r.issue_id) ?? 0) + r.amount_cents);
  }
  for (const u of plan.issueUpdates) {
    // Staff notes, follow-up status and contact history are left as they are.
    await ctx.store.update("billing_issues", u.issueId, {
      amount_cents: Math.max(0, u.issue.amountCents - (paidSoFar.get(u.issueId) ?? 0)), membership_name: u.issue.membershipName, occurred_on: u.issue.occurredOn, billing_status: u.issue.billingStatus, detail: u.issue.detail, last_seen_at: now,
      ...(u.reopen ? { status: "open" as const, resolved_at: null, resolved_reason: null, resolved_by: null, resolved_by_label: null } : {}),
    });
  }
  for (const r of plan.issueResolves) await ctx.store.update("billing_issues", r.issueId, { status: "resolved", resolved_at: now, resolved_reason: r.reason });
}

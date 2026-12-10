"use server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { parseRetryDays } from "@/lib/domain/dunning";
import { elevate, runAction } from "@/lib/ctx";
import { can, ROLE_LABELS } from "@/lib/auth/roles";
import { changeStaffRole, removeStaff, setStaffLocations, TEAM_ROLES } from "@/lib/services/team";
import { bookClass, cancelClassBooking, bookPrivate, cancelPrivate } from "@/lib/services/bookings";
import { purchaseProduct } from "@/lib/services/checkout";
import { refundTransaction } from "@/lib/services/refunds";
import { checkIn } from "@/lib/services/checkin";
import { promote, recordTestingResult } from "@/lib/services/ranks";
import { createLead, moveLead, requestReview, runDueAutomations, sendThreadMessage, setAutomationActive, threadFor } from "@/lib/services/comms";
import { markTrialAttended } from "@/lib/services/leads";
import { retryFailedPayment } from "@/lib/services/dunning";
import { posSale, restockItem, saveMember, updateCoachTerms } from "@/lib/services/people";
import { cancelMembership, freezeMembership } from "@/lib/services/memberships";
import { savePlan, setPlanActive } from "@/lib/services/plans";
import { matchCardMigration, setMigrationStatus, startCardMigration, uploadMappingFile } from "@/lib/services/card-migrations";
import { mustGet } from "@/lib/services/context";
import { AppError } from "@/lib/result";
import { isDemoMode } from "@/lib/env";
import { GYM_COOKIE } from "@/lib/auth/session";
import { createApiKey, createWebhook, revokeApiKey, runImport } from "@/lib/services/data-io";
import { publishWaiverVersion } from "@/lib/services/waivers";
import { settingsSchema } from "@/lib/domain/settings";
import { audit } from "@/lib/services/context";
import { inviteStaff, revokeInvite, setStaffName } from "@/lib/services/onboarding";
import { addAdjustment, completePrivateLesson, markPeriodPaid, markPrivateNoShow, setPayoutSchedule } from "@/lib/services/payouts";
import type { ImportEntity, SourceSystem } from "@/lib/import/presets";
import type { LeadStage } from "@/lib/data/types";

const s = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const n = (f: FormData, k: string) => Number(f.get(k) ?? 0);
const cents = (f: FormData, k: string) => Math.round(Number(String(f.get(k) ?? "0").replace(/[$,]/g, "")) * 100);
const back = (f: FormData, fallback: string) => s(f, "back") || fallback;

export async function refundAction(f: FormData) {
  await runAction("payments.refund", back(f, "/app/payments"), async (ctx) => {
    const amount = s(f, "amount") ? cents(f, "amount") : undefined;
    const r = await refundTransaction(ctx, { transactionId: s(f, "transactionId"), amountCents: amount, reason: s(f, "reason"), override: f.get("override") === "on", creditsAction: (s(f, "credits") || "auto") as "auto" });
    return `Refunded $${(r.amount_cents / 100).toFixed(2)}${r.credits_changed ? `, ${r.credits_changed} credit(s) ${r.credits_action === "restore" ? "restored" : "removed"}` : ""}. Splits reversed.`;
  });
}
export async function sellAction(f: FormData) {
  await runAction("payments.sell", back(f, "/app/payments"), async (ctx) => {
    const r = await purchaseProduct(ctx, { productId: s(f, "productId"), memberId: s(f, "memberId"), siblingIndex: n(f, "siblingIndex") });
    return r.transaction.status === "succeeded" ? `Charged $${(r.transaction.total_cents / 100).toFixed(2)}. Receipt ${r.transaction.receipt_number}.` : `Payment failed: ${r.transaction.failure_reason}`;
  });
}
export async function retryPaymentAction(f: FormData) {
  await runAction("payments.sell", back(f, "/app/payments"), async (ctx) => {
    const t = await retryFailedPayment(ctx, s(f, "transactionId"));
    return t.status === "succeeded" ? "Retry succeeded." : "Retry failed. Dunning message sent with card-update link.";
  });
}
export async function bookForMemberAction(f: FormData) {
  await runAction("bookings.manage", back(f, "/app/schedule"), async (ctx) => {
    const b = await bookClass(ctx, { sessionId: s(f, "sessionId"), memberId: s(f, "memberId"), trial: f.get("trial") === "on", source: "front_desk" });
    return b.status === "waitlisted" ? `Class full: added to waitlist (#${b.waitlist_position}).` : "Booked.";
  });
}
export async function cancelBookingAction(f: FormData) {
  await runAction("bookings.manage", back(f, "/app/schedule"), async (ctx) => {
    const fn = s(f, "kind") === "private" ? cancelPrivate : cancelClassBooking;
    const d = await fn(ctx, { bookingId: s(f, "bookingId"), override: f.get("override") === "on", reason: s(f, "reason") || undefined });
    return d.explanation + (d.feeCents ? ` Fee $${(d.feeCents / 100).toFixed(2)} charged.` : "");
  });
}
export async function bookPrivateStaffAction(f: FormData) {
  await runAction("coach.self", back(f, "/app/coach"), async (ctx, sess) => {
    if (sess.coachId && s(f, "coachId") !== sess.coachId && sess.role !== "head_coach") throw new AppError("You can only book your own privates.", 403);
    await bookPrivate(ctx, { coachId: s(f, "coachId"), lessonTypeId: s(f, "lessonTypeId"), startsAt: s(f, "startsAt"), memberIds: f.getAll("memberId").map(String).filter(Boolean) });
    return "Private lesson booked.";
  });
}
export async function staffCheckInAction(f: FormData) {
  await runAction("checkin.kiosk", back(f, "/kiosk"), async (ctx) => {
    const r = await checkIn(ctx, { memberId: s(f, "memberId"), method: (s(f, "method") || "staff") as "kiosk" });
    // Coaches can check people in but not edit leads; moving the lead is a system step after an authorized check-in.
    if (r.trialAttended) await markTrialAttended(await elevate(ctx), r.member.id);
    return `✓ ${r.member.first_name} checked in${r.className ? ` to ${r.className}` : ""}.${r.warnings.length ? ` ⚠ ${r.warnings.join(" · ")}` : ""}`;
  });
}
export async function promoteAction(f: FormData) {
  await runAction("ranks.promote", back(f, "/app/ranks"), async (ctx, sess) => {
    await promote(ctx, { memberId: s(f, "memberId"), systemId: s(f, "systemId"), kind: s(f, "kind") as "stripe", coachId: sess.coachId });
    return s(f, "kind") === "stripe" ? "Stripe awarded." : "Promoted! Certificate ready.";
  });
}
export async function testingResultAction(f: FormData) {
  await runAction("ranks.promote", back(f, "/app/ranks"), async (ctx) => {
    await recordTestingResult(ctx, { registrationId: s(f, "registrationId"), result: s(f, "result") as "pass" });
    return "Result recorded.";
  });
}
export async function saveMemberAction(f: FormData) {
  let id = s(f, "id");
  await runAction("members.edit", back(f, "/app/members"), async (ctx) => {
    const m = await saveMember(ctx, { id: id || undefined, firstName: s(f, "firstName"), lastName: s(f, "lastName"), email: s(f, "email"), phone: s(f, "phone"), dateOfBirth: s(f, "dateOfBirth"), status: (s(f, "status") || "active") as "active", notes: s(f, "notes") || undefined, pickupNotes: s(f, "pickupNotes") || undefined, medicalNotes: s(f, "medicalNotes") || undefined });
    id = m.id;
    return "Member saved.";
  });
}
export async function freezeAction(f: FormData) {
  await runAction("members.edit", back(f, "/app/members"), async (ctx) => {
    const r = await freezeMembership(ctx, { membershipId: s(f, "membershipId"), startsOn: s(f, "startsOn"), endsOn: s(f, "endsOn"), reason: s(f, "reason") || undefined });
    return `Membership on hold for ${r.days} days${r.feeCents ? `, $${(r.feeCents / 100).toFixed(2)} hold fee charged` : ""}. Billing date pushed back. ${r.daysLeft} hold days left this year.`;
  });
}
export async function sendMessageAction(f: FormData) {
  await runAction("messages.view", back(f, "/app/messages"), async (ctx, sess) => {
    let threadId = s(f, "threadId");
    if (!threadId && s(f, "memberId")) threadId = (await threadFor(ctx, { memberId: s(f, "memberId"), coachId: sess.role === "independent_coach" ? sess.coachId : null })).id;
    if (sess.role === "independent_coach") {
      const t = await mustGet(ctx, "message_threads", threadId);
      if (t.coach_id !== sess.coachId) throw new AppError("That conversation belongs to someone else.", 403);
    }
    await sendThreadMessage(ctx, { threadId, body: s(f, "body") });
    return "Sent.";
  });
}
export async function leadAction(f: FormData) {
  await runAction("leads.manage", back(f, "/app/messages?tab=leads"), async (ctx) => {
    if (s(f, "leadId")) { await moveLead(ctx, { leadId: s(f, "leadId"), stage: s(f, "stage") as LeadStage }); return "Lead updated."; }
    await createLead(ctx, { firstName: s(f, "firstName"), lastName: s(f, "lastName"), email: s(f, "email"), phone: s(f, "phone"), interest: s(f, "interest"), source: "manual" });
    return "Lead added. Follow-up sequence started.";
  });
}
export async function automationToggleAction(f: FormData) {
  await runAction("settings.manage", back(f, "/app/messages?tab=automations"), async (ctx) => {
    const a = await setAutomationActive(ctx, s(f, "id"), f.get("active") === "true");
    return `${a.name} ${a.is_active ? "enabled" : "paused"}.`;
  });
}
export async function runAutomationsAction(f: FormData) {
  await runAction("settings.manage", back(f, "/app/messages?tab=automations"), async (ctx) => `Ran ${await runDueAutomations(ctx)} due step(s).`);
}
export async function reviewAction(f: FormData) {
  await runAction("members.edit", back(f, "/app/members"), async (ctx) => { await requestReview(ctx, s(f, "memberId")); return "Review request sent."; });
}
export async function posAction(f: FormData) {
  await runAction("pos.sell", "/app/pos", async (ctx) => {
    const lines = f.getAll("itemId").map((id, i) => ({ itemId: String(id), qty: Number(f.getAll("qty")[i] ?? 0) })).filter((l) => l.qty > 0);
    const t = await posSale(ctx, { memberId: s(f, "memberId") || null, lines });
    return t.status === "succeeded" ? `Sale complete: $${(t.total_cents / 100).toFixed(2)} (${t.receipt_number}).` : `Card declined: ${t.failure_reason}`;
  });
}
export async function restockAction(f: FormData) {
  await runAction("pos.sell", "/app/pos?tab=inventory", async (ctx) => {
    await restockItem(ctx, s(f, "itemId"), n(f, "qty"));
    return "Stock updated.";
  });
}
export async function importAction(f: FormData) {
  await runAction("import.run", "/app/import", async (ctx) => {
    const file = f.get("file");
    const text = file instanceof File && file.size > 0 ? await file.text() : s(f, "csv");
    if (text.length > 5_000_000) throw new Error("File too large (5 MB max)");
    const mapping = Object.fromEntries([...f.entries()].filter(([k, v]) => k.startsWith("map_") && v).map(([k, v]) => [k.slice(4), String(v)]));
    const job = await runImport(ctx, { text, entity: s(f, "entity") as ImportEntity, system: s(f, "system") as SourceSystem, mapping, fileName: file instanceof File ? file.name : undefined });
    return `Imported ${job.imported_count} of ${job.row_count} rows${job.error_count ? ` (${job.error_count} need fixing)` : ""}.`;
  });
}
export async function matchCardsAction(f: FormData) {
  await runAction("import.run", "/app/import?tab=cards", async (ctx) => { const r = await matchCardMigration(ctx, s(f, "migrationId")); return r.completed ? "All cards matched. Migration complete." : `${r.attached} cards attached, ${r.unmatched} still unmatched.`; });
}
export async function startMigrationAction(f: FormData) {
  await runAction("import.run", "/app/import?tab=cards", async (ctx) => {
    const m = await startCardMigration(ctx, { source: s(f, "source") as "other", processor: s(f, "processor") || undefined, cardsExpected: s(f, "cardsExpected") ? n(f, "cardsExpected") : undefined });
    return `Migration from ${m.source_processor} started. Send the request letter below.`;
  });
}
export async function migrationStatusAction(f: FormData) {
  await runAction("import.run", "/app/import?tab=cards", async (ctx) => {
    const m = await setMigrationStatus(ctx, { migrationId: s(f, "migrationId"), status: s(f, "status") as "requested", note: s(f, "note") || undefined });
    return `Marked as ${m.status.replace(/_/g, " ")}.`;
  });
}
export async function uploadMappingAction(f: FormData) {
  await runAction("import.run", "/app/import?tab=cards", async (ctx) => {
    const file = f.get("file");
    const text = file instanceof File && file.size > 0 ? await file.text() : s(f, "csv");
    if (!text) throw new AppError("Choose Stripe's mapping file (CSV).");
    if (text.length > 5_000_000) throw new AppError("File too large (5 MB max).");
    const r = await uploadMappingFile(ctx, { migrationId: s(f, "migrationId"), text });
    return `${r.rows} rows read${r.errors.length ? ` (${r.errors.length} skipped: ${r.errors.slice(0, 2).map((e) => `row ${e.row} ${e.message}`).join("; ")})` : ""}. ${r.attached} cards attached, ${r.unmatched} unmatched.`;
  });
}
export async function settingsAction(f: FormData) {
  await runAction("settings.manage", back(f, "/app/settings"), async (ctx) => {
    const cur = ctx.gym.settings;
    const retry = f.has("retry_days") ? parseRetryDays(s(f, "retry_days")) : { days: cur.dunning.retry_days };
    if ("error" in retry) throw new AppError(retry.error);
    const next = settingsSchema.parse({
      ...cur,
      cancellation: { window_hours: n(f, "window_hours"), late_cancel_fee_cents: cents(f, "late_fee"), no_show_fee_cents: cents(f, "no_show_fee"), late_cancel_consumes_credit: f.get("consumes") === "on" },
      refunds: { package_refund_mode: s(f, "refund_mode"), membership_refund_days: n(f, "membership_refund_days"), allow_staff_override: f.get("allow_override") === "on" },
      reminders: { ...cur.reminders, class_hours_before: s(f, "class_hours").split(",").map(Number).filter((x) => x > 0), private_hours_before: s(f, "private_hours").split(",").map(Number).filter((x) => x > 0) },
      retention: { inactive_days: n(f, "inactive_days"), package_low_credits: n(f, "low_credits"), membership_expiring_days: n(f, "expiring_days") },
      booking: { open_days_ahead: n(f, "open_days"), waitlist_auto_promote: f.get("auto_promote") === "on", require_waiver: f.get("require_waiver") === "on" },
      packages: { default_expiration_days: n(f, "expiration_days") },
      fee_paid_by: s(f, "fee_paid_by") || "business",
      dunning: { ...cur.dunning, retry_days: retry.days },
    });
    const logo = f.has("logo_url") ? s(f, "logo_url") : ctx.gym.logo_path ?? "";
    // A link to the logo, or a logo file that ships with the app (/brand/…).
    if (logo && !/^https:\/\/[^\s"'<>]{4,500}$/i.test(logo) && !/^\/brand\/[a-z0-9._-]{1,80}$/i.test(logo)) throw new AppError("The logo link must start with https:// (for example a link to the logo on your website).");
    await ctx.store.update("gyms", ctx.gym.id, { settings: next, logo_path: logo || null, name: s(f, "name") || ctx.gym.name, google_review_url: s(f, "review_url") || null, brand_color: /^#[0-9a-f]{6}$/i.test(s(f, "brand_color")) ? s(f, "brand_color") : ctx.gym.brand_color });
    await audit(ctx, "policy.updated", "gyms", ctx.gym.id, { cancellation: next.cancellation, refunds: next.refunds, retry_days: next.dunning.retry_days });
    return "Settings saved.";
  });
}
export async function coachTermsAction(f: FormData) {
  await runAction("settings.manage", "/app/settings?tab=coaches", async (ctx) => {
    await updateCoachTerms(ctx, { coachId: s(f, "coachId"), splitPct: n(f, "split"), rentModel: s(f, "rent_model") as "none", rentCents: cents(f, "rent_amount"), employment: s(f, "employment") === "independent" ? "independent" : "staff" });
    return "Coach terms saved.";
  });
}
export async function waiverVersionAction(f: FormData) {
  await runAction("settings.manage", "/app/settings?tab=waivers", async (ctx) => { const t = await publishWaiverVersion(ctx, { templateId: s(f, "templateId"), body: s(f, "body") }); return `Published v${t.version}. Members will be asked to re-sign.`; });
}
export async function apiKeyAction(f: FormData) {
  if (s(f, "revoke")) return runAction("developers.manage", "/app/developers", async (ctx) => { await revokeApiKey(ctx, s(f, "revoke")); return "Key revoked."; });
  let raw = "";
  await runAction("developers.manage", "/app/developers", async (ctx) => {
    raw = (await createApiKey(ctx, { name: s(f, "name"), scopes: f.getAll("scope").map(String) as ("read" | "write")[] })).raw;
    // Shown once via a short-lived httpOnly cookie, never in the URL (history/logs).
    (await cookies()).set("gp_new_key", raw, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/app/developers", maxAge: 120 });
    return "Key created. Copy it below now; it won't be shown again.";
  });
}
export async function webhookAction(f: FormData) {
  await runAction("developers.manage", "/app/developers", async (ctx) => { await createWebhook(ctx, { url: s(f, "url"), events: f.getAll("event").map(String) }); return "Webhook endpoint added."; });
}
export async function switchDemoRole(f: FormData) {
  const role = s(f, "role");
  (await cookies()).set("gp_demo_role", role, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 7 });
  const { homeFor } = await import("@/lib/auth/roles");
  redirect(homeFor(role as never));
}
export async function signOut() {
  const jar = await cookies();
  jar.delete("gp_demo_role");
  if (!isDemoMode()) {
    // End the real session too, so the next person at a shared tablet isn't signed in as this one.
    const { supabaseForUser } = await import("@/lib/supabase/server");
    await (await supabaseForUser()).auth.signOut().catch(() => {});
    jar.delete(GYM_COOKIE);
  }
  redirect("/login");
}

export async function inviteAction(f: FormData) {
  await runAction("settings.manage", "/app/settings?tab=roles", async (ctx) => {
    const kind = z.enum(["staff_coach", "independent_coach", "head_coach", "manager", "front_desk"]).parse(s(f, "kind"));
    const r = await inviteStaff(ctx, { email: s(f, "email"), kind, name: s(f, "name") || undefined });
    return r.emailed ? `Invite emailed to ${r.invite.email}.` : `The invite email could not be sent, so send ${r.invite.email} this link yourself. It works once, for that email address only: ${r.url}`;
  });
}

export async function staffNameAction(f: FormData) {
  await runAction("settings.manage", "/app/settings?tab=roles", async (ctx) => {
    const name = await setStaffName(ctx, { userId: s(f, "userId"), name: s(f, "name") });
    return name ? `Name saved: ${name}.` : "Name cleared.";
  });
}

export async function staffRoleAction(f: FormData) {
  await runAction("settings.manage", "/app/settings?tab=roles", async (ctx) => {
    const role = z.enum(TEAM_ROLES).parse(s(f, "role"));
    const row = await changeStaffRole(ctx, { gymUserId: s(f, "gymUserId"), role });
    return `Role changed to ${ROLE_LABELS[row.role]}.`;
  });
}

export async function staffLocationsAction(f: FormData) {
  await runAction("settings.manage", "/app/settings?tab=roles", async (ctx) => {
    const row = await setStaffLocations(ctx, { gymUserId: s(f, "gymUserId"), locationIds: f.getAll("locationIds").map(String) });
    return row.location_ids ? `Limited to ${row.location_ids.length} location${row.location_ids.length === 1 ? "" : "s"}.` : "Set to all locations.";
  });
}

export async function removeStaffAction(f: FormData) {
  await runAction("settings.manage", "/app/settings?tab=roles", async (ctx) => {
    if (s(f, "confirm") !== "yes") throw new AppError("Tick the box to confirm.", 400, "VALIDATION");
    const r = await removeStaff(ctx, { gymUserId: s(f, "gymUserId") });
    return `Removed from the team.${r.coachDeactivated ? " Their coach profile is switched off; their history is kept." : ""}`;
  });
}

export async function revokeInviteAction(f: FormData) {
  await runAction("settings.manage", "/app/settings?tab=roles", async (ctx) => {
    await revokeInvite(ctx, s(f, "inviteId"));
    return "Invite revoked.";
  });
}

// ---------------------------------------------------------------- payouts
/** "Lesson done" / "No-show". Coaches can only mark their own lessons; head coach and managers any. */
export async function lessonOutcomeAction(f: FormData) {
  await runAction("lessons.complete", back(f, "/app/coach"), async (ctx, sess) => {
    const b = await mustGet(ctx, "private_bookings", s(f, "bookingId"));
    const anyCoach = ["owner", "manager", "head_coach"].includes(sess.role);
    if (!anyCoach && b.coach_id !== sess.coachId) throw new AppError("You can only mark your own lessons.", 403, "FORBIDDEN");
    const svc = await elevate(ctx);
    if (s(f, "outcome") === "no_show") {
      await markPrivateNoShow(svc, { bookingId: b.id });
      return "Marked no-show. The gym keeps the payment; no coach split is owed.";
    }
    const r = await completePrivateLesson(svc, { bookingId: b.id });
    return r.totalCents > 0 ? `Lesson done. $${(r.totalCents / 100).toFixed(2)} added to the coach's next payout.` : "Lesson done. Nothing owed for this one (see the payout ledger).";
  });
}
export async function markPayoutPaidAction(f: FormData) {
  await runAction("payouts.manage", back(f, "/app/payouts"), async (ctx) => {
    const p = await markPeriodPaid(ctx, { coachId: s(f, "coachId"), periodStart: s(f, "periodStart"), periodEnd: s(f, "periodEnd"), reference: s(f, "reference"), note: s(f, "note") });
    return `Marked $${(p.amount_cents / 100).toFixed(2)} paid for ${p.period_start} to ${p.period_end}.`;
  });
}
export async function payoutAdjustmentAction(f: FormData) {
  await runAction("payouts.manage", back(f, "/app/payouts"), async (ctx) => {
    const sign = s(f, "direction") === "minus" ? -1 : 1;
    const e = await addAdjustment(ctx, { coachId: s(f, "coachId"), amountCents: sign * Math.abs(cents(f, "amount")), description: s(f, "description") });
    return `Adjustment of $${(e.amount_cents / 100).toFixed(2)} added.`;
  });
}
export async function payoutScheduleAction(f: FormData) {
  await runAction("payouts.manage", "/app/payouts", async (ctx) => {
    await setPayoutSchedule(ctx, s(f, "schedule") === "biweekly" ? "biweekly" : "weekly");
    return "Payout schedule saved.";
  });
}

export async function cancelMembershipAction(f: FormData) {
  await runAction("members.edit", back(f, "/app/members"), async (ctx, sess) => {
    const when = s(f, "when") === "now" ? "now" : "period_end";
    const overrideContract = f.get("override") === "on";
    if (overrideContract && !can(sess.role, "policy.override")) throw new AppError("Only an owner or manager can end a contract early.", 403, "FORBIDDEN");
    const ms = await cancelMembership(ctx, { membershipId: s(f, "membershipId"), when, reason: s(f, "reason") || undefined, overrideContract });
    return when === "now" ? "Membership cancelled. They're now in Alumni." : `Membership will end on ${ms.current_period_end}.`;
  });
}

// ---------------------------------------------------------------- membership plans
const bool = (f: FormData, k: string) => f.get(k) === "on" || f.get(k) === "true";
export async function savePlanAction(f: FormData) {
  await runAction("settings.manage", "/app/settings?tab=memberships", async (ctx) => {
    const p = await savePlan(ctx, {
      id: s(f, "id") || undefined, name: s(f, "name"), description: s(f, "description"), priceCents: cents(f, "price"),
      interval: (s(f, "interval") || "month") as "month", access: s(f, "access") === "capped" ? "capped" : "unlimited",
      classCredits: s(f, "classCredits") ? n(f, "classCredits") : null, contract: s(f, "contract") === "contract" ? "contract" : "month_to_month",
      contractMonths: s(f, "contractMonths") ? n(f, "contractMonths") : null, signupFeeCents: cents(f, "signupFee"),
      freezeAllowed: bool(f, "freezeAllowed"), freezeMaxDaysYear: n(f, "freezeMaxDaysYear"), freezeFeeCents: cents(f, "freezeFee"),
      familyEligible: bool(f, "familyEligible"), siblingDiscountPct: n(f, "siblingDiscountPct"), isPublic: bool(f, "isPublic"),
    });
    return `Saved ${p.name}.`;
  });
}
export async function planActiveAction(f: FormData) {
  await runAction("settings.manage", "/app/settings?tab=memberships", async (ctx) => {
    const p = await setPlanActive(ctx, s(f, "id"), s(f, "active") === "1");
    return p.is_active ? `${p.name} is for sale again.` : `${p.name} archived. Members on it keep it.`;
  });
}

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
// No real messages: providers are mocks that record calls. A phone in `failFor` fails.
const sent = vi.hoisted(() => ({ sms: [] as { to: string; body: string }[], email: [] as { to: string }[], failFor: new Set<string>(), emailFails: false }));
vi.mock("@/lib/messaging/sms", () => ({ sendSms: vi.fn(async (to: string, body: string) => {
  if (sent.failFor.has(to)) return { providerId: "", status: "failed", error: "Carrier rejected" };
  sent.sms.push({ to, body }); return { providerId: "mock", status: "sent" };
}) }));
vi.mock("@/lib/messaging/email", () => ({ emailProvider: () => ({ name: "mock", send: vi.fn(async (m: { to: string }) => {
  if (sent.emailFails) return { id: "", status: "failed", error: "Mailbox unavailable" };
  sent.email.push(m); return { id: "mock", status: "sent" };
}) }), render: (t: string, v: Record<string, string>) => t.replace(/\{\{\s*(\w+)\s*\}\}/g, (w, k) => v[k] ?? w) }));
import { DEFAULT_SETTINGS, filledReplies } from "@/lib/domain/settings";
import { formatPhone, isQuietHours, isStartKeyword, isStopKeyword, leadDisplayName, normalizePhone } from "@/lib/domain/contact-rules";
import type { Ctx } from "@/lib/services/context";
import { createLead, moveLead, receiveSms, recordLeadContact, runDueAutomations, sendThreadMessage, threadFor } from "@/lib/services/comms";
import { makeCtx, NOW } from "./helpers";
import { assignableStaff, assignLead, followUpQueue } from "@/lib/services/leads";
import { DEMO_USERS } from "@/lib/seed/constants";

const at = (ctx: Ctx, hours: number): Ctx => ({ ...ctx, now: () => new Date(NOW.getTime() + hours * 3_600_000) });
const runsFor = (ctx: Ctx, leadId: string) => ctx.store.list("automation_runs", { where: { lead_id: leadId } });
beforeEach(() => { sent.sms.length = 0; sent.email.length = 0; sent.failFor.clear(); sent.emailFails = false; });

describe("contact rules", () => {
  it("normalises phones the way people type them", () => {
    expect(normalizePhone("(555) 777-0101")).toBe("+15557770101");
    expect(normalizePhone("1-555-777-0101")).toBe("+15557770101");
    expect(normalizePhone("+44 20 7946 0958")).toBe("+442079460958");
    expect(normalizePhone("777-0101")).toBeNull();
    expect(normalizePhone("anonymous")).toBeNull();
    expect(formatPhone("+15557770101")).toBe("(555) 777-0101");
    expect(leadDisplayName({ first_name: "Unknown", last_name: null, phone: "+15557770101" })).toBe("Unknown caller (555) 777-0101");
  });
  it("only treats the whole message as a keyword", () => {
    expect(isStopKeyword(" Stop ")).toBe(true);
    expect(isStopKeyword("UNSUBSCRIBE.")).toBe(true);
    expect(isStopKeyword("stop texting me at work please")).toBe(false);
    expect(isStopKeyword("Can I cancel Thursday?")).toBe(false);
    expect(isStartKeyword("START")).toBe(true);
  });
  it("quiet hours cross midnight in the gym's time zone", () => {
    const q = { start: 21, end: 8 };
    expect(isQuietHours(new Date("2026-11-10T07:00:00Z"), "America/New_York", q)).toBe(true); // 2am
    expect(isQuietHours(new Date("2026-11-10T15:00:00Z"), "America/New_York", q)).toBe(false); // 10am
    expect(isQuietHours(new Date("2026-11-11T02:30:00Z"), "America/New_York", q)).toBe(true); // 9:30pm
    expect(isQuietHours(new Date("2026-11-11T02:30:00Z"), "America/New_York", { start: 0, end: 0 })).toBe(false);
  });
});

describe("STOP and START", () => {
  it("a lead who texts STOP gets no more texts, manual or automated, until START", async () => {
    const ctx = await makeCtx();
    const lead = await createLead(ctx, { firstName: "Ava", phone: "555-201-0001", source: "web_form" });
    expect(sent.sms).toHaveLength(1); // welcome text (seeded "New lead follow-up" sequence)
    expect((await runsFor(ctx, lead.id)).filter((r) => r.status === "running")).toHaveLength(1);

    await receiveSms(ctx, "+15552010001", "STOP");
    const after = (await ctx.store.get("leads", lead.id))!;
    expect(after.sms_opt_out).toBe(true);
    expect((await runsFor(ctx, lead.id)).every((r) => r.status === "stopped" && r.last_error === "Opted out (STOP)")).toBe(true);
    const t = await threadFor(ctx, { leadId: lead.id });
    await expect(sendThreadMessage(ctx, { threadId: t.id, body: "Still there?" })).rejects.toThrow(/opted out/);
    expect(sent.sms).toHaveLength(1);

    await receiveSms(ctx, "+15552010001", "start");
    expect((await ctx.store.get("leads", lead.id))!.sms_opt_out).toBe(false);
    await sendThreadMessage(ctx, { threadId: t.id, body: "Welcome back!" });
    expect(sent.sms).toHaveLength(2);
    const kinds = (await ctx.store.list("lead_activities", { where: { lead_id: lead.id } })).map((a) => a.kind);
    expect(kinds).toEqual(expect.arrayContaining(["opt_out", "opt_in", "text"]));
  });

  it("STOP from a member matches however their phone was typed", async () => {
    const ctx = await makeCtx();
    const m = (await ctx.store.list("members", { where: { gym_id: ctx.gym.id } })).find((x) => x.phone && x.sms_opt_in)!;
    const digits = m.phone!.replace(/^\+1/, "");
    await ctx.store.update("members", m.id, { phone: `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` });
    await receiveSms(ctx, m.phone!, "Stop");
    expect((await ctx.store.get("members", m.id))!.sms_opt_in).toBe(false);
  });

  it("STOP from a number we've never seen creates an opted-out lead and sends nothing", async () => {
    const ctx = await makeCtx();
    const t = await receiveSms(ctx, "+15552019999", "STOP");
    const lead = (await ctx.store.get("leads", t.lead_id!))!;
    expect(lead).toMatchObject({ sms_opt_out: true, source: "sms", first_name: "Unknown" });
    expect(await runsFor(ctx, lead.id)).toHaveLength(0);
    expect(sent.sms).toHaveLength(0);
  });
});

describe("replies and follow-up", () => {
  it("a lead's reply stops their sequence and puts them at the top of the follow-up list", async () => {
    const ctx = await makeCtx();
    const lead = await createLead(ctx, { firstName: "Ben", phone: "+15552010002", source: "web_form" });
    await recordLeadContact(at(ctx, 1), lead.id, "call", { outcome: "no_answer", nextFollowUpAt: at(ctx, 48).now().toISOString() });
    await receiveSms(at(ctx, 2), "+15552010002", "Is there a class tonight?");
    const after = (await ctx.store.get("leads", lead.id))!;
    expect(after.next_follow_up_at).toBe(at(ctx, 2).now().toISOString());
    expect((await runsFor(ctx, lead.id)).every((r) => r.status === "stopped")).toBe(true);
    // Later steps never go out to them.
    await runDueAutomations(at(ctx, 130));
    expect(sent.sms.filter((x) => x.to === "+15552010002")).toHaveLength(1);
  });

  it("contacting a new lead moves them to contacted and counts the attempt", async () => {
    const ctx = await makeCtx();
    const lead = await createLead(ctx, { firstName: "Cy", email: "cy@example.com", source: "manual" }, { trigger: null });
    const after = await recordLeadContact(ctx, lead.id, "call", { outcome: "voicemail" });
    expect(after).toMatchObject({ stage: "contacted", contact_attempts: 1, last_contact_at: NOW.toISOString() });
  });

  it("the same person asking twice updates one lead instead of starting a second sequence", async () => {
    const ctx = await makeCtx();
    const a = await createLead(ctx, { firstName: "Dee", phone: "555-201-0003", source: "web_form", interest: "BJJ" });
    const b = await createLead(at(ctx, 1), { firstName: "Dee", lastName: "Park", phone: "(555) 201-0003", email: "dee@example.com", source: "api" });
    expect(b.id).toBe(a.id);
    expect(b.merged).toBe(true);
    expect((await ctx.store.get("leads", a.id))!).toMatchObject({ last_name: "Park", email: "dee@example.com", interest: "BJJ" });
    expect(sent.sms).toHaveLength(1);
    expect(await runsFor(ctx, a.id)).toHaveLength(1);
    // A lost lead coming back is a fresh lead.
    await moveLead(ctx, { leadId: a.id, stage: "lost", lostReason: "Moved away" });
    expect((await ctx.store.get("leads", a.id))!.lost_reason).toBe("Moved away");
    const c = await createLead(at(ctx, 2), { firstName: "Dee", phone: "+15552010003", source: "web_form" });
    expect(c.id).not.toBe(a.id);
  });

  it("a parent signing up two kids with the same phone and email gets two leads", async () => {
    const ctx = await makeCtx();
    const milo = await createLead(ctx, { firstName: "Milo", phone: "555-201-0009", email: "parent@example.com", source: "web_form", interest: "Kids BJJ" }, { trigger: null });
    const ava = await createLead(at(ctx, 1), { firstName: "Ava", phone: "(555) 201-0009", email: "parent@example.com", source: "web_form", interest: "Kids BJJ" }, { trigger: null });
    expect(ava.id).not.toBe(milo.id);
    // An unnamed caller on that number still joins the newest lead rather than making a third.
    const again = await createLead(at(ctx, 2), { firstName: "Unknown", phone: "+15552010009", source: "missed_call" }, { trigger: null });
    expect(again.id).toBe(ava.id);
  });
});

describe("automations", () => {
  it("nothing automated goes out during quiet hours; it goes out when they end", async () => {
    const twoAm = at(await makeCtx(), -8);
    const lead = await createLead(twoAm, { firstName: "Eli", phone: "+15552010004", source: "web_form" });
    expect(sent.sms).toHaveLength(0);
    expect(await runDueAutomations(at(twoAm, -5))).toBe(0); // 5am
    expect(sent.sms).toHaveLength(0);
    await runDueAutomations(at(twoAm, -1)); // 9am
    expect(sent.sms.map((x) => x.to)).toContain("+15552010004");
    expect((await runsFor(twoAm, lead.id))[0]).toMatchObject({ status: "running", step_index: 1 });
  });

  it("a failing text stops that run with the reason, and the others still run", async () => {
    const ctx = await makeCtx();
    const bad = await createLead(at(ctx, -8), { firstName: "Fay", phone: "+15552010005", source: "web_form" });
    const good = await createLead(at(ctx, -8), { firstName: "Gus", phone: "+15552010006", source: "web_form" });
    sent.failFor.add("+15552010005");
    await runDueAutomations(ctx);
    expect((await runsFor(ctx, bad.id))[0]).toMatchObject({ status: "stopped", last_error: "Carrier rejected" });
    expect((await runsFor(ctx, good.id))[0]).toMatchObject({ status: "running", step_index: 1 });
  });

  it("automated email to a lead is really sent, and a failed one is recorded as failed", async () => {
    const ctx = await makeCtx();
    const lead = await createLead(ctx, { firstName: "Hal", email: "hal@example.com", source: "web_form" });
    // Step 1 is a text (no phone: skipped). Step 2 is the 48h email.
    sent.emailFails = true;
    await runDueAutomations(at(ctx, 49));
    const box = await ctx.store.list("notifications_outbox", { where: { to_address: "hal@example.com" } });
    expect(box.map((b) => b.status)).toEqual(["failed"]);
    expect((await runsFor(ctx, lead.id))[0]).toMatchObject({ status: "stopped", last_error: "Mailbox unavailable" });
  });
});

describe("follow-up list and lead page", () => {
  it("orders who to contact: replies, then missed calls, then new leads, then due follow-ups", async () => {
    const { followUpQueue } = await import("@/lib/services/leads");
    const { recordCall } = await import("@/lib/services/calls");
    const ctx = await makeCtx();
    const newLead = await createLead(ctx, { firstName: "New", email: "new@example.com", source: "web_form" }, { trigger: null });
    const replied = await createLead(ctx, { firstName: "Rep", phone: "+15552010101", source: "web_form" }, { trigger: null });
    await recordLeadContact(ctx, replied.id, "text");
    await receiveSms(at(ctx, 1), "+15552010101", "What time is the beginner class?");
    const call = await recordCall(at(ctx, 1), { provider: "manual", from: "+15552010102", outcome: "missed" });
    const q = await followUpQueue(at(ctx, 2));
    const idx = (id: string) => q.findIndex((i) => i.lead.id === id);
    expect(q[idx(replied.id)].reason).toBe("replied");
    expect(q[idx(call.lead_id!)].reason).toBe("missed_call");
    expect(q[idx(newLead.id)].reason).toBe("new");
    expect(idx(replied.id)).toBeLessThan(idx(call.lead_id!));
    expect(idx(call.lead_id!)).toBeLessThan(idx(newLead.id));
    // Replying to them takes them off the list.
    const t = await threadFor(ctx, { leadId: replied.id });
    await sendThreadMessage(at(ctx, 3), { threadId: t.id, body: "6pm Mon/Wed!" });
    expect((await followUpQueue(at(ctx, 3))).some((i) => i.lead.id === replied.id)).toBe(false);
  });

  it("a follow-up date brings a contacted lead back on that day (gym time), and logging contact can set the next one", async () => {
    const { followUpQueue, logLeadContact, setFollowUp } = await import("@/lib/services/leads");
    const ctx = await makeCtx();
    const lead = await createLead(ctx, { firstName: "Fio", phone: "+15552010103", source: "manual" }, { trigger: null });
    await logLeadContact(ctx, { leadId: lead.id, kind: "call", outcome: "voicemail", body: "Left a message", followUpOn: "2026-11-12" });
    const l = (await ctx.store.get("leads", lead.id))!;
    expect(l).toMatchObject({ stage: "contacted", contact_attempts: 1, next_follow_up_at: "2026-11-12T18:00:00.000Z" }); // noon in Dallas
    expect((await followUpQueue(ctx)).some((i) => i.lead.id === lead.id)).toBe(false);
    expect((await followUpQueue(at(ctx, 51))).find((i) => i.lead.id === lead.id)?.reason).toBe("due");
    await setFollowUp(ctx, { leadId: lead.id, followUpOn: "" });
    expect((await ctx.store.get("leads", lead.id))!.next_follow_up_at).toBeNull();
    await expect(setFollowUp(ctx, { leadId: lead.id, followUpOn: "soon" })).rejects.toThrow(/Pick a date/);
    await expect(logLeadContact(ctx, { leadId: lead.id, kind: "note", body: "" })).rejects.toThrow(/Write the note/);
  });

  it("marking lost needs a reason; joining makes a member who keeps their texting choice", async () => {
    const { changeStage, updateLeadDetails } = await import("@/lib/services/leads");
    const ctx = await makeCtx();
    const lead = await createLead(ctx, { firstName: "Unknown", phone: "+15552010104", source: "missed_call" }, { trigger: null });
    await expect(changeStage(ctx, { leadId: lead.id, stage: "lost" })).rejects.toThrow(/why/);
    await updateLeadDetails(ctx, { leadId: lead.id, firstName: "Gia", lastName: "Ro", phone: "555 201 0104", email: "", interest: "Kids BJJ", notes: "Two kids, 6 and 9" });
    expect((await ctx.store.get("leads", lead.id))!).toMatchObject({ first_name: "Gia", phone: "+15552010104", notes: "Two kids, 6 and 9" });
    await expect(updateLeadDetails(ctx, { leadId: lead.id, firstName: "Gia", phone: "", email: "" })).rejects.toThrow(/email or phone/);
    await receiveSms(ctx, "+15552010104", "STOP");
    await changeStage(ctx, { leadId: lead.id, stage: "joined" });
    const joined = (await ctx.store.get("leads", lead.id))!;
    expect((await ctx.store.get("members", joined.member_id!))!).toMatchObject({ first_name: "Gia", sms_opt_in: false });
    const kinds = (await ctx.store.list("lead_activities", { where: { lead_id: lead.id } })).map((a) => a.kind);
    expect(kinds).toEqual(expect.arrayContaining(["note", "opt_out", "stage"]));
  });
});

describe("one call, logged once", () => {
  it("logging a call on the lead's page also settles their missed call", async () => {
    const { logLeadContact } = await import("@/lib/services/leads");
    const { recordCall, openMissedCalls } = await import("@/lib/services/calls");
    const ctx = await makeCtx();
    const c = await recordCall(ctx, { provider: "manual", from: "+15552010201", outcome: "missed" });
    await logLeadContact(at(ctx, 1), { leadId: c.lead_id!, kind: "call", outcome: "no_answer" });
    expect((await ctx.store.get("call_events", c.id))!).toMatchObject({ followup_status: "attempted", callback_attempts: 1 });
    await logLeadContact(at(ctx, 2), { leadId: c.lead_id!, kind: "call", outcome: "reached", body: "Coming Tuesday" });
    expect((await ctx.store.get("call_events", c.id))!).toMatchObject({ followup_status: "done", callback_attempts: 2, last_outcome: "reached" });
    expect((await openMissedCalls(ctx)).some((x) => x.id === c.id)).toBe(false);
  });
});

describe("saved replies", () => {
  it("fill in the person's name, the gym and the link; unknown callers get 'there'", () => {
    const [trial] = filledReplies(DEFAULT_SETTINGS, { firstName: "Rae", gymName: "Iron Gym", link: "https://x.test/g/iron" });
    expect(trial.body).toBe("Hi Rae! You can pick a time for your free trial class here: https://x.test/g/iron");
    expect(filledReplies(DEFAULT_SETTINGS, { firstName: "Unknown", gymName: "Iron Gym", link: "" })[0].body).toMatch(/^Hi there!/);
    expect(filledReplies({ ...DEFAULT_SETTINGS, lead_replies: [] }, { firstName: "A", gymName: "B", link: "" })).toEqual([]);
  });
});

describe("lead assignment", () => {
  const desk = (ctx: Ctx): Ctx => ({ ...ctx, actor: { userId: DEMO_USERS.front_desk.id, label: DEMO_USERS.front_desk.name, role: "front_desk" } });
  it("assigns to desk staff only, logs it, and filters the to-do list", async () => {
    const ctx = desk(await makeCtx());
    const staff = await assignableStaff(ctx);
    expect(staff.map((s) => s.userId)).toEqual(expect.arrayContaining([DEMO_USERS.owner.id, DEMO_USERS.manager.id, DEMO_USERS.front_desk.id]));
    expect(staff.some((s) => s.userId === DEMO_USERS.coach.id)).toBe(false);
    const lead = await createLead(ctx, { firstName: "Ava", email: "ava@example.com", source: "manual" }, { trigger: null });
    await expect(assignLead(ctx, { leadId: lead.id, userId: DEMO_USERS.coach.id })).rejects.toThrow(/front desk or management/);
    const a = await assignLead(ctx, { leadId: lead.id, userId: DEMO_USERS.manager.id });
    expect(a).toMatchObject({ assigned_user_id: DEMO_USERS.manager.id, assigned_label: DEMO_USERS.manager.name });
    await assignLead(ctx, { leadId: lead.id, userId: DEMO_USERS.manager.id }); // no change, no second entry
    const acts = await ctx.store.list("lead_activities", { where: { lead_id: lead.id, kind: "assigned" } });
    expect(acts.map((x) => x.body)).toEqual([`Assigned to ${DEMO_USERS.manager.name}`]);
    const ids = async (who?: "mine" | "unassigned") => (await followUpQueue(ctx, { who })).map((i) => i.lead.id);
    expect(await ids("mine")).not.toContain(lead.id);
    expect(await ids("unassigned")).not.toContain(lead.id);
    expect(await ids()).toContain(lead.id);
    await assignLead(ctx, { leadId: lead.id, userId: "" });
    expect(await ids("unassigned")).toContain(lead.id);
  });
  it("the first desk person to contact an unassigned lead picks it up; automation and outside contact don't", async () => {
    const base = await makeCtx();
    const lead = await createLead(base, { firstName: "Bo", email: "bo@example.com", source: "manual" }, { trigger: null });
    await recordLeadContact(base, lead.id, "call", { outcome: "no_answer" });
    expect((await base.store.get("leads", lead.id))?.assigned_user_id).toBeNull();
    const ctx = desk(base);
    await recordLeadContact(ctx, lead.id, "call", { outcome: "reached" });
    expect(await base.store.get("leads", lead.id)).toMatchObject({ assigned_user_id: DEMO_USERS.front_desk.id, assigned_label: DEMO_USERS.front_desk.name });
    // Someone else calling later doesn't take it over.
    const mgr: Ctx = { ...base, actor: { userId: DEMO_USERS.manager.id, label: DEMO_USERS.manager.name, role: "manager" } };
    await recordLeadContact(mgr, lead.id, "call", { outcome: "reached" });
    expect((await base.store.get("leads", lead.id))?.assigned_user_id).toBe(DEMO_USERS.front_desk.id);
  });
});

describe("pipeline", () => {
  it("search finds by name, email or phone digits; closed leads older than 30 days are tucked away", async () => {
    const { pipelineLeads } = await import("@/lib/services/leads");
    const ctx = await makeCtx();
    const a = await createLead(ctx, { firstName: "Mara", lastName: "Oyelaran", email: "mara@example.com", phone: "(555) 404-1212", source: "manual" }, { trigger: null });
    const old = await ctx.store.update("leads", (await createLead(ctx, { firstName: "Olde", email: "olde@example.com", source: "manual" }, { trigger: null })).id, { stage: "lost", lost_reason: "Price", stage_changed_at: new Date(NOW.getTime() - 60 * 86_400_000).toISOString() });
    const leads = await ctx.store.list("leads", { where: { gym_id: ctx.gym.id } });
    const ids = (r: { shown: { id: string }[] }) => r.shown.map((l) => l.id);
    for (const q of ["oyel", "MARA@", "404-12", "4041212"]) expect(ids(pipelineLeads(leads, { q, now: NOW }))).toEqual([a.id]);
    expect(ids(pipelineLeads(leads, { q: "55", now: NOW }))).not.toContain(a.id); // too few digits to mean a phone
    const def = pipelineLeads(leads, { now: NOW });
    expect(ids(def)).toContain(a.id);
    expect(ids(def)).not.toContain(old.id);
    expect(def.hiddenClosed).toBeGreaterThanOrEqual(1);
    expect(ids(pipelineLeads(leads, { all: true, now: NOW }))).toContain(old.id);
    expect(ids(pipelineLeads(leads, { q: "olde", now: NOW }))).toEqual([old.id]);
  });
});

describe("merging duplicate leads", () => {
  it("an unknown caller and a web form from the same person become one lead; nothing is deleted", async () => {
    const { mergeLeads, possibleDuplicates, pipelineLeads } = await import("@/lib/services/leads");
    const ctx = await makeCtx();
    const caller = await createLead(ctx, { firstName: "Unknown", phone: "(555) 300-6000", source: "missed_call" }, { trigger: null });
    await ctx.store.update("leads", caller.id, { first_name: "Lena", last_name: "Park" });
    const form = await createLead(ctx, { firstName: "Lena", lastName: "Park", email: "lena@example.com", source: "web_form" });
    const threadOfCaller = await threadFor(ctx, { leadId: caller.id });
    const callerLead = (await ctx.store.get("leads", caller.id))!;
    expect((await possibleDuplicates(ctx, callerLead)).map((l) => l.id)).toEqual([form.id]);
    const kept = await mergeLeads(ctx, { keepId: form.id, dropId: caller.id });
    expect(kept).toMatchObject({ email: "lena@example.com", phone: "+15553006000", merged_into_id: null });
    expect(await ctx.store.get("leads", caller.id)).toMatchObject({ stage: "lost", lost_reason: "Duplicate", merged_into_id: form.id });
    expect((await ctx.store.get("message_threads", threadOfCaller.id))?.lead_id).toBe(form.id);
    expect((await ctx.store.list("lead_activities", { where: { lead_id: caller.id } })).length).toBeGreaterThan(0); // history kept where it was
    const leads = await ctx.store.list("leads", { where: { gym_id: ctx.gym.id } });
    expect(pipelineLeads(leads, { all: true, now: NOW }).shown.map((l) => l.id)).not.toContain(caller.id);
    await expect(mergeLeads(ctx, { keepId: form.id, dropId: caller.id })).rejects.toThrow(/already merged/);
    await expect(mergeLeads(ctx, { keepId: form.id, dropId: form.id })).rejects.toThrow(/different lead/);
  });
});

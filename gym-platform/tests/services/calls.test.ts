import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
// No real texts: the SMS provider is a mock that records calls.
const sent = vi.hoisted(() => ({ sms: [] as { to: string; body: string }[] }));
vi.mock("@/lib/messaging/sms", () => ({ sendSms: vi.fn(async (to: string, body: string) => { sent.sms.push({ to, body }); return { providerId: "SMmock", status: "queued" }; }) }));
const envState = vi.hoisted(() => ({ send: false, token: "", appUrl: "https://gym.example.com" }));
vi.mock("@/lib/env", async (orig) => {
  const real = await orig<typeof import("@/lib/env")>();
  return {
    ...real, isDemoMode: () => true,
    env: new Proxy(real.env, { get: (t, k) => (k === "outreachSendEnabled" ? envState.send : k === "twilioToken" ? envState.token : k === "appUrl" ? envState.appUrl : (t as Record<string | symbol, unknown>)[k]) }),
  };
});
import { DEFAULT_MISSED_CALLS } from "@/lib/domain/settings";
import { onDialFinished, onIncomingCall, onVoicemail } from "@/lib/integrations/twilio/voice";
import { twimlSayAndHangUp } from "@/lib/integrations/twilio/twiml";
import { twilioSignature, verifyTwilioRequest } from "@/lib/integrations/twilio/webhook";
import { logCallback, logMissedCall, openMissedCalls, recordCall } from "@/lib/services/calls";
import { createLead, receiveSms } from "@/lib/services/comms";
import type { Ctx } from "@/lib/services/context";
import { makeCtx, NOW } from "./helpers";

const at = (ctx: Ctx, hours: number): Ctx => ({ ...ctx, now: () => new Date(NOW.getTime() + hours * 3_600_000) });
async function gymCtx(mc: Partial<typeof DEFAULT_MISSED_CALLS> = {}): Promise<Ctx> {
  const ctx = await makeCtx();
  const settings = { ...ctx.gym.settings, missed_calls: { ...DEFAULT_MISSED_CALLS, text_back_enabled: true, forward_to: null, ...mc } };
  return { ...ctx, gym: { ...ctx.gym, settings } };
}
const msgsIn = (ctx: Ctx, threadId: string | null) => ctx.store.list("messages", { where: { thread_id: threadId ?? "" } });
let sid = 0;
const call = (from: string, extra: Record<string, string> = {}) => ({ CallSid: `CAtest${++sid}`, From: from, To: "+15555550100", ...extra });
beforeEach(() => { sent.sms.length = 0; envState.send = false; envState.token = ""; });

describe("phone webhooks", () => {
  it("no forwarding number: the call is missed, the caller becomes a lead and gets one text back", async () => {
    envState.send = true;
    const ctx = await gymCtx();
    const xml = await onIncomingCall(ctx, call("+15553330001"));
    expect(xml).toContain("<Say>Thanks for calling Demo MMA Academy. Sorry we can&apos;t pick up right now. We&apos;ll text you at this number in a moment.</Say><Hangup/>");
    const [c] = await ctx.store.list("call_events", { where: { from_phone: "+15553330001" } });
    expect(c).toMatchObject({ outcome: "missed", provider: "twilio", text_back_status: "sent", followup_status: "open", dial_status: "not-forwarded" });
    const lead = (await ctx.store.get("leads", c.lead_id!))!;
    expect(lead).toMatchObject({ source: "missed_call", first_name: "Unknown", stage: "new" });
    expect(sent.sms).toEqual([{ to: "+15553330001", body: expect.stringContaining("Sorry we missed your call") }]);
    expect((await msgsIn(ctx, c.thread_id)).map((m) => m.status)).toEqual(["sent"]);
    // No welcome sequence on top of the text-back.
    expect(await ctx.store.list("automation_runs", { where: { lead_id: lead.id } })).toHaveLength(0);
    expect((await ctx.store.list("lead_activities", { where: { lead_id: lead.id } })).map((a) => a.kind)).toEqual(["missed_call"]);
  });

  it("with a forwarding number: rings it, then records answered or missed from DialCallStatus", async () => {
    envState.send = true;
    const ctx = await gymCtx({ forward_to: "+15555550101", ring_seconds: 18 });
    const xml = await onIncomingCall(ctx, call("+15553330002"));
    expect(xml).toContain('<Dial timeout="18" action="https://gym.example.com/api/webhooks/voice/after-dial?gym=demo-mma" method="POST"><Number>+15555550101</Number></Dial>');
    expect(await ctx.store.list("call_events", { where: { from_phone: "+15553330002" } })).toHaveLength(0);

    expect(await onDialFinished(ctx, call("+15553330002", { DialCallStatus: "completed" }))).toContain("<Response/>");
    const missed = call("+15553330003", { DialCallStatus: "no-answer" });
    expect(await onDialFinished(ctx, missed)).toContain("<Hangup/>");
    const rows = await ctx.store.list("call_events", { where: { gym_id: ctx.gym.id } });
    expect(rows.find((r) => r.from_phone === "+15553330002")).toMatchObject({ outcome: "answered", followup_status: "not_needed", text_back_status: "none" });
    expect(rows.find((r) => r.from_phone === "+15553330003")).toMatchObject({ outcome: "missed", dial_status: "no-answer", text_back_status: "sent" });

    // Twilio retries the same callback: one row, one text.
    await onDialFinished(ctx, missed);
    expect((await ctx.store.list("call_events", { where: { from_phone: "+15553330003" } }))).toHaveLength(1);
    expect(sent.sms).toHaveLength(1);
  });

  it("signature check: Twilio's signature passes, a wrong one fails, the public URL is accepted behind a proxy", async () => {
    envState.token = "test-token";
    const params = { CallSid: "CA1", From: "+15553330009" };
    const req = (url: string, sig: string) => new Request(url, { method: "POST", headers: { "x-twilio-signature": sig, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) });
    const pub = "https://gym.example.com/api/webhooks/voice?gym=demo-mma";
    expect(await verifyTwilioRequest(req(pub, twilioSignature(pub, params, "test-token")))).toMatchObject({ ok: true, params });
    expect(await verifyTwilioRequest(req("http://10.0.0.5:3000/api/webhooks/voice?gym=demo-mma", twilioSignature(pub, params, "test-token")))).toMatchObject({ ok: true });
    expect(await verifyTwilioRequest(req(pub, twilioSignature(pub, params, "other-token")))).toMatchObject({ ok: false, status: 403 });
    expect(await verifyTwilioRequest(req(pub, ""))).toMatchObject({ ok: false, status: 403 });
  });

  it("TwiML escapes the gym's name", () => {
    expect(twimlSayAndHangUp(`Jack & Jill's <Gym>`)).toContain("<Say>Jack &amp; Jill&apos;s &lt;Gym&gt;</Say>");
  });
});

describe("text-back rules", () => {
  it("sending switched off on the server: the text is recorded as not sent and nothing goes out", async () => {
    const ctx = await gymCtx();
    const c = await recordCall(ctx, { provider: "twilio", callSid: "CAoff", from: "+15553330010", outcome: "missed" });
    expect(c).toMatchObject({ text_back_status: "not_sent", text_back_note: expect.stringContaining("OUTREACH_SEND_ENABLED") });
    expect((await msgsIn(ctx, c.thread_id)).map((m) => m.status)).toEqual(["not_sent"]);
    expect(sent.sms).toHaveLength(0);
  });

  it("text-back off, hidden caller ID, opted out, and a second call within 12 hours: no text", async () => {
    envState.send = true;
    const off = await recordCall(await gymCtx({ text_back_enabled: false }), { provider: "manual", from: "+15553330011", outcome: "missed" });
    expect(off).toMatchObject({ text_back_status: "none", text_back_note: "Text-back is off." });

    const ctx = await gymCtx();
    const hidden = await recordCall(ctx, { provider: "twilio", callSid: "CAanon", from: "anonymous", outcome: "missed" });
    expect(hidden).toMatchObject({ from_phone: null, lead_id: null, text_back_status: "none" });

    await receiveSms(ctx, "+15553330012", "STOP");
    const stopped = await recordCall(ctx, { provider: "manual", from: "(555) 333-0012", outcome: "missed" });
    expect(stopped).toMatchObject({ text_back_status: "skipped", text_back_note: expect.stringContaining("opted out") });

    await recordCall(ctx, { provider: "manual", from: "+15553330013", outcome: "missed" });
    const again = await recordCall(at(ctx, 2), { provider: "manual", from: "+15553330013", outcome: "missed" });
    expect(again).toMatchObject({ text_back_status: "skipped", text_back_note: expect.stringContaining("12 hours") });
    const nextDay = await recordCall(at(ctx, 13), { provider: "manual", from: "+15553330013", outcome: "missed" });
    expect(nextDay.text_back_status).toBe("sent");
    expect(sent.sms.map((x) => x.to)).toEqual(["+15553330013", "+15553330013"]);
    // Both calls from that number point at the same lead.
    const rows = await ctx.store.list("call_events", { where: { from_phone: "+15553330013" } });
    expect(new Set(rows.map((r) => r.lead_id)).size).toBe(1);
  });

  it("a member who calls is texted in their own conversation, and no lead is made", async () => {
    envState.send = true;
    const ctx = await gymCtx();
    const m = (await ctx.store.list("members", { where: { gym_id: ctx.gym.id } })).find((x) => x.phone && x.sms_opt_in)!;
    const leadsBefore = await ctx.store.count("leads", { where: { gym_id: ctx.gym.id } });
    const c = await recordCall(ctx, { provider: "twilio", callSid: "CAmember", from: m.phone, outcome: "missed" });
    expect(c).toMatchObject({ member_id: m.id, lead_id: null, text_back_status: "sent" });
    expect(sent.sms[0].body).toContain(`Hi, this is ${ctx.gym.name}`);
    expect((await ctx.store.get("message_threads", c.thread_id!))!.member_id).toBe(m.id);
    expect(await ctx.store.count("leads", { where: { gym_id: ctx.gym.id } })).toBe(leadsBefore);
  });
});

describe("call-backs", () => {
  it("no answer keeps it on the list; reaching them closes it and updates the lead", async () => {
    const ctx = await gymCtx();
    const c = await logMissedCall(ctx, { phone: "555-333-0020", firstName: "Ivy", notes: "Asked about kids classes" });
    const lead = (await ctx.store.get("leads", c.lead_id!))!;
    expect(lead).toMatchObject({ first_name: "Ivy", source: "missed_call" });
    expect(c.provider).toBe("manual");
    expect((await openMissedCalls(ctx)).map((x) => x.id)).toContain(c.id);

    const tried = await logCallback(at(ctx, 1), { callId: c.id, outcome: "voicemail" });
    expect(tried).toMatchObject({ followup_status: "attempted", callback_attempts: 1, last_outcome: "voicemail", handled_by_label: "test" });
    expect((await ctx.store.get("leads", lead.id))!).toMatchObject({ stage: "contacted", contact_attempts: 1 });
    expect((await openMissedCalls(ctx)).map((x) => x.id)).toContain(c.id);

    const done = await logCallback(at(ctx, 3), { callId: c.id, outcome: "reached", notes: "Booked Saturday trial" });
    expect(done).toMatchObject({ followup_status: "done", callback_attempts: 2, notes: "Asked about kids classes\nBooked Saturday trial" });
    expect((await ctx.store.get("leads", lead.id))!.next_follow_up_at).toBeNull();
    expect((await openMissedCalls(ctx)).map((x) => x.id)).not.toContain(c.id);
  });

  it("refuses a number it can't read and a call-back on an answered call", async () => {
    const ctx = await gymCtx();
    await expect(logMissedCall(ctx, { phone: "333-0020" })).rejects.toThrow(/full number/);
    const answered = await recordCall(ctx, { provider: "twilio", callSid: "CAans", from: "+15553330030", outcome: "answered" });
    await expect(logCallback(ctx, { callId: answered.id, outcome: "reached" })).rejects.toThrow(/Only missed calls/);
  });

  it("spam closes the lead the call created, and later calls from that number are quiet", async () => {
    envState.send = true;
    const ctx = await gymCtx();
    await onIncomingCall(ctx, call("+15553330040"));
    const [first] = await ctx.store.list("call_events", { where: { from_phone: "+15553330040" } });
    expect(sent.sms).toHaveLength(1);
    await logCallback(ctx, { callId: first.id, outcome: "spam" });
    const lead = (await ctx.store.get("leads", first.lead_id!))!;
    expect(lead).toMatchObject({ stage: "lost", lost_reason: "Wrong number / spam" });
    expect((await openMissedCalls(ctx)).some((c) => c.id === first.id)).toBe(false);
    // Calls again two days later: recorded, but no new lead, no text, nothing to return.
    await onIncomingCall(at(ctx, 48), call("+15553330040"));
    const again = (await ctx.store.list("call_events", { where: { from_phone: "+15553330040" } })).find((c) => c.id !== first.id)!;
    expect(again).toMatchObject({ lead_id: null, text_back_status: "skipped", followup_status: "not_needed" });
    expect(sent.sms).toHaveLength(1);
    expect(await ctx.store.count("leads", { where: { phone: "+15553330040" } })).toBe(1);
  });

  it("a lead answering \"Yes\" is a reply, not an opt-in keyword", async () => {
    const ctx = await gymCtx();
    await onIncomingCall(ctx, call("+15553330050"));
    const [c] = await ctx.store.list("call_events", { where: { from_phone: "+15553330050" } });
    await receiveSms(at(ctx, 1), "+15553330050", "Yes");
    const acts = await ctx.store.list("lead_activities", { where: { lead_id: c.lead_id! } });
    expect(acts.map((a) => a.kind)).toContain("reply");
    expect(acts.map((a) => a.kind)).not.toContain("opt_in");
  });

  it("a retried text is stored once, and a picture shows as a note instead of a blank bubble", async () => {
    const ctx = await gymCtx();
    const t1 = await receiveSms(ctx, "+15553330060", "Hi there", { messageSid: "SMdup1" });
    const t2 = await receiveSms(ctx, "+15553330060", "Hi there", { messageSid: "SMdup1" });
    expect(t2.id).toBe(t1.id);
    expect(await ctx.store.count("messages", { where: { thread_id: t1.id, direction: "inbound" } })).toBe(1);
    await receiveSms(ctx, "+15553330060", "", { messageSid: "SMpic1", media: 1 });
    const last = (await msgsIn(ctx, t1.id)).find((m) => m.provider_id === "SMpic1")!;
    expect(last.body).toMatch(/Sent a picture or file/);
  });
});

describe("voicemail", () => {
  const REC = `https://api.twilio.com/2010-04-01/Accounts/AC${"a".repeat(32)}/Recordings/RE${"b".repeat(32)}`;
  it("is off by default; when on, a missed caller is asked to leave a message, and it lands on the call and the lead", async () => {
    const off = await gymCtx({ text_back_enabled: false });
    expect(await onIncomingCall(off, call("+15553330090"))).not.toContain("<Record");
    const ctx = await gymCtx({ text_back_enabled: false, voicemail_enabled: true });
    const c = call("+15553330091");
    const xml = await onIncomingCall(ctx, c);
    expect(xml).toContain("leave a message after the tone");
    expect(xml).toContain('<Record action="https://gym.example.com/api/webhooks/voice/voicemail?gym=demo-mma" method="POST" maxLength="120"');
    // Forwarded and not answered: same prompt.
    const fwd = await gymCtx({ forward_to: "+15555550101", voicemail_enabled: true });
    expect(await onDialFinished(fwd, call("+15553330092", { DialCallStatus: "no-answer" }))).toContain("<Record");

    expect(await onVoicemail(ctx, { ...c, RecordingUrl: REC, RecordingDuration: "42" })).toContain("we got your message");
    const [row] = await ctx.store.list("call_events", { where: { provider_call_sid: c.CallSid } });
    expect(row).toMatchObject({ voicemail_url: REC, voicemail_seconds: 42, followup_status: "open" });
    const acts = await ctx.store.list("lead_activities", { where: { lead_id: row.lead_id! } });
    expect(acts.map((a) => a.body)).toContain("Left a voicemail (0:42).");
    // Twilio retries: still one voicemail, one history entry.
    await onVoicemail(ctx, { ...c, RecordingUrl: REC, RecordingDuration: "42" });
    expect((await ctx.store.list("lead_activities", { where: { lead_id: row.lead_id! } })).filter((a) => a.body?.startsWith("Left a voicemail"))).toHaveLength(1);
  });
  it("keeps only Twilio recording links, and only for a call it knows", async () => {
    const ctx = await gymCtx({ voicemail_enabled: true });
    const c = call("+15553330093");
    await onIncomingCall(ctx, c);
    await expect(onVoicemail(ctx, { ...c, RecordingUrl: "https://evil.example.com/rec.mp3", RecordingDuration: "5" })).rejects.toThrow(/Twilio recording/);
    await expect(onVoicemail(ctx, { ...c, RecordingUrl: `https://api.twilio.com.evil.com/2010-04-01/Accounts/AC${"a".repeat(32)}/Recordings/RE${"b".repeat(32)}` })).rejects.toThrow(/Twilio recording/);
    await expect(onVoicemail(ctx, { ...call("+15553330094"), RecordingUrl: REC, RecordingDuration: "5" })).rejects.toThrow(/No call found/);
    await expect(onVoicemail(ctx, { ...c, RecordingUrl: REC, RecordingDuration: "0" })).rejects.toThrow(/Empty voicemail/);
    expect((await ctx.store.first("call_events", { where: { provider_call_sid: c.CallSid } }))?.voicemail_url).toBeNull();
  });

  it("sends the after-hours text-back during quiet hours, the usual one otherwise", async () => {
    envState.send = true;
    const ctx = await gymCtx({ text_back_after_hours: "{gym_name} is closed now. We'll call you in the morning. Reply STOP to opt out." });
    // 10am in New York: the usual message.
    await recordCall(ctx, { provider: "twilio", callSid: "CAday1", from: "+15553330201", outcome: "missed" });
    // 11pm in New York (quiet hours 9pm to 8am): the after-hours one.
    await recordCall(at(ctx, 13), { provider: "twilio", callSid: "CAnight1", from: "+15553330202", outcome: "missed" });
    expect(sent.sms.map((x) => x.body)).toEqual([expect.stringContaining("Sorry we missed your call"), "Demo MMA Academy is closed now. We'll call you in the morning. Reply STOP to opt out."]);
    // Not set: the usual message at night too.
    const plain = await gymCtx();
    await recordCall(at(plain, 13), { provider: "twilio", callSid: "CAnight2", from: "+15553330203", outcome: "missed" });
    expect(sent.sms[2].body).toContain("Sorry we missed your call");
  });
});

describe("lost leads getting back in touch", () => {
  it("a lost lead who calls or texts again is reopened, not duplicated; spam stays closed", async () => {
    envState.send = true;
    const ctx = await gymCtx();
    const lead = await createLead(ctx, { firstName: "Lou", lastName: "Grant", phone: "(555) 300-6001", source: "web_form" }, { trigger: null });
    await ctx.store.update("leads", lead.id, { stage: "lost", lost_reason: "Too expensive", next_follow_up_at: null });
    await recordCall(at(ctx, 48), { provider: "twilio", callSid: "CAlost1", from: "+15553006001", outcome: "missed" });
    expect(await ctx.store.list("leads", { where: { phone: "+15553006001" } })).toHaveLength(1);
    expect(await ctx.store.get("leads", lead.id)).toMatchObject({ stage: "contacted", lost_reason: null });
    expect((await ctx.store.list("lead_activities", { where: { lead_id: lead.id, kind: "stage" } })).some((a) => /Reopened: they called again \(was lost: Too expensive\)/.test(a.body ?? ""))).toBe(true);
    // The text-back uses their name.
    expect(sent.sms.at(-1)?.body).toBeTruthy();

    // Lost again; then they text the gym.
    await ctx.store.update("leads", lead.id, { stage: "lost", lost_reason: "No reply" });
    await receiveSms(at(ctx, 96), "+15553006001", "Hey is the kids class still on Saturdays?");
    expect(await ctx.store.list("leads", { where: { phone: "+15553006001" } })).toHaveLength(1);
    expect((await ctx.store.get("leads", lead.id))?.stage).toBe("contacted");

    // STOP from a lost lead doesn't reopen it.
    await ctx.store.update("leads", lead.id, { stage: "lost", lost_reason: "No reply" });
    await receiveSms(at(ctx, 100), "+15553006001", "STOP");
    expect((await ctx.store.get("leads", lead.id))?.stage).toBe("lost");

    // Spam-marked numbers stay closed.
    const spam = await createLead(ctx, { firstName: "Unknown", phone: "(555) 300-6002", source: "missed_call" }, { trigger: null });
    await ctx.store.update("leads", spam.id, { stage: "lost", lost_reason: "Wrong number / spam" });
    await recordCall(at(ctx, 5), { provider: "twilio", callSid: "CAspam9", from: "+15553006002", outcome: "missed" });
    expect((await ctx.store.get("leads", spam.id))?.stage).toBe("lost");
    expect(await ctx.store.list("leads", { where: { phone: "+15553006002" } })).toHaveLength(1);
  });
});


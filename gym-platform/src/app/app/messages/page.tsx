import Link from "next/link";
import { one, pageCtx, type SP } from "@/lib/ctx";
import { AutomationEditor } from "@/components/automation-editor";
import { Badge, Card, Field, Flash, PageHeader, Stat, Table, Tabs, cx } from "@/components/ui";
import { ago, dateFmt } from "@/lib/format";
import { can } from "@/lib/auth/roles";
import { automationToggleAction, leadAction, runAutomationsAction, sendMessageAction } from "@/app/actions/staff";
import { addStarterAutomationsAction, callbackAction, deleteAutomationAction, leadStageAction, logMissedCallAction, missedCallSettingsAction, saveAutomationAction, savedRepliesAction, staffAlertsAction } from "@/app/actions/leads";
import type { CallEvent, Lead, LeadStage } from "@/lib/data/types";
import { isWiredTrigger, TRIGGERS, type Trigger } from "@/lib/services/automations";
import { formatPhone, leadDisplayName } from "@/lib/domain/contact-rules";
import { filledReplies, leadReplies, missedCallSettings, quietHours, staffAlerts, WAITING_MINUTES } from "@/lib/domain/settings";
import { QuickReplies } from "@/components/quick-replies";
import { KeepInputForm } from "@/components/keep-input-form";
import { env } from "@/lib/env";
import { CALL_OUTCOME_LABEL, openMissedCalls, voicemailLength } from "@/lib/services/calls";
import { textBlockedReason } from "@/lib/services/comms";
import { followUpQueue, leadReport, pipelineLeads, STAGE_LABEL, type FollowUpReason } from "@/lib/services/leads";
import type { Ctx } from "@/lib/services/context";

export const metadata = { title: "Messages & leads" };
const STAGES: LeadStage[] = ["new", "contacted", "trial_booked", "trial_done", "joined", "lost"];
const REASON: Record<FollowUpReason, { label: string; tone: "bad" | "warn" | "brand" | "neutral" }> = {
  replied: { label: "Replied, waiting on you", tone: "bad" }, missed_call: { label: "Missed call", tone: "bad" },
  missed_trial: { label: "Didn't come to their trial?", tone: "warn" }, new: { label: "New, not contacted", tone: "warn" }, due: { label: "Follow-up due", tone: "brand" },
};
const TB: Record<CallEvent["text_back_status"], { label: string; tone: "ok" | "warn" | "bad" | "neutral" }> = {
  sent: { label: "texted back", tone: "ok" }, not_sent: { label: "text not sent", tone: "warn" }, skipped: { label: "not texted", tone: "neutral" }, failed: { label: "text failed", tone: "bad" }, none: { label: "not texted", tone: "neutral" },
};
const hourLabel = (h: number) => new Date(Date.UTC(2026, 0, 1, h)).toLocaleTimeString("en-US", { hour: "numeric", timeZone: "UTC" });

export default async function MessagesPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const tab = one(sp.tab) ?? "inbox";
  const { s, ctx } = await pageCtx("messages.view");
  const desk = can(s.role, "leads.manage");
  const coachOnly = s.role === "independent_coach";
  const who = one(sp.who) === "mine" || one(sp.who) === "unassigned" ? (one(sp.who) as "mine" | "unassigned") : undefined;
  const [openCalls, queue, shown] = desk ? await Promise.all([openMissedCalls(ctx), followUpQueue(ctx), who ? followUpQueue(ctx, { who }) : null]) : [[], [], null];
  const tabs = [
    { key: "inbox", label: "SMS inbox", href: "/app/messages" },
    ...(desk ? [{ key: "followup", label: `To do${queue.length ? ` (${queue.length})` : ""}`, href: "/app/messages?tab=followup" }, { key: "calls", label: `Missed calls${openCalls.length ? ` (${openCalls.length})` : ""}`, href: "/app/messages?tab=calls" }] : []),
    ...(desk ? [{ key: "results", label: "Results", href: "/app/messages?tab=results" }] : []),
    ...(coachOnly ? [] : [{ key: "leads", label: "Lead pipeline", href: "/app/messages?tab=leads" }, { key: "automations", label: "Automations", href: "/app/messages?tab=automations" }]),
  ];

  return (
    <>
      <PageHeader title="Messages & leads" subtitle="Two-way texting, missed calls, lead follow-up and automated sequences." />
      <Flash msg={one(sp.msg)} err={one(sp.err)} />
      <Tabs tabs={tabs} active={tab} />
      {tab === "inbox" && <Inbox ctx={ctx} role={s.role} coachId={s.coachId ?? null} threadId={one(sp.thread)} />}
      {tab === "followup" && desk && <FollowUp ctx={ctx} queue={shown ?? queue} who={who} />}
      {tab === "calls" && desk && <Calls ctx={ctx} open={openCalls} canSettings={can(s.role, "settings.manage")} />}
      {tab === "leads" && !coachOnly && <Leads ctx={ctx} desk={desk} q={one(sp.q)} all={one(sp.all) === "1"} />}
      {tab === "results" && desk && <Results ctx={ctx} days={[30, 90, 365].includes(Number(one(sp.days))) ? Number(one(sp.days)) : 30} />}
      {tab === "automations" && !coachOnly && <Automations ctx={ctx} edit={one(sp.edit)} canEdit={can(s.role, "settings.manage")} />}
    </>
  );
}

async function Inbox({ ctx, role, coachId, threadId }: { ctx: Ctx; role: string; coachId: string | null; threadId?: string }) {
  const tz = ctx.gym.timezone;
  // Independent coaches see only their own inbox; staff see the gym inbox + coach inboxes.
  const allThreads = await ctx.store.list("message_threads", { where: { gym_id: ctx.gym.id }, order: { column: "last_message_at", ascending: false } });
  const threads = role === "independent_coach" ? allThreads.filter((t) => t.coach_id === coachId) : allThreads;
  const active = threads.find((t) => t.id === threadId) ?? threads[0];
  if (active && active.unread_count > 0) {
    // Opening a conversation reads it.
    // Roles that can't edit threads (RLS) just leave it unread for someone who can.
    try { await ctx.store.update("message_threads", active.id, { unread_count: 0 }); active.unread_count = 0; } catch { /* read-only role */ }
  }
  const [msgs, coaches, blocked] = await Promise.all([
    active ? ctx.store.list("messages", { where: { thread_id: active.id }, order: { column: "created_at" } }) : Promise.resolve([]),
    ctx.store.list("coaches", { where: { gym_id: ctx.gym.id } }),
    active ? textBlockedReason(ctx, active) : Promise.resolve(null),
  ]);
  const here = `/app/messages?thread=${active?.id ?? ""}`;
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <Card className="lg:col-span-1">
        <ul className="divide-y divide-line">
          {threads.map((t) => (
            <li key={t.id}><Link href={`/app/messages?thread=${t.id}`} className={cx("block py-3", active?.id === t.id && "text-brand")}>
              <div className="flex justify-between gap-2"><span className="font-medium">{t.contact_name}</span>{t.unread_count > 0 && <Badge tone="brand">{t.unread_count}</Badge>}</div>
              <div className="text-xs text-muted">{t.coach_id ? `${coaches.find((c) => c.id === t.coach_id)?.display_name}'s inbox` : "Gym inbox"} · {ago(t.last_message_at, ctx.now())}{t.lead_id ? " · lead" : ""}</div>
            </Link></li>
          ))}
        </ul>
      </Card>
      <Card className="lg:col-span-2" title={active ? <>{active.contact_name} <span className="text-sm font-normal text-muted">{formatPhone(active.contact_phone)}</span></> : "No conversations"}
        action={active?.lead_id && role !== "independent_coach" ? <Link href={`/app/leads/${active.lead_id}`} className="text-sm underline">Lead page</Link> : active?.member_id ? <Link href={`/app/members/${active.member_id}`} className="text-sm underline">Member profile</Link> : undefined}>
        <ol className="flex max-h-[28rem] flex-col gap-2 overflow-y-auto" aria-live="polite">
          {msgs.map((m) => (
            <li key={m.id} className={cx("max-w-[80%] rounded-2xl px-3 py-2 text-sm", m.direction === "outbound" ? (m.status === "not_sent" || m.status === "failed" ? "self-end border border-dashed border-warn/60 bg-warn/10" : "self-end bg-brand text-brand-fg") : "self-start bg-raised")}>
              {m.body}
              <div className="mt-1 text-[10px] opacity-70">{dateFmt(m.created_at, tz, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}{m.automation_id ? " · automated" : ""}{m.status === "not_sent" ? " · NOT SENT (sending is off on this server)" : m.status === "failed" ? ` · FAILED${m.error ? `: ${m.error}` : ""}` : m.status === "delivered" ? " · delivered" : ""}</div>
            </li>
          ))}
        </ol>
        {active && (blocked
          ? <p className="mt-4 rounded-lg border border-line bg-raised p-3 text-sm text-muted">{blocked}</p>
          : <form action={sendMessageAction} className="mt-4 space-y-2">{role !== "independent_coach" && <QuickReplies target="inbox-body" replies={filledReplies(ctx.gym.settings, { firstName: active.contact_name?.split(" ")[0] ?? null, gymName: ctx.gym.name, link: `${env.appUrl}/g/${ctx.gym.slug}` })} />}<div className="flex gap-2"><input type="hidden" name="threadId" value={active.id} /><input type="hidden" name="back" value={here} /><input id="inbox-body" name="body" required maxLength={1600} className="input" placeholder="Type a text…" aria-label="Message" /><button className="min-h-11 rounded-lg bg-brand px-4 font-semibold text-brand-fg">Send</button></div></form>)}
      </Card>
    </div>
  );
}

/** Tap to call from a phone. */
/** A voicemail the caller left; the audio comes through the app (staff only), never straight from Twilio. */
function Voicemail({ c }: { c: CallEvent }) {
  if (!c.voicemail_url) return null;
  return (
    <div className="mt-1" data-voicemail>
      <div className="text-xs font-semibold">Voicemail · {voicemailLength(c.voicemail_seconds)}</div>
      {env.twilioSid && env.twilioToken ? <audio controls preload="none" src={`/api/voicemail/${c.id}`} className="mt-1 h-8 w-56 max-w-full" /> : <div className="text-xs text-muted">Playing it needs the server&apos;s Twilio credentials.</div>}
    </div>
  );
}

function Tel({ phone, className }: { phone: string | null; className?: string }) {
  return phone ? <a href={`tel:${phone}`} className={cx("underline decoration-dotted", className)}>{formatPhone(phone)}</a> : null;
}

async function FollowUp({ ctx, queue, who }: { ctx: Ctx; queue: Awaited<ReturnType<typeof followUpQueue>>; who?: "mine" | "unassigned" }) {
  const filters = [{ key: undefined, label: "Everyone" }, { key: "mine", label: "Mine" }, { key: "unassigned", label: "Unassigned" }] as const;
  return (
    <Card title="Who to contact next" action={<span className="text-xs text-muted">Most urgent first</span>}>
      <p className="mb-3 text-sm text-muted">Leads waiting on a reply, missed callers, trials whose class passed without a check-in, new leads nobody has contacted yet, and leads whose follow-up date has come. Log what happened on the lead&apos;s page and they drop off this list.</p>
      <nav className="mb-3 flex gap-2 text-sm" aria-label="Whose leads">
        {filters.map((f) => <Link key={f.label} href={`/app/messages?tab=followup${f.key ? `&who=${f.key}` : ""}`} aria-current={who === f.key ? "page" : undefined} className={cx("rounded-full border px-3 py-1", who === f.key ? "border-brand bg-brand/15 font-semibold" : "border-line text-muted")}>{f.label}</Link>)}
      </nav>
      <Table head={["Lead", "Why", "Waiting", "Stage", "With", "Contact", "Tries"]} empty={queue.length ? undefined : who === "mine" ? "Nothing of yours waiting." : who === "unassigned" ? "Every waiting lead has someone on it." : "Nothing waiting. Nice."}>
        {queue.map(({ lead, reason, since }) => (
          <tr key={lead.id}>
            <td className="td"><Link className="font-medium underline" href={`/app/leads/${lead.id}`}>{leadDisplayName(lead)}</Link>{lead.phone && lead.first_name !== "Unknown" && <div className="text-sm"><Tel phone={lead.phone} /></div>}<div className="text-xs text-muted">{lead.interest ?? lead.source.replace(/_/g, " ")}</div></td>
            <td className="td"><Badge tone={REASON[reason].tone}>{REASON[reason].label}</Badge></td>
            <td className="td whitespace-nowrap text-sm">{ago(since, ctx.now())}</td>
            <td className="td text-sm">{STAGE_LABEL[lead.stage]}</td>
            <td className="td text-sm">{lead.assigned_label ?? <span className="text-muted">nobody</span>}</td>
            <td className="td text-xs">{lead.email ?? (lead.phone ? "" : "No contact info")}{lead.sms_opt_out && <div><Badge tone="bad">no texts (STOP)</Badge></div>}</td>
            <td className="td text-sm tabular-nums">{lead.contact_attempts}</td>
          </tr>
        ))}
      </Table>
    </Card>
  );
}

async function Calls({ ctx, open, canSettings }: { ctx: Ctx; open: CallEvent[]; canSettings: boolean }) {
  const tz = ctx.gym.timezone;
  const [recent, leads, members, numbers] = await Promise.all([
    ctx.store.list("call_events", { where: { gym_id: ctx.gym.id }, order: { column: "created_at", ascending: false }, limit: 30 }),
    ctx.store.list("leads", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("members", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("gym_phone_numbers", { where: { gym_id: ctx.gym.id } }),
  ]);
  const who = (c: CallEvent) => {
    const m = c.member_id ? members.find((x) => x.id === c.member_id) : null;
    if (m) return <><Link className="font-medium underline" href={`/app/members/${m.id}`}>{m.first_name} {m.last_name}</Link> <Badge>member</Badge></>;
    const l = c.lead_id ? leads.find((x) => x.id === c.lead_id) : null;
    if (l) return <><Link className="font-medium underline" href={`/app/leads/${l.id}`}>{leadDisplayName(l)}</Link> <Badge tone="brand">lead</Badge></>;
    return <span className="text-muted">Caller ID hidden</span>;
  };
  const when = (iso: string) => dateFmt(iso, tz, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const mc = missedCallSettings(ctx.gym.settings);
  const q = quietHours(ctx.gym.settings);
  const base = env.appUrl.replace(/\/$/, "");
  return (
    <div className="space-y-4">
      {!env.outreachSendEnabled && <div className="rounded-lg border border-warn/40 bg-warn/10 p-3 text-sm">Sending is turned off on this server, so missed-call text-backs are recorded as <b>not sent</b> and nobody is texted. An admin turns it on with <code>OUTREACH_SEND_ENABLED=true</code>.</div>}
      <Card title={`To call back (${open.length})`} action={<span className="text-xs text-muted">Longest wait first</span>}>
        <Table head={["Caller", "Called", "Text-back", "Call-backs", "Log what happened"]} empty={open.length ? undefined : "Every missed call has been handled."}>
          {open.map((c) => (
            <tr key={c.id}>
              <td className="td">{who(c)}<div className="text-sm"><Tel phone={c.from_phone} /></div>{c.notes && <div className="mt-1 whitespace-pre-line text-xs">{c.notes}</div>}<Voicemail c={c} /></td>
              <td className="td whitespace-nowrap text-sm">{when(c.created_at)}<div className="text-xs text-muted">{ago(c.created_at, ctx.now())}{c.provider === "manual" ? " · logged by hand" : ""}</div></td>
              <td className="td"><Badge tone={TB[c.text_back_status].tone}>{TB[c.text_back_status].label}</Badge>{c.text_back_note && <div className="mt-1 max-w-56 text-xs text-muted">{c.text_back_note}</div>}{c.thread_id && <div><Link className="text-xs underline" href={`/app/messages?thread=${c.thread_id}`}>Conversation</Link></div>}</td>
              <td className="td text-sm">{c.callback_attempts ? <>{c.callback_attempts} · {CALL_OUTCOME_LABEL[c.last_outcome!]}<div className="text-xs text-muted">{c.handled_by_label} {c.handled_at ? ago(c.handled_at, ctx.now()) : ""}</div></> : <span className="text-muted">none yet</span>}</td>
              <td className="td">
                <form action={callbackAction} className="flex min-w-64 flex-col gap-1">
                  <input type="hidden" name="callId" value={c.id} />
                  <select name="outcome" className="input min-h-9 py-1 text-sm" aria-label="Outcome" defaultValue="reached">
                    {Object.entries(CALL_OUTCOME_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                  </select>
                  <input name="notes" className="input min-h-9 py-1 text-sm" placeholder="Note (optional)" aria-label="Note" maxLength={1000} />
                  <button className="rounded bg-brand px-3 py-1.5 text-xs font-semibold text-brand-fg">Save</button>
                </form>
              </td>
            </tr>
          ))}
        </Table>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Log a missed call">
          <p className="mb-3 text-sm text-muted">Saw a missed call on the desk phone? Log it here so someone calls back. A caller we don&apos;t know becomes a lead.{mc.text_back_enabled ? " They get the text-back too." : ""}</p>
          <form action={logMissedCallAction} className="grid gap-3 sm:grid-cols-2">
            <Field label="Caller's number" name="phone" type="tel" required placeholder="(555) 123-4567" />
            <Field label="First name (if known)" name="firstName" />
            <Field label="Last name" name="lastName" />
            <Field label="Note" name="notes" placeholder="e.g. asked about kids classes" />
            <div><button className="min-h-11 rounded-lg bg-brand px-4 text-sm font-semibold text-brand-fg">Log missed call</button></div>
          </form>
        </Card>
        {canSettings ? (
          <>
          <Card title="Missed-call settings">
            <KeepInputForm action={missedCallSettingsAction} className="space-y-3 text-sm">
              <label className="flex items-start gap-2"><input type="checkbox" name="text_back_enabled" defaultChecked={mc.text_back_enabled} className="mt-1" /><span><b>Text missed callers back automatically</b><span className="block text-xs text-muted">Once per number every 12 hours. Never to someone who replied STOP.</span></span></label>
              <label className="flex items-start gap-2"><input type="checkbox" name="voicemail_enabled" defaultChecked={mc.voicemail_enabled} className="mt-1" /><span><b>Let missed callers leave a voicemail</b><span className="block text-xs text-muted">Up to 2 minutes, recorded by Twilio and played here on the Missed calls list. Twilio phone numbers only.</span></span></label>
              <label className="block"><span className="label">Text-back message</span><textarea name="text_back" rows={3} maxLength={320} defaultValue={mc.text_back} className="input py-2" /><span className="mt-1 block text-xs text-muted">You can use {"{gym_name}"} and {"{first_name}"}. Keep the opt-out line.</span></label>
              <label className="block"><span className="label">After-hours text-back (optional)</span><textarea name="text_back_after_hours" rows={3} maxLength={320} defaultValue={mc.text_back_after_hours ?? ""} placeholder="Hi, this is {gym_name}. We're closed right now, but we'll call you back first thing tomorrow. Reply here anytime. Reply STOP to opt out." className="input py-2" /><span className="mt-1 block text-xs text-muted">Sent instead of the message above during the quiet hours below, when nobody&apos;s at the desk. Leave empty to always send the one above.</span></label>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Ring this number first" name="forward_to" type="tel" defaultValue={mc.forward_to ?? ""} placeholder="(555) 123-4567" hint="Your desk or cell. Empty: every call is treated as missed." />
                <Field label="Ring for (seconds)" name="ring_seconds" type="number" min={5} max={60} defaultValue={mc.ring_seconds} hint="Keep this shorter than that phone's own voicemail." />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block"><span className="label">No automated texts from</span><select name="quiet_start" defaultValue={q.start} className="input">{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourLabel(h)}</option>)}</select></label>
                <label className="block"><span className="label">until</span><select name="quiet_end" defaultValue={q.end} className="input">{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourLabel(h)}</option>)}</select></label>
              </div>
              <p className="text-xs text-muted">Quiet hours apply to automated sequences (gym time zone, {ctx.gym.timezone}). A text-back answers a call the person just made, so it goes out right away (the after-hours one, if set).</p>
              <button className="min-h-11 rounded-lg bg-brand px-4 font-semibold text-brand-fg">Save</button>
            </KeepInputForm>
            <details className="mt-4 text-sm">
              <summary className="cursor-pointer font-medium">Connecting your Twilio number</summary>
              <ol className="mt-2 list-decimal space-y-1 pl-5 text-xs text-muted">
                <li>In Twilio, open your phone number&apos;s settings.</li>
                <li>Voice, &quot;A call comes in&quot;: Webhook, POST, <code className="break-all">{base}/api/webhooks/voice?gym={ctx.gym.slug}</code></li>
                <li>Messaging, &quot;A message comes in&quot;: Webhook, POST, <code className="break-all">{base}/api/webhooks/sms?gym={ctx.gym.slug}</code></li>
                <li>Texts go out from: {numbers.length ? <b>{numbers.map((n) => formatPhone(n.phone)).join(", ")}</b> : env.twilioFrom ? <>the shared number {formatPhone(env.twilioFrom)} (no number of this gym&apos;s own is registered)</> : <Badge tone="warn">no number set</Badge>}. Registering a gym&apos;s own number is done by the platform, not here.</li>
                <li>Twilio status here: {env.twilioSid && env.twilioToken ? <Badge tone="ok">credentials set</Badge> : <Badge tone="warn">not set</Badge>} (server environment variables). Full steps: docs/MISSED_CALLS_SETUP.md.</li>
              </ol>
            </details>
          </Card>
          <Card title="Staff alerts">
            <StaffAlertsForm ctx={ctx} />
          </Card>
          </>
        ) : (
          <Card title="Missed-call settings"><p className="text-sm text-muted">Text-back is {mc.text_back_enabled ? "on" : "off"}; voicemail is {mc.voicemail_enabled ? "on" : "off"}. An owner or manager can change them.</p></Card>
        )}
      </div>

      <Card title="Recent calls">
        <Table head={["When", "Caller", "Result", "Text-back", "Follow-up"]} empty={recent.length ? undefined : "No calls yet."}>
          {recent.map((c) => (
            <tr key={c.id}>
              <td className="td whitespace-nowrap text-sm">{when(c.created_at)}</td>
              <td className="td text-sm">{who(c)}<div className="text-xs text-muted">{formatPhone(c.from_phone)}</div><Voicemail c={c} /></td>
              <td className="td">{c.outcome === "answered" ? <Badge tone="ok">answered</Badge> : <Badge tone="bad">missed</Badge>}{c.dial_status && <div className="text-xs text-muted">{c.dial_status.replace(/-/g, " ")}</div>}</td>
              <td className="td">{c.outcome === "missed" ? <Badge tone={TB[c.text_back_status].tone}>{TB[c.text_back_status].label}</Badge> : "-"}</td>
              <td className="td text-sm">{c.followup_status === "done" ? <Badge tone="ok">called back</Badge> : c.followup_status === "not_needed" ? <span className="text-muted">not needed</span> : c.followup_status === "attempted" ? <Badge tone="warn">tried {c.callback_attempts}x</Badge> : <Badge tone="bad">waiting</Badge>}</td>
            </tr>
          ))}
        </Table>
      </Card>
    </div>
  );
}

async function Leads({ ctx, desk, q, all }: { ctx: Ctx; desk: boolean; q?: string; all: boolean }) {
  const tz = ctx.gym.timezone;
  const everyone = await ctx.store.list("leads", { where: { gym_id: ctx.gym.id }, order: { column: "created_at", ascending: false } });
  const { shown: leads, hiddenClosed } = pipelineLeads(everyone, { q, all, now: ctx.now() });
  const now = ctx.now().toISOString();
  return (
    <>
      <form className="mb-4 flex flex-wrap items-end gap-2" role="search">
        <input type="hidden" name="tab" value="leads" />
        <label className="block min-w-0 flex-1 sm:max-w-sm"><span className="label">Find a lead</span><input name="q" defaultValue={q ?? ""} placeholder="Name, email or phone" className="input" /></label>
        <button className="min-h-11 rounded-lg border border-line px-4 text-sm font-semibold">Search</button>
        {q && <Link href="/app/messages?tab=leads" className="py-2 text-sm underline">Clear</Link>}
      </form>
      {q && <p className="mb-3 text-sm text-muted" data-search-count>{leads.length} lead{leads.length === 1 ? "" : "s"} match &ldquo;{q}&rdquo;.</p>}
      {!q && hiddenClosed > 0 && <p className="mb-3 text-sm text-muted">Joined and lost show the last 30 days. <Link href="/app/messages?tab=leads&all=1" className="underline">Show all {hiddenClosed} older</Link></p>}
      <div className="grid gap-3 overflow-x-auto md:grid-cols-3 xl:grid-cols-6">
        {STAGES.map((st) => (
          <section key={st} aria-label={STAGE_LABEL[st]} className="min-w-52 rounded-xl border border-line bg-surface p-3">
            <h2 className="mb-2 text-sm font-semibold uppercase text-muted">{STAGE_LABEL[st]} · {leads.filter((l) => l.stage === st).length}</h2>
            <ul className="space-y-2">{leads.filter((l) => l.stage === st).map((l) => (
              <li key={l.id} className="rounded-lg bg-raised p-2 text-sm">
                <div className="flex items-start justify-between gap-1">
                  {desk ? <Link className="font-medium underline" href={`/app/leads/${l.id}`}>{leadDisplayName(l)}</Link> : <span className="font-medium">{leadDisplayName(l)}</span>}
                  {l.next_follow_up_at && l.next_follow_up_at <= now && ["new", "contacted", "trial_booked", "trial_done"].includes(l.stage) && <Badge tone="warn">due</Badge>}
                </div>
                <div className="text-xs text-muted">{l.interest ?? "-"} · {l.source.replace(/_/g, " ")} · {dateFmt(l.created_at, tz)}{l.assigned_label && l.stage !== "joined" && l.stage !== "lost" ? ` · with ${l.assigned_label}` : ""}</div>
                <div className="mt-1 break-all text-xs">{l.phone && <Tel phone={l.phone} />}{l.phone && l.email ? " · " : ""}{l.email}{!l.phone && !l.email && "No contact info"}</div>
                {l.sms_opt_out && <div className="mt-1"><Badge tone="bad">no texts (STOP)</Badge></div>}
                {l.stage === "lost" && l.lost_reason && <div className="mt-1 text-xs text-muted">Lost: {l.lost_reason}</div>}
                {desk && l.stage !== "lost" && l.stage !== "joined" && (
                  <form action={leadStageAction} className="mt-2 flex gap-1"><input type="hidden" name="leadId" value={l.id} /><select name="stage" defaultValue={l.stage} className="input min-h-8 py-0 text-xs" aria-label="Move to stage">{STAGES.filter((x) => x !== "lost").map((x) => <option key={x} value={x}>{STAGE_LABEL[x]}</option>)}</select><button className="rounded border border-line px-2 text-xs">Move</button></form>
                )}
              </li>
            ))}</ul>
          </section>
        ))}
      </div>
      {desk && (
        <Card className="mt-6" title="Add a lead">
          <form action={leadAction} className="grid gap-3 sm:grid-cols-5"><Field label="First name" name="firstName" required /><Field label="Last name" name="lastName" /><Field label="Email" name="email" type="email" /><Field label="Phone" name="phone" type="tel" /><Field label="Interest" name="interest" /><div><button className="min-h-11 rounded-lg bg-brand px-4 text-sm font-semibold text-brand-fg">Add & start follow-up</button></div></form>
          <p className="mt-3 text-xs text-muted">To mark a lead lost, open it and pick a reason. Your public page at <code>/g/{ctx.gym.slug}</code> has a lead form built in. Someone already in the pipeline who signs up again is updated, not duplicated.</p>
        </Card>
      )}
    </>
  );
}

async function Automations({ ctx, edit, canEdit }: { ctx: Ctx; edit?: string; canEdit: boolean }) {
  const [autos, runs] = await Promise.all([ctx.store.list("automations", { where: { gym_id: ctx.gym.id } }), ctx.store.list("automation_runs", { where: { gym_id: ctx.gym.id } })]);
  const q = quietHours(ctx.gym.settings);
  const editing = canEdit && edit ? (edit === "new" ? null : autos.find((a) => a.id === edit)) : undefined;
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted">Automated texts and emails wait during quiet hours ({hourLabel(q.start)} to {hourLabel(q.end)}). A lead who replies, joins, is lost or texts STOP leaves their sequence.</p>
        {canEdit && (
          <div className="flex flex-wrap gap-2">
            <Link href="/app/messages?tab=automations&edit=new" className="inline-flex min-h-11 items-center rounded-lg bg-brand px-4 text-sm font-semibold text-brand-fg">New sequence</Link>
            <form action={runAutomationsAction}><button className="min-h-11 rounded-lg border border-line px-4 text-sm">Run due steps now</button></form>
          </div>
        )}
      </div>
      {editing !== undefined && <AutomationEditor key={editing?.id ?? "new"} a={editing} action={saveAutomationAction} deleteAction={deleteAutomationAction} />}
      {autos.length === 0 && editing === undefined && (
        <Card title="No sequences yet">
          <p className="text-sm text-muted">Sequences send texts and emails to new leads on a schedule, so nobody waits for a reply. Start from three plain ones (new lead, trial booked, after the trial). They are added paused so you can read and edit them first.</p>
          {canEdit && <form action={addStarterAutomationsAction} className="mt-3"><button className="min-h-11 rounded-lg bg-brand px-4 text-sm font-semibold text-brand-fg">Add starter sequences</button></form>}
        </Card>
      )}
      <div className="grid gap-4 md:grid-cols-2">
        {autos.map((a) => {
          const mine = runs.filter((r) => r.automation_id === a.id);
          const failed = mine.filter((r) => r.status === "stopped" && r.last_error && !/Replied|Opted out|paused|Moved to/.test(r.last_error));
          const wired = isWiredTrigger(a.trigger);
          return (
            <Card key={a.id} title={<>{a.name} <Badge tone={a.is_active ? "ok" : "neutral"}>{a.is_active ? "on" : "paused"}</Badge></>} action={canEdit ? (
              <div className="flex gap-3">
                <Link href={`/app/messages?tab=automations&edit=${a.id}`} data-sequence={a.name} className="text-sm underline">Edit</Link>
                <form action={automationToggleAction}><input type="hidden" name="id" value={a.id} /><input type="hidden" name="active" value={String(!a.is_active)} /><button className="text-sm underline">{a.is_active ? "Pause" : "Enable"}</button></form>
              </div>
            ) : undefined}>
              <p className="text-xs text-muted">Starts when: {wired ? TRIGGERS[a.trigger as Trigger].replace(/^A /, "a ") : a.trigger.replace(/_/g, " ")} · {mine.filter((r) => r.status === "running").length} running · {mine.filter((r) => r.status === "completed").length} finished · {mine.filter((r) => r.status === "stopped").length} stopped</p>
              {!wired && <p className="mt-2 text-xs text-bad">Nothing in the app starts this trigger yet, so this sequence never runs. Edit it and pick a different start.</p>}
              {failed.length > 0 && <p className="mt-2 text-xs text-bad">{failed.length} stopped because a step failed: {[...new Set(failed.map((r) => r.last_error))].slice(0, 2).join("; ")}</p>}
              <ol className="mt-3 space-y-2 text-sm">{a.steps.map((st, i) => <li key={i} className="rounded-lg bg-raised p-2"><span className="text-xs font-semibold uppercase text-muted">{waitLabel(st.delay_hours)} · {st.channel === "sms" ? "text" : "email"}</span><p>{st.template}</p></li>)}</ol>
            </Card>
          );
        })}
      </div>
      {canEdit && <SavedReplies ctx={ctx} />}
    </>
  );
}

function SavedReplies({ ctx }: { ctx: Ctx }) {
  const replies = leadReplies(ctx.gym.settings);
  return (
    <div className="mt-4">
      <Card title="Saved replies">
        <KeepInputForm action={savedRepliesAction} className="space-y-2 text-sm" id="saved-replies">
          <p className="text-xs text-muted">Buttons above the text box on a lead&apos;s page and in the inbox. Staff can edit the text before sending. Use {"{first_name}"}, {"{gym_name}"} and {"{link}"} (your public page). Leave a row empty to remove it.</p>
          {Array.from({ length: 6 }, (_, i) => replies[i] ?? { name: "", body: "" }).map((r, i) => (
            <div key={i} className="grid gap-2 sm:grid-cols-[12rem_1fr]">
              <input name={`reply_${i}_name`} defaultValue={r.name} maxLength={40} placeholder="Button name" className="input" aria-label={`Reply ${i + 1} name`} />
              <input name={`reply_${i}_body`} defaultValue={r.body} maxLength={480} placeholder="Text" className="input" aria-label={`Reply ${i + 1} text`} />
            </div>
          ))}
          <button className="min-h-11 rounded-lg bg-brand px-4 font-semibold text-brand-fg">Save replies</button>
        </KeepInputForm>
      </Card>
    </div>
  );
}

const waitLabel = (h: number) => (h === 0 ? "right away" : h % 24 === 0 ? `day ${h / 24}` : `after ${h}h`);

function StaffAlertsForm({ ctx }: { ctx: Ctx }) {
  const a = staffAlerts(ctx.gym.settings);
  return (
    <KeepInputForm action={staffAlertsAction} className="space-y-3 text-sm" id="staff-alerts">
      <p className="text-xs text-muted">Get a text or email the moment someone is waiting on you. Leads and calls staff enter themselves don&apos;t send alerts. The person a lead is assigned to also gets its alerts by email.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Email alerts to" name="alert_email" type="email" defaultValue={a.email ?? ""} placeholder="frontdesk@yourgym.com" />
        <Field label="Text alerts to" name="alert_phone" type="tel" defaultValue={formatPhone(a.phone)} placeholder="(555) 123-4567" hint="Not during quiet hours." />
      </div>
      <fieldset className="flex flex-wrap gap-4">
        <label className="flex items-center gap-2"><input type="checkbox" name="new_lead" defaultChecked={a.new_lead} /> New lead</label>
        <label className="flex items-center gap-2"><input type="checkbox" name="missed_call" defaultChecked={a.missed_call} /> Missed call</label>
        <label className="flex items-center gap-2"><input type="checkbox" name="reply" defaultChecked={a.reply} /> Someone texts the gym</label>
      </fieldset>
      <label className="block"><span className="label">Still nobody&apos;s been in touch? Remind again after</span>
        <select name="waiting_minutes" defaultValue={a.waiting_minutes == null ? "off" : String(a.waiting_minutes)} className="input sm:w-56">
          {WAITING_MINUTES.map((m) => <option key={m} value={m}>{m < 60 ? `${m} minutes` : `${m / 60} hour${m > 60 ? "s" : ""}`}</option>)}
          <option value="off">Don&apos;t remind</option>
        </select>
        <span className="mt-1 block text-xs text-muted">Once per lead, for a reply, a missed call or a new lead nobody has logged contact with. Not during quiet hours; overnight ones are reminded when they end.</span>
      </label>
      {!env.outreachSendEnabled && <p className="text-xs text-warn">Sending is off on this server (OUTREACH_SEND_ENABLED), so alerts are recorded but not sent.</p>}
      <button className="min-h-11 rounded-lg bg-brand px-4 font-semibold text-brand-fg">Save alerts</button>
    </KeepInputForm>
  );
}

const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "–");
const minutesLabel = (m: number | null) => (m === null ? "–" : m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`);

async function Results({ ctx, days }: { ctx: Ctx; days: number }) {
  const r = await leadReport(ctx, days);
  const t = r.total;
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted">Leads that came in during the last {days} days, and what happened to them so far.</p>
        <nav className="flex gap-1 text-sm" aria-label="Period">{[30, 90, 365].map((d) => <Link key={d} href={`/app/messages?tab=results&days=${d}`} className={cx("rounded-lg border border-line px-3 py-1.5", d === days && "bg-raised font-semibold")}>{d === 365 ? "12 months" : `${d} days`}</Link>)}</nav>
      </div>
      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="New leads" value={t.leads} hint={`${t.open} still open`} />
        <Stat label="Booked a trial" value={pct(t.trial, t.leads)} hint={`${t.trial} of ${t.leads}`} />
        <Stat label="Joined" value={pct(t.joined, t.leads)} hint={`${t.joined} of ${t.leads}`} tone={t.joined ? "ok" : undefined} />
        <Stat label="First reply from staff" value={minutesLabel(r.medianFirstContactMinutes)} hint={r.contacted ? `typical time · ${pct(r.contactedWithinHour, r.contacted)} within an hour` : "no calls, texts or emails logged yet"} tone={r.medianFirstContactMinutes !== null && r.medianFirstContactMinutes > 60 ? "warn" : undefined} />
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="min-w-0 lg:col-span-2">
          <Card title="Where leads come from">
            <Table head={["Source", "Leads", "Booked a trial", "Joined", "Lost", "Open"]} empty="No leads in this period.">
              {r.bySource.map((s) => (
                <tr key={s.source}>
                  <td className="td font-medium">{s.label}</td>
                  <td className="td tabular-nums">{s.leads}</td>
                  <td className="td tabular-nums">{s.trial} <span className="text-xs text-muted">{pct(s.trial, s.leads)}</span></td>
                  <td className="td tabular-nums">{s.joined} <span className="text-xs text-muted">{pct(s.joined, s.leads)}</span></td>
                  <td className="td tabular-nums">{s.lost}</td>
                  <td className="td tabular-nums">{s.open}</td>
                </tr>
              ))}
            </Table>
          </Card>
        </div>
        <Card title="Missed calls">
          <dl className="grid grid-cols-2 gap-y-2 text-sm">
            <dt className="text-muted">Missed</dt><dd className="tabular-nums">{r.missedCalls.total}</dd>
            <dt className="text-muted">Called back</dt><dd className="tabular-nums">{r.missedCalls.returned} <span className="text-xs text-muted">{pct(r.missedCalls.returned, r.missedCalls.total - r.missedCalls.spam)}</span></dd>
            <dt className="text-muted">Spam / wrong number</dt><dd className="tabular-nums">{r.missedCalls.spam}</dd>
            <dt className="text-muted">Still to return</dt><dd className={cx("tabular-nums", r.missedCalls.open > 0 && "font-semibold text-warn")}>{r.missedCalls.open}</dd>
          </dl>
          {r.neverContacted > 0 && <p className="mt-3 text-sm"><Link href="/app/messages?tab=followup" className="underline">{r.neverContacted} lead{r.neverContacted === 1 ? "" : "s"}</Link> from this period {r.neverContacted === 1 ? "has" : "have"} no call, text or email from staff yet.</p>}
        </Card>
      </div>
      <Card className="mt-4" title="Month by month">
        <div data-by-month>
          <Table head={["Month", "Leads", "Booked a trial", "Joined", "First reply from staff"]}>
            {r.byMonth.map((m) => (
              <tr key={m.month}>
                <td className="td font-medium">{m.label}</td>
                <td className="td tabular-nums">{m.leads}</td>
                <td className="td tabular-nums">{m.trial} <span className="text-xs text-muted">{pct(m.trial, m.leads)}</span></td>
                <td className="td tabular-nums">{m.joined} <span className="text-xs text-muted">{pct(m.joined, m.leads)}</span></td>
                <td className="td tabular-nums">{m.leads ? minutesLabel(m.medianFirstContactMinutes) : "-"}</td>
              </tr>
            ))}
          </Table>
        </div>
        <p className="mt-2 text-xs text-muted">The last six months by when the lead came in, whatever period is picked above.</p>
      </Card>
      <p className="mt-3 text-xs text-muted">&quot;Booked a trial&quot; counts leads that reached trial booked, trial done or joined. &quot;First reply&quot; counts calls, texts and emails by staff, not automatic texts. Recent leads may still convert.</p>
    </>
  );
}

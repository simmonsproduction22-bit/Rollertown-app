import Link from "next/link";
import { notFound } from "next/navigation";
import { one, pageCtx, type SP } from "@/lib/ctx";
import { Badge, Card, Field, Flash, PageHeader } from "@/components/ui";
import { ago, dateFmt, localDate } from "@/lib/format";
import { leadAssignAction, leadContactAction, leadMergeAction, leadTrialAction, leadDetailsAction, leadFollowUpAction, leadStageAction, leadTextAction } from "@/app/actions/leads";
import type { LeadStage } from "@/lib/data/types";
import { formatPhone, leadDisplayName } from "@/lib/domain/contact-rules";
import { CALL_OUTCOME_LABEL, voicemailLength } from "@/lib/services/calls";
import { QuickReplies } from "@/components/quick-replies";
import { filledReplies } from "@/lib/domain/settings";
import { env } from "@/lib/env";
import { textBlockedReason } from "@/lib/services/comms";
import { assignableStaff, LOST_REASONS, possibleDuplicates, STAGE_LABEL, trialClassOptions } from "@/lib/services/leads";

export const metadata = { title: "Lead" };
const STAGES: LeadStage[] = ["new", "contacted", "trial_booked", "trial_done", "joined", "lost"];
const KIND_LABEL: Record<string, string> = { note: "Note", call: "Call", text: "Text", email: "Email", stage: "Stage", missed_call: "Missed call", reply: "They replied", opt_out: "Opted out", opt_in: "Opted back in", merged: "Got in touch again", follow_up: "Follow-up", assigned: "Assigned" };
const OUTCOME: Record<string, string> = { reached: "reached", no_answer: "no answer", voicemail: "left voicemail", sent: "sent", texted: "texted" };

export default async function LeadPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: SP }) {
  const { id } = await params;
  const sp = await searchParams;
  const { ctx } = await pageCtx("leads.manage");
  const tz = ctx.gym.timezone;
  const lead = await ctx.store.get("leads", id);
  if (!lead || lead.gym_id !== ctx.gym.id) notFound();
  // Duplicates merged into this lead keep their own history; show it here too.
  const merged = await ctx.store.list("leads", { where: { gym_id: ctx.gym.id, merged_into_id: lead.id } });
  const [acts, threads, calls, staff, trialClasses, dupes] = await Promise.all([
    Promise.all([lead.id, ...merged.map((m) => m.id)].map((id) => ctx.store.list("lead_activities", { where: { lead_id: id } }))).then((xs) => xs.flat()),
    ctx.store.list("message_threads", { where: { gym_id: ctx.gym.id, lead_id: lead.id } }),
    ctx.store.list("call_events", { where: { gym_id: ctx.gym.id, lead_id: lead.id }, order: { column: "created_at", ascending: false } }),
    assignableStaff(ctx),
    trialClassOptions(ctx),
    lead.merged_into_id ? Promise.resolve([]) : possibleDuplicates(ctx, lead),
  ]);
  const thread = threads.find((t) => !t.coach_id) ?? threads[0] ?? null;
  // Every gym conversation with them (a merged duplicate may bring its own).
  const msgs = (await Promise.all(threads.filter((t) => !t.coach_id).map((t) => ctx.store.list("messages", { where: { thread_id: t.id } })))).flat();
  const blocked = thread ? await textBlockedReason(ctx, thread) : !lead.phone ? "No phone number for this lead." : lead.sms_opt_out ? "This lead has opted out of texts (replied STOP)." : null;
  const here = `/app/leads/${lead.id}`;
  const open = ["new", "contacted", "trial_booked", "trial_done"].includes(lead.stage);
  const now = ctx.now();
  const due = lead.next_follow_up_at && lead.next_follow_up_at <= now.toISOString();
  const when = (iso: string) => dateFmt(iso, tz, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

  // One history: logged activity plus the texts in their conversation.
  const timeline = [
    ...acts.filter((a) => a.kind !== "text" && a.kind !== "reply").map((a) => ({ at: a.created_at, key: a.id, label: KIND_LABEL[a.kind] ?? a.kind, outcome: a.outcome ? OUTCOME[a.outcome] ?? a.outcome.replace(/_/g, " ") : null, body: a.body, by: a.created_by_label === "public" ? null : a.created_by_label })),
    ...msgs.map((m) => ({ at: m.created_at, key: m.id, label: m.direction === "inbound" ? "They texted" : m.automation_id ? "Automated text" : m.sent_by_user ? "Text" : "Automatic text-back", outcome: m.status === "not_sent" ? "NOT SENT (sending is off)" : m.status === "failed" ? `FAILED${m.error ? `: ${m.error}` : ""}` : m.status === "delivered" ? "delivered" : null, body: m.body, by: null as string | null })),
  ].sort((a, b) => b.at.localeCompare(a.at));

  return (
    <>
      <PageHeader
        title={leadDisplayName(lead)}
        subtitle={<><Link href="/app/messages?tab=followup" className="underline">To do</Link> · <Link href="/app/messages?tab=leads" className="underline">Pipeline</Link> · {lead.source.replace(/_/g, " ")} · added {ago(lead.created_at, now)}</>}
      />
      <Flash msg={one(sp.msg)} err={one(sp.err)} />
      <div className="mb-4 flex flex-wrap gap-2">
        <Badge tone={lead.stage === "lost" ? "neutral" : lead.stage === "joined" ? "ok" : "brand"}>{STAGE_LABEL[lead.stage]}</Badge>
        {open && <Badge tone={lead.assigned_label ? "neutral" : "warn"}>{lead.assigned_label ? `With ${lead.assigned_label}` : "Nobody assigned"}</Badge>}
        {lead.sms_opt_out && <Badge tone="bad">Opted out of texts (STOP)</Badge>}
        {lead.email_opt_out && <Badge tone="bad">Unsubscribed from emails</Badge>}
        {open && due && <Badge tone="warn">Follow-up due</Badge>}
        {calls.some((c) => c.followup_status === "open" || c.followup_status === "attempted") && <Link href="/app/messages?tab=calls"><Badge tone="bad">Missed call to return</Badge></Link>}
        {lead.phone && <a href={`tel:${lead.phone}`} className="text-sm underline">Call {formatPhone(lead.phone)}</a>}
        {lead.member_id && <Link href={`/app/members/${lead.member_id}`} className="text-sm underline">Member profile</Link>}
        {lead.merged_into_id && <Link href={`/app/leads/${lead.merged_into_id}`}><Badge tone="warn">Merged: open the lead it was merged into</Badge></Link>}
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Contact">
          <form action={leadDetailsAction} className="space-y-2">
            <input type="hidden" name="leadId" value={lead.id} /><input type="hidden" name="back" value={here} />
            <div className="grid grid-cols-2 gap-2"><Field label="First name" name="firstName" defaultValue={lead.first_name === "Unknown" ? "" : lead.first_name} placeholder="Unknown" /><Field label="Last name" name="lastName" defaultValue={lead.last_name ?? ""} /></div>
            <Field label="Phone" name="phone" type="tel" defaultValue={formatPhone(lead.phone)} />
            <Field label="Email" name="email" type="email" defaultValue={lead.email ?? ""} />
            <Field label="Interested in" name="interest" defaultValue={lead.interest ?? ""} />
            <label className="block"><span className="label">Notes</span><textarea name="notes" rows={3} defaultValue={lead.notes ?? ""} className="input py-2" /></label>
            <button className="rounded bg-brand px-3 py-2 text-xs font-semibold text-brand-fg">Save</button>
          </form>
        </Card>

        <div className="space-y-4">
          <Card title="Stage">
            <form action={leadStageAction} className="space-y-2 text-sm">
              <input type="hidden" name="leadId" value={lead.id} /><input type="hidden" name="back" value={here} />
              <select name="stage" defaultValue={lead.stage} className="input" aria-label="Stage">{STAGES.map((x) => <option key={x} value={x}>{STAGE_LABEL[x]}</option>)}</select>
              <label className="block"><span className="label">If lost, why?</span>
                <select name="lost_reason" defaultValue={lead.stage === "lost" && LOST_REASONS.includes(lead.lost_reason as (typeof LOST_REASONS)[number]) ? lead.lost_reason! : ""} className="input"><option value="">Pick a reason</option>{LOST_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}</select>
              </label>
              <input name="lost_other" placeholder="Other reason" className="input" aria-label="Other reason" />
              <button className="rounded bg-brand px-3 py-2 text-xs font-semibold text-brand-fg">Update stage</button>
              {lead.stage === "lost" && <p className="text-xs text-muted">Lost: {lead.lost_reason}</p>}
              <p className="text-xs text-muted">Joined creates a member profile. Joined or lost ends any automated sequence.</p>
            </form>
          </Card>
          <Card title="Assigned to">
            <form action={leadAssignAction} className="flex flex-wrap items-end gap-2 text-sm">
              <input type="hidden" name="leadId" value={lead.id} /><input type="hidden" name="back" value={here} />
              <select name="userId" defaultValue={lead.assigned_user_id ?? ""} className="input min-w-0 flex-1" aria-label="Assigned to">
                <option value="">Nobody</option>
                {staff.map((u) => <option key={u.userId} value={u.userId}>{u.name}{u.userId === ctx.actor.userId ? " (me)" : ""}</option>)}
                {lead.assigned_user_id && !staff.some((u) => u.userId === lead.assigned_user_id) && <option value={lead.assigned_user_id}>{lead.assigned_label ?? "Former staff"} (no longer on the desk)</option>}
              </select>
              <button className="rounded border border-line px-3 py-2 text-xs font-semibold">Assign</button>
            </form>
            <p className="mt-2 text-xs text-muted">The first person to log a call or send a text picks up an unassigned lead.</p>
          </Card>
          <Card title="Next follow-up">
            <form action={leadFollowUpAction} className="flex flex-wrap items-end gap-2 text-sm">
              <input type="hidden" name="leadId" value={lead.id} /><input type="hidden" name="back" value={here} />
              <label className="block"><span className="label">Date</span><input type="date" name="followUpOn" defaultValue={lead.next_follow_up_at ? localDate(new Date(lead.next_follow_up_at), tz) : ""} className="input" /></label>
              <button className="rounded border border-line px-3 py-2 text-xs font-semibold">Set</button>
            </form>
            <dl className="mt-3 grid grid-cols-2 gap-y-1 text-sm">
              <dt className="text-muted">Last contact</dt><dd>{lead.last_contact_at ? ago(lead.last_contact_at, now) : "never"}</dd>
              <dt className="text-muted">Attempts</dt><dd className="tabular-nums">{lead.contact_attempts}</dd>
            </dl>
          </Card>
        </div>

        {/* On a phone the things you do right after an alert come first. */}
        <div className="order-first space-y-4 lg:order-none">
          <Card title="Log a call or note">
            <form action={leadContactAction} className="space-y-2 text-sm">
              <input type="hidden" name="leadId" value={lead.id} /><input type="hidden" name="back" value={here} />
              <div className="grid grid-cols-2 gap-2">
                <select name="kind" className="input" aria-label="What"><option value="call">Phone call</option><option value="text">Text (outside the app)</option><option value="email">Email</option><option value="note">Note only</option></select>
                <select name="outcome" className="input" aria-label="Outcome"><option value="reached">Reached them</option><option value="no_answer">No answer</option><option value="voicemail">Left voicemail</option><option value="sent">Sent</option><option value="">-</option></select>
              </div>
              <textarea name="body" rows={2} placeholder="What was said" className="input py-2" />
              <label className="block"><span className="label">Follow up again on (optional)</span><input type="date" name="followUpOn" className="input" /></label>
              <button className="rounded bg-brand px-3 py-2 text-xs font-semibold text-brand-fg">Log it</button>
              <p className="text-xs text-muted">Logging contact with a new lead moves them to Contacted.</p>
            </form>
          </Card>
          {dupes.length > 0 && (
            <Card title="Might be the same person">
              <ul className="space-y-2 text-sm" data-duplicates>
                {dupes.map((d) => (
                  <li key={d.id} className="rounded-lg bg-raised p-2">
                    <Link href={`/app/leads/${d.id}`} className="font-medium underline">{leadDisplayName(d)}</Link>
                    <div className="text-xs text-muted">{[formatPhone(d.phone), d.email, STAGE_LABEL[d.stage], d.source.replace(/_/g, " ")].filter(Boolean).join(" · ")}</div>
                    <form action={leadMergeAction} className="mt-1">
                      <input type="hidden" name="leadId" value={lead.id} /><input type="hidden" name="dropId" value={d.id} /><input type="hidden" name="back" value={here} />
                      <button className="rounded border border-line px-2 py-1 text-xs font-semibold">Merge into this lead</button>
                    </form>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs text-muted">Merging keeps this lead, fills in contact details it&apos;s missing, moves calls and texts here, and closes the other one. Nothing is deleted.</p>
            </Card>
          )}
          {open && (
            <Card title={lead.stage === "trial_booked" ? "Change their trial class" : "Book a trial class"}>
              {lead.first_name === "Unknown" ? <p className="text-sm text-muted">Add their first name (Contact) before booking.</p> : trialClasses.length === 0 ? <p className="text-sm text-muted">No classes that allow trials in the next two weeks.</p> : (
                <form action={leadTrialAction} className="space-y-2 text-sm">
                  <input type="hidden" name="leadId" value={lead.id} /><input type="hidden" name="back" value={here} />
                  <select name="sessionId" required className="input" aria-label="Class" defaultValue=""><option value="" disabled>Pick a class</option>{trialClasses.map((c) => <option key={c.id} value={c.id}>{c.label}{c.full ? " (full: waitlist)" : ""}</option>)}</select>
                  <button className="rounded bg-brand px-3 py-2 text-xs font-semibold text-brand-fg">Book trial</button>
                  <p className="text-xs text-muted">Adds them to the class as a free trial and moves them to Trial booked. They sign the waiver when they arrive.</p>
                </form>
              )}
            </Card>
          )}
          <Card title="Text them" action={thread ? <Link className="text-sm underline" href={`/app/messages?thread=${thread.id}`}>Open in inbox</Link> : undefined}>
            {blocked ? <p className="text-sm text-muted">{blocked}</p> : (
              <form action={leadTextAction} className="space-y-2">
                <input type="hidden" name="leadId" value={lead.id} /><input type="hidden" name="back" value={here} />
                <QuickReplies target="lead-text" replies={filledReplies(ctx.gym.settings, { firstName: lead.first_name, gymName: ctx.gym.name, link: `${env.appUrl}/g/${ctx.gym.slug}` })} />
                <textarea id="lead-text" name="body" rows={3} required maxLength={1600} className="input py-2" aria-label="Message" placeholder={`Hi ${lead.first_name === "Unknown" ? "there" : lead.first_name}, this is ${ctx.gym.name}…`} />
                <button className="rounded bg-brand px-3 py-2 text-xs font-semibold text-brand-fg">Send text</button>
              </form>
            )}
          </Card>
        </div>
      </div>

      <div className="mt-4">
        <Card title="History">
          {timeline.length === 0 ? <p className="text-sm text-muted">Nothing yet.</p> : (
            <ol className="space-y-3">
              {timeline.map((t) => (
                <li key={t.key} className="border-l-2 border-line pl-3 text-sm">
                  <div className="text-xs text-muted">{when(t.at)} · <b className="text-fg">{t.label}</b>{t.outcome ? ` · ${t.outcome}` : ""}{t.by ? ` · ${t.by}` : ""}</div>
                  {t.body && <p className="whitespace-pre-line">{t.body}</p>}
                </li>
              ))}
            </ol>
          )}
          {calls.filter((c) => c.voicemail_url).map((c) => (
            <div key={c.id} className="mt-4 text-sm" data-voicemail>
              <b>Voicemail</b> · {when(c.created_at)} · {voicemailLength(c.voicemail_seconds)}
              {env.twilioSid && env.twilioToken ? <audio controls preload="none" src={`/api/voicemail/${c.id}`} className="mt-1 block h-8 w-64 max-w-full" /> : <span className="block text-xs text-muted">Playing it needs the server&apos;s Twilio credentials.</span>}
            </div>
          ))}
          {calls.length > 0 && <p className="mt-4 text-xs text-muted">Calls: {calls.map((c) => `${when(c.created_at)} ${c.outcome}${c.last_outcome ? ` (${CALL_OUTCOME_LABEL[c.last_outcome].toLowerCase()})` : ""}`).join(" · ")}</p>}
        </Card>
      </div>
    </>
  );
}

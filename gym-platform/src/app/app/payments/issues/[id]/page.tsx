import Link from "next/link";
import { randomUUID } from "node:crypto";
import { notFound } from "next/navigation";
import { one, pageCtx, type SP } from "@/lib/ctx";
import { Badge, Card, Flash, PageHeader, Table } from "@/components/ui";
import { dateFmt, fullName, money } from "@/lib/format";
import { can } from "@/lib/auth/roles";
import { cooldownBlocks, FOLLOWUP_LABEL, KIND_LABEL, renderTemplate, TEMPLATE_VARS } from "@/lib/domain/billing-issues";
import { env } from "@/lib/env";
import { lastSentAt, reachability, SMS_MAX, templateVars } from "@/lib/services/outreach";
import { logContactAction, sendOutreachAction, setFollowupAction } from "@/app/actions/billing";

export const metadata = { title: "Billing issue" };

export default async function IssuePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: SP }) {
  const { id } = await params;
  const sp = await searchParams;
  const { s, ctx } = await pageCtx("billing.view");
  const tz = ctx.gym.timezone;
  const issue = await ctx.store.get("billing_issues", id);
  if (!issue || issue.gym_id !== ctx.gym.id) notFound();
  const member = await ctx.store.get("members", issue.member_id);
  if (!member) notFound();
  const [attempts, templates, reach, vars] = await Promise.all([
    ctx.store.list("outreach_attempts", { where: { gym_id: ctx.gym.id, issue_id: issue.id }, order: { column: "created_at", ascending: false } }),
    ctx.store.list("message_templates", { where: { gym_id: ctx.gym.id, purpose: "billing", is_active: true } }),
    reachability(ctx, member),
    templateVars(ctx, issue, member),
  ]);
  const here = `/app/payments/issues/${issue.id}`;
  const canSend = can(s.role, "billing.outreach");
  const isManager = can(s.role, "policy.override");
  const channels = [
    { channel: "sms" as const, label: "Text message", to: reach.phone, r: reach.sms, last: await lastSentAt(ctx, issue.id, "sms") },
    { channel: "email" as const, label: "Email", to: reach.email, r: reach.email_, last: await lastSentAt(ctx, issue.id, "email") },
  ];

  return (
    <>
      <PageHeader
        title={fullName(member)}
        subtitle={<><Link href="/app/payments?tab=failed" className="underline">Failed payments</Link> · <Link href={`/app/members/${member.id}`} className="underline">Member profile</Link></>}
      />
      <Flash msg={one(sp.msg)} err={one(sp.err)} />
      {!env.outreachSendEnabled && (
        <div className="mb-4 rounded-lg border border-warn/40 bg-warn/10 p-3 text-sm">Sending is turned off on this server. Messages are recorded as <b>not sent</b> and nobody is contacted. An admin turns it on with <code>OUTREACH_SEND_ENABLED=true</code>.</div>
      )}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Billing">
          <dl className="grid grid-cols-2 gap-y-2 text-sm">
            <dt className="text-muted">Type</dt><dd><Badge tone={issue.kind === "failed_payment" ? "bad" : "warn"}>{KIND_LABEL[issue.kind]}</Badge></dd>
            <dt className="text-muted">Owed</dt><dd className="tabular-nums font-semibold">{money(issue.amount_cents)}</dd>
            <dt className="text-muted">Membership</dt><dd>{issue.membership_name ?? "Unknown"}</dd>
            <dt className="text-muted">{issue.kind === "failed_payment" ? "Failed on" : "Seen since"}</dt><dd>{issue.occurred_on ? dateFmt(`${issue.occurred_on}T12:00:00Z`, tz, { month: "short", day: "numeric", year: "numeric" }) : dateFmt(issue.first_seen_at, tz)}</dd>
            <dt className="text-muted">Billing status</dt><dd>{issue.billing_status ?? "-"}</dd>
            {issue.detail && <><dt className="text-muted">Detail</dt><dd className="text-xs">{issue.detail}</dd></>}
            <dt className="text-muted">Source</dt><dd>{issue.source === "mindbody" ? "Mindbody" : issue.source === "zenplanner" ? "Zen Planner (imported file)" : "This app"} · checked {dateFmt(issue.last_seen_at, tz, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</dd>
            <dt className="text-muted">Status</dt><dd>{issue.status === "open" ? <Badge tone="warn">Open</Badge> : <Badge tone="ok">Resolved{issue.resolved_reason ? ` (${issue.resolved_reason.replace(/_/g, " ")})` : ""}</Badge>}</dd>
          </dl>
        </Card>
        <Card title="Contact info">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-sm">
            <dt className="text-muted">Phone</dt><dd>{reach.phone ?? "none"} {reach.sms.ok ? <Badge tone="ok">can text</Badge> : <Badge tone="bad">{reach.sms.why}</Badge>}</dd>
            <dt className="text-muted">Email</dt><dd className="break-all">{reach.email ?? "none"} {reach.email_.ok ? <Badge tone="ok">can email</Badge> : <Badge tone="bad">{reach.email_.why}</Badge>}</dd>
          </dl>
          {reach.viaGuardian && <p className="mt-2 text-xs text-muted">This member is a minor; messages go to their primary guardian.</p>}
          <p className="mt-2 text-xs text-muted">Opt-outs are honoured. A member who replies STOP, or opts out in Mindbody, can't be texted from here.</p>
        </Card>
        <Card title="Follow-up">
          <form action={setFollowupAction} className="space-y-2 text-sm">
            <input type="hidden" name="issueId" value={issue.id} /><input type="hidden" name="back" value={here} />
            <select name="followup" defaultValue={issue.followup_status} className="input" aria-label="Follow-up status" disabled={!canSend}>
              {Object.entries(FOLLOWUP_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <textarea name="notes" defaultValue={issue.staff_notes ?? ""} rows={3} placeholder="Staff notes (not sent to the member)" className="input py-2" disabled={!canSend} />
            {canSend && <button className="rounded bg-brand px-3 py-2 text-xs font-semibold text-brand-fg">Save follow-up</button>}
          </form>
          <p className="mt-2 text-xs text-muted">Last contact: {issue.last_contact_at ? dateFmt(issue.last_contact_at, tz, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "never"}</p>
        </Card>
      </div>

      {canSend && issue.status === "open" && (
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          {channels.map((c) => {
            const tpls = templates.filter((t) => t.channel === c.channel);
            const chosen = tpls.find((t) => t.id === one(sp[`tpl_${c.channel}`])) ?? tpls[0];
            const cd = cooldownBlocks(c.last, ctx.now());
            return (
              <Card key={c.channel} title={`Send ${c.label.toLowerCase()}`}>
                {!c.r.ok ? <p className="text-sm text-bad">Can&apos;t {c.channel === "sms" ? "text" : "email"}: {c.r.why}.</p> : !chosen ? (
                  <p className="text-sm text-muted">No active {c.label.toLowerCase()} templates. A manager can add them in <Link className="underline" href="/app/settings?tab=templates">Settings → Templates</Link>.</p>
                ) : (
                  <>
                    <form className="mb-2 flex gap-2 text-sm" action={here}>
                      {c.channel === "email" && one(sp.tpl_sms) && <input type="hidden" name="tpl_sms" value={one(sp.tpl_sms)} />}
                      {c.channel === "sms" && one(sp.tpl_email) && <input type="hidden" name="tpl_email" value={one(sp.tpl_email)} />}
                      <select name={`tpl_${c.channel}`} defaultValue={chosen.id} className="input" aria-label="Template">{tpls.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
                      <button className="rounded border border-line px-3 text-xs font-semibold">Use</button>
                    </form>
                    <form action={sendOutreachAction} className="space-y-2 text-sm">
                      <input type="hidden" name="issueId" value={issue.id} /><input type="hidden" name="back" value={here} />
                      <input type="hidden" name="channel" value={c.channel} /><input type="hidden" name="templateId" value={chosen.id} />
                      <input type="hidden" name="idem" value={randomUUID()} />
                      <p className="text-xs text-muted">To: {c.to}</p>
                      {c.channel === "email" && <input name="subject" defaultValue={renderTemplate(chosen.subject ?? `${ctx.gym.name}: your account`, vars)} className="input" aria-label="Subject" />}
                      <textarea name="body" rows={c.channel === "sms" ? 4 : 8} maxLength={c.channel === "sms" ? SMS_MAX : 2000} defaultValue={renderTemplate(chosen.body, vars)} className="input py-2" aria-label="Message" />
                      {!vars.update_link && /\{\s*update_link\s*\}/.test(chosen.body) && <p className="text-xs text-bad">No card-update link is set for members billed outside this app (Settings → Integrations).</p>}
                      {cd.blocked && <p className="text-xs text-warn">Already sent on this channel {dateFmt(c.last!, tz, { hour: "numeric", minute: "2-digit" })}. Next send allowed {dateFmt(cd.until!, tz, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}.</p>}
                      {cd.blocked && isManager && <label className="flex items-center gap-2 text-xs"><input type="checkbox" name="override" /> Send anyway (manager override, logged)</label>}
                      <button className="rounded bg-brand px-3 py-2 text-xs font-semibold text-brand-fg" disabled={cd.blocked && !isManager}>Send {c.label.toLowerCase()}</button>
                    </form>
                  </>
                )}
              </Card>
            );
          })}
          <Card title="Log a call or visit">
            <form action={logContactAction} className="space-y-2 text-sm">
              <input type="hidden" name="issueId" value={issue.id} /><input type="hidden" name="back" value={here} />
              <select name="channel" className="input" aria-label="How"><option value="call">Phone call</option><option value="in_person">In person</option></select>
              <textarea name="note" rows={2} required placeholder="What was said" className="input py-2" />
              <button className="rounded border border-line px-3 py-2 text-xs font-semibold">Log contact</button>
            </form>
          </Card>
          <Card title="Placeholders">
            <p className="text-xs text-muted">Templates can use {TEMPLATE_VARS.map((v) => `{${v}}`).join(", ")}. The message above is already filled in; edit it before sending if you like.</p>
          </Card>
        </div>
      )}

      <div className="mt-4">
        <Card title="Contact history">
          <Table head={["When", "How", "To", "Message", "Result", "By"]} empty={attempts.length ? undefined : "No contact yet."}>
            {attempts.map((a) => (
              <tr key={a.id}>
                <td className="td whitespace-nowrap text-sm">{dateFmt(a.created_at, tz, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</td>
                <td className="td text-sm">{a.channel === "sms" ? "Text" : a.channel === "email" ? "Email" : a.channel === "call" ? "Call" : "In person"}</td>
                <td className="td text-xs">{a.to_address ?? "-"}</td>
                <td className="td max-w-md text-xs">{a.subject && <b>{a.subject}<br /></b>}{a.body}</td>
                <td className="td"><Badge tone={a.status === "sent" || a.status === "logged" ? "ok" : a.status === "failed" ? "bad" : "warn"}>{a.status.replace("_", " ")}</Badge>{a.error && <div className="text-xs text-muted">{a.error}</div>}</td>
                <td className="td text-xs">{a.sent_by_label ?? "-"}</td>
              </tr>
            ))}
          </Table>
        </Card>
      </div>
    </>
  );
}

import Link from "next/link";
import { randomUUID } from "node:crypto";
import { one, pageCtx, type SP } from "@/lib/ctx";
import { Flash } from "@/components/ui";
import { dateFmt, money, timeFmt } from "@/lib/format";
import { formatPhone } from "@/lib/domain/contact-rules";
import { buildToday, REASON_TEXT, type Today } from "@/lib/services/today";
import { VIA_LABEL } from "@/lib/services/recovery";
import { callbackAction, leadContactAction, leadTextAction, leadTrialAction } from "@/app/actions/leads";
import { recordPaymentAction, sendOutreachAction } from "@/app/actions/billing";
import { textMissedCallerAction } from "@/app/actions/today";
import { ActionRow } from "@/components/today-actions";
import { isDemoMode } from "@/lib/env";

export const metadata = { title: "Today" };

const BACK = "/app/today";

/** "#e11d48" → "225 29 72", plus a readable text color for it. */
function brandVars(hex: string): Record<string, string> {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return {};
  const n = parseInt(m[1], 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return { "--brand": `${r} ${g} ${b}`, "--brand-fg": lum > 0.6 ? "17 17 17" : "255 255 255" };
}
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "G";
const minsAgo = (iso: string, now: Date) => {
  const m = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60_000));
  return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} hr ago` : Math.round(m / 1440) === 1 ? "1 day ago" : `${Math.round(m / 1440)} days ago`;
};

// ------------------------------------------------------------------ small pieces
function Pill({ children, tone = "neutral" }: { children: React.ReactNode; tone?: "neutral" | "warn" | "bad" | "ok" }) {
  const c = { neutral: "bg-raised text-fg", warn: "bg-warn/15 text-warn", bad: "bg-bad/15 text-bad", ok: "bg-ok/15 text-ok" }[tone];
  return <span className={`whitespace-nowrap rounded-md px-2 py-1 font-mono text-[11px] font-semibold uppercase tracking-wide ${c}`}>{children}</span>;
}
const Submit = ({ children, name, value, ghost }: { children: React.ReactNode; name?: string; value?: string; ghost?: boolean }) => (
  <button name={name} value={value} className={`min-h-11 rounded-lg px-4 text-sm font-semibold ${ghost ? "border border-line" : "bg-brand text-brand-fg"}`}>{children}</button>
);
function Item({ who, ctx, pill, href, children, data }: { who: string; ctx: React.ReactNode; pill: React.ReactNode; href?: string; children: React.ReactNode; data: string }) {
  return (
    <li className="grid gap-2 rounded-2xl border border-line bg-surface p-3" data-item={data}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="font-bold">{href ? <Link href={href} className="hover:underline">{who}</Link> : who}</div>
          <div className="text-[13px] text-muted">{ctx}</div>
        </div>
        {pill}
      </div>
      {children}
    </li>
  );
}
function Section({ title, count, empty, children, id }: { title: string; count: number; empty: string; children: React.ReactNode; id: string }) {
  return (
    <section className="grid gap-2" aria-labelledby={`h-${id}`} data-section={id}>
      <h2 id={`h-${id}`} className="flex items-baseline justify-between px-1 font-mono text-[11px] font-semibold uppercase tracking-widest text-muted"><span>{title}</span><span>{count}</span></h2>
      {count ? <ul className="grid gap-2">{children}</ul> : <p className="rounded-2xl border border-dashed border-line px-3 py-4 text-center text-sm text-muted">{empty}</p>}
    </section>
  );
}

// ------------------------------------------------------------------ the page
export default async function TodayPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const { s, ctx } = await pageCtx("dashboard.view");
  const t: Today = await buildToday(ctx, s.role);
  const gym = ctx.gym;
  const tz = gym.timezone;
  const now = ctx.now();
  const total = t.calls.length + t.debts.length + t.leads.length;
  const firstName = s.name.split(" ")[0];
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hourCycle: "h23" }).format(now));
  const greet = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const nc = t.stats.nextClass;

  return (
    <div className="mx-auto grid max-w-xl gap-4" style={brandVars(gym.brand_color) as React.CSSProperties} data-today>
      <header className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          {gym.logo_path
            // eslint-disable-next-line @next/next/no-img-element
            ? <img src={gym.logo_path} alt={`${gym.name} logo`} className="h-10 w-10 shrink-0 rounded-xl border border-line bg-surface object-contain" data-gym-logo />
            : <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-brand text-sm font-black text-brand-fg" aria-hidden data-gym-initials>{initials(gym.name)}</span>}
          <div className="min-w-0">
            <div className="truncate font-black tracking-tight" data-gym-name>{gym.name}</div>
            <div className="text-xs text-muted">{greet}, {firstName} · {dateFmt(now, tz, { weekday: "short", month: "short", day: "numeric" })}</div>
          </div>
        </div>
        <Link href="/app" className="shrink-0 text-xs text-muted underline">Dashboard</Link>
      </header>

      {isDemoMode() && <p className="rounded-xl border border-warn/40 bg-warn/10 px-3 py-2 text-xs" data-demo-note>Sample data. Every button works, but no text or email leaves this server: nothing is connected to a phone or email service.</p>}
      <Flash msg={one(sp.msg)} err={one(sp.err)} />

      <div className="rounded-3xl bg-brand p-4 text-brand-fg" data-hero>
        {total ? (
          <>
            <div className="text-4xl font-black tracking-tight tabular-nums"><span data-total>{total}</span> <span className="text-base font-bold tracking-normal">{total === 1 ? "thing needs you" : "things need you"}</span></div>
            <p className="mt-1 text-sm opacity-90">Work down the list. Each card has what you need to clear it.</p>
          </>
        ) : (
          <>
            <div className="text-3xl font-black tracking-tight" data-total>All clear</div>
            <p className="mt-1 text-sm opacity-90">No calls to return, nobody owes money, and no lead is waiting on you.</p>
          </>
        )}
        <div className="mt-3 flex flex-wrap gap-1.5 text-xs font-semibold">
          {t.can.calls && <a href="#calls" className="rounded-full bg-brand-fg/15 px-3 py-1.5">{t.calls.length} {t.calls.length === 1 ? "call" : "calls"}</a>}
          {t.can.money && <a href="#money" className="rounded-full bg-brand-fg/15 px-3 py-1.5">{t.debts.length} owe {money(t.stats.owedCents)}</a>}
          {t.can.leads && <a href="#leads" className="rounded-full bg-brand-fg/15 px-3 py-1.5">{t.leads.length} {t.leads.length === 1 ? "lead" : "leads"}</a>}
        </div>
      </div>

      <div className="grid grid-cols-3 gap-2" data-stats>
        {t.can.money && <div className="min-w-0 rounded-2xl border border-line bg-surface p-3"><div className="text-lg font-black tabular-nums" data-recovered>{money(t.stats.recoveredCents)}</div><div className="text-[11px] leading-tight text-muted">recovered, last 30 days</div></div>}
        <div className="min-w-0 rounded-2xl border border-line bg-surface p-3"><div className="text-lg font-black tabular-nums">{t.stats.activeMembers}</div><div className="text-[11px] leading-tight text-muted">active members{t.stats.newThisMonth ? ` · +${t.stats.newThisMonth} this month` : ""}</div></div>
        <div className="min-w-0 rounded-2xl border border-line bg-surface p-3"><div className="text-lg font-black tabular-nums">{nc ? `${nc.booked}/${nc.capacity}` : "-"}</div><div className="truncate text-[11px] leading-tight text-muted">{nc ? `${nc.name} ${nc.now ? "now" : timeFmt(nc.startsAt, tz)}` : "no more classes today"}</div></div>
      </div>

      {t.can.calls && (
        <div id="calls" className="scroll-mt-4">
          <Section id="calls" title="Missed calls" count={t.calls.length} empty="Every missed call has been returned.">
            {t.calls.map(({ call, who, lead, member, isMember }) => (
              <Item key={call.id} data={`call:${call.id}`} who={who} href={lead ? `/app/leads/${lead.id}` : member ? `/app/members/${member.id}` : undefined}
                ctx={<>Missed {minsAgo(call.created_at, now)}{call.voicemail_seconds ? ` · ${call.voicemail_seconds}s voicemail` : ""}{call.text_back_status === "sent" ? " · got the auto-text" : ""}{call.callback_attempts ? ` · ${call.callback_attempts} ${call.callback_attempts === 1 ? "try" : "tries"}` : ""}</>}
                pill={isMember ? <Pill>Member</Pill> : lead && lead.first_name !== "Unknown" ? <Pill>Lead</Pill> : <Pill tone="warn">New number</Pill>}>
                <ActionRow actions={[
                { k: "callback", label: "Call back", primary: true, panel: (<>
                  {call.from_phone && <p className="mb-2">Call <a href={`tel:${call.from_phone}`} className="font-semibold underline">{formatPhone(call.from_phone)}</a>, then log how it went:</p>}
                  <form action={callbackAction} className="flex flex-wrap gap-2">
                    <input type="hidden" name="callId" value={call.id} /><input type="hidden" name="back" value={BACK} />
                    <Submit name="outcome" value="reached">Reached them</Submit>
                    <Submit name="outcome" value="no_answer" ghost>No answer</Submit>
                    <Submit name="outcome" value="voicemail" ghost>Left voicemail</Submit>
                    <Submit name="outcome" value="not_needed" ghost>Not needed</Submit>
                    <Submit name="outcome" value="spam" ghost>Spam</Submit>
                  </form>
                </>) },
                ...((lead || member) ? [
                  { k: "text", label: "Text", panel: (<>
                    <form action={textMissedCallerAction} className="grid gap-2">
                      <input type="hidden" name="callId" value={call.id} />
                      <textarea name="body" rows={3} maxLength={640} required className="input py-2" aria-label="Message" defaultValue={`Hi${(lead?.first_name ?? member?.first_name) && (lead?.first_name ?? member?.first_name) !== "Unknown" ? ` ${lead?.first_name ?? member?.first_name}` : ""}, sorry we missed your call at ${gym.name}. How can we help?`} />
                      <div><Submit>Send text</Submit></div>
                    </form>
                  </>) },
                ] : []),
                ]} />
              </Item>
            ))}
          </Section>
        </div>
      )}

      {t.can.money && (
        <div id="money" className="scroll-mt-4">
          <Section id="money" title="Owes money" count={t.debts.length} empty="Nobody owes the gym money right now.">
            {t.debts.map(({ issue, member, text, cantText, payBlocked }) => {
              const promiseDue = !!issue.promised_on && issue.promised_on <= now.toISOString().slice(0, 10);
              return (
                <Item key={issue.id} data={`debt:${issue.id}`} who={`${member.first_name} ${member.last_name ?? ""}`.trim()} href={`/app/payments/issues/${issue.id}`}
                  ctx={<>{issue.membership_name ?? (issue.kind === "failed_payment" ? "Failed payment" : "Overdue balance")}{issue.occurred_on ? ` · since ${dateFmt(`${issue.occurred_on}T12:00:00Z`, tz)}` : ""}{promiseDue ? " · promised to pay by now" : ""}</>}
                  pill={<Pill tone="bad">{money(issue.amount_cents)}</Pill>}>
                  <ActionRow actions={[
                  { k: "paid", label: "They paid", primary: true, panel: (<>
                    {payBlocked ? <p className="text-muted">{payBlocked}</p> : (
                      <form action={recordPaymentAction} className="grid gap-2 sm:grid-cols-2">
                        <input type="hidden" name="issueId" value={issue.id} /><input type="hidden" name="back" value={BACK} />
                        <label className="block"><span className="text-xs text-muted">Amount ($)</span><input name="amount" inputMode="decimal" required defaultValue={(issue.amount_cents / 100).toFixed(2)} className="input" /></label>
                        <label className="block"><span className="text-xs text-muted">How</span><select name="via" className="input" defaultValue="card_at_desk">{Object.entries(VIA_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
                        <div className="sm:col-span-2"><Submit>Record payment</Submit></div>
                      </form>
                    )}
                  </>) },
                  { k: "text", label: "Text", panel: (<>
                    {text ? (
                      <form action={sendOutreachAction} className="grid gap-2">
                        <input type="hidden" name="issueId" value={issue.id} /><input type="hidden" name="back" value={BACK} />
                        <input type="hidden" name="templateId" value={text.templateId} /><input type="hidden" name="channel" value="sms" /><input type="hidden" name="idem" value={randomUUID()} />
                        <textarea name="body" rows={4} maxLength={640} className="input py-2" aria-label="Message" defaultValue={text.body} />
                        <div><Submit>Send text</Submit></div>
                      </form>
                    ) : <p className="text-muted">Can&apos;t text: {cantText}</p>}
                  </>) },
                  ]} />
                </Item>
              );
            })}
          </Section>
        </div>
      )}

      {t.can.leads && (
        <div id="leads" className="scroll-mt-4">
          <Section id="leads" title="Leads waiting" count={t.leads.length} empty="No lead is waiting on you.">
            {t.leads.map(({ lead, reason, since, who, canText }) => (
              <Item key={lead.id} data={`lead:${lead.id}`} who={who} href={`/app/leads/${lead.id}`}
                ctx={<>{REASON_TEXT[reason]}{lead.interest ? ` · ${lead.interest}` : ""}</>}
                pill={<Pill tone={reason === "replied" || reason === "missed_trial" ? "warn" : "neutral"}>{minsAgo(since, now)}</Pill>}>
                <ActionRow actions={[
                { k: "text", label: "Text", primary: true, panel: (<>
                  {canText ? (
                    <form action={leadTextAction} className="grid gap-2">
                      <input type="hidden" name="leadId" value={lead.id} /><input type="hidden" name="back" value={BACK} />
                      <textarea name="body" rows={3} maxLength={640} required className="input py-2" aria-label="Message" defaultValue={`Hi ${lead.first_name !== "Unknown" ? lead.first_name : "there"}, it's ${gym.name}. Want to come try a free class this week?`} />
                      <div><Submit>Send text</Submit></div>
                    </form>
                  ) : <p className="text-muted">{lead.sms_opt_out ? "They replied STOP, so they can't be texted." : "No mobile number on file."}</p>}
                </>) },
                { k: "trial", label: "Book trial", panel: (<>
                  {lead.first_name === "Unknown" ? <p className="text-muted">Add their name on the lead page first.</p> : t.trialClasses.length === 0 ? <p className="text-muted">No classes that allow trials in the next two weeks.</p> : (
                    <form action={leadTrialAction} className="grid gap-2">
                      <input type="hidden" name="leadId" value={lead.id} /><input type="hidden" name="back" value={BACK} />
                      <select name="sessionId" required className="input" aria-label="Class" defaultValue=""><option value="" disabled>Pick a class</option>{t.trialClasses.map((c) => <option key={c.id} value={c.id}>{c.label}{c.full ? " (full: waitlist)" : ""}</option>)}</select>
                      <div><Submit>Book trial</Submit></div>
                    </form>
                  )}
                </>) },
                { k: "called", label: "Log call", panel: (<>
                  <form action={leadContactAction} className="flex flex-wrap gap-2">
                    <input type="hidden" name="leadId" value={lead.id} /><input type="hidden" name="kind" value="call" /><input type="hidden" name="back" value={BACK} />
                    <Submit name="outcome" value="reached">Reached them</Submit>
                    <Submit name="outcome" value="no_answer" ghost>No answer</Submit>
                    <Submit name="outcome" value="voicemail" ghost>Left voicemail</Submit>
                  </form>
                </>) },
                ]} />
              </Item>
            ))}
          </Section>
        </div>
      )}

      {!t.can.calls && !t.can.money && <p className="text-sm text-muted">Your role doesn&apos;t work the call, payment or lead lists. Your classes are on <Link href="/app/schedule" className="underline">Schedule</Link>.</p>}
    </div>
  );
}

import Link from "next/link";
import { one, pageCtx, type SP } from "@/lib/ctx";
import { Badge, Card, Flash, PageHeader, Stat, Table, Tabs } from "@/components/ui";
import { dateFmt, fullName, money } from "@/lib/format";
import { retryPaymentAction } from "@/app/actions/staff";
import { formatBps } from "@/lib/domain/money";
import { FOLLOWUP_LABEL, KIND_LABEL } from "@/lib/domain/billing-issues";
import { listIssues } from "@/lib/services/outreach";
import { can } from "@/lib/auth/roles";
import { addIssueAction } from "@/app/actions/billing";
import { recoverySummary } from "@/lib/services/recovery";
import { gymLocalDate } from "@/lib/services/payouts";

export const metadata = { title: "Payments" };

export default async function PaymentsPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const tab = one(sp.tab) ?? "transactions";
  const { s, ctx } = await pageCtx("payments.view");
  const tz = ctx.gym.timezone;
  const [txns, splits, refunds, payouts, members, coaches, dunning, audit] = await Promise.all([
    ctx.store.list("transactions", { where: { gym_id: ctx.gym.id }, order: { column: "created_at", ascending: false } }),
    ctx.store.list("splits", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("refunds", { where: { gym_id: ctx.gym.id }, order: { column: "created_at", ascending: false } }),
    ctx.store.list("payouts", { where: { gym_id: ctx.gym.id }, order: { column: "arrival_date", ascending: false } }),
    ctx.store.list("members", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("coaches", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("dunning_attempts", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("audit_log", { where: { gym_id: ctx.gym.id }, order: { column: "created_at", ascending: false }, limit: 40 }),
  ]);
  const member = (id: string | null) => members.find((m) => m.id === id);
  const last30 = txns.filter((t) => t.status !== "failed" && Date.now() - new Date(t.created_at).getTime() < 30 * 86_400_000);
  const failed = txns.filter((t) => t.status === "failed");
  const f = { kind: one(sp.kind), followup: one(sp.followup), status: one(sp.status), source: one(sp.source), q: one(sp.q) };
  const issues = tab === "failed" && can(s.role, "billing.view") ? await listIssues(ctx, f) : [];
  const rec = tab === "failed" && can(s.role, "billing.view") ? await recoverySummary(ctx, 30) : null;
  const canOutreach = can(s.role, "billing.outreach");
  const today = gymLocalDate(ctx);
  const memberOptions = [...members].sort((a, b) => `${a.last_name} ${a.first_name}`.localeCompare(`${b.last_name} ${b.first_name}`));
  const openIssues = await ctx.store.list("billing_issues", { where: { gym_id: ctx.gym.id, status: "open" } });
  const nFailed = openIssues.filter((i) => i.kind === "failed_payment").length;
  const nOverdue = openIssues.filter((i) => i.kind === "overdue_balance").length;
  const failedTxn = new Set(failed.map((t) => t.id));
  const tabs = ["transactions", "failed", "refunds", "payouts", "audit"].map((k) => ({ key: k, label: k === "failed" ? `Failed (${openIssues.length})` : k[0].toUpperCase() + k.slice(1), href: `/app/payments?tab=${k}` }));
  const here = `/app/payments?tab=${tab}`;

  return (
    <>
      <PageHeader title="Payments & payouts" subtitle={`Platform fee: ${formatBps(ctx.gym.platform_fee_bps)} per card transaction, shown on every receipt. No other fees.`} />
      <Flash msg={one(sp.msg)} err={one(sp.err)} />
      <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Collected (30d)" value={money(last30.reduce((a, t) => a + t.total_cents, 0))} />
        <Stat label="Refunded (30d)" value={money(last30.reduce((a, t) => a + t.refunded_cents, 0))} />
        <Stat label="Platform fees (30d)" value={money(last30.reduce((a, t) => a + t.platform_fee_cents, 0))} hint="the only fee we charge" />
        <Stat label="Failed, retrying" value={failed.length} tone={failed.length ? "bad" : "ok"} />
      </div>
      <Tabs tabs={tabs} active={tab} />
      <Card>
        {tab === "transactions" && (
          <Table head={["Date", "Member", "Description", "Total", "Gym / Coach / Fee", "Status"]}>
            {txns.slice(0, 60).map((t) => {
              const sp2 = splits.filter((x) => x.transaction_id === t.id);
              const part = (p: string) => sp2.filter((x) => x.party === p).reduce((a, x) => a + x.amount_cents - x.reversed_cents, 0);
              return (
                <tr key={t.id}>
                  <td className="td whitespace-nowrap text-muted">{dateFmt(t.created_at, tz)}</td>
                  <td className="td">{t.member_id ? <Link href={`/app/members/${t.member_id}`} className="hover:underline">{fullName(member(t.member_id))}</Link> : t.payer_email ?? "Walk-in"}</td>
                  <td className="td">{t.description}{t.coach_id && <div className="text-xs text-muted">Coach: {coaches.find((c) => c.id === t.coach_id)?.display_name}</div>}</td>
                  <td className="td tabular-nums">{money(t.total_cents)}{t.refunded_cents ? <div className="text-xs text-bad">−{money(t.refunded_cents)}</div> : null}</td>
                  <td className="td text-xs tabular-nums text-muted">{money(part("gym"))} / {money(part("coach"))} / {money(part("platform"))}</td>
                  <td className="td"><Badge tone={t.status === "succeeded" ? "ok" : t.status === "failed" ? "bad" : "warn"}>{t.status.replace("_", " ")}</Badge></td>
                </tr>
              );
            })}
          </Table>
        )}
        {tab === "failed" && (
          <>
            {rec && (
              <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4" data-recovery-summary>
                <Stat label="Owed now" value={money(rec.openCents)} hint={`${rec.openCount} open`} tone={rec.openCount ? "bad" : "ok"} />
                <Stat label={`Recovered (${rec.days}d)`} value={money(rec.recoveredCents)} hint={rec.byVia.length ? rec.byVia.map((v) => `${v.label} ${money(v.cents)}`).join(" · ") : "payments staff recorded"} tone="ok" />
                <Stat label={`Cleared at source (${rec.days}d)`} value={money(rec.clearedAtSourceCents)} hint={`${rec.clearedAtSourceCount} no longer owed in Mindbody / Zen Planner (likely paid there)`} />
                <Stat label="Promises due" value={rec.promisesDue} hint={rec.waivedCount ? `${rec.waivedCount} closed without payment (${money(rec.waivedCents)})` : "promised-to-pay date reached"} tone={rec.promisesDue ? "warn" : "ok"} />
              </div>
            )}
            {rec && can(s.role, "reports.view") && (
              <form action="/api/payments/recovered" method="get" className="mb-4 flex flex-wrap items-end gap-3 rounded-lg border border-line p-3 text-sm" data-export-recovered>
                <p className="w-full text-xs text-muted">Download the payments staff recorded (cash, checks, cards at the desk), with reversals as negative rows, for your bookkeeping.</p>
                <label className="block"><span className="text-xs text-muted">From</span><input type="date" name="from" required defaultValue={`${today.slice(0, 8)}01`} className="input" /></label>
                <label className="block"><span className="text-xs text-muted">To</span><input type="date" name="to" required defaultValue={today} className="input" /></label>
                <button className="min-h-11 rounded-lg border border-line px-4 font-medium">Download CSV</button>
              </form>
            )}
            {canOutreach && (
              <details className="mb-4 rounded-lg border border-line p-3 text-sm" data-add-issue>
                <summary className="cursor-pointer font-medium">Add a member who owes money</summary>
                <p className="mt-2 text-xs text-muted">For balances your billing system doesn&apos;t send here, e.g. a declined card you were told about, or dues paid in cash that are late.</p>
                <form action={addIssueAction} className="mt-3 grid gap-3 sm:grid-cols-2">
                  <label className="block sm:col-span-2"><span className="text-xs text-muted">Member</span><select name="memberId" required className="input" defaultValue=""><option value="" disabled>Pick a member</option>{memberOptions.map((m) => <option key={m.id} value={m.id}>{m.last_name}, {m.first_name}{m.status !== "active" ? ` (${m.status.replace("_", " ")})` : ""}</option>)}</select></label>
                  <label className="block"><span className="text-xs text-muted">Type</span><select name="issue_kind" className="input"><option value="overdue_balance">Overdue balance</option><option value="failed_payment">Failed payment (card declined)</option></select></label>
                  <label className="block"><span className="text-xs text-muted">Amount owed ($)</span><input name="amount" inputMode="decimal" required placeholder="149.00" className="input" /></label>
                  <label className="block"><span className="text-xs text-muted">Since</span><input type="date" name="occurred_on" className="input" /></label>
                  <label className="block"><span className="text-xs text-muted">Membership (optional)</span><input name="membership" maxLength={120} placeholder="e.g. Unlimited MMA" className="input" /></label>
                  <label className="block sm:col-span-2"><span className="text-xs text-muted">Detail (optional)</span><input name="detail" maxLength={500} placeholder="e.g. November dues" className="input" /></label>
                  <div><button className="min-h-11 rounded-lg bg-brand px-4 font-semibold text-brand-fg">Add</button></div>
                </form>
              </details>
            )}
            <p className="mb-3 text-sm text-muted">
              <b className="text-bad">{nFailed} failed payment{nFailed === 1 ? "" : "s"}</b> (a charge was declined) · <b className="text-warn">{nOverdue} overdue balance{nOverdue === 1 ? "" : "s"}</b> (money owed, no declined charge on record). Nothing here messages members automatically.
            </p>
            <form className="mb-4 flex flex-wrap items-end gap-2 text-sm" action="/app/payments">
              <input type="hidden" name="tab" value="failed" />
              <label className="flex flex-col gap-1"><span className="text-xs text-muted">Search</span><input name="q" defaultValue={f.q} placeholder="Name, phone, email" className="input" /></label>
              <label className="flex flex-col gap-1"><span className="text-xs text-muted">Type</span><select name="kind" defaultValue={f.kind ?? ""} className="input"><option value="">All</option><option value="failed_payment">Failed payments</option><option value="overdue_balance">Overdue balances</option></select></label>
              <label className="flex flex-col gap-1"><span className="text-xs text-muted">Follow-up</span><select name="followup" defaultValue={f.followup ?? ""} className="input"><option value="">All</option>{Object.entries(FOLLOWUP_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}<option value="promise_due">Promise date reached</option></select></label>
              <label className="flex flex-col gap-1"><span className="text-xs text-muted">Source</span><select name="source" defaultValue={f.source ?? ""} className="input"><option value="">All</option><option value="internal">This app</option><option value="mindbody">Mindbody</option><option value="zenplanner">Zen Planner</option><option value="manual">Entered by staff</option></select></label>
              <label className="flex flex-col gap-1"><span className="text-xs text-muted">Status</span><select name="status" defaultValue={f.status ?? "open"} className="input"><option value="open">Open</option><option value="resolved">Resolved</option></select></label>
              <button className="rounded bg-brand px-3 py-2 text-xs font-semibold text-brand-fg">Filter</button>
            </form>
            <Table head={["Member", "Type", "Membership", "Owed", "Failed on", "Billing status", "Contact", "Last contact", "Follow-up", ""]} empty={issues.length ? undefined : "No billing issues match."}>
              {issues.map(({ issue: i, member: m, lastAttempt: la }) => (
                <tr key={i.id}>
                  <td className="td"><Link href={`/app/payments/issues/${i.id}`} className="font-medium hover:underline">{fullName(m)}</Link>{i.source !== "internal" && <div><Badge>{i.source === "mindbody" ? "Mindbody" : i.source === "zenplanner" ? "Zen Planner" : "Entered by staff"}</Badge></div>}</td>
                  <td className="td"><Badge tone={i.kind === "failed_payment" ? "bad" : "warn"}>{KIND_LABEL[i.kind]}</Badge></td>
                  <td className="td text-sm">{i.membership_name ?? <span className="text-muted">Unknown</span>}</td>
                  <td className="td tabular-nums">{money(i.amount_cents)}</td>
                  <td className="td text-sm whitespace-nowrap">{i.occurred_on ? dateFmt(`${i.occurred_on}T12:00:00Z`, tz) : "-"}</td>
                  <td className="td text-sm">{i.billing_status}{i.detail && <div className="text-xs text-muted">{i.detail}</div>}</td>
                  <td className="td text-xs">{m?.phone ?? <span className="text-muted">no phone</span>}<div>{m?.email ?? <span className="text-muted">no email</span>}</div></td>
                  <td className="td text-xs whitespace-nowrap">{la ? <>{dateFmt(la.created_at, tz)} · {la.channel.replace("_", " ")}<div className="text-muted">{la.status.replace("_", " ")}</div></> : <span className="text-muted">never</span>}</td>
                  <td className="td"><Badge tone={i.followup_status === "promised_to_pay" ? "ok" : i.followup_status === "not_contacted" ? "warn" : "neutral"}>{FOLLOWUP_LABEL[i.followup_status]}</Badge>{i.followup_status === "promised_to_pay" && i.promised_on && <div className={`text-xs ${i.promised_on <= ctx.now().toISOString().slice(0, 10) ? "text-warn" : "text-muted"}`}>by {dateFmt(`${i.promised_on}T12:00:00Z`, tz, { month: "short", day: "numeric" })}</div>}</td>
                  <td className="td whitespace-nowrap">
                    <Link href={`/app/payments/issues/${i.id}`} className="mr-2 rounded border border-line px-3 py-1.5 text-xs font-semibold">Contact</Link>
                    {i.source === "internal" && i.transaction_id && failedTxn.has(i.transaction_id) && can(s.role, "payments.sell") && (
                      <form action={retryPaymentAction} className="inline"><input type="hidden" name="transactionId" value={i.transaction_id} /><input type="hidden" name="back" value={here} /><button className="rounded bg-brand px-3 py-1.5 text-xs font-semibold text-brand-fg">Retry now</button></form>
                    )}
                  </td>
                </tr>
              ))}
            </Table>
          </>
        )}
        {tab === "refunds" && (
          <Table head={["Date", "Payment", "Amount", "Reason", "Credits", "Policy"]} empty={refunds.length ? undefined : "No refunds yet."}>
            {refunds.map((r) => { const t = txns.find((x) => x.id === r.transaction_id); return <tr key={r.id}><td className="td">{dateFmt(r.created_at, tz)}</td><td className="td">{t?.description} · {fullName(member(t?.member_id ?? null))}</td><td className="td">{money(r.amount_cents)}</td><td className="td">{r.reason}</td><td className="td">{r.credits_changed ? `${r.credits_action} ${r.credits_changed}` : "-"}</td><td className="td text-xs">{r.policy_applied}{r.was_override && <Badge tone="warn">override</Badge>}</td></tr>; })}
          </Table>
        )}
        {tab === "payouts" && (
          <Table head={["Arrival", "To", "Amount", "Status"]}>
            {payouts.filter((p) => p.party === "gym").slice(0, 40).map((p) => <tr key={p.id}><td className="td">{p.arrival_date}</td><td className="td">{ctx.gym.name}</td><td className="td tabular-nums">{money(p.amount_cents)}</td><td className="td"><Badge tone={p.status === "paid" ? "ok" : "neutral"}>{p.status.replace("_", " ")}</Badge></td></tr>)}
          </Table>
        )}
        {tab === "audit" && (
          <Table head={["When", "Who", "Action", "Details"]}>
            {audit.map((a, i) => <tr key={a.id ?? i}><td className="td whitespace-nowrap">{dateFmt(a.created_at, tz, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</td><td className="td">{a.actor_label}</td><td className="td"><Badge>{a.action}</Badge></td><td className="td font-mono text-xs text-muted">{JSON.stringify(a.details).slice(0, 140)}</td></tr>)}
          </Table>
        )}
      </Card>
    </>
  );
}

import { one, pageCtx, type SP } from "@/lib/ctx";
import { Badge, Card, Flash, PageHeader, Stat, Table } from "@/components/ui";
import { fullName, money } from "@/lib/format";
import { markPayoutPaidAction, payoutAdjustmentAction, payoutScheduleAction } from "@/app/actions/staff";
import { owedByCoach, payoutSchedule, suggestedPeriod } from "@/lib/services/payouts";

export const metadata = { title: "Coach payouts" };

export default async function PayoutsPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const { ctx } = await pageCtx("payouts.manage");
  const schedule = payoutSchedule(ctx);
  const suggested = suggestedPeriod(ctx);
  const [owed, periods, recent, members] = await Promise.all([
    owedByCoach(ctx),
    ctx.store.list("coach_payout_periods", { where: { gym_id: ctx.gym.id }, order: { column: "paid_at", ascending: false }, limit: 30 }),
    ctx.store.list("coach_ledger_entries", { where: { gym_id: ctx.gym.id }, order: { column: "created_at", ascending: false }, limit: 40 }),
    ctx.store.list("members", { where: { gym_id: ctx.gym.id } }),
  ]);
  const coachName = (id: string) => owed.find((o) => o.coach.id === id)?.coach.display_name ?? "Coach";
  const totalOwed = owed.reduce((a, o) => a + o.unpaidCents, 0);
  const dueNow = owed.reduce((a, o) => a + o.periods.filter((p) => p.closed).reduce((x, p) => x + p.amountCents, 0), 0);
  const paid30 = periods.filter((p) => Date.now() - new Date(p.paid_at).getTime() < 30 * 86_400_000).reduce((a, p) => a + p.amount_cents, 0);

  return (
    <>
      <PageHeader
        title="Coach payouts"
        subtitle="Card payments land in the gym's account. You pay coaches yourself (cash, payroll or bank transfer) and record it here. A coach earns their split when a private is marked “Lesson done”."
        actions={<a href="/api/payouts/csv?outstanding=1" className="rounded-lg border border-line px-3 py-2 text-sm">Download outstanding (CSV)</a>}
      />
      <Flash msg={one(sp.msg)} err={one(sp.err)} />
      <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Owed to coaches" value={money(totalOwed)} hint="All unpaid lessons and adjustments" />
        <Stat label="Due now" value={money(dueNow)} hint="From periods that have ended" tone={dueNow > 0 ? "warn" : "ok"} />
        <Stat label="Paid (30 days)" value={money(paid30)} />
        <Stat label="Schedule" value={schedule === "weekly" ? "Weekly" : "Every 2 weeks"} hint="Periods run Monday to Sunday" />
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          {owed.map((o) => (
            <Card key={o.coach.id} title={<span>{o.coach.display_name} <span className="text-sm font-normal text-muted">· {o.coach.employment === "independent" ? "independent" : "staff"}</span></span>} action={<span className="text-lg font-bold tabular-nums">{money(o.unpaidCents)}</span>}>
              {o.periods.length === 0 ? (
                <p className="text-sm text-muted">Nothing owed right now.{o.lastPaid ? ` Last paid ${money(o.lastPaid.amount_cents)} on ${o.lastPaid.paid_at.slice(0, 10)}.` : ""}</p>
              ) : (
                <Table head={["Period", "Lessons", "Amount", ""]}>
                  {o.periods.map((p) => (
                    <tr key={p.start}>
                      <td className="td">{p.start} to {p.end}</td>
                      <td className="td tabular-nums">{p.entryCount}</td>
                      <td className="td tabular-nums">{money(p.amountCents)}</td>
                      <td className="td">{p.closed ? <Badge tone="warn">due</Badge> : <Badge>in progress</Badge>}</td>
                    </tr>
                  ))}
                </Table>
              )}
              {o.rentToOffsetCents > 0 && <p className="mt-2 text-xs text-warn">Mat rent {money(o.rentToOffsetCents)} will be deducted when you mark the next payout paid.</p>}
              {o.unpaidCents !== 0 && (
                <form action={markPayoutPaidAction} className="mt-3 grid gap-2 rounded-lg border border-line p-3 sm:grid-cols-2">
                  <input type="hidden" name="coachId" value={o.coach.id} />
                  <label className="text-xs text-muted">From<input type="date" name="periodStart" defaultValue={suggested.start} className="input mt-1" required /></label>
                  <label className="text-xs text-muted">To (pays everything earned up to this date)<input type="date" name="periodEnd" defaultValue={suggested.end} className="input mt-1" required /></label>
                  <input name="reference" placeholder="Reference (check #, transfer ID)" className="input" maxLength={120} aria-label="Reference" />
                  <input name="note" placeholder="Note (optional)" className="input" maxLength={500} aria-label="Note" />
                  <button className="min-h-11 rounded-lg bg-brand text-sm font-semibold text-brand-fg sm:col-span-2">Mark period paid</button>
                </form>
              )}
            </Card>
          ))}
        </div>

        <div className="space-y-6">
          <Card title="Payout schedule">
            <form action={payoutScheduleAction} className="space-y-2 text-sm">
              <label className="flex items-center gap-2"><input type="radio" name="schedule" value="weekly" defaultChecked={schedule === "weekly"} /> Weekly (default)</label>
              <label className="flex items-center gap-2"><input type="radio" name="schedule" value="biweekly" defaultChecked={schedule === "biweekly"} /> Every two weeks</label>
              <button className="min-h-11 w-full rounded-lg border border-line">Save schedule</button>
            </form>
          </Card>
          <Card title="Add an adjustment">
            <form action={payoutAdjustmentAction} className="space-y-2 text-sm">
              <select name="coachId" className="input" aria-label="Coach" required>{owed.map((o) => <option key={o.coach.id} value={o.coach.id}>{o.coach.display_name}</option>)}</select>
              <div className="flex gap-2">
                <select name="direction" className="input w-28" aria-label="Direction"><option value="plus">Add</option><option value="minus">Deduct</option></select>
                <input name="amount" inputMode="decimal" placeholder="$0.00" className="input" aria-label="Amount" required />
              </div>
              <input name="description" placeholder="What is it for?" className="input" required minLength={3} maxLength={200} aria-label="Description" />
              <button className="min-h-11 w-full rounded-lg border border-line">Add to ledger</button>
            </form>
          </Card>
          <Card title="How coach pay works">
            <ul className="list-disc space-y-1 pl-4 text-xs text-muted">
              <li>Card lesson: the coach earns their split of that charge.</li>
              <li>Package lesson: the coach&apos;s share of the package is spread evenly over its credits, to the cent.</li>
              <li>No-show or late cancel: the gym keeps the payment or credit. No coach split is owed.</li>
              <li>Refund before “Lesson done”: nothing is earned. Refund after: the coach&apos;s unpaid amount goes down, or a deduction comes off the next payout if it was already paid.</li>
            </ul>
          </Card>
        </div>
      </div>

      <Card className="mt-6" title="Paid periods">
        <Table head={["Coach", "Period", "Amount", "Paid", "By", "Reference", ""]} empty="No payouts recorded yet.">
          {periods.map((p) => (
            <tr key={p.id}>
              <td className="td">{coachName(p.coach_id)}</td>
              <td className="td">{p.period_start} to {p.period_end}</td>
              <td className="td tabular-nums">{money(p.amount_cents)}</td>
              <td className="td">{p.paid_at.slice(0, 10)}</td>
              <td className="td">{p.paid_by_label ?? "-"}</td>
              <td className="td">{p.reference ?? "-"}{p.note ? <div className="text-xs text-muted">{p.note}</div> : null}</td>
              <td className="td"><a className="underline" href={`/api/payouts/csv?period=${p.id}`}>CSV</a></td>
            </tr>
          ))}
        </Table>
      </Card>

      <Card className="mt-6" title="Recent ledger entries">
        <Table head={["Earned", "Coach", "What", "Client", "Amount", "Status"]} empty="No entries yet.">
          {recent.map((e) => (
            <tr key={e.id}>
              <td className="td">{e.earned_on}</td>
              <td className="td">{coachName(e.coach_id)}</td>
              <td className="td">{e.description}</td>
              <td className="td">{e.member_id ? fullName(members.find((m) => m.id === e.member_id)) : "-"}</td>
              <td className={`td tabular-nums ${e.amount_cents < 0 ? "text-bad" : ""}`}>{money(e.amount_cents)}</td>
              <td className="td"><Badge tone={e.status === "paid" ? "ok" : e.status === "void" ? "neutral" : "warn"}>{e.status}</Badge></td>
            </tr>
          ))}
        </Table>
      </Card>
    </>
  );
}

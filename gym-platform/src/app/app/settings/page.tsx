import { one, pageCtx, type SP } from "@/lib/ctx";
import { Badge, Card, Field, Flash, PageHeader, Select, Table, Tabs } from "@/components/ui";
import { coachTermsAction, inviteAction, planActiveAction, revokeInviteAction, savePlanAction, settingsAction, waiverVersionAction } from "@/app/actions/staff";
import { PlanEditor } from "@/components/plan-editor";
import { planFromProduct, planSummary } from "@/lib/domain/plans";
import { money } from "@/lib/format";
import { pendingInvites } from "@/lib/services/onboarding";
import { dateFmt } from "@/lib/format";
import { ROLE_LABELS } from "@/lib/auth/roles";
import { DEMO_USERS } from "@/lib/seed/constants";

export const metadata = { title: "Settings" };

export default async function SettingsPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const tab = one(sp.tab) ?? "policies";
  const { ctx } = await pageCtx("settings.manage");
  const g = ctx.gym;
  const st = g.settings;
  const tabs = ["policies", "memberships", "coaches", "waivers", "roles", "branding"].map((k) => ({ key: k, label: k[0].toUpperCase() + k.slice(1), href: `/app/settings?tab=${k}` }));
  const [coaches, waivers, gymUsers, invites, plans, memberships] = await Promise.all([
    ctx.store.list("coaches", { where: { gym_id: g.id } }), ctx.store.list("waiver_templates", { where: { gym_id: g.id, is_current: true } }), ctx.store.list("gym_users", { where: { gym_id: g.id } }), tab === "roles" ? pendingInvites(ctx) : Promise.resolve([]),
    tab === "memberships" ? ctx.store.list("products", { where: { gym_id: g.id, kind: "membership" }, order: { column: "price_cents", ascending: false } }) : Promise.resolve([]),
    tab === "memberships" ? ctx.store.list("memberships", { where: { gym_id: g.id, status: { in: ["active", "frozen", "past_due"] } } }) : Promise.resolve([]),
  ]);
  const editing = plans.find((x) => x.id === one(sp.plan)) ?? null;
  const Check = ({ name, label, on }: { name: string; label: string; on: boolean }) => <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" name={name} defaultChecked={on} className="h-5 w-5" />{label}</label>;
  return (
    <>
      <PageHeader title="Settings" subtitle="Every change to policies, splits and roles is recorded in the audit log." />
      <Flash msg={one(sp.msg)} err={one(sp.err)} />
      <Tabs tabs={tabs} active={tab} />
      {(tab === "policies" || tab === "branding") && (
        <form action={settingsAction} className="grid gap-6 lg:grid-cols-2">
          <input type="hidden" name="back" value={`/app/settings?tab=${tab}`} />
          <div className={tab === "branding" ? "space-y-6 lg:col-span-2" : "hidden"} aria-hidden={tab !== "branding"}>
            <Card title="Branding"><div className="grid gap-3 sm:grid-cols-3"><Field label="Gym name" name="name" defaultValue={g.name} /><Field label="Brand color" name="brand_color" defaultValue={g.brand_color} type="color" /><Field label="Google review link" name="review_url" defaultValue={g.google_review_url ?? ""} type="url" /></div></Card>
          </div>
          <div className={tab === "policies" ? "contents" : "hidden"}>
            <Card title="Cancellation policy">
              <div className="grid gap-3 sm:grid-cols-3"><Field label="Free cancel window (hours)" name="window_hours" type="number" defaultValue={st.cancellation.window_hours} /><Field label="Late-cancel fee ($)" name="late_fee" defaultValue={(st.cancellation.late_cancel_fee_cents / 100).toFixed(2)} /><Field label="No-show fee ($)" name="no_show_fee" defaultValue={(st.cancellation.no_show_fee_cents / 100).toFixed(2)} /></div>
              <Check name="consumes" label="Late cancels use up the class/lesson credit" on={st.cancellation.late_cancel_consumes_credit} />
            </Card>
            <Card title="Refund rules">
              <Select label="Package refunds" name="refund_mode" defaultValue={st.refunds.package_refund_mode}><option value="unused_prorated">Refund unused sessions pro-rata</option><option value="full_if_unused">Full refund only if unused</option><option value="none">Non-refundable</option></Select>
              <div className="mt-3"><Field label="Membership refund window (days)" name="membership_refund_days" type="number" defaultValue={st.refunds.membership_refund_days} /></div>
              <Check name="allow_override" label="Managers can override policy (always logged)" on={st.refunds.allow_staff_override} />
            </Card>
            <Card title="Booking & packages">
              <div className="grid gap-3 sm:grid-cols-2"><Field label="Booking opens (days ahead)" name="open_days" type="number" defaultValue={st.booking.open_days_ahead} /><Field label="Default package expiration (days)" name="expiration_days" type="number" defaultValue={st.packages.default_expiration_days} /></div>
              <Check name="auto_promote" label="Auto-promote waitlist when a spot opens" on={st.booking.waitlist_auto_promote} />
              <Check name="require_waiver" label="Require a signed waiver to book" on={st.booking.require_waiver} />
            </Card>
            <Card title="Reminders & retention">
              <div className="grid gap-3 sm:grid-cols-2"><Field label="Class reminders (hours before, comma-separated)" name="class_hours" defaultValue={st.reminders.class_hours_before.join(",")} /><Field label="Private reminders (hours before)" name="private_hours" defaultValue={st.reminders.private_hours_before.join(",")} />
                <Field label="Alert after N days inactive" name="inactive_days" type="number" defaultValue={st.retention.inactive_days} /><Field label="Alert when credits ≤" name="low_credits" type="number" defaultValue={st.retention.package_low_credits} /><Field label="Expiring alert (days)" name="expiring_days" type="number" defaultValue={st.retention.membership_expiring_days} /></div>
            </Card>
            <Card title="Transaction fee">
              <p className="text-sm text-muted">Platform fee: <strong className="text-fg">{g.platform_fee_bps / 100}%</strong> per card payment. It&apos;s the only fee and is shown on every receipt.</p>
              <Select label="Who pays it?" name="fee_paid_by" defaultValue={st.fee_paid_by ?? "business"}><option value="business">Gym absorbs it (included in price)</option><option value="customer">Added at checkout as a visible line</option></Select>
            </Card>
          </div>
          <div className="lg:col-span-2"><button className="min-h-11 rounded-lg bg-brand px-6 font-semibold text-brand-fg">Save settings</button></div>
        </form>
      )}
      {tab === "memberships" && (
        <div className="space-y-6">
          <Card title="Membership plans" action={<a href="/app/settings?tab=memberships&plan=new#editor" className="text-sm underline">New plan</a>}>
            <p className="mb-3 text-sm text-muted">Create and edit every membership plan here. To sell one, open a member and tap Charge, or members buy it themselves in the app. CSV imports add plans here too.</p>
            <Table head={["Plan", "Price", "What's included", "On it", ""]} empty="No plans yet. Create your first one below.">
              {plans.map((pl) => {
                const v = planFromProduct(pl);
                return (
                  <tr key={pl.id} className={pl.is_active ? "" : "opacity-60"}>
                    <td className="td font-semibold">{pl.name}{!pl.is_active && <span className="ml-2"><Badge>archived</Badge></span>}{!pl.is_public && pl.is_active && <span className="ml-2"><Badge>staff only</Badge></span>}</td>
                    <td className="td tabular-nums">{money(pl.price_cents)}/{pl.interval}</td>
                    <td className="td text-xs text-muted">{planSummary(v).slice(1).join(" · ")}</td>
                    <td className="td tabular-nums">{memberships.filter((m) => m.product_id === pl.id).length}</td>
                    <td className="td whitespace-nowrap">
                      <a className="underline" href={`/app/settings?tab=memberships&plan=${pl.id}#editor`}>Edit</a>
                      <form action={planActiveAction} className="ml-3 inline"><input type="hidden" name="id" value={pl.id} /><input type="hidden" name="active" value={pl.is_active ? "0" : "1"} /><button className="text-sm text-muted underline">{pl.is_active ? "Archive" : "Restore"}</button></form>
                    </td>
                  </tr>
                );
              })}
            </Table>
          </Card>
          <div id="editor">
            <Card title={editing ? `Edit ${editing.name}` : "New plan"}>
              {editing && <p className="mb-3 text-xs text-muted">Changes apply to new signups. Members already on this plan keep the price they joined at.</p>}
              <PlanEditor key={editing?.id ?? "new"} initial={editing ? planFromProduct(editing) : null} action={savePlanAction} />
            </Card>
          </div>
        </div>
      )}
      {tab === "coaches" && (
        <Card title="Coach splits & mat rent">
          <Table head={["Coach", "Type", "Coach %", "Rent model", "Rent $", ""]}>
            {coaches.map((c) => (
              <tr key={c.id}><td className="td font-medium">{c.display_name}</td><td colSpan={5} className="td">
                <form action={coachTermsAction} className="flex flex-wrap items-center gap-2">
                  <input type="hidden" name="coachId" value={c.id} />
                  <select name="employment" defaultValue={c.employment} className="input min-h-9 w-36" aria-label="Type"><option value="staff">Staff</option><option value="independent">Independent</option></select>
                  <input name="split" type="number" min={0} max={100} defaultValue={c.default_coach_split_bps / 100} className="input min-h-9 w-20" aria-label="Coach percent" />
                  <select name="rent_model" defaultValue={c.rent_model} className="input min-h-9 w-40" aria-label="Rent model"><option value="none">No rent</option><option value="flat_monthly">Flat monthly</option><option value="per_hour">Per hour</option><option value="per_session">Per session</option></select>
                  <input name="rent_amount" defaultValue={(c.rent_amount_cents / 100).toFixed(2)} className="input min-h-9 w-24" aria-label="Rent amount" />
                  <button className="rounded border border-line px-3 py-1.5 text-xs">Save</button>
                </form>
              </td></tr>
            ))}
          </Table>
          <p className="mt-3 text-xs text-muted">Per-product splits override the coach default (set on each coach product). Rent is deducted from the coach&apos;s payout.</p>
        </Card>
      )}
      {tab === "waivers" && waivers.map((w) => (
        <Card key={w.id} title={`${w.title} (current: v${w.version})`}>
          <form action={waiverVersionAction} className="space-y-3"><input type="hidden" name="templateId" value={w.id} /><textarea name="body" defaultValue={w.body} rows={12} className="input py-2 text-sm" aria-label="Waiver text" /><button className="min-h-11 rounded-lg bg-brand px-5 font-semibold text-brand-fg">Publish as v{w.version + 1} (members re-sign)</button></form>
        </Card>
      ))}
      {tab === "roles" && (
        <Card title="Team & roles">
          <Table head={["Person", "Role", "Can do"]}>
            {gymUsers.map((u) => <tr key={u.id}><td className="td">{Object.values(DEMO_USERS).find((d) => d.id === u.user_id)?.name ?? u.invited_email}</td><td className="td">{ROLE_LABELS[u.role]}</td><td className="td text-xs text-muted">{{ owner: "Everything, incl. API keys & export", manager: "Reports, refunds, policies, settings", front_desk: "Check-ins, bookings, sales, members", head_coach: "Schedule, belts, fight team, privates", coach: "Classes, belts, own privates", independent_coach: "Own clients, products, inbox & payouts only", member: "Own bookings & payments", guardian: "Children's accounts" }[u.role]}</td></tr>)}
          </Table>
          <p className="mt-3 text-xs text-muted">Enforced twice: in the app and by Postgres row-level security.</p>
        </Card>
      )}
      {tab === "roles" && (
        <div className="mt-6 grid gap-6 lg:grid-cols-2">
          <Card title="Invite someone">
            <form action={inviteAction} className="space-y-3">
              <Field label="Email" name="email" type="email" required autoComplete="off" />
              <Field label="Name (optional)" name="name" hint="Shown on the coach's public page. They can change it." />
              <Select label="Role" name="kind" defaultValue="staff_coach">
                <option value="staff_coach">Coach (staff)</option>
                <option value="independent_coach">Independent coach (sells own privates)</option>
                <option value="head_coach">Head coach</option>
                <option value="front_desk">Front desk</option>
                <option value="manager">Manager</option>
              </Select>
              <button className="min-h-11 rounded-lg bg-brand px-5 font-semibold text-brand-fg">Send invite</button>
              <p className="text-xs text-muted">They get a one-time link, good for 14 days, and must sign in with this email. Coach profiles are created now so you can set splits and rent first.</p>
            </form>
          </Card>
          <Card title="Pending invites">
            <Table head={["Email", "Role", "Expires", ""]} empty={invites.length ? undefined : "No pending invites."}>
              {invites.map((i) => (
                <tr key={i.id}>
                  <td className="td">{i.email}</td>
                  <td className="td">{ROLE_LABELS[i.role]}</td>
                  <td className="td text-muted">{dateFmt(i.expires_at, g.timezone)}</td>
                  <td className="td"><form action={revokeInviteAction}><input type="hidden" name="inviteId" value={i.id} /><button className="text-sm text-bad underline">Revoke</button></form></td>
                </tr>
              ))}
            </Table>
          </Card>
        </div>
      )}
    </>
  );
}

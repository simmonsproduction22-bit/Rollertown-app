import { TEAM_ROLES } from "@/lib/services/team";
import type { Role } from "@/lib/data/types";
import { one, pageCtx, type SP } from "@/lib/ctx";
import { Badge, Card, Field, Flash, PageHeader, Select, Table, Tabs } from "@/components/ui";
import { coachTermsAction, inviteAction, planActiveAction, removeStaffAction, revokeInviteAction, staffLocationsAction, staffNameAction, staffRoleAction, savePlanAction, settingsAction, waiverVersionAction } from "@/app/actions/staff";
import { PlanEditor } from "@/components/plan-editor";
import { planFromProduct, planSummary } from "@/lib/domain/plans";
import { money } from "@/lib/format";
import { pendingInvites } from "@/lib/services/onboarding";
import { dateFmt } from "@/lib/format";
import { ROLE_LABELS } from "@/lib/auth/roles";
import { staffName } from "@/lib/domain/staff-name";
import { addDefaultTemplatesAction, saveMindbodyConnectionAction, saveTemplateAction, saveZenPlannerConnectionAction, syncNowAction, zenPlannerImportAction } from "@/app/actions/billing";
import { ZP_FIELDS } from "@/lib/integrations/zenplanner/csv-source";
import { TEMPLATE_VARS } from "@/lib/domain/billing-issues";
import { MINDBODY_CAPABILITIES, liveSyncAllowed } from "@/lib/integrations/mindbody/capabilities";
import { env, mindbodyConfigured } from "@/lib/env";

export const metadata = { title: "Settings" };

const ROLE_CAN: Record<Role, string> = {
  owner: "Everything, incl. API keys & export", manager: "Reports, refunds, policies, settings", front_desk: "Check-ins, bookings, sales, members",
  head_coach: "Schedule, belts, fight team, privates", coach: "Classes, belts, own privates", independent_coach: "Own clients, products, inbox & payouts only",
  member: "Own bookings & payments", guardian: "Children's accounts",
};

export default async function SettingsPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const tab = one(sp.tab) ?? "policies";
  const { s: me, ctx } = await pageCtx("settings.manage");
  const g = ctx.gym;
  const st = g.settings;
  const tabs = ["policies", "memberships", "coaches", "waivers", "roles", "branding", "templates", "integrations"].map((k) => ({ key: k, label: k[0].toUpperCase() + k.slice(1), href: `/app/settings?tab=${k}` }));
  const locations = tab === "roles" ? await ctx.store.list("locations", { where: { gym_id: g.id }, order: { column: "created_at" } }) : [];
  const [coaches, waivers, gymUsers, invites, plans, memberships] = await Promise.all([
    ctx.store.list("coaches", { where: { gym_id: g.id } }), ctx.store.list("waiver_templates", { where: { gym_id: g.id, is_current: true } }), ctx.store.list("gym_users", { where: { gym_id: g.id } }), tab === "roles" ? pendingInvites(ctx) : Promise.resolve([]),
    tab === "memberships" ? ctx.store.list("products", { where: { gym_id: g.id, kind: "membership" }, order: { column: "price_cents", ascending: false } }) : Promise.resolve([]),
    tab === "memberships" ? ctx.store.list("memberships", { where: { gym_id: g.id, status: { in: ["active", "frozen", "past_due"] } } }) : Promise.resolve([]),
  ]);
  const [templates, conn, runs, zpConn, zpRun] = await Promise.all([
    tab === "templates" ? ctx.store.list("message_templates", { where: { gym_id: g.id, purpose: "billing" }, order: { column: "created_at", ascending: true } }) : Promise.resolve([]),
    tab === "integrations" ? ctx.store.first("integration_connections", { where: { gym_id: g.id, provider: "mindbody" } }) : Promise.resolve(null),
    tab === "integrations" ? ctx.store.list("sync_runs", { where: { gym_id: g.id }, order: { column: "started_at", ascending: false }, limit: 10 }) : Promise.resolve([]),
    tab === "integrations" ? ctx.store.first("integration_connections", { where: { gym_id: g.id, provider: "zenplanner" } }) : Promise.resolve(null),
    tab === "integrations" ? ctx.store.first("sync_runs", { where: { gym_id: g.id, source: "zenplanner" }, order: { column: "started_at", ascending: false } }) : Promise.resolve(null),
  ]);
  const zp = (zpRun?.stats ?? {}) as { file?: string; file_kind?: string; headers?: string[]; mapping?: Record<string, string>; rows?: number; rows_used?: number; skipped_rows?: { row: number; reason: string }[]; skipped_count?: number; problems?: string[]; complete_file?: boolean; members_created?: number; members_updated?: number; members_linked_by_email?: number; issues_created?: number; issues_refreshed?: number; issues_resolved?: number; issues_reopened?: number; failed_payments?: number; overdue_balances?: number; skipped?: number; skipped_detail?: { reason: string; ref: string }[] };
  const editTpl = templates.find((t) => t.id === one(sp.tpl)) ?? null;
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
            <Card title="Branding"><div className="grid gap-3 sm:grid-cols-3"><Field label="Gym name" name="name" defaultValue={g.name} /><Field label="Brand color" name="brand_color" defaultValue={g.brand_color} type="color" /><Field label="Google review link" name="review_url" defaultValue={g.google_review_url ?? ""} type="url" /><div className="sm:col-span-3"><Field label="Logo (link to an image, https://)" name="logo_url" defaultValue={g.logo_path ?? ""} type="text" inputMode="url" /></div></div><p className="mt-2 text-xs text-muted">The name, logo and color show on the Today screen staff open first. Leave the logo blank to show the gym&apos;s initials.</p></Card>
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
            <Card title="Failed card payments">
              <Field label="Retry the card (days after it fails, comma-separated)" name="retry_days" defaultValue={st.dunning.retry_days.join(", ")} />
              <p className="mt-2 text-xs text-muted">For cards charged in this app. Each retry that fails also sends the member a link to update their card, if they allow texts or emails. Leave it blank for no automatic retries. Recording a payment or closing the issue on Payments → Failed stops the retries.</p>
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
          <ul className="divide-y divide-line" data-team>
            {gymUsers.map((u) => {
              const isTeam = (TEAM_ROLES as readonly string[]).includes(u.role);
              const editable = isTeam && u.user_id !== me.userId && (u.role !== "owner" || me.role === "owner");
              const limited = u.location_ids?.length ? locations.filter((l) => u.location_ids!.includes(l.id)).map((l) => l.name).join(", ") : "All locations";
              return (
                <li key={u.id} className="grid gap-3 py-4 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1.3fr)]" data-team-row={u.user_id} data-role={u.role}>
                  <div className="min-w-0">
                    {u.role === "member" || u.role === "guardian" ? <div className="font-semibold">{staffName(u, coaches)}</div> : (
                      <form action={staffNameAction} className="flex items-center gap-2" data-staff-name={u.user_id}>
                        <input type="hidden" name="userId" value={u.user_id} />
                        <input name="name" aria-label="Name" defaultValue={u.display_name ?? ""} placeholder={staffName({ ...u, display_name: null }, coaches)} maxLength={80} className="input min-h-9 w-40 py-1 text-sm" />
                        <button className="text-sm underline">Save</button>
                      </form>
                    )}
                    {u.invited_email && <div className="mt-1 truncate text-xs text-muted">{u.invited_email}</div>}
                    {u.user_id === me.userId && <div className="mt-1 text-xs text-muted">This is you. Someone else has to change your access.</div>}
                  </div>
                  <div>
                    <div className="font-semibold">{ROLE_LABELS[u.role]}</div>
                    <div className="text-xs text-muted">{ROLE_CAN[u.role]}</div>
                    {isTeam && locations.length > 1 && <div className="mt-1 text-xs text-muted" data-team-locations>{limited}</div>}
                  </div>
                  {editable && (
                    <div className="flex flex-wrap items-start gap-2">
                      <form action={staffRoleAction} className="flex items-center gap-2">
                        <input type="hidden" name="gymUserId" value={u.id} />
                        <select name="role" aria-label={`Role for ${staffName(u, coaches)}`} defaultValue={u.role} className="input min-h-9 w-44 py-1 text-sm">
                          {TEAM_ROLES.filter((r) => r !== "owner" || me.role === "owner").map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
                        </select>
                        <button className="min-h-9 rounded-lg border border-line px-3 text-sm font-semibold">Change</button>
                      </form>
                      {locations.length > 1 && (
                        <details className="w-full rounded-lg border border-line px-3 py-2 text-sm">
                          <summary className="cursor-pointer font-semibold">Locations</summary>
                          <form action={staffLocationsAction} className="mt-2 space-y-2">
                            <input type="hidden" name="gymUserId" value={u.id} />
                            {locations.map((l) => <label key={l.id} className="flex items-center gap-2"><input type="checkbox" name="locationIds" value={l.id} defaultChecked={!u.location_ids || u.location_ids.includes(l.id)} className="h-5 w-5" /> {l.name}</label>)}
                            <button className="min-h-9 rounded-lg border border-line px-3 text-sm font-semibold">Save locations</button>
                            <p className="text-xs text-muted">Recorded on their profile. Tick all (or none) for every location.</p>
                          </form>
                        </details>
                      )}
                      <details className="w-full rounded-lg border border-line px-3 py-2 text-sm">
                        <summary className="cursor-pointer font-semibold text-bad">Remove from team</summary>
                        <form action={removeStaffAction} className="mt-2 space-y-2">
                          <input type="hidden" name="gymUserId" value={u.id} />
                          <label className="flex items-start gap-2"><input type="checkbox" name="confirm" value="yes" required className="mt-0.5 h-5 w-5" /> <span>Remove {staffName(u, coaches)}&apos;s {ROLE_LABELS[u.role]} access. Their history stays.</span></label>
                          <button className="min-h-9 rounded-lg bg-bad px-3 text-sm font-semibold text-bg">Remove</button>
                        </form>
                      </details>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          <p className="mt-3 text-xs text-muted">Only an owner can change or remove an owner, and a gym always keeps one. Enforced twice: in the app and by Postgres row-level security.</p>
        </Card>
      )}
      {tab === "roles" && (
        <div className="mt-6 grid gap-6 lg:grid-cols-2 [&>*]:min-w-0">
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
      {tab === "templates" && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="Payment-recovery templates" action={templates.length ? <a className="text-sm underline" href="/app/settings?tab=templates&tpl=new#tpl">New template</a> : undefined}>
            {templates.length ? (
              <Table head={["Name", "Channel", "Message", ""]}>
                {templates.map((t) => (
                  <tr key={t.id}>
                    <td className="td">{t.name}{!t.is_active && <div><Badge>off</Badge></div>}</td>
                    <td className="td">{t.channel === "sms" ? "Text" : "Email"}</td>
                    <td className="td max-w-xs truncate text-xs text-muted">{t.body}</td>
                    <td className="td"><a className="text-sm underline" href={`/app/settings?tab=templates&tpl=${t.id}#tpl`}>Edit</a></td>
                  </tr>
                ))}
              </Table>
            ) : (
              <form action={addDefaultTemplatesAction}><p className="mb-3 text-sm text-muted">No templates yet.</p><button className="min-h-11 rounded-lg bg-brand px-5 font-semibold text-brand-fg">Add the default templates</button></form>
            )}
            <p className="mt-3 text-xs text-muted">Staff pick one of these on a member&apos;s billing page and can edit the text before sending. Nothing is ever sent automatically.</p>
          </Card>
          {(editTpl || one(sp.tpl) === "new") && (
            <Card title={editTpl ? `Edit: ${editTpl.name}` : "New template"}>
              <form id="tpl" action={saveTemplateAction} className="space-y-3">
                {editTpl && <input type="hidden" name="id" value={editTpl.id} />}
                <input type="hidden" name="back" value="/app/settings?tab=templates" />
                <Field label="Name" name="name" defaultValue={editTpl?.name ?? ""} required />
                <Select label="Channel" name="channel" defaultValue={editTpl?.channel ?? "sms"}><option value="sms">Text message</option><option value="email">Email</option></Select>
                <Field label="Email subject (email only)" name="subject" defaultValue={editTpl?.subject ?? ""} />
                <label className="block text-sm"><span className="mb-1 block font-medium">Message</span><textarea name="body" rows={6} required maxLength={2000} defaultValue={editTpl?.body ?? ""} className="input py-2" /></label>
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="is_active" defaultChecked={editTpl?.is_active ?? true} className="h-5 w-5" />Active</label>
                <p className="text-xs text-muted">Placeholders: {TEMPLATE_VARS.map((v) => `{${v}}`).join(" ")}. Unknown placeholders are refused. Texts should end with &quot;Reply STOP to opt out.&quot;</p>
                <button className="min-h-11 rounded-lg bg-brand px-5 font-semibold text-brand-fg">Save template</button>
              </form>
            </Card>
          )}
        </div>
      )}
      {tab === "integrations" && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="Mindbody (billing and contact source)">
            <p className="mb-3 text-sm text-muted">Optional. When connected, Mindbody clients, failed payments and balances feed the Failed payments list. This app only reads from Mindbody; it never changes anything there.</p>
            <dl className="mb-4 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
              <dt className="text-muted">Server credentials</dt><dd>{mindbodyConfigured() ? <Badge tone="ok">set</Badge> : <Badge tone="warn">not set</Badge>} <span className="text-xs text-muted">(environment variables; never shown here)</span></dd>
              <dt className="text-muted">Connection</dt><dd><Badge tone={conn?.status === "active" ? "ok" : conn?.status === "error" ? "bad" : "neutral"}>{(conn?.status ?? "disconnected").replace("_", " ")}</Badge></dd>
              <dt className="text-muted">Last sync</dt><dd>{conn?.last_sync_at ? dateFmt(conn.last_sync_at, g.timezone, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "never"}</dd>
              {conn?.last_error && <><dt className="text-muted">Last problem</dt><dd className="text-xs text-bad">{conn.last_error}</dd></>}
            </dl>
            <form action={saveMindbodyConnectionAction} className="space-y-3">
              <Field label="Mindbody site ID" name="site_id" defaultValue={conn?.external_site_id ?? env.mindbodySiteId} hint="Use the sandbox site for testing." />
              <Select label="Sync mode" name="sync_mode" defaultValue={conn?.sync_mode ?? "off"}>
                <option value="off">Off</option>
                <option value="dry_run">Dry run (read Mindbody, change nothing here)</option>
                <option value="live" disabled={!liveSyncAllowed()}>Live{liveSyncAllowed() ? "" : " (blocked until verified)"}</option>
              </Select>
              <Field label="Card-update link for Mindbody members" name="update_url" defaultValue={conn?.update_url ?? ""} placeholder="https://..." hint="Used for {update_link} in messages, e.g. your Mindbody client portal page." />
              <button className="min-h-11 rounded-lg bg-brand px-5 font-semibold text-brand-fg">Save</button>
            </form>
          </Card>
          <Card title="Sync now">
            <div className="flex flex-wrap gap-2">
              <form action={syncNowAction}><input type="hidden" name="source" value="internal" /><button className="min-h-11 rounded-lg border border-line px-4 text-sm font-semibold">Sync this app&apos;s payments</button></form>
              <form action={syncNowAction}><input type="hidden" name="source" value="mindbody" /><button className="min-h-11 rounded-lg border border-line px-4 text-sm font-semibold" disabled={!conn || conn.sync_mode === "off"}>Sync Mindbody ({conn?.sync_mode === "live" ? "live" : "dry run"})</button></form>
            </div>
            <p className="mt-2 text-xs text-muted">The scheduled job syncs this app&apos;s payments every 15 minutes, and Mindbody only when its mode is Live. Syncs never delete members, notes, follow-ups or contact history.</p>
            <div className="mt-4">
              <Table head={["Started", "Source", "Mode", "Result", "Changes"]} empty={runs.length ? undefined : "No syncs yet."}>
                {runs.map((r) => {
                  const st = r.stats as Record<string, unknown>;
                  return (
                    <tr key={r.id}>
                      <td className="td whitespace-nowrap text-xs">{dateFmt(r.started_at, g.timezone, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}<div className="text-muted">{r.trigger}</div></td>
                      <td className="td text-xs">{r.source === "mindbody" ? "Mindbody" : r.source === "zenplanner" ? "Zen Planner file" : "This app"}</td>
                      <td className="td text-xs">{r.mode === "dry_run" ? "dry run" : "live"}</td>
                      <td className="td"><Badge tone={r.status === "succeeded" ? "ok" : r.status === "failed" ? "bad" : "warn"}>{r.status}</Badge>{r.error && <div className="max-w-xs text-xs text-bad">{r.error}</div>}{st.complete === false && <div className="text-xs text-warn">partial read</div>}</td>
                      <td className="td text-xs text-muted">{r.status === "succeeded" ? `${st.issues_created ?? 0} new · ${st.issues_resolved ?? 0} resolved · ${st.members_created ?? 0} new members · ${st.members_updated ?? 0} updated` : "-"}</td>
                    </tr>
                  );
                })}
              </Table>
            </div>
          </Card>
          <div id="zenplanner" className="lg:col-span-2 scroll-mt-4">
            <Card title="Zen Planner (from an exported report)">
              <div className="grid gap-6 lg:grid-cols-2">
                <div className="space-y-3">
                  <p className="text-sm text-muted">Import a report exported from Zen Planner as CSV. Failed payments and past-due balances go into Payments → Failed, people are matched to members by Zen Planner person ID, then email, and nothing in Zen Planner is changed. Upload one kind of report at a time.</p>
                  <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
                    <li>In Zen Planner, run a report of declined payments, or one of past-due balances, and export it as CSV. Leave card details out.</li>
                    <li>Choose the file below and click <b>Preview</b>. Nothing changes. Check the columns and the results.</li>
                    <li>Choose the same file again and click <b>Import</b>.</li>
                  </ol>
                  <form action={zenPlannerImportAction} encType="multipart/form-data" className="space-y-3">
                    <label className="block text-sm"><span className="mb-1 block font-medium">CSV export</span><input type="file" name="file" accept=".csv,text/csv" required className="input py-2" /></label>
                    <Select label="What's in the file" name="kind" defaultValue={zp.file_kind === "balances" ? "balances" : "declined"}>
                      <option value="declined">Declined / failed payments</option>
                      <option value="balances">Past-due balances (amount owed)</option>
                    </Select>
                    <label className="flex items-start gap-2 text-sm"><input type="checkbox" name="complete" defaultChecked={zp.complete_file ?? false} className="mt-1 h-5 w-5" /><span>This file lists <b>everything</b> currently outstanding of this kind. Open Zen Planner issues of this kind that aren&apos;t in it will be marked resolved. Leave unticked for a partial or date-limited export.</span></label>
                    {zp.headers?.length ? (
                      <details open={Boolean(zp.problems?.length)} className="rounded-lg border border-line p-3">
                        <summary className="cursor-pointer text-sm font-medium">Columns (from {zp.file ?? "the last file"})</summary>
                        <div className="mt-3 grid gap-2 sm:grid-cols-2">
                          {ZP_FIELDS.map((fl) => (
                            <label key={fl.key} className="text-xs"><span className="mb-1 block text-muted">{fl.label}</span>
                              <select name={`map_${fl.key}`} defaultValue={zp.mapping?.[fl.key] ?? ""} className="input text-sm">
                                <option value="">(none)</option>
                                {zp.headers!.map((h) => <option key={h} value={h}>{h}</option>)}
                              </select>
                            </label>
                          ))}
                        </div>
                        <p className="mt-2 text-xs text-muted">Guessed from the column names. Change any that are wrong; they&apos;re used for the next Preview and Import.</p>
                      </details>
                    ) : null}
                    <div className="flex flex-wrap gap-2">
                      <button name="mode" value="preview" className="min-h-11 rounded-lg border border-line px-5 text-sm font-semibold">Preview</button>
                      <button name="mode" value="import" className="min-h-11 rounded-lg bg-brand px-5 text-sm font-semibold text-brand-fg">Import</button>
                    </div>
                    <p className="text-xs text-muted">Import only works for a file you just previewed with the same columns and options. Files with card numbers are refused. Up to 5 MB.</p>
                  </form>
                  <form action={saveZenPlannerConnectionAction} className="flex flex-wrap items-end gap-2 border-t border-line pt-3">
                    <div className="min-w-0 flex-1"><Field label="Card-update link for Zen Planner members" name="update_url" defaultValue={zpConn?.update_url ?? ""} placeholder="https://..." hint="Used for {update_link} in messages, e.g. your Zen Planner member portal." /></div>
                    <button className="min-h-11 rounded-lg border border-line px-4 text-sm font-semibold">Save link</button>
                  </form>
                </div>
                <div className="min-w-0 space-y-3">
                  <h3 className="text-sm font-semibold">Last {zpRun?.mode === "live" ? "import" : "preview"}</h3>
                  {!zpRun ? <p className="text-sm text-muted">No file yet.</p> : (
                    <>
                      <p className="text-sm">{zp.file} · {zp.file_kind === "balances" ? "past-due balances" : "declined payments"} · {dateFmt(zpRun.started_at, g.timezone, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} {zpRun.status === "succeeded" ? <Badge tone={zpRun.mode === "live" ? "ok" : "neutral"}>{zpRun.mode === "live" ? "imported" : "preview, nothing changed"}</Badge> : <Badge tone="bad">not usable</Badge>}</p>
                      {zp.problems?.length ? <ul className="list-disc pl-5 text-sm text-bad">{zp.problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
                      {zpRun.status === "succeeded" && (
                        <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm tabular-nums">
                          <dt className="text-muted">Rows read / used</dt><dd>{zp.rows} / {zp.rows_used}</dd>
                          <dt className="text-muted">Failed payments / overdue</dt><dd>{zp.failed_payments ?? 0} / {zp.overdue_balances ?? 0}</dd>
                          <dt className="text-muted">New billing issues</dt><dd>{zp.issues_created ?? 0}</dd>
                          <dt className="text-muted">Existing issues refreshed</dt><dd>{zp.issues_refreshed ?? 0}{zp.issues_reopened ? ` (${zp.issues_reopened} reopened)` : ""}</dd>
                          <dt className="text-muted">Issues resolved</dt><dd>{zp.issues_resolved ?? 0}{!zp.complete_file ? " (partial file: none)" : ""}</dd>
                          <dt className="text-muted">New members</dt><dd>{zp.members_created ?? 0}</dd>
                          <dt className="text-muted">Members updated</dt><dd>{zp.members_updated ?? 0} ({zp.members_linked_by_email ?? 0} linked by email)</dd>
                        </dl>
                      )}
                      {(zp.skipped_rows?.length || zp.skipped_detail?.length) ? (
                        <details className="text-xs"><summary className="cursor-pointer text-sm">Skipped ({(zp.skipped_count ?? 0) + (zp.skipped ?? 0)})</summary>
                          <ul className="mt-2 max-h-56 space-y-1 overflow-auto">
                            {zp.skipped_rows?.map((r) => <li key={`r${r.row}`}>Row {r.row}: {r.reason}</li>)}
                            {zp.skipped_detail?.map((r, i) => <li key={`p${i}`}>{r.ref}: {r.reason}</li>)}
                          </ul>
                        </details>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
            </Card>
          </div>
          <Card title="Mindbody API checks" className="lg:col-span-2">
            <p className="mb-3 text-sm text-muted">What this integration expects from Mindbody. None of it has been confirmed against a real Mindbody site yet. Live sync stays blocked until every required item is checked on a sandbox and marked verified (docs/MINDBODY_SETUP.md).</p>
            <Table head={["Check", "Endpoint (assumed)", "Used for", "Required", "Verified"]}>
              {MINDBODY_CAPABILITIES.map((c) => (
                <tr key={c.id}>
                  <td className="td text-sm">{c.label}<div className="text-xs text-muted">{c.note}</div></td>
                  <td className="td font-mono text-xs">{c.endpoint}</td>
                  <td className="td text-xs">{c.usedFor}</td>
                  <td className="td text-xs">{c.required ? "yes" : "optional"}</td>
                  <td className="td">{c.verified ? <Badge tone="ok">verified</Badge> : <Badge tone="warn">not yet</Badge>}</td>
                </tr>
              ))}
            </Table>
          </Card>
        </div>
      )}
    </>
  );
}

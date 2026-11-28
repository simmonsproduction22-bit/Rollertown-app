import { one, pageCtx, type SP } from "@/lib/ctx";
import { Badge, Bar, Card, Flash, PageHeader, Table, Tabs } from "@/components/ui";
import { dateFmt } from "@/lib/format";
import { importAction, matchCardsAction, migrationStatusAction, startMigrationAction, uploadMappingAction } from "@/app/actions/staff";
import { CopyButton } from "@/components/copy-button";
import { MIGRATION_STEPS, migrationInstructions, requestLetter, SOURCES, STATUS_LABEL, type MigrationSource, type MigrationStatus } from "@/lib/domain/card-migration";
import { canonicalFields, type ImportEntity } from "@/lib/import/presets";

export const metadata = { title: "Import & migration" };
const SYSTEMS = [["mindbody", "Mindbody"], ["zen_planner", "Zen Planner"], ["booksy", "Booksy"], ["gymdesk", "Gymdesk"], ["generic", "Other CSV"]];

export default async function ImportPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const tab = one(sp.tab) ?? "csv";
  const entity = (one(sp.entity) as ImportEntity) ?? "members";
  const { ctx } = await pageCtx("import.run");
  const [jobs, migs] = await Promise.all([
    ctx.store.list("import_jobs", { where: { gym_id: ctx.gym.id }, order: { column: "created_at", ascending: false } }),
    ctx.store.list("card_migrations", { where: { gym_id: ctx.gym.id }, order: { column: "created_at", ascending: false } }),
  ]);
  const current = migs.find((m) => m.status !== "completed" && m.status !== "failed") ?? null;
  const past = migs.filter((m) => m !== current);
  const recs = current ? await ctx.store.list("card_migration_records", { where: { migration_id: current.id } }) : [];
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: ctx.gym.timezone }).format(ctx.now());
  return (
    <>
      <PageHeader title="Import & migration" subtitle="Bring members, memberships, packages and attendance from your old system. Free, including card-on-file." />
      <Flash msg={one(sp.msg)} err={one(sp.err)} />
      <Tabs active={tab} tabs={[{ key: "csv", label: "CSV import", href: "/app/import" }, { key: "cards", label: "Card-on-file migration", href: "/app/import?tab=cards" }]} />
      {tab === "csv" ? (
        <div className="grid gap-6 lg:grid-cols-3">
          <Card className="lg:col-span-2" title="1. Choose what you're importing">
            <nav className="mb-4 flex flex-wrap gap-2">{(Object.keys(canonicalFields) as ImportEntity[]).map((e) => <a key={e} href={`/app/import?entity=${e}`} className={`rounded-full border px-3 py-1 text-sm ${e === entity ? "border-brand bg-brand/15" : "border-line"}`}>{e}</a>)}</nav>
            <form action={importAction} className="space-y-4" encType="multipart/form-data">
              <input type="hidden" name="entity" value={entity} />
              <label className="block"><span className="label">2. Source system (sets field-mapping presets)</span><select name="system" className="input">{SYSTEMS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
              <label className="block"><span className="label">3. Upload CSV export</span><input type="file" name="file" accept=".csv,text/csv" className="input py-2" /></label>
              <label className="block"><span className="label">…or paste CSV</span><textarea name="csv" rows={4} className="input py-2 font-mono text-xs" placeholder={"First Name,Last Name,Email\nAna,Silva,ana@example.com"} /></label>
              <fieldset><legend className="label">4. Field mapping (leave blank to auto-detect from headers)</legend>
                <div className="grid gap-2 sm:grid-cols-2">{canonicalFields[entity].map((f) => <label key={f.key} className="text-sm"><span className="text-muted">{f.label}{f.required ? " *" : ""}</span><input name={`map_${f.key}`} placeholder="Column header in your file" className="input min-h-9" /></label>)}</div>
              </fieldset>
              <button className="min-h-11 rounded-lg bg-brand px-5 font-semibold text-brand-fg">Validate & import</button>
              <p className="text-xs text-muted">Rows with problems are skipped and listed below with row numbers so you can fix and re-upload. Members are matched by email (re-importing updates instead of duplicating).</p>
            </form>
          </Card>
          <Card title="Where to find your export">
            <ul className="space-y-2 text-sm text-muted">
              <li><strong className="text-fg">Mindbody:</strong> Reports → Clients → Client Export; Sales → Pricing Options for packages.</li>
              <li><strong className="text-fg">Zen Planner:</strong> Reports → People → Export; Memberships report.</li>
              <li><strong className="text-fg">Booksy:</strong> Clients → Export to CSV.</li>
              <li><strong className="text-fg">Gymdesk:</strong> Members → Export.</li>
            </ul>
          </Card>
          <Card className="lg:col-span-3" title="Import history">
            <Table head={["Date", "Source", "Type", "Rows", "Imported", "Issues"]}>{jobs.map((j) => <tr key={j.id}><td className="td">{dateFmt(j.created_at, ctx.gym.timezone)}</td><td className="td">{j.source_system}</td><td className="td">{j.entity}</td><td className="td">{j.row_count}</td><td className="td">{j.imported_count}</td><td className="td text-xs text-muted">{(j.errors as { row: number; messages: string[] }[]).slice(0, 3).map((e) => `row ${e.row}: ${e.messages.join(", ")}`).join(" · ") || "-"}</td></tr>)}</Table>
          </Card>
        </div>
      ) : (
        <div className="space-y-6">
          {!current && (
            <Card title="Move your members' saved cards">
              <p className="mb-4 text-sm text-muted">Bring the cards your members already have on file, so they don&apos;t have to re-enter them. Card numbers go from your old processor straight to Stripe. They never pass through us or your email. This takes a few weeks and needs a few emails from you; we track each step here.</p>
              <form action={startMigrationAction} className="grid gap-3 sm:grid-cols-3">
                <label className="label">Old system<select name="source" className="input mt-1" defaultValue="mindbody">{(Object.keys(SOURCES) as MigrationSource[]).map((k) => <option key={k} value={k}>{SOURCES[k].label}</option>)}</select></label>
                <label className="label">Card processor (if you know it)<input name="processor" maxLength={120} className="input mt-1" placeholder="e.g. Mindbody Payments" /></label>
                <label className="label">About how many cards?<input name="cardsExpected" type="number" min={1} className="input mt-1" placeholder="optional" /></label>
                <div className="sm:col-span-3"><button className="min-h-11 rounded-lg bg-brand px-5 font-semibold text-brand-fg">Start migration</button></div>
              </form>
            </Card>
          )}
          {current && <MigrationCard m={current} recs={recs} letter={requestLetter({ gymName: ctx.gym.name, gymEmail: ctx.gym.email, gymPhone: ctx.gym.phone, source: current.source_system as MigrationSource, processor: current.source_processor, stripeAccountId: ctx.gym.stripe_account_id, cardsExpected: current.cards_expected, date: today })} />}
          {past.length > 0 && (
            <Card title="Earlier migrations">
              <Table head={["Started", "From", "Status", "Cards attached", "Notes"]}>{past.map((m) => <tr key={m.id}><td className="td">{dateFmt(m.created_at, ctx.gym.timezone)}</td><td className="td">{SOURCES[m.source_system as MigrationSource].label}</td><td className="td"><Badge tone={m.status === "completed" ? "ok" : "bad"}>{STATUS_LABEL[m.status]}</Badge></td><td className="td tabular-nums">{m.cards_imported}</td><td className="td whitespace-pre-line text-xs text-muted">{m.notes ?? "-"}</td></tr>)}</Table>
            </Card>
          )}
        </div>
      )}
    </>
  );
}

type Mig = Awaited<ReturnType<typeof import("@/lib/services/card-migrations").startCardMigration>>;
type Rec = { id: string; source_customer_id: string; email: string | null; status: string; error: string | null };
const NEXT: Partial<Record<MigrationStatus, { to: MigrationStatus; label: string }>> = {
  not_started: { to: "requested", label: "I've sent the letter" },
  requested: { to: "export_in_progress", label: "They've started the export" },
  export_in_progress: { to: "received", label: "Stripe has received it" },
};

function MigrationCard({ m, recs, letter }: { m: Mig; recs: Rec[]; letter: string }) {
  const src = SOURCES[m.source_system as MigrationSource];
  const step = MIGRATION_STEPS.indexOf(m.status);
  const next = NEXT[m.status];
  const open = recs.filter((r) => r.status !== "attached" && r.status !== "matched");
  return (
    <Card title={`Card migration from ${src.label} (${m.source_processor ?? src.processor})`} action={<Badge tone="warn">{STATUS_LABEL[m.status]}</Badge>}>
      <ol className="mb-5 grid gap-2 sm:grid-cols-6">{MIGRATION_STEPS.map((st, i) => <li key={st} className={`rounded-lg p-2 text-center text-xs ${step >= i ? "bg-ok/15 text-ok" : "bg-raised text-muted"}`} aria-current={step === i ? "step" : undefined}>{i + 1}. {STATUS_LABEL[st]}</li>)}</ol>

      <div className="grid gap-6 lg:grid-cols-2">
        <section>
          <h3 className="mb-2 font-semibold">What you need to do</h3>
          <ol className="list-decimal space-y-2 pl-5 text-sm text-muted">{migrationInstructions(m.source_system as MigrationSource).map((t) => <li key={t}>{t}</li>)}</ol>
          <div className="mt-4 flex flex-wrap gap-2">
            {next && <form action={migrationStatusAction}><input type="hidden" name="migrationId" value={m.id} /><input type="hidden" name="status" value={next.to} /><button className="min-h-11 rounded-lg bg-brand px-4 text-sm font-semibold text-brand-fg">{next.label}</button></form>}
          </div>
          <details className="mt-4"><summary className="cursor-pointer text-sm text-muted">It didn&apos;t work</summary>
            <form action={migrationStatusAction} className="mt-2 flex flex-wrap gap-2"><input type="hidden" name="migrationId" value={m.id} /><input type="hidden" name="status" value="failed" />
              <input name="note" required maxLength={500} className="input min-h-11 flex-1" placeholder="What happened? e.g. processor refused the export" aria-label="What went wrong" />
              <button className="min-h-11 rounded-lg border border-bad/50 px-4 text-sm text-bad">Mark failed</button></form>
            <p className="mt-1 text-xs text-muted">You can start a new migration afterwards. Members can always add a card themselves in the app.</p>
          </details>
          {m.notes && <p className="mt-3 whitespace-pre-line text-xs text-muted">{m.notes}</p>}
        </section>
        <section>
          <h3 className="mb-2 font-semibold">Request letter</h3>
          <textarea id="migration-letter" readOnly rows={12} className="input w-full py-2 font-mono text-xs" value={letter} aria-label="Request letter" />
          <div className="mt-2 flex flex-wrap gap-2"><CopyButton targetId="migration-letter" label="Copy letter" /><a className="inline-flex min-h-11 items-center rounded-lg border border-line px-4 text-sm" href={`/api/card-migrations/letter?id=${m.id}`}>Download .txt</a></div>
        </section>
      </div>

      {step >= 1 && (
        <section className="mt-6 border-t border-line pt-5">
          <h3 className="mb-2 font-semibold">Upload Stripe&apos;s mapping file</h3>
          <p className="mb-3 text-sm text-muted">The CSV Stripe sends when the transfer is done: old customer ID, new Stripe customer ID, new card ID and email. It has no card numbers. If a file has card numbers in it, we refuse it and don&apos;t save it.</p>
          <form action={uploadMappingAction} encType="multipart/form-data" className="flex flex-wrap items-end gap-3"><input type="hidden" name="migrationId" value={m.id} />
            <input type="file" name="file" accept=".csv,text/csv" className="input py-2" aria-label="Mapping file" />
            <button className="min-h-11 rounded-lg bg-brand px-4 text-sm font-semibold text-brand-fg">Upload & match</button></form>
        </section>
      )}

      {recs.length > 0 && (
        <section className="mt-6">
          <div className="mb-2 flex justify-between text-sm"><span>{m.cards_imported} of {m.cards_expected ?? recs.length} cards attached</span><span className="text-muted">{m.cards_unmatched} need attention</span></div>
          <Bar value={m.cards_imported} max={m.cards_expected ?? recs.length} tone="ok" />
          <form action={matchCardsAction} className="mt-3"><input type="hidden" name="migrationId" value={m.id} /><button className="min-h-11 rounded-lg border border-line px-4 text-sm">Re-run email matching</button></form>
          <details className="mt-4" open={open.length > 0 && open.length <= 10}><summary className="cursor-pointer text-sm font-medium">Need attention ({open.length})</summary>
            <p className="mt-1 text-xs text-muted">Fix the member&apos;s email (or old ID) on their profile so it matches, then re-run matching.</p>
            <ul className="mt-2 space-y-1 text-sm">{open.map((r) => <li key={r.id}>{r.source_customer_id} · {r.email ?? "no email"} · <Badge tone="warn">{r.status}</Badge>{r.error && <span className="ml-1 text-xs text-muted">{r.error}</span>}</li>)}</ul>
          </details>
        </section>
      )}
    </Card>
  );
}

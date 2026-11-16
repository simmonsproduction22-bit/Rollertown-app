/**
 * Imports a Zen Planner billing export (CSV) into billing issues, through the
 * same sync rules as every other source (see billing-sync.ts).
 *
 * Two steps, always:
 * 1. Preview (dry run): reads the file, shows the column mapping, what would be
 *    created/updated/resolved and every skipped row. Changes nothing.
 * 2. Import (live): only accepted for the exact file and mapping that was just
 *    previewed (matched by a hash), so nobody imports a file they haven't checked.
 *
 * Callers pass a ctx that can write billing_issues (elevate(ctx) after the
 * "integrations.manage" check).
 */
import { createHash } from "node:crypto";
import type { SyncRun } from "@/lib/data/types";
import { parseZenPlannerCsv, zenPlannerCsvSource, type ZpFileKind, type ZpMapping, type ZpParseResult } from "@/lib/integrations/zenplanner/csv-source";
import { AppError } from "@/lib/result";
import { runBillingSync, getConnection } from "./billing-sync";
import { audit, type Ctx } from "./context";

export const ZP_MAX_BYTES = 5 * 1024 * 1024;
/** A preview older than this must be redone before importing. */
const PREVIEW_TTL_MS = 2 * 60 * 60_000;

export function fileFingerprint(text: string, kind: ZpFileKind, mapping: ZpMapping, complete: boolean): string {
  const m = Object.keys(mapping).sort().map((k) => `${k}=${mapping[k as keyof ZpMapping]}`).join("|");
  return createHash("sha256").update(`${kind}\n${complete}\n${m}\n`).update(text).digest("hex");
}

export async function importZenPlannerFile(ctx: Ctx, input: {
  text: string; fileName: string; kind: ZpFileKind; mapping?: ZpMapping; complete: boolean; mode: "dry_run" | "live";
}): Promise<{ run: SyncRun; parsed: ZpParseResult }> {
  if (!input.text.trim()) throw new AppError("Choose the CSV file you exported from Zen Planner.", 400, "NO_FILE");
  if (Buffer.byteLength(input.text) > ZP_MAX_BYTES) throw new AppError("That file is larger than 5 MB. Export a shorter date range.", 400, "TOO_LARGE");

  const parsed = parseZenPlannerCsv(input.text, { kind: input.kind, mapping: input.mapping });
  const fingerprint = fileFingerprint(input.text, input.kind, parsed.mapping, input.complete);
  const now = ctx.now().toISOString();
  const fileStats = {
    file: input.fileName.slice(0, 120), file_kind: input.kind, headers: parsed.headers.slice(0, 80), mapping: parsed.mapping,
    rows: parsed.rows, rows_used: parsed.used, skipped_rows: parsed.skipped.slice(0, 50), skipped_count: parsed.skipped.length,
    problems: parsed.problems, complete_file: input.complete, fingerprint,
  };

  let conn = await getConnection(ctx, "zenplanner");
  if (!conn) conn = await ctx.store.insert("integration_connections", { gym_id: ctx.gym.id, provider: "zenplanner", status: "pending_activation", sync_mode: "off", created_at: now, updated_at: now });

  if (parsed.problems.length) {
    // Keep the headers so staff can pick the right columns, but change nothing.
    const run = await ctx.store.insert("sync_runs", { gym_id: ctx.gym.id, source: "zenplanner", mode: "dry_run", trigger: "manual", status: "failed", stats: fileStats, error: parsed.problems.join(" "), started_by: ctx.actor.userId, started_at: now, finished_at: now, created_at: now });
    return { run, parsed };
  }

  if (input.mode === "live") {
    const preview = await ctx.store.first("sync_runs", { where: { gym_id: ctx.gym.id, source: "zenplanner", mode: "dry_run", status: "succeeded" }, order: { column: "started_at", ascending: false } });
    const ok = preview && (preview.stats as { fingerprint?: string }).fingerprint === fingerprint && ctx.now().getTime() - Date.parse(preview.started_at) < PREVIEW_TTL_MS;
    if (!ok) throw new AppError("Preview this exact file (same columns and options) before importing it.", 409, "PREVIEW_FIRST");
  }

  const run = await runBillingSync(ctx, {
    source: "zenplanner", trigger: "manual", mode: input.mode,
    sourceImpl: zenPlannerCsvSource(parsed, input.complete),
    resolveKinds: [input.kind === "declined" ? "failed_payment" : "overdue_balance"],
    extraStats: fileStats,
  });
  if (input.mode === "live" && run.status === "succeeded") await audit(ctx, "integrations.zenplanner.import", "sync_runs", run.id, { file: fileStats.file, kind: input.kind, rows: parsed.rows });
  return { run, parsed };
}

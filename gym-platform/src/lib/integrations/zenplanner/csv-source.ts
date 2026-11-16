/**
 * Zen Planner as a billing source, fed by a CSV report exported from Zen
 * Planner. No Zen Planner API is called, so nothing here depends on API access.
 *
 * Column names are matched by guesses (common header wording) and every guess
 * is shown to staff in a preview, where they can change it before importing.
 * Nothing about Zen Planner's export format is assumed to be fixed.
 *
 * Staff choose what the file is:
 * - "declined": a list of declined/failed payments. If a status column is
 *   mapped, only rows whose status reads as a failure count; otherwise every
 *   row counts, because staff said the file is a declined-payments report.
 * - "balances": a list of amounts owed (past due). Each person with a positive
 *   amount becomes an overdue balance, never a failed payment.
 *
 * Files that look like they contain card numbers are refused outright.
 */
import Papa from "papaparse";
import type { BillingFacts } from "@/lib/domain/billing-issues";
import type { SourceClient, SourceRecord, SourceSnapshot } from "@/lib/domain/billing-sync";
import { containsCardData } from "@/lib/domain/card-migration";
import type { BillingSource } from "../billing-source";

export type ZpFileKind = "declined" | "balances";
export const ZP_FIELDS = [
  { key: "person_id", label: "Zen Planner person ID", guesses: ["person id", "personid", "member id", "id"] },
  { key: "first_name", label: "First name", guesses: ["first name", "firstname", "first"] },
  { key: "last_name", label: "Last name", guesses: ["last name", "lastname", "last"] },
  { key: "full_name", label: "Full name (if no first/last)", guesses: ["name", "full name", "member", "member name", "person", "customer"] },
  { key: "email", label: "Email", guesses: ["email", "email address", "e mail", "primary email"] },
  { key: "phone", label: "Phone", guesses: ["mobile phone", "cell phone", "mobile", "cell", "phone", "phone number", "primary phone"] },
  { key: "amount", label: "Amount", guesses: ["amount", "amount due", "balance", "balance due", "past due", "past due amount", "total", "amount owed", "outstanding"] },
  { key: "date", label: "Date", guesses: ["date", "bill date", "billing date", "transaction date", "payment date", "due date", "failed date"] },
  { key: "status", label: "Payment status", guesses: ["status", "payment status", "transaction status", "result"] },
  { key: "membership", label: "Membership", guesses: ["membership", "membership template", "membership name", "plan", "program"] },
] as const;
export type ZpField = (typeof ZP_FIELDS)[number]["key"];
export type ZpMapping = Partial<Record<ZpField, string>>;

const normH = (h: string) => h.toLowerCase().replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();

/** Best guess {field: header}. Each header is used at most once. */
export function guessMapping(headers: readonly string[]): ZpMapping {
  const byNorm = new Map(headers.map((h) => [normH(h), h]));
  const used = new Set<string>();
  const out: ZpMapping = {};
  for (const f of ZP_FIELDS) {
    const hit = f.guesses.find((g) => byNorm.has(g) && !used.has(byNorm.get(g)!));
    if (hit) { out[f.key] = byNorm.get(hit)!; used.add(byNorm.get(hit)!); }
  }
  // "name" alone shouldn't double up when first/last were found.
  if (out.first_name && out.last_name) delete out.full_name;
  return out;
}

/** A status that clearly reads as a failed charge. Anything else is not treated as one. */
export const DECLINED_STATUS = /(declin|fail|reject|error|insufficient|nsf|returned|chargeback|unsuccessful|denied)/i;

/** "$1,234.50", "1234.5", "(45.00)" → integer cents (parentheses = negative). */
export function parseAmount(v: string | undefined): number | null {
  if (!v) return null;
  const s = v.trim();
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s.replace(/[$\s]/g, ""));
  const n = Number(s.replace(/[()$,\s-]/g, ""));
  if (!Number.isFinite(n) || s.replace(/[()$,\s-]/g, "") === "") return null;
  return Math.round(n * 100) * (neg ? -1 : 1);
}

/** ISO yyyy-mm-dd from yyyy-mm-dd, m/d/yyyy or m/d/yy (US order). Null if unclear. */
export function parseDate(v: string | undefined): string | null {
  if (!v) return null;
  const s = v.trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return iso(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\b/);
  if (m) return iso(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[1], +m[2]);
  return null;
}
function iso(y: number, mo: number, d: number): string | null {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCMonth() !== mo - 1) return null;
  return dt.toISOString().slice(0, 10);
}

export function normalizePhone(p: string | null): string | null {
  if (!p) return null;
  const digits = p.replace(/\D/g, "");
  if (/^\+[1-9]\d{7,14}$/.test(p.replace(/[^\d+]/g, ""))) return p.replace(/[^\d+]/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return p.trim();
}

export interface ZpParseResult {
  headers: string[];
  mapping: ZpMapping;
  rows: number;
  used: number;
  skipped: { row: number; reason: string }[];
  /** Blocking problems: nothing can be imported until fixed. */
  problems: string[];
  records: SourceRecord[];
}

export function parseZenPlannerCsv(text: string, opts: { kind: ZpFileKind; mapping?: ZpMapping }): ZpParseResult {
  const res = Papa.parse<Record<string, string>>(text.replace(/^﻿/, "").trim(), { header: true, skipEmptyLines: "greedy" });
  const headers = (res.meta.fields ?? []).filter((h) => h.trim() !== "");
  const raw = res.data.slice(0, 20_000);
  const out: ZpParseResult = { headers, mapping: {}, rows: raw.length, used: 0, skipped: [], problems: [], records: [] };
  if (!headers.length || !raw.length) { out.problems.push("The file is empty or isn't a CSV with a header row."); return out; }
  if (containsCardData(headers, raw)) { out.problems.push("This file looks like it contains card numbers. Export the report without card details and try again. Nothing was read."); return out; }

  const mapping: ZpMapping = { ...guessMapping(headers), ...Object.fromEntries(Object.entries(opts.mapping ?? {}).filter(([, h]) => h === "" || headers.includes(h as string))) };
  for (const k of Object.keys(mapping) as ZpField[]) if (!mapping[k]) delete mapping[k];
  out.mapping = mapping;
  if (!mapping.amount) out.problems.push("Pick the column that holds the amount.");
  if (!mapping.person_id && !mapping.email) out.problems.push("Pick a Zen Planner person ID column or an email column, so people can be matched.");
  if (out.problems.length) return out;

  const get = (r: Record<string, string>, f: ZpField) => { const h = mapping[f]; const v = h ? r[h] : undefined; return v === undefined ? "" : String(v).trim(); };
  const people = new Map<string, { client: SourceClient; membership: string | null; failed: Map<string, BillingFacts["failedPayments"][number]>; owed: number }>();

  raw.forEach((r, idx) => {
    const row = idx + 2; // header is row 1
    const amount = parseAmount(get(r, "amount"));
    if (amount === null) { out.skipped.push({ row, reason: "no readable amount" }); return; }
    const status = get(r, "status");
    if (opts.kind === "declined" && mapping.status && !DECLINED_STATUS.test(status)) { out.skipped.push({ row, reason: `status "${status || "blank"}" isn't a failed payment` }); return; }
    if (opts.kind === "balances" && amount <= 0) { out.skipped.push({ row, reason: "nothing owed" }); return; }
    if (opts.kind === "declined" && amount === 0) { out.skipped.push({ row, reason: "zero amount" }); return; }

    let first = get(r, "first_name"), last = get(r, "last_name");
    if (!first && !last && get(r, "full_name")) {
      const full = get(r, "full_name");
      if (full.includes(",")) { const [l, f] = full.split(",", 2); last = l.trim(); first = (f ?? "").trim(); }
      else { const parts = full.split(/\s+/); first = parts.shift() ?? ""; last = parts.join(" "); }
    }
    const email = get(r, "email") || null;
    const pid = get(r, "person_id");
    const key = pid || (email ? `email:${email.toLowerCase()}` : "");
    if (!key) { out.skipped.push({ row, reason: "no person ID or email" }); return; }

    const p = people.get(key) ?? { client: { externalId: pid, firstName: first, lastName: last, email, phone: normalizePhone(get(r, "phone") || null), active: null, emailOptOut: null, smsOptOut: null }, membership: get(r, "membership") || null, failed: new Map(), owed: 0 };
    p.membership ??= get(r, "membership") || null;
    if (opts.kind === "declined") {
      const on = parseDate(get(r, "date"));
      const cents = Math.abs(amount);
      // The same person, date and amount twice in one export is one failed charge listed twice.
      const id = `zp:${key}:${on ?? "nodate"}:${cents}`;
      if (p.failed.has(id)) { out.skipped.push({ row, reason: "duplicate of an earlier row" }); return; }
      p.failed.set(id, { externalId: id, amountCents: cents, occurredOn: on, status: status || "Declined", detail: null });
    } else {
      p.owed += amount;
    }
    people.set(key, p);
    out.used++;
  });

  out.records = [...people.values()].map((p) => ({
    client: p.client, localMemberId: null, membershipName: p.membership,
    facts: opts.kind === "declined" ? { failedPayments: [...p.failed.values()], balanceOwedCents: null } : { failedPayments: [], balanceOwedCents: p.owed },
  }));
  return out;
}

/** A source over an already-parsed file. `complete` = staff confirmed the file lists everything currently outstanding of that kind. */
export function zenPlannerCsvSource(parsed: ZpParseResult, complete: boolean): BillingSource {
  return {
    name: "zenplanner",
    async snapshot(): Promise<SourceSnapshot> {
      const warnings = parsed.skipped.length ? [`${parsed.skipped.length} row(s) skipped (see preview).`] : [];
      return { complete: complete && !parsed.problems.length, records: parsed.records, warnings };
    },
  };
}

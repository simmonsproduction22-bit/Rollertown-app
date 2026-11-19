/**
 * Pure rules for texting people: phone matching, opt-out keywords and quiet
 * hours. No I/O, so they're easy to test.
 */

/** "+1 (555) 777-0101", "555.777.0101", "15557770101" → "+15557770101". Unparseable → null. */
export function normalizePhone(v: string | null | undefined): string | null {
  const raw = String(v ?? "").trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  if (raw.startsWith("+")) return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

export const samePhone = (a: string | null | undefined, b: string | null | undefined): boolean => {
  const x = normalizePhone(a), y = normalizePhone(b);
  return x !== null && x === y;
};

/**
 * Carrier-standard opt-out and opt-in keywords. The whole message must be the
 * keyword ("stop" in a sentence is not an opt-out), matching how carriers and
 * Twilio's default opt-out handling treat them.
 */
const STOP_WORDS = ["stop", "stopall", "unsubscribe", "cancel", "end", "quit", "optout", "revoke"];
const START_WORDS = ["start", "unstop", "yes"];
const word = (body: string) => body.trim().toLowerCase().replace(/[.!\s]+$/g, "");
export const isStopKeyword = (body: string) => STOP_WORDS.includes(word(body));
export const isStartKeyword = (body: string) => START_WORDS.includes(word(body));

/** Hour of day (0-23) at `now` in an IANA time zone. */
export function localHour(now: Date, timeZone: string): number {
  const h = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).format(now);
  return Number(h) % 24;
}

/** True inside the quiet window. Handles windows that cross midnight (21 → 8). start === end means no quiet hours. */
export function isQuietHours(now: Date, timeZone: string, q: { start: number; end: number }): boolean {
  if (q.start === q.end) return false;
  const h = localHour(now, timeZone);
  return q.start < q.end ? h >= q.start && h < q.end : h >= q.start || h < q.end;
}

/** Fills {gym_name}, {first_name} in a short text. Unknown placeholders are left as typed. */
export function fillSimple(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{?\s*([a-z_]+)\s*\}?\}/gi, (whole, k: string) => (k.toLowerCase() in vars ? vars[k.toLowerCase()] : whole));
}

/** Display name for a lead whose name we don't know yet (missed call, unknown texter). */
export function leadDisplayName(l: { first_name: string; last_name: string | null; phone: string | null }): string {
  if (l.first_name === "Unknown" && !l.last_name) return l.phone ? `Unknown caller ${formatPhone(l.phone)}` : "Unknown caller";
  return `${l.first_name} ${l.last_name ?? ""}`.trim();
}

/** +15557770101 → (555) 777-0101 for US numbers; others unchanged. */
export function formatPhone(p: string | null | undefined): string {
  if (!p) return "";
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(p);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : p;
}

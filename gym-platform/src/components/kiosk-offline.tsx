"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { kioskOfflineSyncAction } from "@/app/actions/member";

type Scan = { token: string; at: string };
type Report = { done: { name: string; at: string }[]; late: { name: string; at: string }[]; skipped: { at: string; reason: string }[] };
const KEY = "gp_kiosk_offline_scans";
const MAX = 200;
const looksLikeCode = (t: string) => /^[0-9a-f-]{36}\.\d{8}\.[\w-]{10,40}$/i.test(t);

function load(): Scan[] {
  try { const v = JSON.parse(localStorage.getItem(KEY) ?? "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}
function save(q: Scan[]) {
  try { localStorage.setItem(KEY, JSON.stringify(q.slice(-MAX))); } catch { /* storage unavailable: the scan is shown but not kept */ }
}
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/**
 * Keeps the kiosk useful with no internet. While offline, a scanned member
 * code is saved on this device instead of being sent. When the connection
 * returns the saved scans are sent together: scans from the last two hours
 * are checked in as of the time they were scanned, older ones are listed for
 * the front desk to check in by hand. Typing a name needs the internet.
 */
export function KioskOffline({ formId }: { formId: string }) {
  const [online, setOnline] = useState(true);
  const [waiting, setWaiting] = useState(0);
  const [note, setNote] = useState<string | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const busy = useRef(false);

  const send = useCallback(async () => {
    const queue = load();
    if (busy.current || !queue.length || !navigator.onLine) return;
    busy.current = true;
    try {
      const r = await kioskOfflineSyncAction(queue);
      if ("error" in r) { setNote(`Saved check-ins not sent yet: ${r.error}`); return; }
      // Only drop what was sent: a scan saved during the request stays.
      const sent = new Set(queue.map((s) => s.token + s.at));
      const rest = load().filter((s) => !sent.has(s.token + s.at));
      save(rest); setWaiting(rest.length); setNote(null); setReport(r);
    } catch {
      setNote("Saved check-ins not sent yet. They will be sent when the connection is steady.");
    } finally { busy.current = false; }
  }, []);

  useEffect(() => {
    setOnline(navigator.onLine); setWaiting(load().length);
    const up = () => { setOnline(true); void send(); };
    const down = () => setOnline(false);
    window.addEventListener("online", up); window.addEventListener("offline", down);
    void send();
    // Tablets without a built-in code reader need the fallback reader on the device before the internet drops.
    if (!("BarcodeDetector" in window)) void import("jsqr").catch(() => {});
    return () => { window.removeEventListener("online", up); window.removeEventListener("offline", down); };
  }, [send]);

  // While offline, catch the QR form before it is sent and save the code instead.
  useEffect(() => {
    const onSubmit = (e: Event) => {
      const form = document.getElementById(formId) as HTMLFormElement | null;
      if (!form || e.target !== form || navigator.onLine) return;
      e.preventDefault(); e.stopPropagation();
      const input = form.querySelector<HTMLInputElement>('input[name="token"]');
      const token = (input?.value ?? "").trim();
      if (input) input.value = "";
      if (!looksLikeCode(token)) { setNote("That is not a member code. Scan the code from the member app."); return; }
      const q = [...load(), { token, at: new Date().toISOString() }];
      save(q); setWaiting(q.length); setReport(null);
      setNote("Saved. You will be checked in when the internet is back.");
    };
    // On window, capture phase: ahead of the page's own form handling.
    window.addEventListener("submit", onSubmit, true);
    return () => window.removeEventListener("submit", onSubmit, true);
  }, [formId]);

  if (online && !waiting && !note && !report) return null;
  return (
    <div className="mt-6 grid gap-2 rounded-xl border border-line bg-surface p-4 text-sm" role="status" aria-live="polite" data-kiosk-offline>
      {!online && <p className="font-semibold" data-offline-banner>No internet. Scan your code and it will be saved. Typing a name needs the internet.</p>}
      {note && <p data-offline-note>{note}</p>}
      {waiting > 0 && <p className="text-muted" data-offline-waiting>{waiting} saved {waiting === 1 ? "check-in" : "check-ins"} waiting to send.</p>}
      {report && (
        <div className="grid gap-1" data-offline-report>
          {report.done.length > 0 && <p className="text-ok">Checked in from saved scans: {report.done.map((d) => `${d.name} (${time(d.at)})`).join(", ")}.</p>}
          {report.late.length > 0 && <p className="text-warn">Front desk: these scans were more than 2 hours old and were not counted. Check them in by hand if they attended: {report.late.map((d) => `${d.name} (${time(d.at)})`).join(", ")}.</p>}
          {report.skipped.length > 0 && <p className="text-muted">{report.skipped.length} saved {report.skipped.length === 1 ? "scan was" : "scans were"} not counted: {[...new Set(report.skipped.map((s) => s.reason))].join(" ")}</p>}
          <button type="button" onClick={() => setReport(null)} className="justify-self-start text-xs text-muted underline">Dismiss</button>
        </div>
      )}
    </div>
  );
}

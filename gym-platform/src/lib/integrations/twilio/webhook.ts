import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { env, isDemoMode } from "@/lib/env";

/**
 * Twilio signs each webhook: base64(HMAC-SHA1(auth token, full URL + POST
 * params sorted by name, each as name+value)), sent as X-Twilio-Signature.
 * Behind a proxy the URL the app sees can differ from the one Twilio called,
 * so the public URL (NEXT_PUBLIC_APP_URL + path + query) is accepted too.
 */
export function twilioSignature(url: string, params: Record<string, string>, token: string): string {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  return createHmac("sha1", token).update(data).digest("base64");
}

export type TwilioCheck = { ok: true; params: Record<string, string> } | { ok: false; status: number; reason: string };

export async function verifyTwilioRequest(req: Request): Promise<TwilioCheck> {
  const form = await req.formData();
  const params = Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)]));
  if (!env.twilioToken) {
    // Without a token we can't tell Twilio from anyone else: demo mode only.
    return isDemoMode() ? { ok: true, params } : { ok: false, status: 501, reason: "Twilio not configured" };
  }
  const u = new URL(req.url);
  const candidates = [req.url, `${env.appUrl.replace(/\/$/, "")}${u.pathname}${u.search}`];
  const got = Buffer.from(req.headers.get("x-twilio-signature") ?? "");
  const ok = candidates.some((url) => {
    const want = Buffer.from(twilioSignature(url, params, env.twilioToken));
    return want.length === got.length && timingSafeEqual(want, got);
  });
  return ok ? { ok: true, params } : { ok: false, status: 403, reason: "bad signature" };
}

import "server-only";
import { env, isDemoMode } from "@/lib/env";
import { log } from "@/lib/log";

export interface SmsResult {
  readonly providerId: string;
  readonly status: "sent" | "queued" | "failed";
  readonly error?: string;
}

/** Twilio-style SMS abstraction. Swap providers without touching callers. */
export interface SmsProvider {
  readonly name: string;
  /** `from` is the gym's own number; without one, TWILIO_FROM_NUMBER. */
  send(to: string, body: string, from?: string, statusCallback?: string): Promise<SmsResult>;
  /** The provider's current status for a sent text, or null when it can't say. */
  fetchStatus(providerId: string): Promise<{ status: string; errorCode: string | null } | null>;
}

const E164 = /^\+[1-9]\d{7,14}$/;

class ConsoleSms implements SmsProvider {
  readonly name = "console";
  async send(to: string, body: string, from?: string): Promise<SmsResult> {
    const real = !isDemoMode() && process.env.NODE_ENV === "production";
    // Message text can hold personal details (names, payment links): on a real server log its length only.
    log.info("sms.stub", real ? { chars: body.length } : { to, from: from ?? env.twilioFrom, body });
    // A real gym must never be told a text went out when it didn't.
    if (real) return { providerId: "", status: "failed", error: "Texting isn't set up yet." };
    return { providerId: `stub_${crypto.randomUUID().slice(0, 8)}`, status: "sent" };
  }
  async fetchStatus(): Promise<null> {
    return null;
  }
}

class TwilioSms implements SmsProvider {
  readonly name = "twilio";
  async send(to: string, body: string, from?: string, statusCallback?: string): Promise<SmsResult> {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${env.twilioSid}/Messages.json`;
    let res: Response;
    try {
      res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${env.twilioSid}:${env.twilioToken}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ To: to, From: from || env.twilioFrom, Body: body, ...(statusCallback ? { StatusCallback: statusCallback } : {}) }),
      });
    } catch (e) {
      // Network trouble must not break the booking, sale or scheduled run that wanted to send this.
      log.warn("sms.twilio_unreachable", { error: e instanceof Error ? e.message : String(e) });
      return { providerId: "", status: "failed", error: "Could not reach the texting service" };
    }
    const json = (await res.json().catch(() => ({}))) as { sid?: string; message?: string };
    if (!res.ok) {
      log.warn("sms.twilio_failed", { status: res.status });
      return { providerId: "", status: "failed", error: json.message ?? "SMS failed" };
    }
    return { providerId: json.sid ?? "", status: "queued" };
  }
  /** Fetch one Message resource (GET .../Messages/{Sid}.json): its status and error_code. */
  async fetchStatus(sid: string): Promise<{ status: string; errorCode: string | null } | null> {
    if (!/^(SM|MM)[0-9a-f]{32}$/.test(sid)) return null;
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.twilioSid}/Messages/${sid}.json`, {
      headers: { Authorization: `Basic ${Buffer.from(`${env.twilioSid}:${env.twilioToken}`).toString("base64")}` },
    });
    if (!res.ok) {
      log.warn("sms.twilio_status_failed", { status: res.status });
      return null;
    }
    const json = (await res.json()) as { status?: string; error_code?: number | string | null };
    return json.status ? { status: json.status, errorCode: json.error_code == null ? null : String(json.error_code) } : null;
  }
}

export function smsProvider(): SmsProvider {
  return env.smsProvider === "twilio" && env.twilioSid && env.twilioToken ? new TwilioSms() : new ConsoleSms();
}

/** `statusCallback`: where Twilio reports delivered / undelivered / failed for this text. */
export async function sendSms(to: string, body: string, from?: string, statusCallback?: string): Promise<SmsResult> {
  if (from && !E164.test(from)) return { providerId: "", status: "failed", error: "Invalid sending number" };
  if (!E164.test(to)) return { providerId: "", status: "failed", error: "Invalid phone number" };
  if (body.length === 0 || body.length > 1600) return { providerId: "", status: "failed", error: "Message must be 1–1600 characters" };
  return smsProvider().send(to, body, from, statusCallback);
}

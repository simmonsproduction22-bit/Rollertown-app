import "server-only";
import { env, isDemoMode } from "@/lib/env";
import { log } from "@/lib/log";

export interface EmailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly attachments?: { filename: string; content: string /* base64 */ }[];
}

export interface EmailProvider {
  readonly name: string;
  send(msg: EmailMessage): Promise<{ id: string; status: "sent" | "failed"; error?: string }>;
}

class ConsoleEmail implements EmailProvider {
  readonly name = "console";
  async send(msg: EmailMessage) {
    log.info("email.stub", { to: msg.to, subject: msg.subject });
    // Demo and local work pretend to send. A real gym must never be told an email went out when it didn't.
    if (!isDemoMode() && process.env.NODE_ENV === "production") return { id: "", status: "failed" as const, error: "Email sending isn't set up yet." };
    return { id: `stub_${crypto.randomUUID().slice(0, 8)}`, status: "sent" as const };
  }
}

class ResendEmail implements EmailProvider {
  readonly name = "resend";
  async send(msg: EmailMessage) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${env.resendKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: env.emailFrom, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html, attachments: msg.attachments }),
      });
      const json = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
      return res.ok ? { id: json.id ?? "", status: "sent" as const } : { id: "", status: "failed" as const, error: json.message ?? `Email service answered ${res.status}` };
    } catch (e) {
      // Network trouble must not break the sale, booking or scheduled run that wanted to send this.
      return { id: "", status: "failed" as const, error: e instanceof Error ? e.message : "Email service unreachable" };
    }
  }
}

export function emailProvider(): EmailProvider {
  return env.emailProvider === "resend" && env.resendKey ? new ResendEmail() : new ConsoleEmail();
}

export function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => vars[k] ?? "");
}

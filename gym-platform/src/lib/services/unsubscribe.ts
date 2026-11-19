/**
 * One-click-safe email unsubscribe for leads: every automated email to a lead
 * carries a signed link. The page asks for a button press (so link scanners
 * in mail filters don't unsubscribe people by visiting it).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { AppError } from "@/lib/result";
import { addLeadActivity, stopLeadAutomations } from "./comms";
import { mustGet, type Ctx } from "./context";

// Set WEBHOOK_SIGNING_SECRET in production; the fallback only keeps demo mode working.
const secret = () => env.webhookSigningSecret || "dev-only-unsubscribe-secret";
const sign = (leadId: string) => createHmac("sha256", secret()).update(`unsub.${leadId}`).digest("base64url").slice(0, 22);

export const unsubscribeToken = (leadId: string) => `${leadId}.${sign(leadId)}`;

export function verifyUnsubscribeToken(token: string): string {
  const [leadId, sig] = String(token).split(".");
  if (!leadId || !sig || !/^[0-9a-f-]{36}$/i.test(leadId)) throw new AppError("This unsubscribe link isn't valid.", 400, "BAD_TOKEN");
  const want = Buffer.from(sign(leadId)), got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) throw new AppError("This unsubscribe link isn't valid.", 400, "BAD_TOKEN");
  return leadId;
}

export const unsubscribeUrl = (leadId: string) => `${env.appUrl.replace(/\/$/, "")}/u/${unsubscribeToken(leadId)}`;

/** The footer every automated email to a lead ends with: who sent it, where they are, how to stop. */
export async function leadEmailFooter(ctx: Ctx, leadId: string): Promise<string> {
  const locs = await ctx.store.list("locations", { where: { gym_id: ctx.gym.id } });
  const loc = locs.find((l) => l.is_primary) ?? locs[0];
  const address = loc ? [loc.address, loc.city, [loc.region, loc.postal].filter(Boolean).join(" ")].filter(Boolean).join(", ") : "";
  return `\n\n--\n${ctx.gym.name}${address ? `\n${address}` : ""}\nDon't want these emails? Unsubscribe: ${unsubscribeUrl(leadId)}`;
}

/** Stops automated emails to this lead. Texts are separate (STOP). Ends their sequences only if they had no phone to text. */
export async function unsubscribeLeadEmail(ctx: Ctx, leadId: string): Promise<{ gymName: string; already: boolean }> {
  const lead = await mustGet(ctx, "leads", leadId);
  if (lead.email_opt_out) return { gymName: ctx.gym.name, already: true };
  await ctx.store.update("leads", lead.id, { email_opt_out: true });
  await addLeadActivity(ctx, lead.id, "opt_out", { body: "Unsubscribed from emails (link in an email)" });
  if (!lead.phone || lead.sms_opt_out) await stopLeadAutomations(ctx, lead.id, "Opted out (email unsubscribe)");
  return { gymName: ctx.gym.name, already: false };
}

"use server";
import { runAction } from "@/lib/ctx";
import { AppError } from "@/lib/result";
import { logCallback } from "@/lib/services/calls";
import { sendThreadMessage, threadFor } from "@/lib/services/comms";
import { mustGet } from "@/lib/services/context";

const s = (f: FormData, k: string) => String(f.get(k) ?? "").trim();

/** Text back a missed caller from the Today screen and log it as a call-back attempt ("texted"). */
export async function textMissedCallerAction(f: FormData) {
  await runAction("leads.manage", "/app/today", async (ctx) => {
    const call = await mustGet(ctx, "call_events", s(f, "callId"));
    if (!call.lead_id && !call.member_id) throw new AppError("There's no lead or member for this number yet. Call them back instead.", 400, "NO_CONTACT");
    const thread = await threadFor(ctx, call.member_id ? { memberId: call.member_id } : { leadId: call.lead_id! });
    await sendThreadMessage(ctx, { threadId: thread.id, body: s(f, "body") });
    await logCallback(ctx, { callId: call.id, outcome: "texted" });
    return "Text sent. The call stays on the list until someone reaches them.";
  });
}

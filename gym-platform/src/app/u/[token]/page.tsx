import { one, type SP } from "@/lib/ctx";
import { Card } from "@/components/ui";
import { serviceStore } from "@/lib/data";
import { unsubscribeAction } from "@/app/actions/member";
import { verifyUnsubscribeToken } from "@/lib/services/unsubscribe";

export const dynamic = "force-dynamic";
export const metadata = { title: "Unsubscribe", robots: { index: false } };

const mask = (email: string) => email.replace(/^(.)(.*)(@.*)$/, (_, a: string, b: string, c: string) => `${a}${"•".repeat(Math.min(6, b.length))}${c}`);

/** Linked from every automated email to a lead. A button press, not the visit, unsubscribes. */
export default async function UnsubscribePage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: SP }) {
  const { token } = await params;
  const sp = await searchParams;
  let lead = null, gymName = "";
  try {
    const store = await serviceStore();
    lead = await store.get("leads", verifyUnsubscribeToken(decodeURIComponent(token)));
    if (lead) gymName = (await store.get("gyms", lead.gym_id))?.name ?? "";
  } catch { lead = null; }
  const done = one(sp.done) === "1" || lead?.email_opt_out;
  const err = one(sp.err);
  return (
    <main id="main" className="mx-auto max-w-lg px-4 py-16">
      <Card title={!lead ? "Link not valid" : done ? "You're unsubscribed" : "Unsubscribe from emails"}>
        {!lead && <p className="text-sm text-muted">This unsubscribe link isn&apos;t valid. If you keep getting emails you don&apos;t want, reply to one and ask to be removed.</p>}
        {lead && done && <p role="status" className="text-sm">{gymName} won&apos;t send automated emails to {lead.email ? mask(lead.email) : "you"} any more. To stop texts too, reply STOP to any text.</p>}
        {lead && !done && (
          <form action={unsubscribeAction} className="space-y-3 text-sm">
            <input type="hidden" name="token" value={decodeURIComponent(token)} />
            <p>Stop automated emails from <b>{gymName}</b> to {lead.email ? mask(lead.email) : "this address"}?</p>
            {err && <p role="alert" className="text-bad">{err}</p>}
            <button className="min-h-11 rounded-lg bg-brand px-4 font-semibold text-brand-fg">Unsubscribe</button>
          </form>
        )}
      </Card>
    </main>
  );
}

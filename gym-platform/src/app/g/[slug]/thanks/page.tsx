import { brandVars } from "@/lib/domain/brand";
import Link from "next/link";
import { one, publicCtx, type SP } from "@/lib/ctx";
import { Card } from "@/components/ui";
import { money } from "@/lib/format";
import { publicPurchaseStatus } from "@/lib/services/public-checkout";

export const dynamic = "force-dynamic";
export const metadata = { title: "Thanks" };

/** Where Stripe sends the buyer after the Payment Element. The webhook does the settling. */
export default async function ThanksPage({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: SP }) {
  const { slug } = await params;
  const sp = await searchParams;
  const ctx = await publicCtx(slug);
  const st = await publicPurchaseStatus(ctx, one(sp.t) ?? "");
  const redirect = one(sp.redirect_status);
  const title = st?.status === "succeeded" ? "You're all set" : redirect === "failed" || st?.status === "failed" ? "Payment didn't go through" : "Payment received";
  return (
    <main id="main" className="mx-auto max-w-lg px-4 py-16" style={brandVars(ctx.gym.brand_color) as React.CSSProperties}>
      <Card title={title}>
        {!st && <p className="text-sm text-muted">We couldn&apos;t find that purchase. If you were charged, check your email for a receipt or contact {ctx.gym.name}.</p>}
        {st?.status === "succeeded" && <p className="text-sm">{st.description}: {money(st.totalCents)} paid. Receipt {st.receipt}. A copy is on its way to your email.</p>}
        {st && st.status === "pending" && redirect !== "failed" && <p role="status" className="text-sm">We&apos;re confirming your payment with the bank. This usually takes a few seconds. Refresh this page, or watch for your email receipt.</p>}
        {st && (st.status === "failed" || redirect === "failed") && <p className="text-sm text-bad">Your card wasn&apos;t charged. Go back and try another card.</p>}
        <Link href={`/g/${slug}`} className="mt-4 inline-block text-sm underline">Back to {ctx.gym.name}</Link>
      </Card>
    </main>
  );
}

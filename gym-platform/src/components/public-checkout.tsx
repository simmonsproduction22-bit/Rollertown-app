"use client";
import { useMemo, useState } from "react";
import { loadStripe } from "@stripe/stripe-js";
import { Elements, PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js";
import { startPublicCheckoutAction } from "@/app/actions/member";

export interface PublicProduct { id: string; name: string; price: string; description: string | null; note: string | null; buyable: boolean }

/**
 * Pricing list with "Buy". In Stripe test mode it mounts the Payment Element
 * with the server-created client secret; in demo mode the server charges the
 * stub card and we just show the result.
 */
export function PublicCheckout({ slug, products, publishableKey }: { slug: string; products: PublicProduct[]; publishableKey: string | null }) {
  const [open, setOpen] = useState<string | null>(null);
  const stripePromise = useMemo(() => (publishableKey ? loadStripe(publishableKey) : null), [publishableKey]);
  return (
    <ul className="mt-4 grid gap-3 sm:grid-cols-2">
      {products.map((p) => (
        <li key={p.id} className="rounded-xl border border-line bg-surface p-4">
          <div className="flex justify-between gap-3 font-semibold"><span>{p.name}</span><span className="tabular-nums">{p.price}</span></div>
          {p.description && <p className="mt-1 text-sm text-muted">{p.description}</p>}
          {p.note && <p className="mt-1 text-xs text-muted">{p.note}</p>}
          {p.buyable && open !== p.id && <button type="button" onClick={() => setOpen(p.id)} className="mt-3 min-h-11 w-full rounded-lg bg-brand text-sm font-semibold text-brand-fg">Buy</button>}
          {open === p.id && <BuyForm slug={slug} product={p} stripePromise={stripePromise} onClose={() => setOpen(null)} />}
        </li>
      ))}
    </ul>
  );
}

function BuyForm({ slug, product, stripePromise, onClose }: { slug: string; product: PublicProduct; stripePromise: ReturnType<typeof loadStripe> | null; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pay, setPay] = useState<{ clientSecret: string; transactionId: string } | null>(null);

  if (done) return <p role="status" className="mt-3 rounded-lg bg-ok/15 p-3 text-sm text-ok">{done}</p>;
  if (pay) {
    if (!stripePromise) return <p className="mt-3 text-sm text-bad">Online payments aren&apos;t set up yet. Please contact the gym.</p>;
    return (
      <Elements stripe={stripePromise} options={{ clientSecret: pay.clientSecret, appearance: { theme: "night" } }}>
        <PayStep slug={slug} transactionId={pay.transactionId} />
      </Elements>
    );
  }
  return (
    <form data-noguard
      className="mt-3 space-y-2"
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        setBusy(true); setError(null);
        const r = await startPublicCheckoutAction({ slug, productId: product.id, name: String(f.get("name") ?? ""), email: String(f.get("email") ?? ""), phone: String(f.get("phone") ?? ""), website: String(f.get("website") ?? "") });
        setBusy(false);
        if (!r.ok) return setError(r.error);
        if (r.data.mode === "stub") return r.data.status === "succeeded" ? setDone(r.data.message) : setError(r.data.message);
        setPay({ clientSecret: r.data.clientSecret, transactionId: r.data.transactionId });
      }}
    >
      <div className="hidden" aria-hidden><label>Website<input name="website" tabIndex={-1} autoComplete="off" /></label></div>
      <label className="block"><span className="label">Full name</span><input name="name" required autoComplete="name" className="input" /></label>
      <label className="block"><span className="label">Email (for your receipt)</span><input name="email" type="email" required autoComplete="email" className="input" /></label>
      <label className="block"><span className="label">Mobile (optional)</span><input name="phone" type="tel" autoComplete="tel" className="input" /></label>
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
      <div className="flex gap-2">
        <button disabled={busy} className="min-h-11 flex-1 rounded-lg bg-brand text-sm font-semibold text-brand-fg disabled:opacity-60">{busy ? "One moment…" : `Continue: ${product.price}`}</button>
        <button type="button" onClick={onClose} className="min-h-11 rounded-lg border border-line px-3 text-sm">Cancel</button>
      </div>
    </form>
  );
}

function PayStep({ slug, transactionId }: { slug: string; transactionId: string }) {
  const stripe = useStripe();
  const elements = useElements();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form data-noguard
      className="mt-3 space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!stripe || !elements) return;
        setBusy(true); setError(null);
        const { error: err } = await stripe.confirmPayment({ elements, confirmParams: { return_url: `${window.location.origin}/g/${slug}/thanks?t=${transactionId}` } });
        // Only reached on an immediate error; success redirects to the thanks page.
        setBusy(false);
        setError(err?.message ?? "Payment failed. Please try again.");
      }}
    >
      <PaymentElement />
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
      <button disabled={!stripe || busy} className="min-h-11 w-full rounded-lg bg-brand text-sm font-semibold text-brand-fg disabled:opacity-60">{busy ? "Processing…" : "Pay now"}</button>
      <p className="text-xs text-muted">Test mode: use card 4242 4242 4242 4242, any future date, any CVC.</p>
    </form>
  );
}

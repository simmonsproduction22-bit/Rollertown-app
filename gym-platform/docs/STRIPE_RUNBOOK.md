# Stripe test mode: first real run

This build talks to Stripe in **test mode only**. `src/lib/env.ts` refuses
`sk_live_` keys (the app errors rather than silently faking charges), and the
webhook rejects live-mode events. Going live is a deliberate code change later,
not a key swap.

Nothing here needs keys pasted into chat. You fill them in yourself.

## 1. What you need

- A Stripe account with **Test mode** switched on (top-right toggle in the Dashboard).
- Stripe Connect enabled on that account (Dashboard → Connect → Get started). Gyms
  onboard as Express accounts; coaches don't get Stripe accounts.
- The Stripe CLI, for forwarding webhooks to your machine: <https://docs.stripe.com/stripe-cli>.
- A Supabase project with migrations `0001`–`0014` applied (see README).

## 2. Fill in `.env.local` (never commit it)

| Name | Where to find it |
| --- | --- |
| `NEXT_PUBLIC_APP_URL` | `http://localhost:3000` locally, your deployed URL later |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase → Project settings → API |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase → Project settings → API |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project settings → API (server only) |
| `STRIPE_SECRET_KEY` | Stripe → Developers → API keys → Secret key (`sk_test_…`) |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | Stripe → Developers → API keys → Publishable key (`pk_test_…`) |
| `STRIPE_WEBHOOK_SECRET` | Printed by `stripe listen` (step 3), or Developers → Webhooks → your endpoint → Signing secret (`whsec_…`) |
| `CRON_SECRET` | Any long random string; your scheduler sends it as `Authorization: Bearer …` |

With `STRIPE_SECRET_KEY` blank the app stays on the stub, exactly like demo mode.

## 3. Webhooks

Locally:

```bash
stripe login
```

```bash
stripe listen --forward-to localhost:3000/api/webhooks/stripe
```

Copy the `whsec_…` it prints into `STRIPE_WEBHOOK_SECRET` and restart `npm run dev`.

Deployed: Stripe → Developers → Webhooks → Add endpoint →
`https://YOUR_APP/api/webhooks/stripe`, **test mode**, and select at least:

- `account.updated`
- `payment_intent.succeeded`, `payment_intent.payment_failed`
- `invoice.paid`, `invoice.payment_failed`
- `customer.subscription.updated`, `customer.subscription.deleted`
- `charge.refunded`
- `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`
- `payment_method.updated`, `payment_method.automatically_updated`

For a Connect platform, add the endpoint under **"Events on your account"**
(charges are made on the platform). `account.updated` for connected gyms comes
from a second endpoint under **"Events on Connected accounts"** with the same URL.
Each endpoint has its own signing secret. This build reads one
`STRIPE_WEBHOOK_SECRET`, so locally `stripe listen` (which forwards both) is
simplest. Deployed, see "Known gaps" below.

Every event id is stored in `stripe_events`; duplicates and retries are processed
once. A processing error returns 500 so Stripe retries.

## 4. Billing settings in the Stripe Dashboard (test mode)

- **Settings → Billing → Subscriptions and emails → Manage failed payments:** turn on
  Smart Retries, and choose "cancel the subscription" after the last retry. The app
  sends its own dunning SMS/email on each `invoice.payment_failed`, and the
  cancellation arrives as `customer.subscription.deleted`, which makes the member alumni.
- **Settings → Billing → Customer portal:** turn it on and allow updating payment
  methods. Members' "Update card" link opens the portal.
- **Settings → Payments → Card account updater:** on by default; updates arrive as
  `payment_method.automatically_updated`.

## 5. Click-through (test mode)

Test cards: `4242 4242 4242 4242` (succeeds), `4000 0000 0000 0341` (attaches,
then declines on renewal), `4000 0000 0000 9995` (declines), `4000 0025 0000 3155`
(3-D Secure). Any future expiry, any CVC.

1. **Gym onboarding:** sign up, run the wizard, press "Connect Stripe". Finish the
   Express test onboarding with Stripe's test data. Back in the app, Settings shows
   charges and payouts enabled (from `account.updated`).
2. **Plan:** Settings → Memberships → create "Unlimited" $150/month, $49 signup fee.
3. **Public page purchase (Payment Element):** open `/g/YOUR-SLUG`, press Buy on the plan,
   enter a name and email, then pay with `4242…`. You land on `/g/YOUR-SLUG/thanks`. The
   webhook (`invoice.paid`) creates the membership with its `stripe_subscription_id`,
   saves the card, and makes the member active. Stripe Dashboard → Billing →
   Subscriptions shows it. Packages work the same, using a PaymentIntent
   (`payment_intent.succeeded`) instead.
4. **Staff Charge (saved card):** open that member, Charge another plan. With a saved
   card, the app creates the subscription and charges the first invoice right away.
5. **Transfer to the gym:** Stripe → Connect → the gym's account → Transfers. Each paid
   sale has one transfer (gym plus coach share, minus the platform fee).
6. **Renewal:** Billing → Subscriptions → the subscription → "Advance time" with a
   test clock, or create the subscription with a test clock. On the renewal, `invoice.paid`
   adds a "renewal" transaction and moves the period end forward.
7. **Failed renewal / dunning:** use a customer whose card is `4000 0000 0000 0341`
   and advance time. `invoice.payment_failed` marks the member past due and queues the
   dunning SMS/email. After the last Smart Retry, Stripe cancels and the member becomes alumni.
8. **Refunds:** refund from the app (Transactions → Refund), then refund part of
   another charge in the Stripe Dashboard. Both appear once in the app, and the gym
   transfer is reversed proportionally. App refunds carry `metadata.source=app`, so
   the webhook doesn't double-count them.
9. **Dispute:** pay with `4000 0000 0000 0259` (disputed). The transaction shows the
   dispute status. If you lose the test dispute, the gym's share is reversed once.
10. **Cancel:** Cancel plan on the member profile (end of period). Stripe shows
    "cancels at period end".

## 6. Known gaps

- One `STRIPE_WEBHOOK_SECRET`: a deployed Connect setup with two endpoints needs
  a second secret (or a second route). For local test runs, `stripe listen` covers both.
- Public **private-lesson** booking still charges a saved card. A new visitor in
  Stripe mode needs to buy a lesson package on the public page first (Payment
  Element), then book with credits.
- Card brand and last4 for cards saved through the Payment Element fill in on the
  next `payment_method.updated` event, not at purchase.
- Subscriptions don't set Stripe tax or prorations. Changing a plan's price makes a
  new Stripe price for new signups only; existing subscribers keep theirs.
- Holds pause collection (`pause_collection: void`) until the hold's end date. The
  app doesn't extend the Stripe billing anchor.

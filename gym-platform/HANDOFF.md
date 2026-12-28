# Handoff: [ProductName] gym platform

All-in-one gym software for martial arts, MMA, BJJ, Muay Thai and boxing gyms and independent coaches. It's meant to replace Mindbody, Zen Planner and Booksy with one monthly price, a transparent fee (default 3%), no marketplace cut, free data export and refunds that work.

- **Repo:** `simmonsproduction22-bit/Rollertown-app`, branch `claude/gracious-tesla-4eyc6n`, folder `gym-platform/`. Not merged to main; no pull request open.
- **Stack:** Next.js 15 (App Router), React 19, TypeScript, Tailwind 3, Supabase (Postgres, Auth, RLS, Storage), Stripe Connect and Stripe Billing (test mode only), Twilio-style SMS, Resend-style email, zod, vitest, Playwright.
- **Status:** complete draft, round 2 done, plus payment recovery with an optional Mindbody source (built and tested on mocks; see `docs/MINDBODY_SETUP.md`) a Zen Planner connection by exported CSV report (ready to use; see `docs/ZENPLANNER_SETUP.md`), and missed calls with lead follow-up (built and tested with Twilio-shaped requests; see `docs/MISSED_CALLS_SETUP.md`). Every screen works in demo mode on seeded data with no keys. Stripe test-mode code paths are written and unit-tested against a fake provider, but they haven't been run against a real Stripe test account yet. Start with `docs/STRIPE_RUNBOOK.md`.

Screenshots are in `docs/screenshots/`.

## Run it

```bash
cd gym-platform
npm install
npm run dev          # http://localhost:3000, demo mode when Supabase keys are blank
npm test             # 307 vitest tests
npm run typecheck
npm run lint         # ESLint (Next.js rules), zero warnings allowed
npm run check        # lint + typecheck + tests
DATABASE_URL=postgres://... scripts/verify-schema.sh   # migrations 0001–0022 + 125 RLS checks on an empty Postgres
```

Go to `/login` and pick a role. Key routes: `/app` (staff), `/m` (member phone app), `/kiosk`, `/g/iron-mma` (public page with Buy), `/onboarding`.

Browser checks: `npm run build && npm run e2e` runs every suite in `tests/e2e/` (smoke, round2, billing, zenplanner, leads, automations, today, team, kiosk, pwa, a11y), each against a fresh demo-mode server on port 3100. `npm run e2e today` runs one.

CI: `.github/workflows/gym-platform.yml` runs lint, typecheck, unit tests, the schema/RLS check (Postgres 16 service) and the browser tests on every pull request that touches `gym-platform/`, and on pushes to `main`. Sample data only, no secrets.

## Done and verified

Verified by: 307 vitest tests; 125 row-level-security checks on real Postgres 16 (76 tables, all with RLS forced); the full seed loading under every constraint; `next build` passing; and Playwright runs of trial booking, refunds, member booking, the Simple dashboard, the Alumni tab, Coach payouts, the plan editor, the card migration Start flow, public-page Buy, payment recovery, the Zen Planner preview/import, missed calls and lead follow-up, and the automation editor (demo).

- **Database:** migrations `0001`–`0017`, every table with RLS enabled and forced. Roles: owner, manager, front desk, head coach, staff coach, independent coach, member, guardian, anonymous storefront. Tests confirm gyms can't see each other's data.
- **Security (round 2):** members can only change their own contact fields (`0010` trigger allowlist). They can no longer write bookings directly. Member self-service runs on the service store, but only after ownership and gym checks. Staff actions that took a bare ID now go through `mustGet`, which checks `gym_id`.
- **Money:** Stripe Connect separate charges and transfers. Exactly **one transfer per sale, to the gym**. The coach's share goes to the gym too. Splits are in `src/lib/domain/splits.ts` and always total to the cent. Refunds reverse per transfer, proportionally.
- **Coach payouts (gym-managed):** coaches have no Stripe accounts. A completed private lesson ("Lesson done") writes `coach_ledger_entries`: the coach's share, minus mat rent once per lesson. Refunds claw back unpaid entries or add a negative adjustment. Owners see who is owed on `/app/payouts`, export a CSV, pay the coach outside the app, then "Mark paid" for a weekly or biweekly period. Coaches see their own ledger read-only.
- **Owner dashboard:** a Simple view by default: paying members, monthly net, average per member, trials this month, past due. Each tile has a plain definition. A Full view toggle shows the original reports; the choice is remembered per browser.
- **Member status:** Paying / Trials & prospects / Alumni / All tabs. When the last membership ends, a member who ever paid becomes **alumni**; anyone else stays a prospect. Alumni starts the "Win back alumni" automation and the `member.alumni` webhook. Alumni can't book or check in. Imported inactive members become alumni.
- **Membership plans:** Settings → Memberships is the one place to create and edit plans, with a live preview. Fields: price, week/month/year, unlimited or capped classes, month-to-month or contract (manager override to cancel early, audited), signup fee (once per member per plan), freeze rules (allowed, max days per rolling year, fee) and family discount. Freezes follow the plan. Selling stays the one-tap Charge and `/m/pay`; CSV import creates the same `products` rows.
- **Card-on-file migration:** Import → Card-on-file migration. "Start migration" for Mindbody, Zen Planner, Booksy, Gymdesk or other. You get a generated request letter (copy or download) and an honest list of manual steps. Status steps go not started → requested → export in progress → received → matching → completed, plus failed with a note. You upload Stripe's mapping CSV; files that contain card numbers are refused and nothing is stored. Matching goes by email, then by the old customer ID saved on import.
- **Stripe, test mode only:** see the next section.
- **Today (the home screen, `/app/today`):** where front desk, managers and owners land after signing in. One list of what needs a person now: missed calls nobody has returned, members who owe money (a promise that's due first, then the biggest amounts), and leads waiting on the gym. Each card's buttons do the real thing in place and come back to Today, so the list updates: **Call back** (log reached / no answer / voicemail / not needed / spam), **Text** a missed caller (logged as a "texted" attempt; the call stays on the list until someone reaches them), **They paid** (records a payment, part or all), **Text** someone who owes (billing template, recorded as not sent unless `OUTREACH_SEND_ENABLED=true`), and for leads **Text**, **Book trial** and **Log call**. Booking a trial now counts as contact and clears a follow-up that was due, so the lead leaves the list. Coaches see no lists. The top shows the gym's name, logo (or initials) and accent color, which are the three settings under Settings → Branding (the logo is an https link). Logic: `src/lib/services/today.ts`; browser check: `tests/e2e/today.cjs`.
- **Payment recovery (Payments → Failed):** one list of billing issues per member, with confirmed **failed payments** (a declined charge) kept separate from **overdue balances** (money owed, no decline on record). Columns: member, type, membership, amount owed, failed date, billing status, phone, email, last contact, follow-up. Filters by type, follow-up, source, open/resolved and search. "Retry now" stays for this app's own failed charges. Each member has a contact page: verified contact info, send a text or email from a template (editable before sending), log a call, follow-up status and staff notes, full contact history. **Recording payments:** "They paid" on the contact page records money collected (all or part, and how: card at the desk, cash, check, card on file, paid in the billing system). Part of it keeps the issue open with the rest owed; all of it resolves it. For this app's own failed card charge only the full amount can be recorded, and it stops the automatic card retries so the member isn't charged twice; a Stripe subscription invoice can't be settled here (mark it paid in Stripe). Payments live in `billing_recoveries`, append-only: a manager reverses a mistake with a reason (a new negative row). Managers can also close an issue without payment, with a reason. "Add a member who owes money" enters an issue by hand (source `manual`; sync never touches it). "Promised to pay" takes a date and comes back under "Promise date reached". The Failed tab shows owed now, recovered in 30 days (recorded payments net of reversals plus card retries that went through), cleared at source, and promises due. Owners and managers can download the recorded payments for a date range as CSV (Failed tab, `/api/payments/recovered?from=&to=`), with reversals as negative rows so the total is what was really collected; card retries that went through on their own aren't in it (they're in the processor's reports). For Mindbody/Zen Planner issues the source stays the truth: record the payment there too or the next sync shows it owed again; the contact page warns about this when a payment was recorded here and the issue is still open (or reopened). The card retry schedule for this app's own charges is in Settings → Policies (blank = no retries). Staff guide and go-live checklist: `docs/PAYMENT_RECOVERY.md`. Logic: `src/lib/services/recovery.ts`. No automatic sends. Opt-outs, the guardian rule for minors, a 24-hour per-channel cooldown (manager override, logged) and an idempotency key are enforced in `src/lib/services/outreach.ts`. **Sending is off unless `OUTREACH_SEND_ENABLED=true`**; otherwise attempts are recorded as "not sent". Templates live in Settings → Templates (managers).
- **Billing sync (`src/lib/services/billing-sync.ts`):** a source-agnostic engine. The internal source (this app's failed transactions) syncs every cron run; a paid charge resolves its issue. The **Mindbody source** (`src/lib/integrations/mindbody/`) is read-only, server-only, with retries, backoff, paging caps and secret redaction. Sync never deletes, never touches notes or follow-ups, links members by Mindbody id then unambiguous email, only ever turns consent off, resolves only on a complete read, and allows one run at a time. Settings → Integrations has the connection, mode (off / dry run / live), Sync now, recent runs and the API checks table. **Live Mindbody sync is blocked in code** until the API assumptions in `capabilities.ts` are verified on a sandbox.
- **Zen Planner (`src/lib/integrations/zenplanner/csv-source.ts`, `src/lib/services/zenplanner-import.ts`):** staff upload a declined-payments or past-due-balances CSV exported from Zen Planner in Settings → Integrations. Columns are guessed and can be changed; Preview is a dry run and Import only accepts the exact file just previewed (hash match, 2 hours). Card-number files are refused. Matching goes by Zen Planner person ID, then unique email. "Complete file" resolves missing issues of that kind only. No Zen Planner API is used: the official one (Daxko Partners, OAuth 2.0) is partner-gated and unread; see the doc.
- **Missed calls and lead follow-up (Messages & leads; `src/lib/services/calls.ts`, `leads.ts`, `comms.ts`, `staff-alerts.ts`, `automations.ts`; migration `0017`):** Twilio voice webhooks ring the gym's forwarding number, then record the call as answered or missed (deduplicated by CallSid, signature-checked). A missed call from someone new becomes a lead; a member is matched instead. Optional text-back, once per number per 12 hours. A Missed calls list with call-back outcomes (including spam, which quiets that number), a manual "log a missed call" for gyms without Twilio, a To do list ranked replied → called → missed their trial → new → follow-up due, filtered by Everyone, Mine or Unassigned (the first person to log contact picks up an unassigned lead), a lead page (book a trial class, contact, who it's assigned to, stage with required lost reason, follow-up date, log a call or note, text, history), duplicate leads merged by phone or email (and by hand from the lead page), staff alerts by email or text, and a Results tab (leads by source, a six-month trend, booked a trial, joined, typical time to first staff reply, missed calls returned). Booking a trial online, checking in to a trial class and buying a membership move the lead along by themselves. Automated emails to leads carry the gym's address and a signed unsubscribe link (`/u/<token>`). STOP/START handling for members and leads, quiet hours for automations, and opted-out contacts can't be texted. Automations have an editor (owners/managers) with checks, three plain starter sequences, and only triggers the app fires. **Every text, sequence step and alert is recorded but not sent unless `OUTREACH_SEND_ENABLED=true`.**
- **Scheduling, waivers, check-in, martial arts, growth, reports, data in and out, onboarding:** unchanged from round 1. Recurring classes, waitlists, privates, versioned waivers, QR check-in, rank systems, belt testing, fight team, leads, automations, SMS inbox, CSV import and ZIP export, REST API, signed outgoing webhooks, and the onboarding wizard.
- **Seed:** "Iron MMA": 2 locations, 3 coaches (one independent), 40 members (2 alumni, 1 trial, 1 lead, plus frozen and past-due examples), 22 weekly classes, about 1,100 bookings, 176 transactions, a coach ledger with paid periods, and an in-progress card migration.

## Going live on real Supabase (reviewed, not yet run)

Two reviews (security, and "what breaks on day one against real Supabase") were done by reading the code. Their fixes are in and covered by tests, but **none of this has been run against a hosted Supabase project yet**. Do one pass per role there before a gym uses it.

- **Demo mode is opt-in on a deployed server.** `DEMO_MODE=true` must be set for a demo site; a real site sets `DEMO_MODE=false`. Blank on a production build means real mode (it fails with a configuration error instead of letting anyone sign in as owner).
- **No payment keys, no sales.** Outside demo mode with no Stripe key, every charge is refused ("Card payments aren't set up for this gym yet"). There is no way to record cash yet.
- **No email or text keys, nothing is "sent".** Outside demo mode the console senders report failure. A failed staff invite shows its link to the owner instead.
- **Scheduled work:** `netlify/functions/cron.mts` calls `/api/cron` every 15 minutes with `CRON_SECRET`. It needs `CRON_SECRET` and `NEXT_PUBLIC_APP_URL` set on the Netlify site, and the site's base directory set to `gym-platform` (see `netlify.toml`). One failing step or gym no longer stops the rest; reminders and payment retries are claimed first so overlapping runs don't repeat them; reminders for cancelled bookings are dropped.
- **Sessions** are renewed in `src/middleware.ts`. **Members and parents** are connected to their record by confirmed email on first sign-in (`src/lib/services/account-link.ts`, called from the auth callback); two people at one gym sharing an email are not linked automatically.
- **Lists** are read in pages of 1000 (`SupabaseStore.list`), so nothing is cut off, but several pages still load whole tables and filter in code. Fine for one gym; narrow the queries (date windows for sessions, bookings, missed calls, leads) before a gym has years of history.
- **Double taps:** `Store.updateIf` claims refunds, cancels, credit use, reminders and retries; `SubmitGuard` ignores a second submit of the same form; transfers carry a Stripe idempotency key.
- **Migrations 0020 and 0021** (coach and gym write guards; history log readable by its author) are not applied to the hosted test project yet.

Still open from those reviews: Supabase Auth needs its own email sender (the built-in one allows only a few emails an hour) and the Site URL set; coaches booking a member may hit desk-only tables (entitlements, outbox) under row-level security; member import overwrites siblings who share a parent's email and is slow for thousands of rows; data export will outgrow Netlify's response size; some dates use UTC where the gym's day is meant (monthly report buckets, membership start, "promise due"); outgoing webhooks need protection against internal addresses; rate limiting is per-server and trusts `x-forwarded-for`; one participant can cancel a whole group lesson; public private-lesson booking in real Stripe mode needs a card-entry step.

## Stripe (test mode)

- **Keys:** `src/lib/env.ts` accepts only `sk_test_` / `rk_test_` secret keys and `pk_test_` publishable keys. A live key throws instead of silently falling back to the stub. The webhook rejects live-mode events. With no key, everything uses the stub, as in demo mode.
- **Public pages:** "Buy" on `/g/[slug]` opens the Stripe **Payment Element**. Packages use a PaymentIntent; memberships use an incomplete **Stripe Billing subscription**. The webhook settles the payment, grants the purchase and saves the card. `/g/[slug]/thanks` shows the status. In demo mode, Buy charges the stub instantly.
- **Memberships on a saved card** (staff Charge, `/m/pay`) become Stripe Billing subscriptions. The signup fee goes on the first invoice. Cancel and hold sync to Stripe (cancel at period end or now; pause collection). **Demo keeps the one-charge stub.**
- **Webhook reconciliation** (`src/lib/services/stripe-sync.ts`):
  - Every event ID is stored in `stripe_events` (migration `0014`), so a duplicate or retried event is processed only once. Each handler is also idempotent on Stripe IDs.
  - Renewals: `invoice.paid` records the renewal and moves the period end forward.
  - Failed renewals: `invoice.payment_failed` marks the member past due and sends dunning. Stripe Smart Retries own the retries; the cron skips invoice transactions.
  - Cancellations: `customer.subscription.deleted` cancels the membership and makes the member alumni.
  - Dashboard refunds are recorded without refunding again, and the gym transfer is reversed. App refunds are tagged `source=app` so the webhook skips them.
  - Disputes are tracked. A lost dispute reverses the gym's share, once.
  - Card-updater events refresh the saved card.
- **Gym onboarding** to Stripe Connect Express is unchanged. Gyms are the only connected accounts.
- **First real run:** `docs/STRIPE_RUNBOOK.md` covers env names, webhook events, dashboard settings, a 10-step test click-through and known gaps.

## Pricing tier flag

`gyms.tier` is `premium` (the default) or `starter` (migration `0013`, `Gym.tier`, seed default `premium`). **It's a data flag only for now.** Nothing reads it yet. When a Starter plan is defined, gate features with a single helper (for example `can(gym, "feature")` in `src/lib/domain/`) instead of scattered checks. Existing gyms stay premium.

## Stubbed or partial

- **Zen Planner report formats are unconfirmed.** The column guesses are common names, not a known Zen Planner format; try a real export with Preview first. Imports are snapshots (nothing updates between uploads), a balance may overlap a listed declined payment, and Zen Planner opt-outs aren't imported.
- **Twilio has never been called for real.** Voice and SMS webhooks were tested with Twilio-shaped requests in demo mode and unit tests. Each gym can have its own number (`gym_phone_numbers`, registered by the platform in SQL); gyms without one use `TWILIO_FROM_NUMBER`. Voicemail on the forwarded phone counts as answered. Optional in-app voicemail (Twilio <Record>, played through a staff-only route); no transcription. Full list in `docs/MISSED_CALLS_SETUP.md`.
- **Mindbody has never been called for real.** Endpoints, field names, paging, the declined-status values and the balance sign are assumptions (all listed in `capabilities.ts`, all mapped in `adapter.ts`). Tested only against mocked responses. Membership type isn't fetched for Mindbody members yet. Webhooks aren't used. Credentials are one set per deployment.

- SMS and email run on console stubs until keys are set. Stripe uses the stub until a test key is set; the stub declines any payment method ID containing `decline`.
- Public **private-lesson** booking still needs a saved card. In Stripe mode, a new visitor buys a lesson package with Buy first, then books with credits.
- One `STRIPE_WEBHOOK_SECRET`. A deployed Connect setup needs a second endpoint secret for connected-account events (`account.updated`). `stripe listen` covers both locally.
- Class credit caps on plans are stored and shown, but not enforced at booking yet.
- Demo mode keeps data in memory; it resets on server restart.
- Kiosk QR expects a USB or Bluetooth scanner. Rate limiting is in-memory per instance. Curriculum videos take a URL, not an upload.
- Invite acceptance and every Stripe path are unit-tested but not yet run against real Supabase or Stripe.

## Branding

The product name is still `[ProductName]`. The sample gym is **Iron MMA** (slug `iron-mma`, accent `#d9a441` brass on the dark theme). A gym's name, logo and accent color come from its `gyms` row (Settings → Branding) and are applied through `brandProps()` in `src/lib/domain/brand.ts` (use `text-brand-ink` for accent-colored text so it stays readable on both themes) on the staff shell, member app, kiosk and public pages. The sample addresses, phone numbers, coaches and class names are made up, not Iron MMA's real details.

## Needs work, in priority order

1. **First real run** on a hosted Supabase project and a Stripe test account: follow `docs/STRIPE_RUNBOOK.md` end to end.
2. **Twilio:** connect one test number and follow `docs/MISSED_CALLS_SETUP.md` (ring out, text-back, reply, STOP/START). Then per-gym sending numbers.
3. **Zen Planner:** run Preview on a real export from a pilot gym and adjust the column guesses in `ZP_FIELDS` if needed. For live sync, get Daxko Partners API access (see `docs/ZENPLANNER_SETUP.md`).
4. **Mindbody sandbox validation:** follow `docs/MINDBODY_SETUP.md` §3, mark checks verified, then try live on one gym.
5. **Enforce plan class caps** at booking. Add a second webhook secret for Connect account events.
6. **Auth:** changing roles, removing people and assigning locations are done (Settings → Roles, `src/lib/services/team.ts`, migration 0019). Staff limited to locations are blocked from other locations' classes, bookings, check-ins, rooms, stock and belt tests, in the database (migration 0022, restrictive policies) and in the app (`src/lib/data/location-store.ts`); owners are never limited, and a limited person can't change location limits. Still open: there's no multi-gym switcher.
7. **Shared rate limiting** (Redis or Upstash) and a CAPTCHA on public forms.
8. **Kiosk and phone app:** done: camera QR scanning on the kiosk (`src/components/qr-scanner.tsx`), a per-gym install manifest and icon for the member app (`/m/manifest.webmanifest`, `/m/icon`), and a service worker (`public/sw.js`) that keeps the member's check-in code available offline. Still open: kiosk check-ins while the kiosk itself is offline (needs a rule for how late a queued check-in may be recorded), and push notifications (needs VAPID keys).
9. **Curriculum and testing:** video uploads; belt-testing payment in the app.
10. **CI:** the workflow is written and every step passes locally, but it hasn't run on GitHub yet (it starts on the first pull request). Consider making it a required check.
11. **Accessibility:** an axe-core audit (`tests/e2e/a11y.cjs`, WCAG 2.1 A/AA) passes on 14 main pages in both themes, and the light theme and a Dark / Light / Match device switch are in. Still open: a screen-reader pass by a person, and auditing the less-used pages (reports, import, developers, fight team).
12. **Starter tier:** define what Starter includes, then gate with one helper (see above).
13. **Leads and phones:** run the Twilio test in docs/MISSED_CALLS_SETUP.md with a staff phone before any gym relies on it; an admin screen for registering gym phone numbers (SQL today).
14. **Pick a product name.** Everything still says `[ProductName]`.

## Rules the code follows (keep these)

- **Secrets** live only in `.env.example` as blank placeholders and are read server-side through `src/lib/env.ts`. Never hardcode keys. **Stripe stays in test mode.**
- **No fake testimonials** anywhere, including the marketing site.
- **Money** is integer cents. Split money with `allocate`/`applyBps` in `src/lib/domain/money.ts` so totals always match to the cent. Reuse `computeSplits`.
- **Data access** goes through the `Store` interface. `serviceStore()` (bypasses RLS) is only for public routes, webhooks, API keys, invite acceptance and member self-service, always after explicit ownership checks.
- **Business logic** lives in `src/lib/services/*` as functions taking a `Ctx`. Pure rules live in `src/lib/domain/*` with unit tests.
- **Money paths:** `openTransaction` → charge → `settleTransaction` / `failTransaction` (`src/lib/services/checkout.ts`). Webhooks settle the same rows. `grantProduct` is idempotent.
- **Server actions** use `runAction(capability, backUrl, fn)` (or `runMemberAction` for members). `redirect()` must be called outside try/catch.
- **A new table** needs: a numbered migration (`0023+`) with RLS enabled and forced plus policies; a row type and entry in `Tables`; a place in `TABLE_ORDER`; demo defaults in `defaults.ts`; secret columns excluded from export in `data-io.ts`; and checks in `supabase/test/rls_test.sql`.
- **Tests** mock `server-only` at the top: `vi.mock("server-only", () => ({}))`.

## Env names (fill in yourself; never commit)

`NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `STRIPE_SECRET_KEY` (sk_test_), `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` (pk_test_), `STRIPE_WEBHOOK_SECRET` (whsec_), `CRON_SECRET`, `WEBHOOK_SIGNING_SECRET` (signs QR codes and email unsubscribe links; they are off without it). Optional: `MINDBODY_API_KEY`, `MINDBODY_SITE_ID`, `MINDBODY_STAFF_USERNAME`, `MINDBODY_STAFF_PASSWORD`, `MINDBODY_BASE_URL`, `OUTREACH_SEND_ENABLED`, `SMS_PROVIDER`, `TWILIO_*` (incl. optional `TWILIO_API_KEY_SID`/`_SECRET` for voicemail audio), `EMAIL_PROVIDER`, `RESEND_API_KEY`, `EMAIL_FROM`, `PLATFORM_FEE_BPS`, `DEMO_MODE`.

## Supabase setup notes

- Run `supabase db reset` locally, or apply the migrations to a hosted project and run `npm run seed`.
- Under Auth → URL configuration, add `<NEXT_PUBLIC_APP_URL>/auth/callback**` to the redirect URLs.
- Schedule `GET /api/cron` every 15 minutes with `Authorization: Bearer $CRON_SECRET`. It sends reminders, runs automations, retries failed saved-card charges, finishes scheduled cancellations, creates upcoming sessions and syncs billing issues (Mindbody only in verified live mode).

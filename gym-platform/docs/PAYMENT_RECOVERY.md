# Payment recovery: how the front desk uses it, and what to set up first

Payments → **Failed** is one list of every member who owes money, whatever
billing system it came from. This page is for the staff who work that list,
and for whoever sets the gym up.

## Where the list comes from

| Source | How issues get in | What closes them |
| --- | --- | --- |
| This app (cards charged here) | Automatically, when a charge fails | A retry that goes through (days 1, 3, 5 and 7 after the failure by default; change it in Settings → Policies → Failed card payments), or a payment staff record |
| Mindbody | The scheduled sync (only once Mindbody access is verified, see `MINDBODY_SETUP.md`) | Mindbody no longer showing it owed ("Cleared in Mindbody") |
| Zen Planner | Importing an export file (`ZENPLANNER_SETUP.md`) | The next import no longer showing it |
| Entered by staff | "Add a member who owes money" on the Failed tab | A payment staff record, or "Close without payment" |

**Failed payment** means a charge was declined. **Overdue balance** means money
is owed but no declined charge is on record. The list keeps them apart.

## Daily routine (front desk)

1. Open Payments → Failed. The top row shows what's owed now, what was
   recovered in the last 30 days, and how many promises to pay are due.
2. Work the list. Filter "Promise date reached" first, then "Not contacted".
3. Open a member's **Contact** page. From there:
   - **Send a text or email** from a template. You can edit it before sending.
     Opt-outs are honoured, a minor's messages go to their guardian, and the
     same channel can't be used twice in 24 hours (managers can override).
   - **Log a call or visit** if you spoke to them another way.
   - **Follow-up:** set the status. For "Promised to pay", enter the date;
     the member comes back under "Promise date reached" on that day.
4. **When they pay:** use "They paid". Enter the amount and how they paid
   (card at the desk, cash, check, card on file, or paid in their billing
   system).
   - Paying part of it keeps the issue open with the rest still owed.
   - Paying all of it resolves it.
   - For a charge made in this app, only the full amount can be recorded.
     Recording it stops the automatic retries, so the member isn't charged
     twice. If you take a card at the desk, charge it first (Point of sale),
     then record the payment here.
   - A Stripe subscription invoice can't be settled here. Mark it paid in the
     Stripe dashboard and the next sync resolves it.
   - **Mindbody / Zen Planner members: record the payment there too.** Their
     system is what bills them. Each sync or import sets the amount owed to
     what it shows, and reopens an issue that it still shows as owed. The
     contact page warns you when this has happened. Check that system before
     collecting again.
5. A member's profile shows "Owes $…" with a link, so whoever is at the desk
   sees it. It is not shown on the check-in kiosk.

## Managers only

- **Reverse a payment** recorded by mistake (wrong member, wrong amount, the
  card was declined after all). Give a reason. Nothing is deleted: a negative
  row is added, and the issue reopens with the right amount owed.
- **Close without payment** (membership cancelled, debt forgiven). The
  reason goes in the staff notes. For a charge made in this app, it also stops
  the retries.
- **Download CSV** (Failed tab): every payment staff recorded between two
  dates, with reversals as negative rows, so the total is what was actually
  collected. Card retries that went through on their own aren't in it; they
  are in Stripe's reports.
- **Templates** (Settings → Templates).

## Before Fortis MMA uses it for real

- [ ] Apply migrations `0017` and `0018` to the production Supabase project
      (payment recording needs `0018`), then run `supabase/test/rls_test.sql`
      against a copy.
- [ ] Decide where billing lives. Cards charged in this app recover
      automatically. Mindbody needs verified API access before live sync can
      be turned on. Zen Planner works from export files today.
- [ ] Set the card-update link for members billed elsewhere (Settings →
      Integrations), or remove `{update_link}` from the templates.
- [ ] Read the templates and edit them in the gym's own words.
- [ ] Set `OUTREACH_SEND_ENABLED=true` on the server **only** after testing on
      a staff member's own phone and email. Until then every message is
      recorded as "not sent" and nobody is contacted.
- [ ] Schedule `/api/cron` (every 15 minutes, with `CRON_SECRET`). It runs the
      card retries and the billing sync.
- [ ] Walk through it once on a test member: add an issue, record a part
      payment, record the rest, reverse one as a manager, download the CSV.

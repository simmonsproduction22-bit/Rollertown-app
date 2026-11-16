# Mindbody setup (billing and contact source)

Mindbody is an optional data source for the **Failed payments** list (Payments → Failed) and payment-recovery outreach. Gyms that don't connect it keep using this app's own payments, which feed the same list.

> **Status: built and tested against mocks only.** Nothing in this integration has been run against a real Mindbody site. The build environment couldn't reach Mindbody's developer docs or API, so every endpoint and field name is an assumption listed in `src/lib/integrations/mindbody/capabilities.ts`. **Live sync is blocked in code** until each required check below is confirmed on a sandbox and marked verified.

## What it does and doesn't do

- **Reads only.** The client sends GET requests plus the staff-token request. No code path writes to Mindbody.
- **Reads:** client id, name, email, phone, active flag, account-message consent flags, sale transactions (id, client, amount, date, status) and account balances.
- **Never reads or stores:** card numbers, CVVs, card type, last four digits, or any other payment credentials.
- **Failed payment vs overdue balance:** only a transaction whose status is a decline/failure counts as a failed payment. A balance without one is an overdue balance. They have separate badges, filters and counts.
- **Never deletes** members, issues, staff notes, follow-up statuses or contact history. A sync updates contact info and billing facts, links members by Mindbody client id (then by an unambiguous email match), and creates members it doesn't have yet.
- **Consent only moves toward opted out.** If Mindbody says a client doesn't want account texts or emails, the app stops texting or emailing them. Mindbody can't turn messaging back on.
- **Partial reads never resolve issues.** If balances or transactions can't be read (permission, outage), the run is marked partial and nothing is closed just because it wasn't seen.
- **Polling, not webhooks.** Webhooks aren't used until their payload and signature scheme are confirmed.

## 1. Credentials (server only)

Set these on the server (`.env.local` locally, or your host's secret settings). They're read by `src/lib/env.ts`, are never `NEXT_PUBLIC_`, and never appear in the browser or in logs. Error messages from Mindbody are scrubbed of the key, password and token before they're stored or shown.

| Variable | What |
|---|---|
| `MINDBODY_API_KEY` | API key from your Mindbody developer account |
| `MINDBODY_SITE_ID` | The gym's site id (use the sandbox site while testing) |
| `MINDBODY_STAFF_USERNAME` / `MINDBODY_STAFF_PASSWORD` | A dedicated staff login with permission to view clients and sales. Give it no more permissions than that. |
| `MINDBODY_BASE_URL` | Optional. Defaults to `https://api.mindbodyonline.com/public/v6` |

Credentials are one set per deployment. Per-gym credential storage (for several gyms on one deployment, each with their own Mindbody site) isn't built; the site id can be set per gym in Settings, but the key and staff login are shared.

If your network blocks outbound traffic, allow `api.mindbodyonline.com`.

## 2. Turn on a dry run

1. Settings → **Integrations**. Enter the site id and set **Sync mode → Dry run**. Save.
2. Click **Sync Mindbody (dry run)**. It reads Mindbody and records what a live run *would* do (new members, updated contacts, new/resolved issues, failed vs overdue counts, skipped records and warnings) in the runs table. It changes nothing else.
3. If it fails, the error is shown in the runs table and on the connection card.

Only owners and managers can see Settings → Integrations or run a sync.

## 3. Validation checklist (do this on a sandbox before live)

For each item, confirm it on a Mindbody sandbox site, then set `verified: true` and fill `note` (who, which site, date) in `src/lib/integrations/mindbody/capabilities.ts`. If something is different, fix the name in `src/lib/integrations/mindbody/adapter.ts` (all field names are mapped in that one file) and add a test.

| Check | What to confirm |
|---|---|
| API key + site id headers | Headers `Api-Key` and `SiteId` are accepted. |
| Staff user token | `POST /usertoken/issue` body fields (`Username`, `Password`), the token field (`AccessToken`), and how long it lasts. |
| List clients (paged) | `GET /client/clients` with `Limit`/`Offset`, `PaginationResponse.TotalResults`; whether `UniqueId` or `Id` is the stable id; the consent fields (`SendAccountEmails`, `SendAccountTexts`); phone field names. |
| Sale transactions | `GET /sale/transactions` with `StartSaleDateTime`/`EndSaleDateTime` is enabled for the site; declined autopays appear in it; the exact `Status` values (the code treats `Declined`, `Failed`, `Error` as failures and ignores everything else). |
| Account balances (optional) | `GET /client/clientaccountbalances` with `ClientIds`, the batch size, and **which sign means the client owes money** (the code assumes negative = owes; flip `OWED_WHEN_NEGATIVE` if not). |
| Rate limits | The daily/minute limits for your plan. The client retries 429s with backoff and honours `Retry-After`. |

Suggested sandbox data: one client with a declined autopay, one with an unpaid balance and no decline, one opted out of texts, one whose email matches an existing member here, and one with an apostrophe in the name. Run a dry run and compare the stats with what you expect.

## 4. Go live

1. Mark every **required** check verified (with notes) and commit that change. Until then the Live option is disabled and the server refuses live runs.
2. Settings → Integrations → **Sync mode → Live**. Click **Sync Mindbody (live)** once and review the Failed list.
3. After that, the scheduled job (`/api/cron`, every 15 minutes) syncs Mindbody too. A run is skipped if one is already in progress.

To stop syncing, set the mode back to **Off**. Nothing already imported is removed.

## 5. Outreach

- Staff open a member from Payments → Failed, pick a template, can edit the text, and click Send. Nothing is sent automatically.
- **Sending is off by default.** Until `OUTREACH_SEND_ENABLED=true` is set on the server, every message is recorded as **not sent** and nobody is contacted. Turn it on only after templates and contact data have been checked. Never test with real members' numbers; use your own phone and email on a test member.
- Messages go through the app's existing SMS (Twilio) and email (Resend) providers.
- Guards: opted-out members can't be messaged; minors are contacted through their primary guardian; the same issue can't get the same channel twice within 24 hours (a manager can override, and it's logged); double-clicking Send sends once.
- For Mindbody members, `{update_link}` uses the **card-update link** set in Settings → Integrations (for example your Mindbody client portal page). Messages that use it are refused until it's set.
- Front desk, managers and owners can message and update follow-ups. Coaches and members can't see any of it. Only managers and owners edit templates.

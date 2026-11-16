# Connecting Zen Planner

This brings a gym's Zen Planner billing problems (declined payments and past-due balances) into **Payments → Failed** so staff can follow up from one place. It runs through the same rules as every other billing source: it never deletes anything, never changes staff notes or follow-up status, and only turns messaging consent off, never on.

## How it connects today: an exported report

Staff export a report from Zen Planner as CSV and upload it here. This needs **no API access, no keys and no approval from Zen Planner**. It works today.

It does not use the Zen Planner API. See "The API route" at the end of this guide.

### 1. Export from Zen Planner

Export a CSV of one of these:

| In the app choose | Export | Must include |
|---|---|---|
| **Declined payments** | A transactions or payments report for a recent date range, including declined or failed ones | an amount column, plus a person ID or an email column |
| **Past-due balances** | An accounts-receivable, past-due or balance-due report | an amount or balance column, plus a person ID or an email column |

The column names in Zen Planner reports vary by report and by gym. The app guesses columns from common names (for example *Person ID*, *First Name*, *Last Name*, *Member*, *Email*, *Mobile Phone*, *Amount*, *Balance Due*, *Date*, *Status*, *Membership*). You can change every column choice before importing. We have **not** confirmed the exact column names of any Zen Planner report.

Do **not** export card numbers. A file containing a card-number column or card-like numbers is refused, and nothing from it is stored.

### 2. Preview, then import

Go to **Settings → Integrations → Zen Planner**:

1. Choose the file and what kind of file it is.
2. Click **Preview**. Nothing changes. You see:
   - the column mapping
   - how many issues and members would be created, updated or resolved
   - every skipped row, with the reason it was skipped
3. If a column was guessed wrong, change it and preview again.
4. Choose **the same file** again with the same options and click **Import**. Import is only accepted for the exact file, columns and options you just previewed, and only within 2 hours of that preview.

Each import is recorded under **Recent runs** and in the audit log.

### What the import does

- **Matching people:** by Zen Planner person ID first. If there is no ID, it matches by email when exactly one member has that email.
  - A matched member gets the Zen Planner ID saved, but only if they didn't already have one.
  - Someone not found who has a name is added as a new member, with source "Zen Planner".
  - A row with no ID and no email is skipped, and so is a new person with no name. Nothing is invented for either.
- **Declined payments file:**
  - If a status column is mapped, only failure statuses count (declined, failed, rejected, returned and similar); approved rows are skipped.
  - Identical rows are counted once.
- **Past-due balances file:**
  - Positive amounts per person are added up. Zero, negative and credit amounts (shown as `(10.00)`) are skipped.
- **Re-importing** the same file creates no duplicates. A problem that comes back after it was resolved is reopened.
- **"This file is the complete list":** tick this only when the export covers *everyone* with that kind of problem.
  - When ticked, open issues of **that kind only** that are missing from the file are marked resolved.
  - When not ticked, nothing is resolved.
  - A declined-payments file never resolves past-due balances, and the reverse.
- **Phones** are normalised to +1 format when they look like US numbers.

### 3. The card-update link

Members billed in Zen Planner update their card in Zen Planner, not here.
- Paste the link your gym uses for that, often your Zen Planner member portal or app login page, into **Card-update link** on the same card. It must start with `https://`.
- Templates use it as `{update_link}`. If no link is set, the send screen warns you.

### 4. Messaging

Messages go out through this app's own SMS and email providers, never through Zen Planner.

**Sending is off by default** (`OUTREACH_SEND_ENABLED`). While it is off, messages are recorded as "not sent" and nobody is contacted.

Before turning sending on, test with staff phone numbers only.

## Known limits

- **One-off snapshots.** Each file is a snapshot, so issues are only as current as the last upload. Nothing updates automatically between imports.
- **Possible double-counting.** A past-due balance can include the same money as a declined payment that's already listed. Both will show as separate issues; staff should treat them as one conversation.
- **Unknown file formats.** The real formats of Zen Planner reports are unconfirmed. Try a real export first with Preview.
- **Size limit.** Files are limited to 5 MB. Export a shorter date range if needed.
- **Consent.** Opt-outs recorded in Zen Planner aren't imported, because no report format for them is confirmed. Opt-outs recorded in this app (STOP replies) are honoured.

## The API route (not built)

Zen Planner has an official API through the Daxko Partners program, which uses OAuth 2.0. Access is arranged through Daxko, not self-service.
- API reference: https://docs.partners.daxko.com/openapi/ZenPlanner/v1/
- Partners portal: https://docs.partners.daxko.com/
- Help article: https://help.daxko.com/s/article/ZEN-PLANNER-ENGAGE-Advanced-Gym-Management-API-Integration

We have not built against it. We couldn't read its documentation from this build environment, and we won't guess endpoints, fields or permissions.

To add a live sync:
1. Get partner API access and sandbox credentials from Daxko.
2. Confirm which endpoints return declined payments, balances and opt-outs, and with what fields and paging.
3. Write a `zenplanner/adapter.ts` that implements the same `BillingSource` interface as Mindbody and the CSV import (`src/lib/integrations/billing-source.ts`). Add a capabilities checklist gating live mode, as `mindbody/capabilities.ts` does.
4. Put credentials in server environment variables only, never in the browser or the database.

The data model already supports it: `members.zenplanner_person_id`, the `zenplanner` source on issues, runs and connections.

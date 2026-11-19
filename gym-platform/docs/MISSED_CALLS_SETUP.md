# Missed calls, texting and lead follow-up: setup

This covers connecting a gym's phone number so missed calls turn into leads and
get a text back, how two-way texting and STOP work, staff alerts, and
automated sequences. **None of it has been run against a real Twilio account
yet.** Everything below was tested with mocked providers and Twilio-shaped
webhook requests in demo mode.

## What a gym gets

- **Missed calls** (Messages & leads → Missed calls): every missed call is
  listed until someone calls back. A caller the gym doesn't know becomes a
  lead (shown as "Unknown caller (555) …" until a name is added). A member who
  calls is matched to their profile and no lead is made.
- **Text-back:** after a missed call, the caller gets one text (at most one per
  number every 12 hours). Off by default. Turn it on in Missed-call settings.
- **Call-backs:** log the outcome in the list: reached, no answer, voicemail,
  texted, no call-back needed, or spam / wrong number. "No answer" and
  "voicemail" keep it on the list. "Spam" closes the lead it created, and later
  calls from that number are recorded but get no lead, text or alert.
- **Lost leads who get back in touch:** a lead marked lost (not spam, not a
  merged duplicate) who calls or texts again is reopened as Contacted, with
  a note in its history, and is back on the To do list. No new lead is made
  and no sequence restarts. STOP doesn't reopen anything.
- **No phone integration?** Use "Log a missed call" to enter calls seen on the
  desk phone. Everything else works the same.
- **To do list:** open leads that need a person now, most urgent first: they
  replied, they called, their trial class passed an hour ago with no
  check-in (likely a no-show: reschedule them), brand new and never
  contacted, then follow-ups due. A lead leaves the list once someone logs
  contact.
- **Lead pipeline:** open leads by stage, plus those joined or lost in the
  last 30 days ("Show all" for older ones). Search by name, email or part of
  the phone number.
- **Lead page** (`/app/leads/<id>`): contact details, stage (lost needs a
  reason), next follow-up date, log a call or note, send a text, and the full
  history of calls, texts and notes.
- **Book a trial from the lead page:** pick a class (next two weeks, classes
  that allow trials) while you're on the phone. The app makes their member
  record, books the free trial, notes it in the history and moves them to
  Trial booked. They sign the waiver when they arrive (check-in flags it).
  Picking another class later moves the trial; the first booking is
  cancelled. Needs their first name.
- **Duplicates:** the same phone or email already updates one lead. When
  the same person shows up with different details (a caller, then a web
  form), the lead page lists "Might be the same person" (same email, phone,
  or first and last name). "Merge into this lead" keeps the page's lead,
  fills in what it's missing, moves calls and texts to it and closes the
  other as a duplicate. Nothing is deleted; the duplicate's history shows on
  the kept lead, and duplicates drop out of the pipeline and Results.
- **Assigned to:** each lead can be given to someone on the desk or
  management team (lead page → Assigned to). The first person to log a call
  or send a text picks up an unassigned lead. The To do list filters by
  Everyone, Mine and Unassigned and shows who has each lead. Giving a lead
  to someone else emails them (to their invite address). Coaches can't be
  assigned: they don't see the To do list. Staff show by the name given on
  their invite; an owner or manager can set or fix it under Settings → Team
  & roles (otherwise their invite email shows).
- **Staff alerts:** an email and/or text to the desk when a new lead, missed
  call or text comes in.
- **Automations:** sequences of texts and emails that start on a trigger.
- **Saved replies:** buttons above the text box (lead page and inbox) that
  drop in a prepared answer, filled with the person's name and the gym's
  link, to edit before sending. Managers edit them on the Automations tab.

## 1. Server settings

Set these as environment variables on the server (never in code or the
browser). Names are in `.env.example`.

| Variable | What it does |
| --- | --- |
| `NEXT_PUBLIC_APP_URL` | The public URL Twilio calls, e.g. `https://app.example.com`. Used in webhook URLs, links in texts and signature checks. |
| `SMS_PROVIDER` | `twilio` to send real texts. Anything else logs texts to the console. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | From the Twilio console. The token also verifies incoming webhooks. |
| `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` | Optional. A Twilio API key used to fetch voicemail audio instead of the auth token. |
| `TWILIO_FROM_NUMBER` | The shared number texts are sent from, in +1 format, for any gym without its own number (see 2a). |
| `WEBHOOK_SIGNING_SECRET` | Signs the unsubscribe links in emails (and member QR codes). **Required outside demo mode**: without it, automated emails to leads stop with "WEBHOOK_SIGNING_SECRET is not set" on the sequence card, and members see "check in at the desk" instead of a QR code. Use a long random value; changing it invalidates links already sent. |
| `OUTREACH_SEND_ENABLED` | **Must be `true` for any text-back, sequence step or staff alert to leave the server.** Otherwise they are recorded as "not sent" so testing never messages anyone. |

Without `TWILIO_AUTH_TOKEN`, the phone webhooks refuse every request (501),
except in demo mode.

## 2. Connect the gym's Twilio number

In the Twilio console, open the phone number's settings:

1. **Voice → A call comes in:** Webhook, HTTP POST,
   `https://<your app>/api/webhooks/voice?gym=<gym slug>`
2. **Messaging → A message comes in:** Webhook, HTTP POST,
   `https://<your app>/api/webhooks/sms?gym=<gym slug>`

Delivery reports need nothing in the console: each text the app sends asks
Twilio to report back to `/api/webhooks/sms/status`. A text that doesn't
arrive shows as failed with a plain reason (landline, number not in
service, blocked as spam, blocked by the person). A failed missed-call
text-back shows "text failed" on the call, so the desk phones instead.

The exact URLs for a gym are shown in the app under Messages & leads → Missed
calls → Missed-call settings → "Connecting your Twilio number". The gym slug
is the one in the gym's public page URL (`/g/<slug>`).

## 2a. Give each gym its own number

With more than one gym on a deployment, each needs its own Twilio number,
otherwise texts from every gym come from `TWILIO_FROM_NUMBER` and replies
can only be routed to one of them. Buy the number in the same Twilio account
(Twilio only sends from numbers on the account), point its webhooks at that
gym (step 2), then register it. **Only the platform can do this**: gym
managers can't add or change numbers, so one gym can't text as another. Run
in the Supabase SQL editor (service role):

```sql
insert into public.gym_phone_numbers (gym_id, phone, label)
select id, '+15551234567', 'Front desk line' from public.gyms where slug = '<gym slug>';
```

A number can belong to only one gym. Once registered:

- every text that gym sends (text-backs, sequences, staff texts, alerts,
  reminders) goes out from it;
- calls and texts to it go to that gym even if the webhook URL has no `?gym=`;
- if a webhook URL's `?gym=` names a different gym than the number belongs
  to, the request is refused (404), so crossed wiring shows up in Twilio's
  error log instead of landing leads in the wrong gym.

The number in use is shown under Missed-call settings → "Connecting your
Twilio number".

## 3. Missed-call settings (manager)

Messages & leads → Missed calls → Missed-call settings:

- **Ring this number first:** the desk phone or a cell, in full. When set, a
  call rings it for "Ring for" seconds. If nobody answers, the call is missed
  and the caller hears a short message. When empty, every call is treated as
  missed right away.
- **Ring for (seconds):** keep this **shorter than that phone's own voicemail
  pickup**. If the forwarded phone's voicemail answers, Twilio reports the call
  as answered and it won't show as missed.
- **Text-back message:** may use `{gym_name}` and `{first_name}`, and must say
  how to opt out ("Reply STOP to opt out.").
- **After-hours text-back (optional):** sent instead of the text-back
  message during quiet hours, e.g. "We're closed, we'll call you first
  thing tomorrow." Same placeholders and opt-out rule. Empty: the usual
  message at any hour.
- **Let missed callers leave a voicemail:** off by default. When on, a
  missed caller hears "please leave a message after the tone" and can talk
  for up to 2 minutes. Twilio records it and keeps it on the Twilio account;
  the app stores only the recording's link and length. Staff play it on the
  Missed calls list or the lead's page; the app fetches the audio from Twilio
  with the server's credentials, so it plays only when `TWILIO_ACCOUNT_SID`
  and `TWILIO_AUTH_TOKEN` are set and only for recordings on that account.
  The Twilio callback is `https://<your app>/api/webhooks/voice/voicemail`;
  nothing needs setting in the Twilio console for it. Check your state's
  call-recording rules before turning it on; the prompt tells callers they
  are leaving a message. Text-back still goes out as usual.
- **Quiet hours:** automated sequence steps wait until quiet hours end (gym time
  zone). A text-back answers a call the person just made, so it goes right
  away (the after-hours message, if set).

## 4. Staff alerts (manager)

Missed calls tab → Staff alerts. Add an email, a phone, or both, and choose
which events alert: new lead, missed call, someone texts the gym.

- When the lead is assigned to someone, that person also gets the alert by
  email (to the address their invite went to), using the same on/off
  switches. Works even with no desk email or phone set.
- Only things that came from outside alert (web form, API, Twilio). Leads or
  calls staff enter themselves don't.
- Texts into the gym alert at most once per conversation every 30 minutes.
  STOP/START and coaches' own inboxes don't alert.
- No alert texts during quiet hours. They are skipped, not queued; the email
  still goes, and the To do list has it in the morning.
- **Still waiting:** if someone who texted back, called, or came in as a new
  lead still has no contact logged after the reminder time (30 minutes by
  default; 15 minutes to 2 hours, or off), the desk and the assignee get one
  "Still waiting" alert, noted in the lead's history. Sent by the scheduled
  job (`/api/cron`, every 15 minutes), so it can be up to 15 minutes late.
  Not during quiet hours: overnight leads are reminded when they end. Only
  waits from the last 24 hours.

## 5. Automations (manager)

Messages & leads → Automations. "Add starter sequences" adds three plain ones
(new lead, trial booked, after the trial), **paused**, with no offers or
prices. Read and edit them, then turn them on.

Only triggers the app actually fires can be chosen: a new lead (form, manual,
API), someone new calls and nobody answers, a lead books a trial, a lead is
marked trial done, a member becomes alumni. Sequences on any other trigger
are flagged as never running.

Templates use `{{first_name}}`, `{{gym_name}}` and `{{link}}` (the gym's public
page). The first text in a sequence must include STOP. A lead leaves their
sequence when they reply, text STOP, join or are marked lost.
Every automated email to a lead ends with the gym's name, its primary
location's address and an unsubscribe link (`/u/<token>`, a button press, so
mail scanners can't unsubscribe people). An unsubscribed lead gets no more
automated emails; texts continue unless they reply STOP. Booking a
trial ends the "come try a class" sequences. **Pausing a sequence ends it for
everyone in it now**; turning it back on only affects new people. If
missed-call text-back is on, don't give a "someone new calls" sequence an
immediate first step, or the caller gets two texts. If a step fails
to send, only that person's sequence stops and the error is shown on the card.

## Texting rules the code enforces

- Phone numbers are stored in +1 format; "(555) 123-4567" and "555-123-4567"
  match the same person.
- **STOP** (also STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, OPTOUT, REVOKE)
  only counts when it is the whole message, so "stop by Thursday?" is a normal
  reply. **START** (also UNSTOP, YES) opts someone back in only if they had
  opted out; otherwise "Yes" is an ordinary reply. STOP opts out every member and lead with that number. Staff can't text
  someone who has opted out; the app shows why instead of a send box.
- A lead who replies leaves their sequence and goes to the top of the To do
  list.
- Someone new who texts the gym becomes a lead with no automated sequence.

## Known limits

- **Not run against real Twilio.** Do a test with a staff phone first: call the
  number and let it ring out, check the text-back arrives and the call is
  listed, reply to the text, text STOP and START.
- **One Twilio account per deployment.** Each gym can have its own number
  (2a), but all numbers must be on the account in `TWILIO_ACCOUNT_SID`.
  Registering numbers is a SQL step; there is no admin screen for it.
- **Voicemail on the forwarded phone** counts as answered (see Ring for).
- **Voicemail playback** uses `TWILIO_API_KEY_SID` and `TWILIO_API_KEY_SECRET`
  when set (Twilio's recommendation for fetching media), otherwise the
  account SID and auth token. A 0-second recording is dropped.
- **Lost delivery reports:** the scheduled job (`/api/cron`) asks Twilio
  about texts still "sent" 12 to 24 hours later (at most 25 per gym per
  run, newest first) and records the result. A text older than that with no
  report stays "sent".
- **Voicemails aren't transcribed**, and deleting one means deleting it in
  the Twilio console. Recordings are untested against real Twilio, like the
  rest of this.
- **A rare double text-back:** if Twilio delivers the same missed call twice at
  the same instant, both could text before the duplicate call record is
  rejected. Normal retries arrive seconds apart and are handled.
- **Email replies aren't read by the app.** Unsubscribing works through the
  link only.
- **US/Canada formatting assumed** for numbers typed without a country code.

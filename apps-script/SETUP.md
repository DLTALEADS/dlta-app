# DLTA Dialer API setup (multi-user logins and lead ownership)

The dialer no longer reads the Sheet with a public API key. Every read and write
goes through this Apps Script web app, which checks who is logged in and who
owns each lead.

## One-time setup (about 10 minutes)

1. Go to script.google.com while signed in as the Google account that owns the
   lead Sheet. Click New project. Name it "DLTA Dialer API".
2. Delete the starter code, paste in all of `Code.gs` from this folder, and save.
3. In the function dropdown at the top, pick `setup` and click Run. Approve the
   permissions prompt. This:
   - adds 4 columns after the existing 45: assigned_to, assigned_at,
     last_called_by, last_called_at (existing columns are never touched)
   - creates an "agents" tab with George (admin), Tom, Yaser, Guero (admin)
   - creates the login signing secret (stored in Script Properties, never in code)
4. Deploy > New deployment > type Web app.
   - Execute as: Me
   - Who has access: Anyone
   Click Deploy and copy the Web app URL (ends in /exec).
5. Put that URL into `API_URL` near the top of `index.html` on the
   multi-user-assignments branch, then merge the branch to publish.

## Logins

- Each person picks their name and types a 4-digit PIN. The first PIN they
  type becomes theirs. Only a salted hash is stored in the agents tab.
- Forgot PIN: in the Apps Script editor, run `resetPin` with their name (edit
  the call or use a one-line wrapper), or clear their pin_hash cell in the
  agents tab. They set a new PIN on their next login.
- Remove someone: set active to FALSE in the agents tab.
- 5 wrong PINs locks that name for 15 minutes.
- Logins last 12 hours.

## How ownership works

- My Leads: leads assigned to you. Pool: unclaimed leads. Admins also get All.
- Claim a pool lead with the Claim button, or just work it: the first save,
  status change or text on a pool lead claims it.
- Nobody can save on a lead someone else owns. Admins can reassign any lead,
  or send it back to the pool, from the lead screen.
- New Landvoice rows arrive with the 4 new columns blank, so they land in Pool.

## Follow-ups and the daily sweep

- Every disposition sets the next follow-up date (called: next business day,
  callback: 2 business days, text: 2, door knock: 3, mail or letter: 7,
  not interested: 60, DNC or listed: cleared). Agents can change it anytime.
- The Due tab shows follow-ups due today or overdue, most overdue first, and
  opens first at login when anything is due.
- `sweepOverdue` runs every morning at 6am (setup installs the trigger). It
  sends a lead back to the Pool when its follow-up is 3+ days overdue with no
  call, or when it was claimed 7+ days ago and never called. It writes the
  reason into the lead's call history. Change FOLLOWUP_GRACE_DAYS or
  CLAIM_IDLE_DAYS at the top of Code.gs to adjust.
- Appointments are saved in the "appointments" tab and show on the calendar.

## Drip

- Claiming a lead (or working a pool lead, or an admin assigning it) starts
  the drip. Steps, counted in days from the claim: 0 text, 2 call, 4 text with
  infographic, 7 postcard, 10 text, 14 call, 21 text, 30 postcard, 45 text.
- Text steps wait in the agent's queue ("drip texts ready" card on My Leads).
  Send opens Messages with the text filled in and moves the lead to its next
  step. Texts only go out 9am to 8pm.
- Call steps set the follow-up date so the lead shows in Due. Postcard steps
  add the address to the "mailers" tab for the monthly batch.
- The drip stops when the lead becomes Appt Set, Not Interested, DNC, Listed
  or Referred, or goes back to the Pool. Edit DRIP_STEPS and DRIP_TEXTS at the
  top of Code.gs to change timing or wording.

## EspoCRM call log

Every dialer save that is an activity (a call, a status, a note, a text, a door
knock or mail) also logs to EspoCRM on the matching Lead. A follow-up date
change on its own is not logged.

- The save never talks to Espo. It adds one row to the "espo_queue" tab and
  returns. `processEspoQueue` runs every 5 minutes (setup installs the
  trigger) and sends the queue.
- Leads belong to the n8n "DLTA Sheet → EspoCRM" workflow. This script only
  reads them: it finds the Lead by the custom field cLeadId (the Sheet's
  lead_id) and saves the Espo id in the espo_lead_id column so it searches
  once per lead. It never creates or edits a Lead. If n8n has not made the
  Lead yet, the job waits; after 24 hours it stops waiting.
- Calls and texts become an Espo Call (Outbound; Held for Callback, Appt Set,
  Not Interested, Listed or Referred, Not Held otherwise), named
  "Disposition - Agent", assigned to the agent's espo_user_id when set.
  Door knocks and mail become a Note on the Lead.
- A failed send is retried every 5 minutes, 12 times (about an hour), then
  left in espo_queue with its last_error so you can see what went wrong.
- Admins see one line under their name: "CRM sync: N waiting" (plus failed,
  if any; hover for the last errors). "CRM sync: off" means it is switched off.

Settings, in Project Settings > Script Properties (never in code; this repo
is public):

| Property | Value |
| --- | --- |
| ESPO_URL | https://crm.dltaleads.com |
| ESPO_API_KEY | the API key of an Espo API User (role: read Lead, create Call and Note) |
| ESPO_SYNC_ON | 1 to run. Anything else, or a missing property, turns it all off. |

Fill espo_user_id in the agents tab with each agent's Espo User id (open the
user in Espo; the id is the last part of the URL).

## Daily inventory

An agent declares a fixed set of leads for the day (up to 23, all from one lead
tab) and the app routes it. Stored in the `daily_inventory` tab (setup creates
it): one row per lead, per agent, per day, with its position. Declaring again
replaces that agent's set for today; earlier days stay as history.

- With a start address, Google Maps (Apps Script `Maps.newDirectionFinder`, no
  API key) orders the stops for the shortest round trip from the start and
  back, and stores miles and drive time. Leads with no street address go last.
- With no start address, or if Maps fails or hits its daily quota, the set is
  still saved, in the order the agent picked.
- Declaring never claims a lead. Agents can only use their own and pool leads;
  admins can declare for an agent (`agent` in the request).
- While the open lead is in today's inventory, Prev, Next and the big Next lead
  button follow the inventory order. On any other lead they follow the list.

Actions: `dailyInventory` (read today's set), `setDailyInventory`
(`sheet`, `leads: [{row, lead_id}]`, optional `start`), `clearDailyInventory`.

After pasting the new Code.gs, run `setup` once; Apps Script may ask you to
authorize the Maps service.

## Updating the script later

Deploy > Manage deployments > pencil icon > Version: New version > Deploy.
This keeps the same URL, so the dialer needs no change.

## Tests

`node tests/api.test.js` runs the backend against a fake Sheet (and a fake
Maps directions service). The daily inventory screens have a manual checklist
in `tests/daily-inventory-checklist.md`.

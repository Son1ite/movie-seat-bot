# Movie Seat Bot

A Cloudflare Worker that watches IMAX Sydney for Friday/Saturday 5:40pm
sessions of "The Odyssey", polls seats M14/M15/M16, and places a guest
checkout hold the moment all three are simultaneously available. It never
submits payment — it stops at the hold and sends you a link to finish
paying yourself.

Every request the Worker makes is grounded in [`captured-requests.md`](./captured-requests.md),
captured live against the real site. **Read that file before relying on
this bot** — it documents an important finding: M14/M15/M16 are "Full
Recliner" seats (not Standard), and it documents what was and wasn't
independently verified end-to-end.

## Before you go live: seat-type dry run

Per the design brief, do this before trusting the bot with a real session:

1. Open the IMAX Sydney seat map for any Odyssey session and confirm row M
   still shows the reclining-chair "Full Recliner" icon in the legend, not
   a plain red "Reserved/X" icon. If it's changed to something else
   (Couples, Companion, Wheelchair, Private Box), **stop** — the ticket
   `Key` and pricing in `captured-requests.md` (`Code: "0011"`,
   `AreaId: 6`) will no longer apply, and the request shape may need
   different fields (surcharges, linked-pair rules, etc).
2. Find any currently-available seat anywhere at IMAX Sydney (any film,
   any date) and use the `/trigger` endpoint or a manual `curl` against
   `/api/ticketing/ticketsandseats` to confirm the hold call still returns
   `{"Success":true,"Data":{"Token":...,"TimeRemaining":...}}` in the shape
   documented in `captured-requests.md`. Do **not** test this against
   M14/M15/M16 directly unless they're actually available — you'd be
   placing a real hold on a real seat.
3. Confirm the resume URL (`.../orders/tickets#token={Token}&step=payment`)
   actually opens your held cart in a browser. This pattern was found in
   the site's own JS but not independently exercised end-to-end during
   capture — verify it before depending on it.

## What this does NOT do

- Never calls `/api/ticketing/payment` or enters any card/billing details.
- Never logs into a Cinebuzz account (guest checkout only).
- Only ever selects M14, M15, M16 — no other seats, seat types, or films.
- Has no confirmed way to cancel a hold early — holds are left to expire
  on their own countdown (see `captured-requests.md` §4). If you don't
  want a hold, ignore the notification and let it lapse.

## Setup

### 1. Install Wrangler and log in

```bash
npm install -g wrangler
wrangler login
```

This opens a browser to authorize Wrangler against your Cloudflare
account.

### 2. Create the KV namespace

```bash
wrangler kv namespace create SEAT_BOT_KV
```

Copy the `id` it prints into `wrangler.toml`, replacing
`REPLACE_WITH_YOUR_KV_NAMESPACE_ID` in the `[[kv_namespaces]]` block.

### 3. Set config vars

Edit the `[vars]` block in `wrangler.toml` directly for non-sensitive
config:

- `GUEST_NAME`, `GUEST_EMAIL`, `GUEST_PHONE` — for your own reference;
  note these are **not** actually sent in the hold request (guest contact
  details are only collected at the payment step, which this bot never
  reaches — see `captured-requests.md` §3).
- `TARGET_SEATS`, `DAY_FILTER`, `TARGET_TIME`, `TIME_TOLERANCE_MIN` —
  adjust if your target session ever changes.

### 4. Set the ntfy.sh topic as a secret

```bash
wrangler secret put NTFY_TOPIC
```

Pick a hard-to-guess topic name (anyone who knows it can read your
notifications and could, in principle, spam your device — ntfy.sh topics
aren't private by default). Subscribe to it in the ntfy app or at
`https://ntfy.sh/<your-topic>` before going live so you actually see the
alert.

### 5. Deploy

```bash
wrangler deploy
```

Cron Triggers are already configured in `wrangler.toml` at `* * * * *` —
Cloudflare's tightest supported interval (1 minute), confirmed against
current docs. The Free plan allows up to 3 Cron Triggers total and gives
~10ms of CPU time per invocation (fetch/network wait time doesn't count
against this — only actual JS execution does, which should be well within
budget for this bot's logic).

## Manually triggering (for dry-run testing)

The Worker exposes two HTTP routes on its own `*.workers.dev` URL (or
custom domain) for testing outside the cron schedule:

```bash
curl https://movie-seat-bot.<your-subdomain>.workers.dev/trigger
```

Runs one full cycle immediately (discovery-if-due, then seat polling for
every watched session) and returns a plain-text log of what happened.
Use this to dry-run against a currently sold-out session — you'll see
`Booked` statuses logged for M14/M15/M16 without anything being held,
which confirms discovery and polling work end-to-end before you trust it
to fire for real.

```bash
curl https://movie-seat-bot.<your-subdomain>.workers.dev/status
```

Dumps current KV state (watchlist, hold flag, last discovery time) as
JSON — useful for confirming the watchlist actually picked up the right
sessions, or for seeing a placed hold's token/resume URL without waiting
for the ntfy notification.

## How it works

Each cron tick (`scheduled` handler):

1. If a hold is already flagged in KV, check whether it's still alive
   (seats still read `"Booked"`, and wall-clock time hasn't exceeded the
   hold's `TimeRemaining`). If still alive, skip everything else this
   tick. If expired/released, clear the flag and resume normal watching.
2. **Session discovery** (throttled to run at most every
   `DISCOVERY_INTERVAL_MIN`, default 20): calls
   `GET /Cinemas/GetSessions?cinemaIds=96&date=YYYY-MM-DD` for each day out
   to `DISCOVERY_DAYS_AHEAD`, filters for The Odyssey at IMAX Sydney on a
   `DAY_FILTER` day within `TIME_TOLERANCE_MIN` minutes of `TARGET_TIME`,
   and updates the KV watchlist, logging any sessions added/removed.
3. **Seat polling**: for every watched session, calls
   `POST /api/ticketing/session` and checks the `Status` of M14/M15/M16,
   logging a timestamped line per session.
4. The moment all three read `"Available"` on some session: looks up the
   current "Recliner - Adult" ticket `Key` from that same response, calls
   `POST /api/ticketing/ticketsandseats` to place the hold, stores the
   returned `Token`/resume URL/expiry in KV, sets the hold flag, and sends
   an ntfy.sh notification with the session time, resume link, and expiry.
5. If anything returns an unexpected HTTP status or response shape (the
   site changed something), sends a "capture may be stale" ntfy alert
   (rate-limited to once per 6 hours via a KV flag) instead of retrying
   aggressively, and stops that cycle early.

## Known gaps / things to watch

- **Release**: no working early-release endpoint was found — see
  `captured-requests.md` §4. If you don't finish paying, the hold simply
  expires on its own (~10 minutes observed).
- **Bot protection**: the site sits behind a Cloudflare challenge on its
  homepage. None of the three endpoints this bot uses triggered a visible
  challenge during manual testing, but that testing was done from a
  browser with an existing session — a cold Worker `fetch()` may be judged
  differently. Watch the first few real cron runs' logs (`wrangler tail`)
  for unexpected 403/503s.
- **Session cookie threading**: the hold request forwards any `Set-Cookie`
  from the seat-status call as a `Cookie` header on the hold call, as a
  defensive measure to keep both calls on the same server-side cart. This
  wasn't isolated and independently confirmed as strictly required (the
  browser test that validated the hold flow had cookies managed
  automatically) — if holds fail with a cart/session mismatch error, this
  is the first thing to check.
- **Resume URL**: derived from the site's own JavaScript
  (`#token=...&step=...` pattern), not fully exercised end-to-end during
  capture. Verify it during your dry run (step 3 above).

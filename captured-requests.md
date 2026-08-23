# Captured Requests — eventcinemas.com.au booking flow

All requests below were captured live against the production site
(`https://www.eventcinemas.com.au`) on 2026-08-24, using a real IMAX Sydney
session of "The Odyssey" (cinema id 96). Session discovery and seat-status
requests were observed directly via the browser network log. The
add-to-cart/hold request was verified with a real, live test hold (seat A1,
a Front Section View seat — chosen because it was actually available; row M
recliner seats were sold out in every session checked) and then a release
attempt was also tested and its actual (limited) behavior is documented
below. No payment request was ever called.

## IMPORTANT — seat type finding

Row M (seats M14, M15, M16) at IMAX Sydney are **NOT standard seats**. They
are "Full Recliner" seats:

- CSS class on the seat map: `club non-standard seat` (not plain `seat`)
- `AreaId: 6`
- `IsPlatinum: true`
- Icon in the legend: the reclining-chair "Full Recliner" icon, not the
  plain red "Reserved" X icon.

This matters because Recliner seats use a different, higher-priced ticket
type than Standard seats. The guest-eligible (non-membership) ticket for
this area is:

```json
{
  "AreaId": 6,
  "Name": "Recliner - Adult",
  "Code": "0011",
  "Key": "LPR9422;38062;;;",
  "Id": 38062,
  "Price": 65.00,
  "BookingFee": 1.80,
  "SeatQty": 1
}
```

(There is also a "Cinebuzz - IMAX Recliner" ticket at the same AreaId, but
it requires a logged-in Cinebuzz account and is NOT usable for guest
checkout — do not use it.)

**Availability caveat:** across every session checked (this Friday, a
Saturday two weeks out, and a session near the end of the release window,
plus two entirely different films in the same auditorium), all 74 recliner
seats including M14/M15/M16 were "Booked". This looks like high real demand
for a hyped release, not a structural block — Event Cinemas normally
publishes each week's sessions on the **Tuesday morning** before that week
(see https://support.eventcinemas.com.au/support/solutions/articles/51000369867-when-do-sessions-get-put-on-sale-),
though high-demand titles like this one can have sessions published weeks
further ahead. The practical implication: freshly-published sessions are
the best chance of catching M14-16 in "Available" state, so discovery
should run frequently enough to catch new sessions shortly after they
appear (particularly right after Tuesday mornings, Australia/Sydney time).

## 1. Session discovery

```
GET https://www.eventcinemas.com.au/Cinemas/GetSessions?cinemaIds={cinemaId}
GET https://www.eventcinemas.com.au/Cinemas/GetSessions?cinemaIds={cinemaId}&date={YYYY-MM-DD}
```

- `cinemaIds=96` is IMAX Sydney. (Confirmed by clicking "IMAX Sydney" in the
  cinema picker and observing this exact request fire.)
- Omitting `date` returns today's sessions only. Passing `date=YYYY-MM-DD`
  returns that specific day's sessions. There is no bulk/range endpoint —
  each day must be requested individually. Dates outside the currently
  published window (verified: nothing beyond 2026-09-23 for this title as
  of capture time) return a response where the movie is simply absent from
  `Data.Movies` (not an error, not an empty session list — the whole movie
  entry disappears for that date).
- No auth/cookie required. Plain GET, no special headers observed beyond
  standard browser headers.
- Response shape (fields relevant to this bot):

```json
{
  "Success": true,
  "Data": {
    "CinemaIds": [96],
    "Movies": [
      {
        "Id": 19797,
        "Name": "The Odyssey",
        "MovieUrl": "/movie/the-odyssey",
        "CinemaModels": [
          {
            "Id": 96,
            "Name": "IMAX Sydney",
            "Url": "imax-sydney",
            "Sessions": [
              {
                "Id": 15546043,
                "MovieId": 19797,
                "CinemaId": 96,
                "StartTime": "2026-08-28T17:40",
                "ScreenType": "IMAX"
              }
            ]
          }
        ]
      }
    ]
  }
}
```

The Worker should filter `Movies[].Name === "The Odyssey"`, then
`CinemaModels[].Id === 96`, then `Sessions[]` where `StartTime`'s
day-of-week is Friday or Saturday and the time-of-day is 17:40 ±10 min
(configurable). `Sessions[].Id` is the session id used everywhere below.

To cover the whole currently-published window, iterate `date=` from today
out N days (the movie's `LastSession` field — present on the no-date-param
response — tells you the current end of the published window; stop
iterating once a date's response no longer contains the movie).

## 2. Seat status (and ticket-type lookup)

```
POST https://www.eventcinemas.com.au/api/ticketing/session
Content-Type: application/json
Body: {"sessionId":"15546043","bookingSource":"www|movies"}
```

- No auth required for a fresh session — this is exactly what fires when
  you open `https://www.eventcinemas.com.au/orders/tickets#sessionId=15546043&bookingSource=www|movies`
  (the `#sessionId=...` fragment is read by client JS, which then makes
  this POST — a Worker must construct this POST directly since URL
  fragments are never sent to a server).
- `bookingSource` was observed as the literal string `www|movies` in every
  capture; treat as a fixed constant unless you observe otherwise.
- Response is large (includes ticket-type catalogue, payment config, terms,
  etc). The fields this bot needs:

```json
{
  "Success": true,
  "Data": {
    "Tickets": [
      {
        "AreaId": 6,
        "Name": "Recliner - Adult",
        "Code": "0011",
        "Key": "LPR9422;38062;;;",
        "Id": 38062,
        "Price": 65.00,
        "BookingFee": 1.80,
        "SeatQty": 1
      }
    ],
    "Seats": {
      "SessionId": 15546043,
      "SessionCode": "7974",
      "Rows": [
        {
          "RowName": "M",
          "Seats": [
            {
              "AreaId": 6,
              "IsPlatinum": true,
              "Status": "Booked",
              "SeatId": "0000000001|2|6|19",
              "SeatName": "M14"
            }
          ]
        }
      ]
    }
  }
}
```

- `Status` values observed: `"Available"`, `"Booked"`, `"Spacer"` (a
  non-seat gap in the row layout — skip these).
- To check M14/M15/M16: find `Rows[].RowName === "M"`, then
  `Seats[].SeatName in {"M14","M15","M16"}`, then check
  `Status === "Available"` for all three.
- This same call is also how the ticket-type `Key` for "Recliner - Adult"
  (needed for step 3) is discovered per-session — the `Key` value was
  stable across the two sessions tested, but re-reading it from this
  response each time (rather than hardcoding) is safer, since ticket
  catalogues can vary by session/pricing tier.

## 3. Add-to-cart / seat hold (guest checkout)

```
POST https://www.eventcinemas.com.au/api/ticketing/ticketsandseats
Content-Type: application/json
x-evt-seq: 3
Body: {
  "sessionId": "15546043",
  "bookingSource": "www|movies",
  "Seats": ["M14", "M15", "M16"],
  "Tickets": [
    { "Key": "LPR9422;38062;;;", "Quantity": 3 }
  ],
  "isMobile": false,
  "MemberCards": [],
  "upgradev2": false
}
```

- `x-evt-seq` header is the total seat count in this request (observed as
  `ve.getTotalSeats()` client-side — i.e. `Seats.length`).
- `Seats` is an array of seat **names** (strings like `"M14"`), not seat
  IDs.
- `Tickets` is an array of `{Key, Quantity}` — one entry per ticket type,
  with `Quantity` being the *count* of that ticket type, not one entry per
  seat. For 3 recliner seats all going to the same "Recliner - Adult"
  ticket type, this is a single entry with `Quantity: 3`.
- No name/email/phone field appears anywhere in this request. Guest contact
  details are NOT part of the hold step — they are only collected later, at
  the payment step (which this bot must never call). "Guest checkout" here
  simply means: no login/auth cookie is present when this call is made.
- **Live-verified response shape** (captured against a real available seat,
  A1, with ticket Key `LPR9767;39520;;;` "Adult - Front Section View" —
  chosen only because row M had no live availability to test against; the
  request/response shape is generic and not specific to seat/ticket type):

```json
{
  "Success": true,
  "Data": {
    "Token": "ded35072553f955e5a864bcfb95d8314",
    "TimeRemaining": 599
  }
}
```

- `Token` is the durable identifier for this hold/cart. `TimeRemaining` is
  the hold's countdown in seconds (~10 minutes observed).
- **Resume URL** (derived from the site's own JS — pattern
  `"#token="+e+(i?"&step="+i:"")` found in
  `cdn.eventcinemas.com.au/cdn/scripts/build/bundle-*.js` — NOT
  independently browser-verified end-to-end, since doing so would require
  progressing toward payment):

```
https://www.eventcinemas.com.au/orders/tickets#token={Token}&step=payment
```

  This should let the user resume the held cart in their own browser via
  the `Token` alone, without needing any cookie carried over from the
  Worker's HTTP client. Confirm this works the first time the bot actually
  fires, since it wasn't fully exercised end to end.
- On seat-conflict errors (e.g. a seat was taken between your seat-status
  check and this call), the site's own error handler expects a shape like
  `{Data: {Seats: [...]}}` in the error body to refresh the seat plan —
  treat any non-200 or `Success: false` response as "seat no longer
  available, do not proceed," log it, and return to normal polling.

## 4. Release / cancel — NOT FOUND, expires naturally instead

No dedicated release/cancel endpoint was found in the site's JS bundles
(searched for `removeseat`, `releaseseat`, `cancelorder`, `/api/ticketing/remove`,
`/api/ticketing/cancel`, `/api/ticketing/release` — no matches).

Live-tested: re-calling `ticketsandseats` with `Seats: []` and `Tickets: []`
(and also with the `Token` from the prior hold included in the body) both
returned `200 {"Success":true,"Data":{"Token":"..."}}`, but the previously
held seat (A1) still showed `Status: "Booked"` on next check — the
resubmission does **not** appear to release the hold early.

**Conclusion: holds are expected to expire naturally** via the countdown
returned in step 3 (`TimeRemaining`, ~600s observed). This matches your own
spec's design ("if it later reads as expired/released, clear the flag") —
the Worker should detect expiry by re-polling seat status (step 2) and
seeing M14/M15/M16 flip back to `"Available"`, or by tracking wall-clock
time since the hold was placed and assuming expiry after `TimeRemaining`
seconds, rather than by calling any cancel endpoint.

## 5. Payment — deliberately not captured

No payment/checkout request was captured or is included here, per your
explicit instruction. The known-but-unused endpoint name (from the JS
bundle, for awareness only, NOT to be called) is
`POST /api/ticketing/payment`. Do not implement this.

## Bot protection note

The site sits behind a Cloudflare challenge
(`/cdn-cgi/challenge-platform/...` fires on first load of the homepage).
None of the three captured endpoints above triggered a visible challenge
during testing, but this was tested from a browser session with normal
cookies already present. A cold `fetch()` from a Cloudflare Worker (no
browser fingerprint, no prior cookies) may be treated more suspiciously.
Recommend the Worker send a realistic `User-Agent` and standard headers,
and treat any unexpected 403/503 or challenge-page HTML response as the
"capture may be stale" condition (see spec's defensive error handling
requirement) rather than retrying aggressively.

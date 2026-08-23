// Movie Seat Bot — watches for a specific IMAX Sydney session of "The Odyssey"
// and holds seats M14/M15/M16 via guest checkout the moment all three are
// simultaneously available. Never submits payment.
//
// Every API call here is grounded in ../captured-requests.md — see that
// file for the full capture notes, caveats, and what was/wasn't live-tested.

const BASE = "https://www.eventcinemas.com.au";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

const KV_WATCHLIST = "watchlist";
const KV_LAST_DISCOVERY = "lastDiscovery";
const KV_HOLD = "hold";
const KV_STALE_ALERT_SENT = "staleAlertSent";

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/trigger") {
      // Manual trigger for dry-run testing outside the cron schedule.
      // See README "Manual trigger" section.
      const log = [];
      await runCycle(env, log);
      return new Response(log.join("\n") + "\n", {
        headers: { "content-type": "text/plain" },
      });
    }
    if (url.pathname === "/status") {
      const watchlist = await getJSON(env, KV_WATCHLIST, []);
      const hold = await getJSON(env, KV_HOLD, null);
      const lastDiscovery = await env.SEAT_BOT_KV.get(KV_LAST_DISCOVERY);
      return new Response(
        JSON.stringify({ watchlist, hold, lastDiscovery }, null, 2),
        { headers: { "content-type": "application/json" } }
      );
    }
    return new Response(
      "Movie Seat Bot. POST or GET /trigger to run one cycle manually. GET /status to inspect KV state.",
      { status: 200 }
    );
  },

  async scheduled(event, env, ctx) {
    const log = [];
    ctx.waitUntil(runCycle(env, log));
  },
};

async function runCycle(env, log) {
  const targetSeats = env.TARGET_SEATS.split(",").map((s) => s.trim());

  // If a hold is already placed, check whether it's still alive. If it
  // expired or its seats came back to "Available", clear the flag and
  // resume normal watching. While a hold is active we skip discovery and
  // new-session seat polling entirely (per spec: don't grab a second
  // session once one succeeds).
  const existingHold = await getJSON(env, KV_HOLD, null);
  if (existingHold) {
    const stillHeld = await checkHoldStillActive(env, existingHold, targetSeats, log);
    if (stillHeld) {
      log.push(`[${nowIso()}] hold on session ${existingHold.sessionId} still active, skipping discovery/polling this cycle.`);
      return;
    } else {
      log.push(`[${nowIso()}] hold on session ${existingHold.sessionId} expired/released, clearing flag.`);
      await env.SEAT_BOT_KV.delete(KV_HOLD);
    }
  }

  // 1. Session discovery (throttled to every DISCOVERY_INTERVAL_MIN).
  const lastDiscoveryStr = await env.SEAT_BOT_KV.get(KV_LAST_DISCOVERY);
  const discoveryIntervalMs =
    Number(env.DISCOVERY_INTERVAL_MIN || "20") * 60 * 1000;
  const shouldDiscover =
    !lastDiscoveryStr || Date.now() - Date.parse(lastDiscoveryStr) >= discoveryIntervalMs;

  let watchlist = await getJSON(env, KV_WATCHLIST, []);

  if (shouldDiscover) {
    try {
      const discovered = await discoverSessions(env, log);
      const oldIds = new Set(watchlist.map((s) => s.id));
      const newIds = new Set(discovered.map((s) => s.id));
      const added = discovered.filter((s) => !oldIds.has(s.id));
      const removed = watchlist.filter((s) => !newIds.has(s.id));
      if (added.length) log.push(`[${nowIso()}] discovery: added sessions ${added.map((s) => `${s.id}@${s.startTime}`).join(", ")}`);
      if (removed.length) log.push(`[${nowIso()}] discovery: removed sessions ${removed.map((s) => `${s.id}@${s.startTime}`).join(", ")}`);
      if (!added.length && !removed.length) log.push(`[${nowIso()}] discovery: no changes (${discovered.length} matching sessions watched).`);
      watchlist = discovered;
      await env.SEAT_BOT_KV.put(KV_WATCHLIST, JSON.stringify(watchlist));
      await env.SEAT_BOT_KV.put(KV_LAST_DISCOVERY, nowIso());
      await clearStaleAlert(env);
    } catch (err) {
      await handleUnexpectedFailure(env, log, "session discovery", err);
      // Don't return here: discovery and seat-polling are independent
      // calls. Fall through and keep polling the last-known-good
      // watchlist rather than going blind until discovery recovers.
    }
  } else {
    log.push(`[${nowIso()}] discovery skipped (last run < ${env.DISCOVERY_INTERVAL_MIN || 20}min ago).`);
  }

  if (watchlist.length === 0) {
    log.push(`[${nowIso()}] no matching sessions currently watched.`);
    return;
  }

  // 2. Seat polling for every watched session.
  for (const session of watchlist) {
    let seatStatus;
    try {
      seatStatus = await getSeatStatus(env, session.id, targetSeats);
    } catch (err) {
      await handleUnexpectedFailure(env, log, `seat polling for session ${session.id}`, err);
      // Don't abort the whole loop over one bad session — a sibling
      // session (e.g. the other of a Fri/Sat pair) may still be healthy
      // and worth checking this cycle.
      continue;
    }

    const statusLine = targetSeats
      .map((seat) => `${seat}=${seatStatus.statuses[seat] || "MISSING"}`)
      .join(" ");
    log.push(`[${nowIso()}] session ${session.id} (${session.startTime}): ${statusLine}`);

    const allAvailable = targetSeats.every(
      (seat) => seatStatus.statuses[seat] === "Available"
    );

    if (allAvailable) {
      log.push(`[${nowIso()}] ALL TARGET SEATS AVAILABLE on session ${session.id} — placing hold.`);
      try {
        await placeHoldAndNotify(env, session, targetSeats, seatStatus, log);
      } catch (err) {
        await handleUnexpectedFailure(env, log, `placing hold for session ${session.id}`, err);
      }
      // Stop after the first successful match this cycle, whether or not
      // the hold attempt succeeded — avoid hammering multiple sessions in
      // one tick.
      return;
    }
  }
}

// ---------------------------------------------------------------------
// 1. Session discovery
// ---------------------------------------------------------------------

async function discoverSessions(env, log) {
  const dayFilter = env.DAY_FILTER.split(",").map((s) => s.trim());
  const [targetHour, targetMinute] = env.TARGET_TIME.split(":").map(Number);
  const toleranceMin = Number(env.TIME_TOLERANCE_MIN || "10");
  const daysAhead = Number(env.DISCOVERY_DAYS_AHEAD || "35");

  const matches = [];
  const today = new Date();
  let sawMovieWindow = false;

  for (let offset = 0; offset <= daysAhead; offset++) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + offset));
    const dateStr = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;

    const url = `${BASE}/Cinemas/GetSessions?cinemaIds=${env.CINEMA_ID}&date=${dateStr}`;
    const res = await siteFetch(url, { method: "GET" }, env);
    if (!res.ok) {
      throw new Error(`GetSessions ${dateStr} returned HTTP ${res.status}`);
    }
    const json = await res.json();
    if (!json || json.Success !== true || !json.Data) {
      throw new Error(`GetSessions ${dateStr} returned unexpected shape: ${JSON.stringify(json).slice(0, 300)}`);
    }

    const movie = (json.Data.Movies || []).find((m) => m.Name === env.MOVIE_NAME);
    if (!movie) {
      // Per captured-requests.md #1, the published window is contiguous —
      // once we've seen the movie and then hit a date without it, we're
      // past the end of the window. Stop scanning instead of always
      // burning daysAhead+1 subrequests (Workers free plan allows 50
      // external subrequests per invocation, shared with seat polling in
      // the same cycle).
      if (sawMovieWindow) break;
      continue; // movie not published for this date yet, or run has ended
    }
    sawMovieWindow = true;
    const cinema = (movie.CinemaModels || []).find((c) => String(c.Id) === String(env.CINEMA_ID));
    if (!cinema) continue;

    for (const session of cinema.Sessions || []) {
      const parsed = parseSessionDateTime(session.StartTime);
      if (!parsed) continue;
      const dayName = DAY_NAMES[parsed.dayOfWeek];
      if (!dayFilter.includes(dayName)) continue;

      const sessionMinutes = parsed.hour * 60 + parsed.minute;
      const targetMinutes = targetHour * 60 + targetMinute;
      if (Math.abs(sessionMinutes - targetMinutes) > toleranceMin) continue;

      matches.push({ id: session.Id, startTime: session.StartTime });
    }
  }

  return matches;
}

function parseSessionDateTime(startTime) {
  // Format observed: "2026-08-28T17:40" (no timezone). We parse the
  // components directly rather than via `new Date(startTime)` to avoid the
  // Workers runtime (UTC) misinterpreting this as a UTC time when it's
  // actually Sydney local time from the API. We only need day-of-week and
  // hour/minute, both of which are safe to derive this way.
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(startTime || "");
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number);
  const dayOfWeek = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  return { year: y, month: mo, day: d, hour: h, minute: mi, dayOfWeek };
}

// ---------------------------------------------------------------------
// 2. Seat status
// ---------------------------------------------------------------------

async function getSeatStatus(env, sessionId, targetSeats) {
  const res = await siteFetch(
    `${BASE}/api/ticketing/session`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: String(sessionId), bookingSource: env.BOOKING_SOURCE }),
    },
    env
  );
  if (!res.ok) {
    throw new Error(`ticketing/session (seat status) for ${sessionId} returned HTTP ${res.status}`);
  }
  const json = await res.json();
  if (!json || json.Success !== true || !json.Data || !json.Data.Seats) {
    throw new Error(`ticketing/session for ${sessionId} returned unexpected shape: ${JSON.stringify(json).slice(0, 300)}`);
  }

  const statuses = {};
  for (const row of json.Data.Seats.Rows || []) {
    for (const seat of row.Seats || []) {
      if (seat.SeatName && targetSeats.includes(seat.SeatName)) {
        statuses[seat.SeatName] = seat.Status;
      }
    }
  }

  const reclinerTicket = (json.Data.Tickets || []).find(
    (t) => t.Code === env.RECLINER_TICKET_CODE && t.Name && !t.Name.toLowerCase().includes("cinebuzz")
  );

  // Workers' Headers.get("set-cookie") only ever returns one Set-Cookie
  // value even when the response set several — getSetCookie() is the
  // Workers/WHATWG-documented way to get all of them.
  const setCookies = res.headers.getSetCookie();

  return { statuses, reclinerTicket, setCookies, raw: json };
}

// ---------------------------------------------------------------------
// 3. Hold placement + notification
// ---------------------------------------------------------------------

async function placeHoldAndNotify(env, session, targetSeats, seatStatus, log) {
  if (!seatStatus.reclinerTicket) {
    throw new Error(
      `Could not find ticket type code=${env.RECLINER_TICKET_CODE} (non-Cinebuzz) in Tickets list for session ${session.id} — site may have changed its ticket catalogue.`
    );
  }

  const body = {
    sessionId: String(session.id),
    bookingSource: env.BOOKING_SOURCE,
    Seats: targetSeats,
    Tickets: [{ Key: seatStatus.reclinerTicket.Key, Quantity: targetSeats.length }],
    isMobile: false,
    MemberCards: [],
    upgradev2: false,
  };

  const headers = {
    "Content-Type": "application/json",
    "x-evt-seq": String(targetSeats.length),
  };
  if (seatStatus.setCookies && seatStatus.setCookies.length) {
    headers["Cookie"] = seatStatus.setCookies.map((c) => c.split(";")[0]).join("; ");
  }

  const res = await siteFetch(
    `${BASE}/api/ticketing/ticketsandseats`,
    { method: "POST", headers, body: JSON.stringify(body) },
    env
  );

  const json = await res.json().catch(() => null);

  if (!res.ok || !json || json.Success !== true) {
    log.push(`[${nowIso()}] hold attempt FAILED for session ${session.id}: HTTP ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
    // Seats were likely grabbed by someone else between our check and this
    // call, or the request shape needs re-verification. Either way, do not
    // set the hold flag — just alert and let normal polling continue.
    await sendNtfy(
      env,
      `Hold attempt FAILED for The Odyssey ${session.startTime} at IMAX Sydney. Seats ${targetSeats.join(", ")} may have just been taken, or the site's request shape changed. Check captured-requests.md against the live site.`,
      "Seat hold failed"
    );
    return;
  }

  const token = json.Data.Token;
  const timeRemaining = json.Data.TimeRemaining || null;
  const resumeUrl = `${BASE}/orders/tickets#token=${token}&step=payment`;
  const placedAt = nowIso();

  await env.SEAT_BOT_KV.put(
    KV_HOLD,
    JSON.stringify({
      sessionId: session.id,
      startTime: session.startTime,
      token,
      resumeUrl,
      placedAt,
      timeRemainingSec: timeRemaining,
    })
  );

  log.push(`[${nowIso()}] HOLD PLACED. session=${session.id} token=${token} timeRemaining=${timeRemaining}s`);

  const expiryNote = timeRemaining
    ? `Hold expires in ~${Math.round(timeRemaining / 60)} min (at ${new Date(Date.now() + timeRemaining * 1000).toISOString()}).`
    : "Hold expiry time not returned by the site — assume ~10 minutes based on prior captures.";

  await sendNtfy(
    env,
    `Seats ${targetSeats.join(", ")} held for The Odyssey — ${session.startTime} at IMAX Sydney.\n\n${expiryNote}\n\nFinish paying here (this link is untested in production — if it doesn't load your cart, go to eventcinemas.com.au and check your held tickets manually):\n${resumeUrl}`,
    "Seats held — finish paying now"
  );
}

async function checkHoldStillActive(env, hold, targetSeats, log) {
  // No explicit "release" endpoint exists (see captured-requests.md #4).
  // We detect expiry by re-polling seat status: if the held seats are no
  // longer all non-"Available" in a way consistent with our hold, or if
  // wall-clock time since placedAt exceeds the reported TimeRemaining,
  // treat the hold as gone.
  const placedAtMs = Date.parse(hold.placedAt);
  const timeoutMs = (hold.timeRemainingSec || 600) * 1000;
  if (Date.now() - placedAtMs > timeoutMs) {
    return false;
  }

  try {
    const seatStatus = await getSeatStatus(env, hold.sessionId, targetSeats);
    const allStillHeld = targetSeats.every(
      (seat) => seatStatus.statuses[seat] === "Booked"
    );
    if (!allStillHeld) {
      log.push(`[${nowIso()}] hold check: seats for session ${hold.sessionId} no longer all "Booked" — treating hold as released.`);
      return false;
    }
    return true;
  } catch (err) {
    // If we can't check, be conservative and keep the hold flag rather
    // than risk grabbing a second session while the first hold may still
    // be live.
    log.push(`[${nowIso()}] hold check failed (${err.message}), keeping hold flag as a precaution.`);
    return true;
  }
}

// ---------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------

async function sendNtfy(env, message, title) {
  if (!env.NTFY_TOPIC) return;
  await fetch(`https://ntfy.sh/${env.NTFY_TOPIC}`, {
    method: "POST",
    headers: {
      Title: title,
      Priority: "urgent",
    },
    body: message,
  });
}

async function handleUnexpectedFailure(env, log, context, err) {
  log.push(`[${nowIso()}] ERROR during ${context}: ${err.message}`);

  const alreadySent = await env.SEAT_BOT_KV.get(KV_STALE_ALERT_SENT);
  if (alreadySent) {
    log.push(`[${nowIso()}] stale-capture alert already sent, backing off without re-alerting.`);
    return;
  }

  await sendNtfy(
    env,
    `Movie Seat Bot hit an unexpected error during ${context}: ${err.message}\n\nThe site may have changed its request/response shape. captured-requests.md needs re-checking against the live site. The bot will keep running on schedule but will not re-alert until this flag is cleared (delete the "${KV_STALE_ALERT_SENT}" KV key, or redeploy, to reset).`,
    "Movie Seat Bot: capture may be stale"
  );
  await env.SEAT_BOT_KV.put(KV_STALE_ALERT_SENT, "1", { expirationTtl: 60 * 60 * 6 });
}

async function clearStaleAlert(env) {
  await env.SEAT_BOT_KV.delete(KV_STALE_ALERT_SENT);
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

async function siteFetch(url, init, env) {
  return fetch(url, {
    ...init,
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "application/json, text/plain, */*",
      ...(init.headers || {}),
    },
  });
}

async function getJSON(env, key, fallback) {
  const raw = await env.SEAT_BOT_KV.get(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

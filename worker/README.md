# autoboat-cloudflare-helper Worker

Cloudflare Worker that proxies Discord's guild scheduled-events REST API for the
AutoBoat website calendar. The website is a fully static S3 site, so the bot
token cannot live in its bundle -- this Worker holds it server-side and serves
a normalized JSON list of events from a Cloudflare D1 database (`EVENTS_DB`)
that holds both the live events and the history, so events survive Discord
forgetting them.

```
website (browser)                           calendar clients (Google/Apple/Outlook)
    |  GET https://<worker>.workers.dev/events     |  GET .../calendar.ics
    v                                              v
Cloudflare Worker (this repo, `worker/`)
    |  loadEventStore(env.EVENTS_DB) -> one D1 batch: state + events + pending vanished
    |  fresh (now - store_state.fetched_at < CACHE_TTL_SECONDS) -> serve, X-Cache: HIT, 0 writes
    |  stale -> GET https://discord.com/api/v10/guilds/<guild_id>/scheduled-events?with_user_count=true
    |           Authorization: Bot ${DISCORD_BOT_TOKEN}
    |           GET .../audit-logs?action_type=102  (best-effort deletions)
    |           normalize -> MERGE over the stored events -> D1 diff write (ctx.waitUntil)
    v
Cloudflare D1 (EVENTS_DB, database "autoboat-events")
    tables: events, store_state, pending_vanished

cron 2-59/5 -> reconcileEventStore(env): live + paged audit from persisted watermark,
             two-read vanished rule, diff write + state
cron */5  -> gallery sync (Google Drive -> R2, KV manifest; GALLERY_KV is gallery-only)

(separately: GET /audiences -> GET .../channels, live and uncached)
```

RETENTION. Discord's list endpoint returns only `SCHEDULED`/`ACTIVE` events,
and both `COMPLETED` and `CANCELED` are terminal -- so an event disappears from
the API the moment it ends. A plain cache would forget it immediately. Each
refresh therefore merges the fresh events OVER the stored ones in D1, keeping
every event Discord has stopped reporting. **Retention is unbounded: every
event the Worker has ever seen is kept.** That is what keeps past events on the
calendar; nothing on the website filters them. Set `RETENTION_DAYS` to opt
into pruning.

DELETION is the one exception. The list endpoint cannot tell a finished event
from a deleted one, but the guild audit log can: an entry of action type 102
(`GUILD_SCHEDULED_EVENT_DELETE`) names the deleted event's id. Each refresh and
the 5-minute reconcile cron also reads `GET .../audit-logs?action_type=102` and drops
those ids from the store, so deleting an event in Discord removes it from the
calendar. The audit read is best-effort; if it fails the store keeps
everything, exactly as before.

## Routes

| Route                            | Contents                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `GET /events`                    | Public events as JSON (the website's month grid).                                                                        |
| `GET /calendar.ics`              | The same public events as an iCalendar feed.                                                                             |
| `GET /officers/events`           | **All** events, including officer-only, as JSON.                                                                         |
| `GET /officers/calendar.ics`     | All events as an iCalendar feed.                                                                                         |
| `GET /audiences`                 | Diagnostics: the configured officer channel, plus every category and channel the Worker sees with its resolved audience. |
| `GET /manage/auth/url`           | The Discord OAuth authorize URL to send a browser to.                                                                    |
| `POST /manage/auth/callback`     | Exchanges an authorization code for a session token.                                                                     |
| `GET /manage/session`            | Confirms a bearer token is still valid.                                                                                  |
| `POST /manage/events`            | Creates a guild scheduled event. **Officers only.**                                                                      |
| `DELETE /manage/events/{id}`     | Deletes a guild scheduled event. **Officers only.**                                                                      |
| `GET /gallery`                   | Public gallery manifest: every image in the Drive folder whose bytes are already mirrored to R2.                         |
| `GET /gallery/image/{id}`        | One mirrored image's bytes, streamed from R2.                                                                            |
| `GET /telemetry/metrics`         | Reduced Prometheus metrics for the telemetry server (see below). Public, read-only.                                      |
| `POST /manage/gallery`           | Uploads a photo to Drive and mirrors it. **Officers only.**                                                              |
| `PATCH /manage/gallery/{id}`     | Hides or restores a photo. **Officers only.** Nothing is deleted.                                                        |
| `GET /manage/gallery/hidden`     | The photos an officer has removed. **Officers only.**                                                                    |
| `GET /manage/gallery/order`      | The visible photos, in their current display order. **Officers only.**                                                   |
| `PUT /manage/gallery/order`      | Sets the display order. **Officers only.**                                                                               |
| `POST /manage/gallery/sync`      | Forces a Drive sync. Token-gated, for CI or an operator.                                                                 |

NOTE: The old archive-channel routes (`GET /archive/health`, `POST /manage/archive/seed`,
`POST /manage/archive/reconcile`) were removed when the event store moved to D1. Requests
to those paths now return 404 `{"error":"not found"}`. There is no HTTP replacement: use
`bun run events:status` and the Worker logs (see "Event store (D1)").

### `GET /telemetry/metrics`

The telemetry server exposes `/metrics` in the Prometheus text format. That
payload is ~106 kB across ~38 metric families, while the website's metrics panel
graphs a handful of numbers. This route fetches it server-side, keeps only the
families in `WANTED_FAMILIES` (`worker/src/metrics.ts`), and returns ~800 bytes
of JSON - roughly a 130x reduction.

Keeping the reduction here rather than in the browser means the raw exposition
text never reaches a visitor, and the parsing cost is paid once per cache window
instead of once per viewer per poll.

Behavior worth knowing:

- **Cached 15 s** per Worker isolate in memory (not in `GALLERY_KV`, so dashboard
  polling consumes zero KV writes against the free-tier limit), plus
  `Cache-Control: public, max-age=15`. A failed upstream fetch is **not** cached,
  so one bad moment does not blank the panel for the whole window.
- **`ok: false` on upstream failure**, with every numeric field empty rather than
  zero. The panel renders "no data" instead of a real-looking measurement of 0.
- **Public and read-only.** It is deliberately in the read-only route group, so
  it never advertises `POST`/`DELETE` or preflights.
- Upstream base URL is `TELEMETRY_URL` (a plain `vars` entry; defaults to
  `https://vt-autoboat-telemetry.uk`).

Prometheus exports histograms under derived names, so `WANTED_FAMILIES` lists the
human-readable base name (`http_request_duration_seconds`) and the parser expands
it to `_bucket`/`_sum`/`_count`. `_created` timestamp gauges and the redundant
`le="+Inf"` bucket are dropped.

## Creating events from the website

Officers can add events to the calendar without opening Discord. The flow is a
standard OAuth2 authorization-code grant, with the code exchanged here because
the exchange requires the client secret.

```
browser                      Worker                        Discord
  | GET /manage/auth/url         |                              |
  |<--- authorize URL -----------|                              |
  |------ navigate ------------------------------------------>  |
  |<----- 302 <site>/calendar/?code=..&state=.. --------------  |
  | POST /manage/auth/callback   |                              |
  |   { code, state } ---------->|-- POST /oauth2/token ------>|
  |                              |<--- user access token ------|
  |                              |-- GET /users/@me ---------->|
  |                              |-- GET /users/@me/guilds --->|
  |                              |   evaluate MANAGE_EVENTS     |
  |<--- { token, name, expires }-|                              |
  | POST /manage/events          |                              |
  |   Authorization: Bearer      |-- POST /guilds/../scheduled-events -->
  |<--- { event, officerOnly } --|                              |
  | DELETE /manage/events/{id}   |                              |
  |   Authorization: Bearer      |-- DELETE /guilds/../scheduled-events/{id} -->
  |<--- { deleted } -------------|                              |
```

### Past events and rolling start times

Discord advances a recurring event's `scheduled_start_time` to the next upcoming
occurrence, so the event object only describes the NEXT meeting. The series'
original anchor is `recurrence_rule.start`; the Worker ships the earlier of the
two as `seriesStart` and both consumers use it as the RRULE's `dtstart`. Without
that, expanding the rule generates only future occurrences and every past meeting
disappears -- which is a rendering bug, not a retention one, so the store
cannot compensate. If past events are missing again, check `seriesStart` first.

### The login callback is length-limited

The site's edge rejects any URL over 274 characters with a plain 403, and the
OAuth callback carries `?code=...&state=...&iss=...`. The signed state is
intentionally compact (short keys, allowlist index) to stay under it, and
`/manage/auth/url` refuses a redirect URI that cannot fit. A verbose state is
what made every sign-in land on "403 Forbidden". See
`.github/instructions/discord-events.instructions.md`.

### Ending a repeating series (`Stop-On`)

Discord does not accept a recurrence end date from an application -- the rule
object's `end` and `count` are documented as "cannot be set externally". The
create form therefore sends a plain calendar date, `stopOn: "2026-12-09"`, and
the Worker writes it into the event description:

```
Location: **Lavery Hall 335**
Stop-On: 2026-12-09
```

The date is INCLUSIVE: a meeting on December 9th still happens. On the read path
`worker/src/stopOn.ts` turns it into an RRULE `UNTIL` at the end of that day in
`America/New_York`, so both the website's month grid and the `.ics` feed stop the
series at the right occurrence. The line is stripped from the description before
it is served, like a `Cancelled:` note. See
`.github/instructions/discord-events.instructions.md` for the full rules.

To stop a series by hand in Discord, edit the description and add a
`Stop-On: <date>` line; no redeploy is needed (the store refreshes on its TTL,
and the cron reconcile follows).

### Why only officers

Events are created with the **bot's** token, so Discord enforces the bot's
permissions -- and the bot holds `MANAGE_EVENTS`. Discord will create an event
for any caller who reaches the endpoint. The permission check in
`worker/src/permissions.ts` is therefore the only gate, and it requires
`MANAGE_EVENTS` (or `ADMINISTRATOR`, or guild ownership) in the team guild.

WARNING: `CREATE_EVENTS` is deliberately NOT enough. Ordinary members hold it, so
accepting that bit would let anyone in the server publish events, including
into the officer channel.

### Configuring it

1. **Register the redirect URI in the Discord developer portal.**

    This is the step people get stuck on, because the setting is in a different
    tab from the client id and Discord's failure message is terse.
    - Go to https://discord.com/developers/applications
    - Click your application (the same one the bot lives in).
    - Left sidebar -> **OAuth2**. (NOT "OAuth2 -> General" in some layouts; the
      redirect field is on the main OAuth2 page.)
    - Find the **Redirects** section.
    - Click **Add Redirect**, paste the exact URL, then click **Save Changes**
      at the bottom of the page.

    The value MUST match `OAUTH_REDIRECT_URI` in `wrangler.jsonc`
    char-for-char, including the trailing slash:

    ```
    https://autoboat.aoe.vt.edu/calendar/
    ```

    WARNING: Forgetting **Save Changes** is the classic failure: the field looks filled in,
    but Discord never stored it.

    WARNING: If Discord shows **"Invalid OAuth2 redirect_uri"**, the URL the Worker sent is
    not on that list. Compare them exactly -- a missing trailing slash
    (`/calendar` vs `/calendar/`), an `http://` vs `https://`, or the `www.` host
    are all distinct strings to Discord, and all of them fail this way.

    NOTE: Local development still sends the PRODUCTION redirect URI, because that is
    what `OAUTH_REDIRECT_URI` holds. So testing "sign in" from
    `localhost` logs in and then lands you on the production site. To keep the
    flow local, add a second redirect entry such as
    `http://localhost:3000/calendar/` and point `OAUTH_REDIRECT_URI` at it in
    `worker/.dev.vars` instead.

2. **Copy the client id into `wrangler.jsonc`.**
    - Same **OAuth2** page -> **Client ID**.
    - Put it in `wrangler.jsonc` as `DISCORD_CLIENT_ID` (public -- it appears in
      the authorize URL the browser visits).

3. **Store the secrets.**

    ```bash
    npx wrangler secret put DISCORD_CLIENT_SECRET
    npx wrangler secret put SESSION_SECRET
    ```

    `DISCORD_CLIENT_SECRET` comes **from Discord** (developer portal -> your
    application -> OAuth2 -> **Reset Secret**).

    `SESSION_SECRET` comes from **nowhere** -- there is no portal that issues it.
    It is an HMAC key this Worker uses to sign its own session tokens, so you
    invent it. Any long random string works; the only requirements are that it
    is unguessable and that it never leaves Cloudflare:

    ```bash
    # macOS / Linux: generate 32 random bytes, base64-encoded
    openssl rand -base64 32

    # No openssl? Node/Bun can do it:
    node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
    ```

    Paste the ONE line it prints into the `wrangler secret put SESSION_SECRET`
    prompt. Do NOT commit it, put it in `wrangler.jsonc`, or reuse the bot token
    or client secret for it -- those are all different credentials, and keeping
    them separate means rotating one does not break the other.

    WARNING: Rotating `SESSION_SECRET` invalidates every outstanding session immediately.
    That is the intended "sign everyone out" mechanism, and it costs nothing else
    -- officers just log in again.

    NOTE: `wrangler secret put` writes to the DEPLOYED Worker. For `wrangler dev`,
    also add both values to `worker/.dev.vars` (gitignored):

    ```
    DISCORD_CLIENT_SECRET=<from Discord>
    SESSION_SECRET=<the line you just generated>
    ```

    `DISCORD_CLIENT_ID` and `OAUTH_REDIRECT_URI` are NOT secrets -- they stay in
    `wrangler.jsonc` under `vars`. Putting them in `.dev.vars` is harmless but
    unnecessary.

4. **Grant the bot `MANAGE_EVENTS`.**

    WARNING: The invite URL only sets permissions on FIRST invite, so re-opening it
    for a bot that is already in the server does nothing. Edit the bot's
    auto-created **role** in Server Settings -> Roles and enable
    **Manage Events**.

5. **Deploy the Worker.**

    ```bash
    npx wrangler deploy
    ```

    WARNING: `wrangler secret put` does not redeploy on its own, but a `vars` change
    (like `DISCORD_CLIENT_ID` or `OAUTH_REDIRECT_URI`) only reaches the running
    Worker after a deploy. If you just edited `wrangler.jsonc` and the error
    persists, this is why.

6. **Verify** that `GET <worker-url>/manage/auth/url` returns 200, then try the
   **Add event** button on the calendar.

### Deleting events

A signed-in officer can remove an event without leaving the site: open the event
on the calendar and use **Delete event**, then confirm. Nothing extra needs to be
configured beyond the sign-in above -- the same session and the same
`MANAGE_EVENTS` check apply.

What a delete does:

- Calls `DELETE /guilds/{guild}/scheduled-events/{id}` with the **bot's** token,
  tagging the request with an `X-Audit-Log-Reason` so the deletion is legible in
  the server's audit log.
- Removes the event's row from the D1 event store immediately (`deleteEvent`), so
  the calendar (and the `.ics` feed) stop serving it on the next request rather
  than after a refresh. The write is skipped unless `EVENTS_DB` is bound, the
  store is seeded, and the audience config is valid; a D1 failure is logged and
  never changes the response -- the next reconcile repairs the store (the audit
  log also names the deleted id).
- Leaves `store_state.fetched_at` alone. Removing one row does not make the rest
  newer, and bumping it would delay the refresh that would reveal other changes.

WARNING: A **recurring** event is a single Discord record, so deleting it removes
every occurrence. Discord has no per-occurrence delete; to skip one week, use the
description's `Cancelled:` convention instead (see the calendar instruction file).

A delete made in the Discord client still works and still removes the event from
the calendar, via the audit-log detection on the next refresh (see "Event
retention"). The two paths do not conflict.

### Troubleshooting "Event creation is not configured"

The 503 names each value that is still missing, and where it belongs:

```
Event creation is not configured. Missing: DISCORD_CLIENT_SECRET
(wrangler secret put DISCORD_CLIENT_SECRET), OAUTH_REDIRECT_URI
("OAUTH_REDIRECT_URI" in wrangler.jsonc vars).
```

Read that list literally -- only the values it names are absent, so a value you
just set correctly will not appear. If a value you DID set still appears, check
that you set it in the right place:

| Value                   | Lives in                | Set with                                 |
| ----------------------- | ----------------------- | ---------------------------------------- |
| `DISCORD_CLIENT_ID`     | `wrangler.jsonc` `vars` | edit the file, then `deploy`             |
| `OAUTH_REDIRECT_URI`    | `wrangler.jsonc` `vars` | edit the file, then `deploy`             |
| `DISCORD_CLIENT_SECRET` | Cloudflare secret       | `wrangler secret put` (no deploy needed) |
| `SESSION_SECRET`        | Cloudflare secret       | `wrangler secret put` (no deploy needed) |

Verify from outside without a browser:

```bash
curl -s https://<worker-url>/manage/auth/url | jq .
# 200 + {"url": "https://discord.com/oauth2/authorize?..."}  -> configured
# 503 + {"error": "Event creation is not configured. Missing: ..."} -> read the list
```

That only proves the Worker has all four values. To see exactly which
`redirect_uri` it will send Discord, print it out:

```bash
curl -s https://<worker-url>/manage/auth/url \
  | jq -r '.url' \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(new URL(s.trim()).searchParams.get('redirect_uri')))"
```

Whatever that prints must appear verbatim in the portal's **Redirects** list.

### Troubleshooting "Invalid OAuth2 redirect_uri"

This error comes from **Discord**, not the Worker -- the authorize page rejects
the `redirect_uri` because it is not registered on the application. The Worker
is fine; the portal entry is missing or does not match.

Fix it at https://discord.com/developers/applications -> your application ->
**OAuth2** -> **Redirects** -> **Add Redirect** -> paste -> **Save Changes**.

Common mismatches, all of which Discord treats as different strings:

| Wrong                                       | Right                                   | Why                        |
| ------------------------------------------- | --------------------------------------- | -------------------------- |
| `https://autoboat.aoe.vt.edu/calendar`      | `https://autoboat.aoe.vt.edu/calendar/` | missing trailing slash     |
| `http://autoboat.aoe.vt.edu/calendar/`      | `https://autoboat.aoe.vt.edu/calendar/` | http vs https              |
| `https://www.autoboat.aoe.vt.edu/calendar/` | `https://autoboat.aoe.vt.edu/calendar/` | `www.` is a different host |
| `https://autoboat.aoe.vt.edu`               | `https://autoboat.aoe.vt.edu/calendar/` | missing path               |

Also check that you clicked **Save Changes** -- a typed-but-unsaved redirect
looks correct on screen and is not stored. And confirm you are editing the same
application whose **Client ID** is in `wrangler.jsonc`; a redirect registered on
a different app fails identically.

### Security notes

- The session is a **bearer token**, not a cookie. The site and the Worker are
  different origins, so a cookie set by the Worker is third-party and blocked
  by Safari. The token lives in `localStorage` and is sent as
  `Authorization: Bearer`. It expires after **2 hours**.
- The Discord **user** access token is used for exactly two reads and then
  discarded. It is never stored, logged, or returned to the browser.
- The permission decision is carried in the signed token (`canCreateEvents`),
  so demoting someone takes effect within the token's 2-hour lifetime.
- Session tokens are **stateless** -- login costs zero D1 or KV writes. A
  successful event create upserts one row (`upsertEvent`) and a delete removes
  one (`deleteEvent`), each under the seeded + audience-configured gate, so the
  new event is visible immediately; a D1 failure is logged and repaired by the
  next reconcile.
- Editing events stays in Discord. Deletion is available from both places: the
  website's `DELETE /manage/events/{id}` and the Discord client. Both converge
  on the same D1 store, so the calendar cannot disagree with itself. A delete
  made from the website removes the row directly instead of waiting for the
  audit-log read, which is best-effort and may be unavailable when the bot
  lacks `VIEW_AUDIT_LOG`.

### Filtering by subteam (`?channels=`)

All four event routes accept an optional `?channels=<id>,<id>` query parameter
that keeps only events scheduled in those Discord channels:

```bash
curl 'https://<worker-url>/events?channels=1550592611859955862'
curl 'https://<worker-url>/calendar.ics?channels=1550592611859955862,1550592740486553650'
```

The website's **Filter** control generates these URLs, including for the
subscription feed, so a user can subscribe to just their subteam.

- An **absent, blank, or unparseable** value means "everything" -- never
  "nothing". A malformed query cannot blank a subscription.
- An event with **no channel** (an `EXTERNAL` event) never matches a non-empty
  filter; there is no channel to compare.
- The **audience filter still runs first**, so `?channels=<officer-channel>` on
  the public route returns nothing -- the parameter cannot be used to reveal
  officer events.
- Filtering is applied after the store read, so it costs **no extra D1 queries
  or writes**. Do not move it into the store path.

On the website only **subteam** channels are filterable. General member events
are always shown, and officer events are always shown on the page that reaches
them. See `src/lib/eventChannels.ts`.

## Officer-only events

The team keeps an event internal by hosting it in a voice channel only the
officers can see. Since voice events have no `location`, the Worker derives the
audience from the channel the event was scheduled in:

```
event.channel_id === OFFICERS_CHANNEL_ID ? "officer" : "public"
```

WARNING: **The channel, not its category.** Every event voice channel -- officer,
subteam, and general member -- lives in the **same** category, so the category
is identical for every event and identifies nothing.

Exactly one officer channel is expected. Everything else is public, including
unrecognised channels -- the filter is deliberately **fail-open**, so a _second_
officer channel would be public until its id replaced the configured one.

### Finding `OFFICERS_CHANNEL_ID`

This is the one value that changes what the public calendar exposes, and a wrong
value **fails silently** -- the filter looks configured while officer events keep
being published. To find it, run the audit script. It is read-only (one `GET`,
nothing written) and never logs the token:

```bash
cd worker
npx wrangler login
DISCORD_BOT_TOKEN=<token> npm run channels
```

The token may instead live in `worker/.dev.vars` (gitignored):

```
DISCORD_BOT_TOKEN=<token>
```

The script prints the channel tree with every channel's id, marks the channel
currently configured as officer-only, and warns when the configured id is not a
channel in the guild or is not a voice/stage channel -- either way no event would
ever match it, so officer events would keep being published. That is the
silent-failure case this script exists to catch.

If the officer voice channel is **missing** from the output, the bot lacks
`VIEW_CHANNEL` on it (an explicit deny for `@everyone` overrides the bot's
server-wide permission). Its events then never reach the Worker at all, so
treat it as a configuration fault rather than a safe state. Fix it with a
channel-level permission override granting the bot `VIEW_CHANNEL`.

### Verifying after deploy

```bash
curl https://<worker-url>/audiences | jq .
```

It prints `officersChannelId` and each channel with the audience it resolves to,
so a wrong `OFFICERS_CHANNEL_ID` is visible rather than silently publishing
officer events.

### If you prefer the Discord UI

Enable **Developer Mode** (User Settings -> Advanced), then right-click the
**voice channel** that hosts officer events -> **Copy Channel ID**.

WARNING: Right-click the _channel_ itself, not the category containing it. All event
channels share one category, so copying a category id gives you a value that
identifies nothing.

WARNING: **The `/officers/*` routes are not access-controlled.** They are unguessable
addresses, not protected ones -- anyone with the URL can read them. There is no
key and no login. Treat the URL as the thing to rotate if it spreads, and don't
link it from any public page.

## One-time setup

1. **Create the Discord application + bot.**
    - https://discord.com/developers/applications -> New Application. Name it
      something like "AutoBoat Website".
    - Left sidebar -> **Bot** -> **Reset Token**. Save the token somewhere
      private (a password manager). Do NOT commit it anywhere.
    - All **Privileged Gateway Intents** stay OFF -- this Worker uses REST only.

2. **Invite the bot to the team server.**
    - Left sidebar -> **OAuth2** -> **URL Generator**.
    - Scopes: check `bot`.
    - Bot Permissions: **View Channels** and **View Audit Log**. (Reading
      scheduled events requires `VIEW_CHANNEL`. Deleting an event removes it from
      the calendar via the audit log, which requires the `VIEW_AUDIT_LOG`
      permission; without it a deleted event lingers as history.)
    - Open the generated URL in a browser and pick the team server. You need
      the **Manage Server** permission in that server to complete the invite.
    - Shortcut: the two permissions together are **1152**
      (`VIEW_CHANNEL` 1024 + `VIEW_AUDIT_LOG` 128), so the invite URL can be
      built by hand:
      `https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot&permissions=1152`

    WARNING: The invite URL only sets permissions on **first** invite. A server
    that already has the bot will not pick up a new permission by re-opening the
    link -- it redirects with no error and changes nothing. Update the granted
    permissions instead; see "Granting a permission to an already-invited bot".

3. **Get the guild (server) ID.**
    - Discord client -> User Settings -> Advanced -> enable **Developer Mode**.
    - Back in the app, right-click the server in the left sidebar -> **Copy
     Server ID**.
    - Paste it into `wrangler.jsonc` under `vars.DISCORD_GUILD_ID` (this is
      public config, NOT a secret -- anyone in the server can see it).

4. **Create the KV namespace (gallery keys only).**

    In this directory:

    ```bash
    bun install     # or npm install
    npx wrangler login
    npx wrangler kv namespace create GALLERY_KV
    npx wrangler kv namespace create GALLERY_KV --preview

    ```

    Copy the two `id` values from the output into `wrangler.jsonc`, replacing
    the `REPLACE_ME_KV_ID` / `REPLACE_ME_KV_PREVIEW_ID` placeholders.

    NOTE: `GALLERY_KV` is bound for **gallery keys only** (`gallery:manifest:v1`,
    `gallery:hidden:v1`, `gallery:order:v1`). The event store lives in D1 -- see
    "Event store (D1) setup" below for the `EVENTS_DB` database.

5. **Store the bot token as a secret.**

    ```bash
    npx wrangler secret put DISCORD_BOT_TOKEN
    # paste the bot token when prompted -- it is stored encrypted on Cloudflare
    ```

    For local dev (`wrangler dev`), also create a `.dev.vars` file in this
    directory (it is gitignored):

    ```
    DISCORD_BOT_TOKEN=<your-token-here>
    ```

6. **Create the D1 database and apply migrations.** See "Event store (D1) setup"
   below -- the Worker cannot serve events until `EVENTS_DB` is bound and the
   migrations under `worker/migrations/` have been applied.

### Granting a permission to an already-invited bot

The bot needs **two** permissions for events (`VIEW_CHANNEL` + `VIEW_AUDIT_LOG`),
and re-opening the invite URL is NOT how you add one to a server that already
has the bot:

| Permission       | Value            | Needed for                                              |
| ---------------- | ---------------- | ------------------------------------------------------- |
| `VIEW_CHANNEL`   | 1024 (`1 << 10`) | reading scheduled events and the audit log              |
| `VIEW_AUDIT_LOG` | 128 (`1 << 7`)   | seeing that an event was deleted (vs. merely finishing) |

Combined: **1152** (`1024 + 128`). The bot also needs `MANAGE_EVENTS` to create
and delete events from the website (see "Configuring it" step 4).

NOTE: The bot no longer needs the archive-channel message permissions
(`READ_MESSAGE_HISTORY`, `SEND_MESSAGES`, `MANAGE_MESSAGES`). Those were only
for the retired Discord archive channel; the event history now lives in D1.
They can be left granted or removed, and no code path uses them.

WARNING: **The invite URL sets permissions only on FIRST invite.** If the bot is
already in the server, re-opening
`https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot&permissions=1152`
does nothing -- it redirects to the app's page with no error and grants nothing.
This is the trap: it looks like it worked, and the audit read then fails
silently (deleted events stay as history).

To update an existing install, use the **bot's auto-created role**:

1. Discord client -> **Server Settings -> Roles**.
2. Find the role named after the bot (Discord creates one per bot and it is
   assigned automatically).
3. Enable **View Audit Log**. Leave **View Channels** enabled too.
4. Save. No redeploy is needed -- the Worker reads the permission fresh on each
   audit request.

NOTE: The bot's own role can only be edited by someone whose highest role is
above it, and by the server owner. If the role is not editable, the bot was
invited with `ADMINISTRATOR` (which already includes `VIEW_AUDIT_LOG`, so
nothing needs doing) or the account lacks **Manage Roles**.

WARNING: Do NOT edit channel-level permission overwrites to grant this. Audit
logs are a **guild-level** permission with no channel scope, so a channel
overwrite cannot grant it -- the role is the only place it applies.

Verify it took effect:

1. Note the id of an event you no longer need (`GET <worker-url>/events`).
2. Delete that event in Discord.
3. Within one cache TTL + one cron tick (<= 60 s after the next reconcile) it must be gone from `GET <worker-url>/events`.

WARNING: If it is still there, the audit read is being rejected and the failure is
**silent** -- `fetchDeletedEventIds` swallows the error on purpose, because a
failed audit read must never blank the calendar. The event then simply stays as
history. Confirm the permission in Server Settings -> Roles, or check the
Cloudflare Worker logs for the audit request's status.

## Local development

The event store is D1, so apply the migrations to the local persisted database
before starting `wrangler dev` (otherwise every event route returns 502 because
the tables do not exist):

```bash
bun install
npx wrangler d1 migrations apply autoboat-events --local
npx wrangler dev          # starts on http://localhost:8787
curl http://localhost:8787/events | jq .
curl http://localhost:8787/calendar.ics
```

For the website to hit the local Worker, start it with
`VITE_EVENTS_URL=http://localhost:8787 bun run dev` from the website root.

The local D1 starts empty and unseeded, so reads serve live Discord events with
`X-Cache: MISS` without persisting until you seed it locally (from `worker/`):

```bash
bun run events:seed -- --local --dry-run   # preview counts against local state
bun run events:seed -- --local             # seed the local persisted database
bun run events:status -- --local           # status of the local database
```

`--local` turns off wrangler remote bindings and uses `worker/.wrangler/state/v3`,
the same directory `wrangler d1 migrations apply --local` writes to.

## Deploy

```bash
npx wrangler deploy       # from worker/  (or: bunx wrangler deploy)
```

Or deploy the Worker **and** the website in one shot from the repo root -- the
root `scripts/deploy.sh` runs this same `wrangler deploy` step (picking `bunx`
when available, else `npx`):

```bash
./scripts/deploy.sh               # site + Worker
./scripts/deploy.sh --skip-worker # site only
```

The output line ends with the production URL, e.g.
`https://autoboat-cloudflare-helper.<your-account>.workers.dev`. Paste that into
[src/lib/discord.ts](../src/lib/discord.ts) as the `EVENTS_URL` fallback.

Redeploying does not disturb `DISCORD_BOT_TOKEN` -- Cloudflare secrets survive
`wrangler deploy`. They are lost only if the Worker is deleted and recreated.

## Subscribing to the calendar

`GET /calendar.ics` serves the same events as an iCalendar feed, so anyone
can add the team calendar to Google Calendar, Apple Calendar, or Outlook:

```
https://autoboat-cloudflare-helper.<your-account>.workers.dev/calendar.ics
```

- `webcal://` + the same URL (scheme swapped) hands the feed to the OS
  calendar app as a live subscription.
- Google Calendar: **Other calendars** -> **From URL** -> paste the `https://`
  URL.
- Outlook on the web: **Add calendar** -> **Subscribe from web**.

The `/calendar` page has a **Subscribe** control that offers all of these
plus a copy-link button, so users normally don't need to handle the URL by
hand. Note that real subscriptions only work against the deployed Worker --
`wrangler dev` runs locally and is unreachable from a calendar app on another
machine.

The feed is generated by [src/ics.ts](src/ics.ts). Recurring Discord events
are emitted as a single VEVENT carrying the `RRULE` (clients expand it
natively) rather than being expanded server-side, and everything is
serialized in UTC.

## Configuration reference

Set via `vars` in `wrangler.jsonc` (public, non-secret):

- `DISCORD_GUILD_ID` - Discord server ID.
- `ALLOWED_ORIGIN` - **comma-separated allowlist** of public origins allowed
  to call this Worker. Default:
  `https://autoboat.aoe.vt.edu, https://www.autoboat.aoe.vt.edu`.
  The response echoes the caller's own `Origin` when it matches and omits
  `Access-Control-Allow-Origin` otherwise, which is what makes the browser
  block the response. Blank allows nothing; a lone `*` allows every origin
  (don't use it in production), and a `*` mixed into a longer list fails closed.

    Local development needs **no** entry here: `localhost`, `127.0.0.1`, and
    `[::1]` on any port are allowed automatically. That is deliberate -- the
    hostname and port both vary, and enumerating them is how the calendar broke:
    `localhost` and `127.0.0.1` are _different origins_ to CORS even though they
    reach the same dev server.

    WARNING: **`www.autoboat.aoe.vt.edu` must stay listed.** The www host serves the
    site rather than redirecting to the apex, so a visitor on the www URL is at a
    genuinely different origin. Omitting it made the calendar work at the apex and
    fail on www. A canonical tag pointing at the apex does not help -- that is a
    crawler hint, not a browser redirect. `http://` variants need no entry; they
    301 to https before the app loads.

    WARNING: **If this list is missing an origin, the calendar shows "NetworkError
  when attempting to fetch resource."** -- the Worker still returns 200, so it
    looks like an outage rather than a CORS rejection. The website now names the
    blocked origin in the error message, which is the fastest way to see which
    entry is missing.
- `CACHE_TTL_SECONDS` - how long the stored event set is considered fresh, in
  seconds. **60** (1 minute); do not lower it below 60: it governs the Discord
  refetch cadence and D1 write frequency, and a too-short TTL turns every read
  into a miss against Discord's rate-limited endpoint. Freshness
  lives in `store_state.fetched_at` (not a KV key expiry) -- a fresh read makes
  zero Discord calls and zero D1 writes. Also advertised to calendar clients as
  the `.ics` refresh interval.
- `RETENTION_DAYS` - **optional**, and left unset by default, which keeps
  **every** event forever. Set it to prune stored events older than N days.
  Discord returns only `SCHEDULED`/`ACTIVE` events, so the D1 store is what
  makes past events visible at all. It does **not** affect the KV write budget
  or the D1 write rate (the miss rate is set by `CACHE_TTL_SECONDS`); it only
  bounds how much history is kept. Total history is bounded regardless by
  `MAX_ARCHIVED_EVENTS` in `src/archive.ts`. A malformed value keeps everything
  rather than falling back to a cutoff, since discarding history is
  unrecoverable.
- `CALENDAR_NAME` - display name for the `.ics` feed. Default
  "AutoBoat at Virginia Tech". The `/officers/calendar.ics` route defaults to
  "AutoBoat Officers" instead.
- `OFFICERS_CHANNEL_ID` - the officer-only voice channel id. **The only audience
  setting.** Omit it to use `DEFAULT_OFFICERS_CHANNEL_ID` in `src/audience.ts`;
  a **blank** value means "no officer channel", which makes the Worker serve
  **nothing** (fail-closed) rather than guess. Verify it with `/audiences`.
- `DRIVE_GALLERY_FOLDER_ID` - id of the Drive folder whose images make up
  `/gallery`. See "Gallery: images from Google Drive".
- `GOOGLE_SERVICE_ACCOUNT_EMAIL` - the service account's `client_email`. Not a
  secret; it is the address the folder is shared with.

Bindings in `worker/wrangler.jsonc` (not `vars`):

- `EVENTS_DB` (D1) - the authoritative event store. `database_name` is
  `autoboat-events`; `migrations_dir` is `migrations` (the SQL files under
  `worker/migrations/`, starting with `0000_create_event_store.sql`);
  `database_id` is the id of the created production database (shown in
  `worker/wrangler.jsonc`). `preview_database_id` is omitted until a separate
  preview database exists. `remote: true` lets the operator script (`events:seed`
  / `events:status`) reach the production database through wrangler's platform
  proxy. The binding name MUST stay `EVENTS_DB`
  (`src/test/worker/eventStoreConfig.test.ts` and
  `src/test/worker/galleryConfig.test.ts` fail if it drifts).
- `GALLERY_KV` (KV) - bound for **gallery keys only** (`gallery:manifest:v1`,
  `gallery:hidden:v1`, `gallery:order:v1`). The legacy `events:v2` value is
  read only by the one-time seed (`events:seed`) and is not read or written by
  event routes; delete it after verification if you want. See "KV write
  budget".
- `GALLERY_BUCKET` (R2) - mirrored gallery image bytes, see "Gallery: images
  from Google Drive".

NOTE: All event-store state lives in the D1 `store_state` row (`seeded`,
`seeded_at`, `fetched_at`, `audit_watermark`, `last_reconcile`, `last_error`)
plus `pending_vanished`; there are no event-state KV keys.

Set via `wrangler secret put` (secret, never committed):

- `DISCORD_BOT_TOKEN` - the Discord bot's token.
- `DISCORD_CLIENT_SECRET` - the Discord OAuth2 application client secret (used for `/manage/auth/callback`).
- `SESSION_SECRET` - HMAC key signing stateless session and OAuth state tokens.
- `GOOGLE_PRIVATE_KEY` - the service account's PEM private key. Either literal
  newlines or `\n` escapes are accepted.
- `GALLERY_SYNC_TOKEN` - optional. Enables `POST /manage/gallery/sync` for CI or
  an operator. Unset disables the route (fail closed).

## Gallery: images from Google Drive

The `/gallery` page shows every image in one Google Drive folder. Drive is the
source of truth: drop a photo into the folder and it appears on the site, with
no code change and no redeploy.

### How it works

```
Drive folder  --(cron, every 5 min)-->  manifest (KV)  -->  GET /gallery
      |                                                          |
      +--------> R2 mirror  <---- GET /gallery/image/{id} --------+
```

Drive cannot serve the images directly. Its download URLs are rate-limited and
not meant for embedding, and its API quota is per-user, so a busy page would
start failing for everyone. The Worker therefore copies each image into an R2
bucket and serves it from there. Drive stays the archive; R2 is the delivery
mirror.

- A **cron trigger** (`triggers.crons` in `wrangler.jsonc`) lists the folder and
  copies any new images into R2. It copies at most `MAX_MIRRORS_PER_SYNC` per
  run, so a large initial import fills in over several runs instead of timing
  out.
- An **upload from the website** writes to Drive first, then mirrors
  immediately, so the photo is on the page without waiting for the cron.
- A **deleted** photo leaves the gallery and its bytes are swept from R2.
- Only images that are already mirrored are advertised, so the page never shows
  a broken tile.
- A **removed** photo is hidden from the page, not deleted. The "Remove from
  gallery" button in the lightbox flips a flag; the Drive file and the R2 copy
  are untouched, so it can be restored from the **Add photos** panel. See
  "Removing a photo" below.

WARNING: **Drive is never contacted while rendering the page.** A public page view reads the manifest from KV and the bytes from R2 only. Blocking a visitor on a Drive call would make load time depend on Google and would burn the Drive quota on ordinary traffic.

### Ordering the photos

By default the gallery is newest-first. A signed-in officer can change it by
**dragging a photo on the gallery grid itself** -- any photo, including the ones
built into the site -- and the change saves immediately.

NOTE: Drag is desktop-pointer-only. Native HTML5 drag does not fire on touch
devices, so reordering cannot be done from a phone today. There is no button
fallback (the panel list that used to provide one was removed as duplicate UI).

```bash
# Current order (visible photos only).
curl <worker-url>/manage/gallery/order -H "Authorization: Bearer <session>"

# Set it. The whole sequence, first photo most prominent. Keys are
# `drive:<id>` / `site:<path>`; a bare Drive id is accepted and normalized.
curl -X PUT <worker-url>/manage/gallery/order \
  -H "Authorization: Bearer <session>" -H "Content-Type: application/json" \
  -d '{"keys": ["drive:<driveId>", "drive:<driveId>"]}'
```

WARNING: **The order is stored on its own KV key (`gallery:order:v1`), not in the manifest.** The manifest is rebuilt from Drive every 5 minutes, so an order kept only there would revert to newest-first on the next cron run.

NOTE: A partial list is fine. Ids that no longer match a photo are ignored, and any photo not named keeps its default place _after_ the ones that are -- so a new upload appears at the end and never displaces something you arranged. That is why you do not have to reorder after every upload.

NOTE: Hiding a photo does not change the order. A photo restored from the removed list reappears at the end of the custom order.

Uploads are converted to **WebP in the browser** before they are sent, so the
Drive copy and the R2 mirror are both WebP. The Worker cannot do this -- Workers
have no image encoder -- and the side benefit is a smaller upload from a phone.

NOTE: This means the file in Drive is the converted WebP, not the camera
original. Quality is set high (0.9) rather than size-first. Keep originals
elsewhere if the team needs a true archive.

### Removing a photo

An officer can take a photo off the public page without deleting it. Open the
photo, click **Remove from gallery**, and it disappears from `/gallery`. To put
it back, open **Add photos** and use **Restore** in the "Removed from the
gallery" list.

WARNING: **Nothing is deleted.** The Drive file and the mirrored bytes stay exactly as they are -- only the public list stops including the photo. This is deliberate: removing the wrong photo has to be undoable, and the Worker cannot recover a file deleted from Drive. To actually delete a photo, remove it in the Drive UI.

WARNING: **The hidden set is stored on its own KV key (`gallery:hidden:v1`), not just in the manifest.** The manifest is rebuilt from Drive on every sync, so a flag kept only there would be erased on the next run and every removed photo would reappear.

The endpoint is `PATCH /manage/gallery/{id}` with `{"hidden": true}` (or
`false` to restore), and `GET /manage/gallery/hidden` lists what is removed.

### Which Google account to use

Use **`autoboat@vt.edu`**, the Workspace account. Do **not** use a personal
`@gmail.com` address.

The reason is storage quota. A service account is a robot identity with **no
storage of its own**: it can read anything shared with it, but it cannot own a
file. Google's documentation states that service accounts "don't have storage
quota and can't own files. Instead they must upload files and folders into
shared drives, or use OAuth 2.0 to upload items on behalf of a human user."

Shared Drives require a Workspace edition, and Google states plainly that
"Personal Google Accounts (`@gmail.com`) cannot create shared drives." So the
folder must live in a Shared Drive owned by the VT domain, and the account that
creates it must be the Workspace one.

### Step 1: create the Shared Drive and folder

1. Sign in to Drive as `autoboat@vt.edu`.
2. In the left sidebar, choose **Shared drives**, then **New**.
3. Name it something like `AutoBoat Media`.
4. Inside it, create a folder for the gallery, for example `Gallery`.
5. Open the folder and copy the id from the URL:
   `https://drive.google.com/drive/folders/`**`THIS_PART`**
   That value is `DRIVE_GALLERY_FOLDER_ID`.

WARNING: **Subfolders are not traversed.** Only images directly inside this folder are published. That is deliberate: recursing would let an unrelated folder dragged into the tree publish itself by accident. If the team's photos are nested under subfolders, either flatten them or point the config at the folder that actually holds the images.

NOTE: If Shared Drives are unavailable on the VT Workspace plan, the fallback is a **service account with domain-wide delegation**, which requires a VT Workspace super-administrator to authorize the service account's client id in the Admin console. That is an institutional request, not something you can do yourself, so it is worth confirming the Shared Drive path first.

### Step 2: create the service account

You need a Google Cloud project. This is separate from the Drive account, and
any Google account can own it.

1. Open the [Google Cloud console](https://console.cloud.google.com/) and
   create a project (for example `autoboat-gallery`).
2. Go to **APIs & Services > Library**, find **Google Drive API**, and click
   **Enable**.
3. Go to **IAM & Admin > Service Accounts** and click **Create service account**.
4. Name it (for example `gallery-sync`) and click **Create and continue**.
   No project-level IAM roles are needed - Drive access is granted by sharing
   the folder, not by IAM.
5. Click **Done**.
6. Open the service account, go to the **Keys** tab, choose
   **Add key > Create new key**, select **JSON**, and click **Create**.
   A `.json` file downloads. It is the only copy of the private key.

The JSON file contains the two values the Worker needs:

- `client_email` -> `GOOGLE_SERVICE_ACCOUNT_EMAIL`
- `private_key` -> `GOOGLE_PRIVATE_KEY`

WARNING: **Never commit the JSON key file.** `GOOGLE_PRIVATE_KEY` is a secret and belongs in `wrangler secret put`. The downloaded file is a credential equivalent to a password for the service account.

### Step 3: share the folder with the service account

1. In Drive, open the gallery folder inside the Shared Drive.
2. Click **Share**.
3. Add the service account's `client_email`
   (`gallery-sync@<project>.iam.gserviceaccount.com`).
4. Give it **Content manager** (or **Contributor**).

**Content manager** is the right level: it can add files and see everything,
which is exactly what the Worker does. **Contributor** also works for uploads
but cannot move files into the trash, which the delete sweep needs.

WARNING: **External sharing must be allowed for the domain**, or the service account cannot be added to the Shared Drive. If the "Share" dialog refuses the address, a Workspace administrator has restricted sharing outside the organization. The same applies if the service account is added but reading returns 403.

### Step 4: create the R2 bucket

```bash
cd worker
npx wrangler r2 bucket create autoboat-gallery
```

The bucket name must match `bucket_name` under `r2_buckets` in
`wrangler.jsonc`.

WARNING: **The `binding` under `r2_buckets` must be `GALLERY_BUCKET`.** The code
reads `env.GALLERY_BUCKET`, so any other binding name makes every gallery image
answer 503 while the manifest still lists the photos. A binding is an untyped
string on both sides, so the deploy cannot catch the mismatch --
`src/test/worker/galleryConfig.test.ts` does.

### Step 5: set the configuration

In `wrangler.jsonc` (`vars`, public values only):

```jsonc
"DRIVE_GALLERY_FOLDER_ID": "<the folder id from step 1>",
"GOOGLE_SERVICE_ACCOUNT_EMAIL": "gallery-sync@<project>.iam.gserviceaccount.com"
```

Secrets:

```bash
cd worker
npx wrangler secret put GOOGLE_PRIVATE_KEY
# paste the private_key value, including the BEGIN/END lines
```

`GOOGLE_PRIVATE_KEY` accepts either literal newlines or `\n` escapes; both are
normalized. If you paste from the JSON file, the value between the quotes
already uses `\n` and can go in as-is.

### Step 6: verify

```bash
# Force a sync and read the counts back.
curl -X POST <worker-url>/manage/gallery/sync \
  -H "Authorization: Bearer <GALLERY_SYNC_TOKEN>"

# The public manifest (empty until the first sync finishes).
curl <worker-url>/gallery
```

Then open `/gallery` on the site. The first sync copies images a batch at a
time, so a large folder fills in over a few minutes.

### Officer sign-in from the gallery page

`/gallery/` is registered as its own Discord **redirect URI**, alongside
`/calendar/`. Both are listed, comma-separated, in `OAUTH_REDIRECT_URI`:

```
https://autoboat.aoe.vt.edu/calendar/, https://autoboat.aoe.vt.edu/gallery/
```

The Worker picks the entry whose **path** matches the page that started the
login, so an officer who clicks "Add photos" comes straight back to the gallery
with the panel open. It falls back to the first entry when nothing matches.

WARNING: **Every entry in `OAUTH_REDIRECT_URI` must also be registered in the Discord developer portal** (OAuth2 -> Redirects), char-for-char including the trailing slash. A URI listed in the Worker but missing from the portal makes Discord show an error page instead of redirecting, with no useful detail.

WARNING: **The redirect URI is SELECTED from the configured list, never built from request input.** Constructing one from a page path would make any path a redirect target. The same helper (`redirectUriFor`) supplies the value to both the authorize request and the token exchange, because Discord rejects the exchange with `invalid_grant` when the two disagree.

NOTE: The page to return to also travels inside the signed `state` (as `ret`), allowlisted to `/calendar/` and `/gallery/`. The redirect URI decides WHERE the browser lands; the state decides which page the Worker reports back, and the two are kept consistent so a tampered value cannot steer either.

### Troubleshooting

| Symptom                                              | Cause                                                                                                                                                                              |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `503 gallery not configured`                         | One of the three Drive values is missing. The response names which.                                                                                                                |
| Sync says `Drive rejected the folder listing (404)`  | The folder id is wrong, the folder is not in a Shared Drive, or the service account was not added to it. A Shared Drive folder returns 404 rather than 403 when access is missing. |
| Upload fails with a quota error                      | The folder is in a personal My Drive. The service account cannot own files there - move it to a Shared Drive.                                                                      |
| Upload fails with `Invalid grant` or `invalid_scope` | `GOOGLE_PRIVATE_KEY` is malformed (a truncated paste, or missing BEGIN/END lines), or the Drive API is not enabled on the project.                                                 |
| Gallery is empty but the folder has images           | Check the images are directly in the folder (not in subfolders) and are JPEG, PNG, WebP, GIF, or AVIF. HEIC is rejected because no browser can render it.                          |
| A photo is missing but the folder has it             | The sync copies a bounded batch per run. Wait for the next cron tick, or force a sync.                                                                                             |
| `401 Invalid sync token`                             | `GALLERY_SYNC_TOKEN` is unset (the route is disabled) or the header does not match.                                                                                                |
| Discord shows an error page after clicking "Sign in" | The chosen entry in `OAUTH_REDIRECT_URI` is not registered in the developer portal. Add it under OAuth2 -> Redirects, exactly.                                                     |
| Sign-in succeeds but lands on the calendar           | `/gallery/` is not in `OAUTH_REDIRECT_URI`, so the Worker fell back to the first entry. It must also be registered in the portal.                                                  |

## Behavior notes

- Handles `GET /events` (JSON) and `GET /calendar.ics` (iCalendar feed),
  plus `OPTIONS` preflight for both. Everything else 404s. Trailing slashes
  are ignored, so `/events/` and `/calendar.ics/` work too.
- All four event routes share one D1 store via a common `refreshEventStore()`
  helper (`worker/src/eventStoreSync.ts`), so the JSON payload and the feed can
  never disagree. `loadEventStore` reads the **full** event set in one D1 batch
  (state + events + pending vanished); each route filters in memory. See
  "Event retention" below.
- While `OFFICERS_CHANNEL_ID` is blank the Worker serves **no** events and
  reports `X-Audience-Configured: false`. It cannot tell an officer event from a
  public one in that state, so serving the public calendar would publish the
  officer one. The D1 event write is skipped too, so a misclassified history
  cannot outlive the misconfiguration.
- Discord upstream failures (and a missing `EVENTS_DB` or D1 query error)
  produce a generic `502` with the CORS headers intact. The bot token is never
  included in responses, logs, or error bodies. A stored history is never blanked
  by an upstream failure.
- D1 writes after a stale read are fire-and-forget via `ctx.waitUntil` so the
  response isn't blocked on the write; a persist failure is logged, the response
  still carries the merged events, and `fetched_at` is not advanced so the next
  read retries.
- `X-Cache: HIT` means the stored `store_state.fetched_at` was still fresh
  (`now - fetched_at < CACHE_TTL_SECONDS`), not merely that rows exist. An
  unseeded store never advances `fetched_at`, so it always reads `MISS`.

## Event retention

WARNING: **Discord's scheduled-events endpoint returns only `SCHEDULED` and
`ACTIVE` events.** `COMPLETED` and `CANCELED` are terminal statuses, so an
event drops out of the API the moment it ends (a voice/stage event completes a
few minutes after the last person leaves the channel; an external event
completes at its end time). A cache that mirrors that list therefore forgets
every meeting as soon as it happens.

`src/archive.ts` closes the gap. On each refresh the freshly fetched events
are merged over the stored ones in the D1 event store:

1. **Fresh wins** -- an event still in Discord's list is taken verbatim, since
   its name, description, or start time may have changed.
2. **An event the audit log says was deleted is dropped.** `src/audit.ts` turns
   `GET .../audit-logs?action_type=102` into the deleted event ids, and
   `mergeArchive` removes exactly those -- so deleting an event takes it off the
   calendar rather than leaving it as history. This is the one exception to
   keep-everything, it is checked before the age rules, and it only drops an id
   that is absent from Discord's fresh list. It is best-effort: a failed audit
   read (or a bot without `VIEW_AUDIT_LOG`) yields an empty set, which restores
   the default keep-everything behavior.
   This covers the `.ics` feeds as well as the JSON routes, because all four
   call the same `refreshEventStore`; the merge happens once, before either
   route filters.
3. **Every other event that fell out of the list is kept** -- this is unbounded
   by default. It is deliberately unconditional, because the list endpoint drops
   an event for two reasons (it completed, or it was removed) and cannot tell
   them apart, so without an audit signal the store keeps both.
    - an event that had **ended** is marked `completed`, so the calendar renders
      it as history;
    - an event that had **not ended** keeps its status, since marking it
      `completed` would claim a meeting happened that never did;
    - an already-`canceled` event keeps its status, which is styled differently.
4. **Malformed events are dropped** -- a record whose dates cannot be parsed
   can neither be reasoned about nor aged out.
5. **Nothing is dropped for being old** unless `RETENTION_DAYS` is set. The
   result is still held under `MAX_ARCHIVED_EVENTS`, which is a safety ceiling
   rather than a retention policy (~50 years of weekly meetings).

The merge keys on Discord's event id, so a recurring event -- which appears in
every payload under one stable id -- is never duplicated. The merged result is
written to D1 as a diff: only new or changed events are upserted, and only ids
that left the merged set are deleted from `events` (and `pending_vanished`).
Retention is enforced in `mergeArchive`, not in SQL, so the TypeScript rules
remain the single source of truth for what the store keeps.

WARNING: **Freshness lives in `store_state.fetched_at`, not in a KV key or a
row's `updated_at`.** `fetched_at` is set to the timestamp of the last persisted
refresh (or reconcile/seed) and is NULL until then. A read is fresh while
`fetched_at > 0 && now - fetched_at < CACHE_TTL_SECONDS * 1000`; a fresh read is
`X-Cache: HIT` with zero Discord calls and zero D1 writes. Do not use row-level
timestamps (`updated_at`, `created_at`) for freshness -- they describe individual
events, not the store. Do not set `fetched_at` from a read that did not
persist, and do not bump it on a single-event create/delete.

WARNING: **An unseeded store never advances `fetched_at`.** While
`store_state.seeded` is 0 the read path serves the merged live data without
persisting anything, so it always reports `X-Cache: MISS` until the seed runs.
See "Event store (D1)" below.

## Event store (D1)

WARNING: **The authoritative event history is the Cloudflare D1 database bound as
`EVENTS_DB` (database `autoboat-events`).** The KV events cache (`events:v2`)
and the retired Discord archive channel are no longer read or written by normal
event routes; `GALLERY_KV` is bound for gallery keys only.

### Why D1 is the store

The event history used to live in a single KV value rewritten in full on every
cache miss, then briefly in an officer-only Discord archive channel. D1 is the
durable store now: the 5-minute reconcile cron reconciles it against Discord's live list
and the guild audit log, and the read routes serve from it with a fresh-hit
short-circuit. D1 is a SQLite database with transactions, so a write batch
either commits or it does not.

Choices that are deliberate:

- **One database holds everything** (public and officer events alike), tagged by
  the `audience` column (`public` | `officer`) classified by voice channel id.
- **The merged set is the source of truth for retention.** `mergeArchive` in
  `src/archive.ts` stays the pure retention/merge rule; D1 stores exactly its
  output, written as a diff.
- **No tombstones.** A deleted event is removed from `events`; deleting does not
  linger as "was here" history.
- **The unseeded store is inert.** Deploying before seeding, or dying halfway
  through a seed, cannot present an empty store as "no history".
- **The store is not a cache.** `store_state.fetched_at` only controls when the
  next Discord refetch is due; the rows are the history, not a disposable copy.

### Schema

The schema is `worker/migrations/0000_create_event_store.sql` (three tables and
two indexes; create future migrations with
`npx wrangler d1 migrations create autoboat-events <name>`):

- `events` -- one row per Discord guild scheduled event id. Text columns hold
  the exact `CalendarEvent` string values (`start_time`, `end_time`, ...);
  `start_ms` is derived from `start_time` for ordering/indexing; `audience` is
  `public` or `officer`. `is_recurring` is 0/1; `cancelled_dates` is a JSON
  array of strings; `series_start` and `stop_on` are NULL when absent.
- `store_state` -- a singleton row (`id = 1`) with `seeded` (0/1), `seeded_at`,
  `fetched_at`, `audit_watermark`, `last_reconcile`, `last_error`, `updated_at`.
- `pending_vanished` -- one row per upcoming event absent from Discord on the
  last read (`event_id`, `missing_since`), awaiting a confirming read.

All SQL is parameterized (`.bind(...)`); no event field, id, or error text is
interpolated into a statement. `loadEventStore` reads state + events + pending
in one `db.batch` of three SELECTs (zero writes). Diffs are written in chunks of
`EVENT_WRITE_CHUNK` (500) statements per batch, with the state row written last
as the commit marker.

### The three safety rules

These are enforced in `worker/src/eventStoreSync.ts`, `worker/src/eventSeed.ts`,
and `worker/src/routes/manage.ts`:

1. **Never write from a partial read.** A failed Discord events fetch writes
   nothing (the seed refuses with zero D1 writes; the cron records only
   `last_error` on the state row; the read path returns 502 before any write).
   A failed audit read on the cron records only `last_error` and leaves events,
   watermark, `fetched_at`, `last_reconcile`, and pending rows untouched.
2. **Never treat the store as authoritative before it is seeded.** The seeded
   marker is `store_state.seeded` (set by the seed only after it verifies every
   target id is present). While it is 0, reconcile skips, the read path serves
   merged live data without persisting, and manage routes skip the store patch.
3. **Never write while the audience config is broken.** With no officer channel
   every event normalizes as `public`, so a write would permanently mislabel
   officer events. `audienceIsConfigured` is checked before every write path
   (seed refuses, reconcile skips, refresh does not persist, manage skips).

### Event store (D1) setup

The cutover from the old KV cache / archive channel to D1 is a one-time operator
sequence. Run these from `worker/` (wrangler is invoked with `npx`, matching the
rest of this README; `bunx` works too). Prerequisites: the bot has the
`VIEW_CHANNEL` and `VIEW_AUDIT_LOG` permissions (see "Granting a permission to
an already-invited bot" -- no channel message permissions are needed),
`DISCORD_BOT_TOKEN` is in the environment or `worker/.dev.vars`, and
`npx wrangler login` has been run.

1. **Confirm the D1 database exists.** It was created once with
   `npx wrangler login && npx wrangler d1 create autoboat-events`, and its
   printed `database_id` is already committed in `worker/wrangler.jsonc`. If you
   ever need a fresh database:

   ```bash
   npx wrangler login
   npx wrangler d1 create autoboat-events
   ```

   and paste the printed id into `worker/wrangler.jsonc` under `d1_databases`.

2. **Check the binding in `worker/wrangler.jsonc`.** The binding name MUST stay
   `EVENTS_DB`, `database_name` MUST stay `autoboat-events`, and `migrations_dir`
   MUST stay `migrations`. WARNING: An invalid or placeholder `database_id` fails
   `wrangler deploy` (Cloudflare rejects it) rather than silently binding a
   real database -- that is deliberate.

3. **Apply the migrations locally (dev only).**

    ```bash
    npx wrangler d1 migrations apply autoboat-events --local
    ```

    This creates `events`, `store_state`, and `pending_vanished` in the local
    persisted D1 used by `wrangler dev` (see "Local development").

4. **Apply the migrations to production.**

    ```bash
    npx wrangler d1 migrations apply autoboat-events --remote
    ```

    The committed migration is `worker/migrations/0000_create_event_store.sql`.
    It is idempotent (`CREATE TABLE IF NOT EXISTS`, `INSERT OR IGNORE`).

5. **Deploy the Worker.** Merge to `main` (or `./scripts/deploy.sh` from the
   repo root) after human sign-off. The deploy carries the `EVENTS_DB` binding
   and the removed archive routes (`/archive/health`, `/manage/archive/*` now
   404).

6. **Seed the store.** Until this succeeds the store is unseeded and inert:
   reads serve live Discord events with `X-Cache: MISS` without persisting, and
   the cron reconcile skips. Preview first, then run for real:

    ```bash
    bun run events:seed -- --dry-run   # counts only, zero D1 writes
    bun run events:seed                # writes the target set and sets seeded
    ```

    The seed computes the target set from the legacy KV `events:v2` value (when
    present) + Discord's live scheduled events (classified with the current
    audience config) + the guild audit log (action type 102), upserts what is
    missing or changed, verifies every target id is present, and only then sets
    `store_state.seeded = 1`. It is idempotent and resumable: a rerun adds only
    what is missing. Expect `ok: true`, `seeded: true`, counts, and
    `missingIds: none` on stdout, exit code 0. It refuses (exit 1, zero writes)
    when `EVENTS_DB` is unbound, the audience config is invalid, Discord is
    unavailable, or the legacy KV read fails. Requires `DISCORD_BOT_TOKEN` in
    the environment or `worker/.dev.vars` (see the script header comments in
    `worker/scripts/event-store.mjs`).

7. **Verify.**

    ```bash
    bun run events:status                # JSON: seeded, eventCount, times, warnings
    curl -s https://<worker-url>/events | jq 'length'
    curl -s https://<worker-url>/officers/events | jq 'length'
    curl -s -o /dev/null -w '%{http_code}\n' https://<worker-url>/calendar.ics
    curl -s -o /dev/null -w '%{http_code}\n' https://<worker-url>/archive/health   # 404
    curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<worker-url>/manage/archive/seed   # 404
    ```

    `events:status` should report `seeded: true`, `audienceConfigured: true`,
    an `eventCount` matching the seed target, and no unseeded warning. `/events`
    and `/officers/events` should include past history; `/officers/events` must
    include the officer-only events. `/calendar.ics` returns 200. The old archive
    routes return 404. The `.ics` and JSON routes carry `X-Cache: HIT` once
    `fetched_at` is fresh.

8. **Cleanup (already done in production).** The legacy KV event keys
   (`events:v2`, `archive:seeded:v1`, `archive:status:v1`) were deleted from the
   production namespace on 2026-12-19. If a future environment still has
   `events:v2`, delete it with `npx wrangler kv key delete events:v2 --binding
   GALLERY_KV --remote --preview false` (the KV binding declares both `id` and
   `preview_id`, so `--preview false` targets production) and retire the old
   archive text channel in Discord (no code reads it).

### Operations

- The cron reconciles every 5 minutes (`2-59/5 * * * *`, offset 2 minutes from
  the `*/5 * * * *` gallery tick so the two never share an invocation).
  `reconcileEventStore` reads Discord's live list, pages the audit log from the
  persisted `store_state.audit_watermark`, applies the two-read vanished rule,
  diffs the merged set against D1, and writes changed events plus the state row.
  A no-op reconcile still updates the single state row and writes no event rows.
  The `*/5 * * * *` gallery job is unchanged and both jobs are guarded independently.
- The cron logs one concise line per run to the Worker logs (`wrangler tail` or
  the Cloudflare dashboard): `event store: reconcile ok, <N> upserted, <N>
  deleted, <N> unchanged, <N> pending vanished`, `event store: skipped
  (<reason>)`, or `event store failed: <message>`. Counts and fixed reasons
  only -- never event names, descriptions, or tokens.
- There is no HTTP route to trigger a reconcile or read store health. Use
  `bun run events:status` for a snapshot and `wrangler tail` for cron logs. For
  local state, add `-- --local` to either command (and apply the `--local`
  migration first).
- `bun run events:status` makes one batch of three SELECTs and zero writes and
  prints JSON: `seeded`, `audienceConfigured`, `eventCount`, `fetchedAt`,
  `lastReconcile`, `lastError`, `auditWatermark`, `pendingVanished`, `warnings`.
- Deleting an event removes its row. There are **no tombstones** -- the team
  decided a deleted event should disappear, not linger as history.
- `events:seed` reads the bound `env` through wrangler's `getPlatformProxy` with
  remote bindings, so it needs `wrangler login` once and a real `database_id`.
  It must run under Node (`node --import tsx`); wrangler's remote bindings proxy
  refuses Bun.
- Rollback: export D1 first (events created after cutover exist only in D1;
  write the plaintext export OUTSIDE the repo, e.g.
  `npx wrangler d1 export autoboat-events --remote --output /tmp/d1-events-backup.sql`),
  then `npx wrangler rollback <previous-version-id>` (list versions with
  `npx wrangler deployments list`). Do NOT delete the `autoboat-events` database
  during a rollback. NOTE: the legacy KV `events:v2` key and the archive channel
  were cleaned up on 2026-12-19, so a rollback to a pre-D1 Worker serves live
  Discord events only (no past history) until the D1 Worker is redeployed.

### How deletions are detected (two independent signals)

**1. The audit log (action type 102).** Exact, and it covers deletions of events
that already happened. It is also **time-bounded**: Discord expires audit
entries, so a deletion older than that retention leaves no trace at all. The
reconciler pages backwards to a watermark stored in `store_state.audit_watermark`
so a busy week cannot push a deletion off page one, but nothing can recover an
entry Discord has dropped. A failed audit read leaves the watermark, events,
`fetched_at`, `last_reconcile`, and pending rows intact and records `lastError`.

**2. An event that vanished before it started.** This signal never expires. An
event that has not begun **cannot** have completed, so if it disappears from
Discord's list it must have been removed -- deletion is the only remaining
explanation. `mergeArchive` drops such an event outright, with no audit log
involved.

WARNING: **Signal 2 requires TWO independent reads before it acts.** A single
truncated Discord response, an edge-cache blip, or a guild hiccup looks exactly
like a deletion, and acting on one observation would erase a real upcoming
event. So an absence is recorded in `pending_vanished` (`event_id`,
`missing_since`) the first time it is seen and only acts once it has held for
`VANISH_CONFIRM_MS` (10 minutes; with the 5-minute cron that means two whole cron intervals, i.e. the third read after the absence is first seen). An event that reappears is
immediately forgotten, so a transient blip never accumulates.

WARNING: **The tracking runs in the CRON, and only the cron.** The page-path
stale refresh does not advance the watermark and leaves `pending_vanished`
untouched; it is the cron that computes `confirmedVanished` and
`nextMissingSince` and replaces the pending rows on each reconcile.

`bun run events:status` reports any event currently awaiting confirmation as
`pendingVanished`, so the window is observable rather than silent.

**What is still not detectable:** a deletion of an event that had already
**ended**, whose audit entry has since expired. Once the entry is gone, Discord
exposes nothing that distinguishes it from a normal completion, and there is no
third signal to fall back on. The practical impact is small -- such an event
appears on the calendar as a past event, which is what it would look like had it
happened -- and it is only reachable by deleting an already-finished event long
after the fact.

### Retention and the store

`RETENTION_DAYS` and the `MAX_ARCHIVED_EVENTS` safety ceiling apply to the D1
store. `mergeArchive` is still the single source of truth for retention; when it
drops an event for age or the ceiling, the diff deletes its row from `events`
(and `pending_vanished`), so what is served and what is stored never disagree.
The promise is unchanged: history is kept indefinitely unless retention is
explicitly configured; D1 neither extends nor shortens that window.

### Failure behavior

- **`EVENTS_DB` unbound or a D1 query error on a read route:** 502
  `{"error":"discord upstream unavailable"}` with `Cache-Control: no-store`,
  logged as `event store unavailable: <message>`. Stored events are untouched;
  never an empty 200 list.
- **D1 persist error after a stale Discord read:** the response is still 200 with
  the merged in-memory events; the error is logged as `event store refresh persist
  failed: <message>`; `fetched_at` is not advanced so the next read retries.
- **Discord's event list unavailable (read route):** 502, no writes. A fresh
  read still serves from D1 without calling Discord.
- **Discord's event list unavailable (cron):** the cron skips the run and records
  `discord events unavailable: <detail>` in `lastError` on the state row only;
  no event rows or timestamps change.
- **Audit log unavailable (cron):** the cron skips and records `audit log
  unavailable` in `lastError`; events and watermark stay untouched. On a page
  stale refresh the audit read is best-effort (empty deleted set, refresh
  proceeds), as before.
- **D1 error after Discord create/delete:** logged (`event create: store write
  failed: <message>` / `event delete: store write failed: <message>`); the HTTP
  response is unchanged (201/200); the next reconcile or audit read repairs the
  store.
- **Migrations not applied:** D1 query error -> 502 on reads; the cron and
  `events:status` log the error. See "Troubleshooting" below.
- **Unseeded store:** reads serve live-only merged data with `X-Cache: MISS`
  (never persisted); the cron skips with `event store has not been seeded; run:
  cd worker && bun run events:seed`; `events:status` warns with the remedy.
- **Audience config invalid:** writes are refused/skipped everywhere; public
  routes serve `[]` with `X-Audience-Configured: false`, exactly as before.

### Troubleshooting

| Symptom                                                             | Cause / fix                                                                                                                                                     |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EVENTS_DB is not bound` (in a log, `events:seed`, or `events:status`) | `d1_databases` is missing the `EVENTS_DB` binding, the binding name was renamed, or `wrangler.jsonc` was not deployed. Restore `binding: "EVENTS_DB"` and redeploy. |
| Event routes return 502 and logs show a D1 / `no such table` error   | Migrations were never applied to that database. Run `npx wrangler d1 migrations apply autoboat-events --local` (dev) or `--remote` (production), then retry.     |
| `events:seed` fails with an invalid D1 database id                  | `database_id` in `wrangler.jsonc` is missing or wrong. Paste the `database_id` printed by `npx wrangler d1 create autoboat-events` into `wrangler.jsonc`.         |
| `events:status` shows `seeded: false` / warning `Event store is not seeded` | The seed never ran or did not verify. Run `cd worker && bun run events:seed` (preview with `-- --dry-run` first).                                              |
| `events:seed` refuses: `audience-unconfigured`                       | `OFFICERS_CHANNEL_ID` is unset or blank, so events cannot be classified. Set it in `wrangler.jsonc` and verify with `/audiences` before seeding.               |
| `events:seed` refuses: `discord-unavailable`                         | The Discord scheduled-events fetch failed (token, network, or guild id). No D1 writes happened; fix Discord access and rerun.                                    |
| `events:seed` refuses: `legacy-kv-unreadable`                        | `GALLERY_KV` could not be read (binding or permissions). No D1 writes happened; fix the KV binding and rerun.                                                     |
| `events:seed` reports `ok: false` with `missingIds`                  | The seed wrote but verification found rows missing; rerun the seed (it is additive and resumable).                                                              |
| Cron log `event store: skipped (event store has not been seeded...)` | Expected until step 6 of the setup runbook succeeds.                                                                                                             |
| Cron log `event store: skipped (no officer channel configured...)`   | `OFFICERS_CHANNEL_ID` is blank. Fix the audience config and redeploy.                                                                                           |
| Reconcile never runs / want to see reconcile state                   | There is no HTTP health route. Watch cron logs (`wrangler tail` or the Cloudflare dashboard) and run `bun run events:status` for `lastReconcile`, `lastError`, `auditWatermark`, `pendingVanished`. |
| A deleted event still appears                                       | Confirm the bot has `VIEW_AUDIT_LOG` (see "Granting a permission to an already-invited bot") and check `events:status` `lastError` / `auditWatermark`.          |

## KV write budget

WARNING: **The Worker still runs on the Workers KV FREE tier: 1,000 writes/day,
but KV is now GALLERY-ONLY.** The event store moved to D1 (`EVENTS_DB`), so the
event read path costs **zero KV writes** and there is no `events:v2` key in
normal operation. The KV budget is spent on `gallery:manifest:v1`,
`gallery:hidden:v1`, and `gallery:order:v1` only.

Counts:

- **Gallery cron (`*/5 * * * *`)**: one `gallery:manifest:v1` write per run,
  even when nothing changed (to record `syncedAt`) = **288 writes/day**.
- **Officer actions** (upload, hide/restore, reorder): a handful of writes per
  action, each an explicit user click (hide writes the hidden set + manifest;
  reorder writes the order key + manifest; a page-view stale sync writes the
  manifest). Never on the read path for a normal visitor.
- **Metrics** (`GET /telemetry/metrics`): cached 15 s in memory per isolate, not
  in KV -- zero KV writes.
- **Events**: zero KV writes. Event freshness is `store_state.fetched_at` in D1,
  and D1 writes are diff-based (fresh hit = zero D1 writes).

```
gallery manifest writes/day = 86400 / 300 = 288
```

That leaves 712 writes/day of headroom for officer actions. The old `events:v2`
cache (at the old 180 s TTL) cost ~480 writes/day on its own; D1 removed that
entirely. Do not introduce a KV cache key on the event read path, and do not
tighten the gallery cron without redoing this arithmetic -- and note that a KV
write rejection is not graceful (a rejected manifest write leaves the gallery
serving the previous manifest until the next successful sync).

NOTE: `CACHE_TTL_SECONDS` no longer appears in any KV arithmetic. It is 60 s in
production (the agreed floor for Discord's rate-limited scheduled-events
endpoint) and drives the `.ics` refresh interval; `routes.test.ts` reads it off
`wrangler.jsonc` and pins 60.

## Why not Discord webhooks?

There is no way to _pull_ guild events with an incoming webhook -- channel
webhooks are POST-only. Discord's "outgoing" Webhook Events (push events to
your app over HTTP) do not include guild scheduled-event types in their event
list. Scheduled-event create/update/delete events only exist on the Gateway
(a persistent bot WebSocket connection), which needs an always-on process.
This Worker + D1 approach is the smallest server-side surface that works for
a read-only calendar.

# Architecture

## Overview

```
 Phone / desktop (PWA)        TV (MSX → /tv/)
          │  HTTPS + WSS              │
          └──────────┬────────────────┘
                     ▼
               Caddy (one origin)
     /  → PWA static   /tv/ → TV static   /api, /msx, /healthz → API
                     ▼
         Go API (Fiber, modular monolith) ──► PostgreSQL
              │            │            │
          Prowlarr     TorrServer      TMDB      (external, server-side only)
```

One origin serves the PWA, the TV app and the API. Browser cookies, CSRF checks
and WebSocket origin checks all stay simple, and no CORS is needed. The TV app
and PWA are separate Vite builds because their constraints differ: the TV
targets old engines with remote-only input, and the PWA is mobile-first and
installable.

## Backend modules (`services/api/internal`)

| Package | Responsibility |
|---|---|
| `config` | Env loading/validation, `NAME_FILE` secret files, aliases (`TORRSERVER_LOGIN/PWD`) |
| `db` | pgx pool, embedded goose migrations |
| `httpx` | Error envelope, request IDs, structured logs (path only, never query/headers/body), origin checks, rate limiting/lockout |
| `auth` | Argon2id passwords, browser sessions, API tokens, device credentials, CSRF, auth endpoints |
| `users` | Account store, admin user management |
| `profiles` | Viewing profiles, PINs, preferences, settings; single access check (`CanUse`) |
| `devices` | Paired TVs, sharing (`control`/`use`), revocation, manual token registration |
| `pairing` | QR/short-code pairing sessions ([pairing.md](pairing.md)) |
| `realtime` | WebSocket hub: presence, state relay, commands with acks/timeouts/idempotency |
| `integrations` | Prowlarr/TorrServer/TMDB health probes; `integrations/tmdb` is the TMDB v3 client, `integrations/prowlarr` the Prowlarr search client |
| `catalog` | TMDB catalog: lists, search, discover, details, seasons, providers, image proxy, cache warming |
| `releases` | Torrent release search over the `sources` torrent providers (Prowlarr adapter lives here): queries, title parser, match confidence, ranking, list cache, `Resolve` for playback |
| `sources` | Provider registry (torrent / online / anime), admin config with encrypted credentials, health; `sources/sourcesapi` serves `/sources`, `/media/{id}/online`, `/admin/sources*`; providers: `integrations/jacred`, `sources/anilibria` |
| `watch` | Phase 5: playback sessions, progress reports (ordering/staleness/completion), manual watched overrides, series next-up, continue watching, history, watchlist/favorites/ratings, the catalog `Personalizer` (`?profile_id`), admin activity/history |
| `ratings` | Kinopoisk/IMDb ratings: TMDB → Kinopoisk id matching (keyed, budgeted queue), keyless rating refresh, catalog `RatingsSource`, `kinopoisk` integration status |
| `awards` | Film awards & nominations from Wikidata (P166/P1411) through the `ratings` SPARQL client: curated award groups/tiers, `media_awards` (migration 00028), background backfill + 60-day re-check, `MediaDetail.awards`, poster `award_badge` added to the ratings annotation ([Awards](#awards-and-nominations-wikidata)) |
| `keepsakes` | Ticket stubs and achievement stickers, derived from `watch_progress` on read (`GET /profiles/{id}/tickets`, `/achievements`; migration 00037). See «Keepsakes» under Watch sync |
| `imports` | Rating imports: `POST /profiles/{id}/imports/kinopoisk` (Kinopoisk CSV, ≤ 5 MB, owner only) → background job (`import_jobs`/`import_job_items`, migration 00010; one active per profile, resumed on boot, 4 lines at a time). Lines match an existing `kp_id` or TMDB search (original then Russian title; exact → year ±1 → unique ±2 → word-overlap same year; ambiguous = no match); writes the rating with its KP date, `kp_id` + seeded `kp_rating`, and optionally a title-level completed `watch_progress` row (never resumable). `dry_run` matches only. Audited `imports.kinopoisk` (counts) |
| `messages` | Admin → user messages: inbox, read state, live delivery over the hub |
| `reco` | Recommendations between people («Посоветовать»): send, inbox/sent, reactions, live delivery over the hub |
| `family` | «Семья советует»: opt-in sharing of ratings / finished titles / favorites between profiles, taste-similarity ranking, the family row (embedded in `/foryou/rows`) and «Оценки семьи» ([Family sharing](#family-sharing-семья-советует)) |
| `curated` | «Подборки»: hand-made film lists (books, directors' lists, polls, Soviet canon) embedded as JSON, a background resolver into `curated_items` (migration 00027), `/curated`, the daily Home row and Explore section via `foryou` ([Curated lists](#curated-lists-подборки)) |
| `foryou` | Phase 6 personal recommendations: taste profiles, candidates/scoring/rows («Для вас»), Surprise Me, Explore, AI collections (DeepSeek), Ask AI («Спросить ИИ»), daily run + admin rerun, diary, Taste DNA ([Recommendations (Phase 6)](#recommendations-phase-6)) |
| `downloads` | Server downloads («Скачать на сервер»): shared per-file downloads read through TorrServer into `LIBRARY_DIR`, queue/resume/backoff, eviction by `keep_days`/reserve, `/downloads`, admin storage and TorrServer torrent list ([Server downloads](#server-downloads)) |
| `iptv` | Phase 7 live TV: M3U playlists (iptv-org presets, provider URLs/uploads), XMLTV guide, per-profile favorites/order/numbers/hidden, channel health, logo proxy, admin ([IPTV](#iptv-phase-7)); the live stream proxy is `playback/live.go` |
| `audit` | `audit_events` writer |
| `sysmon` | Admin system monitor: `/proc` parsers, the host monitor served by `cmd/martytv-hostmon`, and the API client with container fallback |
| `metrics` | `GET /metrics` (Prometheus, `METRICS_TOKEN` bearer, 404 when unset): HTTP counters/latency by route template (middleware), Go/process/DB-pool collectors, and a snapshot refreshed every 20 s while scraped from sysmon, integrations, DB counts, TV health and AI usage ([Metrics](deployment.md#metrics--prometheus)) |
| `clientlog` | Client error logging: `POST /client-errors` (web/TV batches, scrubbed, rate limited, 202 even when dropped), the API's own 5xx (`app: api`, hooked around the httpx error handler), fingerprint groups with the last 20 samples, resolve/regression, admin Errors tab endpoints (filter by user: per-user counts/first/last seen in `client_error_affected`, a TV counts for its owner), `client_error.new` realtime; retention 30 d samples / 60 d groups via `RunCleanup` |
| `appsettings` | Server-wide admin switches (`app_settings`, migration 00019): the holiday-animations switch, `/admin/appearance`, `/status` `seasonal_effects` ([Holiday animations](#holiday-animations-праздничные-анимации)) |
| `server` | Wiring, health endpoints, MSX launch files |

Packages share no global state. The hub implements `auth.Disconnector` and
`devices.Presence`, so revoking a credential closes its live socket at once.

## Security model

- **Passwords:** Argon2id (m=64 MiB, t=2, p=2). At most 4 hashes run at once to
  bound memory. Unknown usernames are verified against a dummy hash, so timing
  and error messages match those for a wrong password.
- **Browser sessions:** a 256-bit random `mts_…` token in the `mt_session`
  cookie (HttpOnly, SameSite=Lax, Secure on HTTPS). Sessions slide on a 30-day
  idle expiry with a 90-day absolute cap.
- **CSRF:** every unsafe request needs an allowed `Origin`/`Referer`. Cookie
  sessions also need `X-CSRF-Token` to match the session's token.
- **Opaque credentials:** API tokens (`mtp_…`), device credentials (`mtd_…`) and
  sessions are stored only as HMAC-SHA256(`APP_SESSION_SECRET`, token). A
  database leak alone can't be replayed. API tokens carry scopes (`read`,
  `write`, `admin`, `device:register`) and optional expiry.
- **Brute force:** per-IP rate limits plus per-username exponential lockout
  (login), per-profile lockout (PIN), and limits on pairing create, lookup,
  poll and exchange.
- **Authorization:** handlers never trust IDs from the client. Every query is
  scoped by owner (`WHERE id = $1 AND user_id = $2`) or by explicit
  `device_permissions`. A TV credential isn't a user: it can't use account
  endpoints, only its own record and the profiles it may show.
- **Privilege escalation:** admin endpoints need role `admin` or
  `super_admin`, and API tokens also need the `admin` scope, which only admins
  can mint. See [Roles](#roles).
- **External services:** keys never leave the server. HTTP clients don't follow
  redirects (SSRF hardening), and errors strip URLs.
- **Logs:** never include passwords, tokens, cookies, query strings or request
  bodies.

### Demo TV (`/demo_tv`)

`/demo_tv` (Caddy and the PWA redirect it to `/tv/?demo=1`) opens the TV app
in a browser that is signed in to the PWA, without pairing: a desktop preview
of every design and screen, with playback in the browser player.

- **Credential:** the app (`apps/tv/src/demo.ts`) reads the CSRF token from
  `GET /auth/session` and calls `POST /devices/demo` (browser session only,
  cookie + CSRF + Origin; API tokens and TVs get 403). The server returns a
  normal `mtd_…` credential for the session's own demo device
  (`devices.demo`, `demo_session_id`; one per session, reused by every tab,
  created on first use). The TV app then runs unchanged with that Bearer
  credential (kept under `martytv.demo_credential`, apart from a paired TV's).
- **Lifetime:** demo credentials expire after 12 hours (at most 5 live per
  device) and work only while the session is valid
  (`ResolveDeviceCredential` checks it): signing out or a revoked/expired
  session ends the demo at once. A rejected credential is re-requested once;
  without a session the app shows «Войти» (→ `/login?next=/demo_tv`). The
  periodic auth cleanup unpairs demo devices whose session ended and deletes
  their spent credentials (the row stays for watch history).
- **Hidden:** demo devices are left out of `GET /devices` (and `scope=all`),
  device lookups by id (so no remote commands, sharing or renaming), the
  admin TV list and metrics. The realtime socket refuses them (no presence,
  pushes or remote control) and the app doesn't connect; health posts are
  dropped (204); the app runs no speed test.
- **Parity:** the demo device is owned by the signed-in user and never
  shared, so it sees only that user's profiles and can do only what a TV of
  theirs could — which is never more than the user's own session.

## Roles

`user` < `admin` < `super_admin` (`users.role`, CHECK widened in migration
00021). Helpers: Go `auth.IsAdminRole` / `Principal.IsAdmin()` (admin or
super_admin), `Principal.IsSuperAdmin()`, middleware `auth.RequireAdmin()` /
`auth.RequireSuperAdmin()`; TS `isAdminRole` / `isSuperAdminRole` from
`@martytv/contracts` (web nav, Admin guard, avatar menu, settings row,
downloads, the TV's `?season=` QA check).

- **Admin:** everything under `/admin` except the super_admin views; manages
  **regular users only** (create, rename, disable/enable, reset password).
  A plain admin can't grant admin: promoting anyone to admin/super_admin, and
  changing or resetting an admin/super_admin, is the super_admin's call
  (`users.CanManage`, `users.CanGrant`; 403 `super_admin_required`).
- **Super_admin:** everything an admin can, plus role changes and the Admin →
  «Устройства» tab: every household TV with its owner (`GET /admin/devices`;
  rename, revoke credential, delete) and pairing requests
  (`GET /admin/pairing`; reject/cancel, and «Принять и назначить…» =
  `POST /admin/pairing/{id}/approve` approving for a chosen user through the
  owner-approval path). Device metadata only — never credentials, tokens or
  poll secrets. Every action is audited (`admin.device_*`,
  `admin.pairing_rejected`, `pairing.admin_approved`, `admin.user_role_changed`).
  Live refresh: `admin.devices.updated` to super_admin sockets (hub
  `AdminDevicesChanged`, ≤ 1/s, trailing send; pairing expiries found by a 10 s
  watcher started from `RunCleanup`).
- **Lockout protection:** no self-demotion or self-disable (`self_lockout`);
  the last active administrator (`last_admin`) and the last active super_admin
  (`last_super_admin`) can't be demoted or disabled (`users.Store.GuardLockout`,
  shared by the API and the CLI).
- **CLI** (on the server): `martytv admin create --username NAME [--role
  admin|super_admin]` and `martytv admin set-role --username NAME --role
  user|admin|super_admin` (idempotent, lockout-guarded, audited with
  `via: cli`). Existing admins stay admins after the migration; promote the
  owner with `set-role … --role super_admin`.

## Realtime protocol (`/api/v1/ws`)

Envelope: `{id?, type, target_device_id?, device_id?, payload?}`.

- **Auth:** browsers use their cookie, with the Origin checked. TVs and CLI
  clients send `{"type":"auth","payload":{"token":"mtd_…"}}` as the first
  message (5 s deadline). `?auth=token` makes the server ignore any cookie, so a
  TV page in a signed-in browser still connects as the TV.
- **Server events:** `hello`, `device.presence {online}`, `device.state`,
  `device.changed`, `ack`, `error`, `pong`, `admin.devices.updated` (super_admins, see [Roles](#roles)),
  `settings.changed {profile_id?}` (to a TV: see [Device settings](#device-settings-per-class-and-per-tv)).
- **Commands** (controller → TV): `media.*`, `playback.*`, `device.show_message`
  and `device.request_state`. The server checks access (owner/use/control) and
  forwards the command to the TV, which must reply with `ack {ok, error?, result?}`.
  - If the TV is offline, the controller gets `device_offline` immediately.
  - With no ack within 10 s, the controller gets `timeout`.
  - Completed acks are cached for 5 minutes per (device, command id), so a
    retry gets the same result and the command doesn't run twice.
- **Typed payloads (Phase 3):** every command is validated server-side
  against its `*Payload` schema (`realtime/payloads.go`) and re-encoded
  without unknown fields before forwarding. A bad payload gets
  `ack bad_payload`, and `media.open`/`media.play` with an unknown media id get
  `not_found`; neither is ever sent to the TV. The server stamps
  `from {user_id, username, display_name}` on forwarded commands (clients
  can't set it), so the TV can show who opened something.
- **HTTP path:** `POST /devices/{id}/commands` runs the same dispatch for API
  tokens and clients without a socket, and waits for the ack. A payload that
  fails validation is a 422 there (the socket acks `bad_payload`).
- **Volume (`playback.set_volume {volume?, delta?, muted?}`):** the TV
  (`apps/tv/src/player/volume.ts`) probes Samsung's TV Audio Control API
  (`tizen.tvaudiocontrol.getVolume()` in try/catch) at startup and again in
  «Об этом телевизоре»: `ok` → the command changes the TV's **system** volume
  (`setVolume(round(v·100))`, `setMute`), the TV's own volume-change listener
  re-sends the state, and our media elements stay at 100 %; `absent` /
  `denied` (SecurityError: Cineko inside MSX's Tizen app may lack the
  `tv.audio` privilege) / `error:<name>` → Cineko's own volume: every
  player's `<video>` (films, live TV, «Видео») registers with `tvVolume.bind`,
  and the level + mute live in `localStorage["martytv.volume"]`, so a new
  film starts at the same level. A call that starts throwing later falls back
  to the app volume. Works on any screen (with nothing playing, the level is
  stored). The TV shows «🔊 60 %» / «Звук выключен» for ~2 s (transform /
  opacity only) and reports `volume`, `muted`, `volume_source`,
  `system_volume` in `DeviceState` right away. The phone (/remote, and «−» /
  «+» on the «Сейчас на ТВ» mini-bar) shows «Громкость ТВ» (system) or
  «Громкость в Cineko» (app): «Тише» / a 10 %-step bar / «Громче» / «Без
  звука»; optimistic while the command is in flight, then the TV's state.
- **Live TV** answers `media.pause` / `media.resume` (resume jumps back to the
  live edge after a long pause) and `media.stop`; `DeviceState.live.paused`
  drives the phone's play/pause.
  `GET /devices/{id}/state` returns the last reported `DeviceState`.
- **Interruptions:** the TV answers `busy_playing` when it's playing and the
  command lacks `force:true`. The phone asks the user, then resends with
  `force` and a new id, so playback is never stopped silently. A playback
  still on its loading screen (no picture yet) isn't asked about: another
  `media.play` replaces it, and the TV cancels the old source's loading
  (`DELETE /playback/sources/{id}`), like picking another release on the TV.
  The same holds for a film stuck rebuffering. «На ТВ» on a phone never
  searches releases or creates a source itself: `media.play` goes out at once
  (ids, the picked `release_id` if any) and the TV does the search, ranking
  and source creation on its own loading screen, reporting progress and torrent
  numbers in `PlaybackState.loading` and failures in `DeviceState.player_error`
  for the phone's toast.
- **Heartbeats:** protocol pings every 20 s with a 60 s read deadline, plus an
  app-level `ping`/`pong`. Credentials are re-checked every 5 minutes.
- **Reconnects:** a newer TV connection replaces the old one without an offline
  flash. The TV re-sends `device.state` on every `hello`, which keeps state in
  sync after a reconnect. **The TV is the authority on playback state**; the
  server only relays it.

## Media Station X

Based on the MSX wiki (Start Object, Actions, Interaction Plugin):

- `GET /msx/start.json` returns `{"name":"Cineko","version":"1.0.0","parameter":"menu:<base>/msx/menu.json"}`.
- `GET /msx/menu.json` is a one-item menu whose button runs `link:<base>/tv/`.
- On the TV, open MSX → Settings → Start Parameter → Setup and enter the server
  host.

**iPad.** `/tv/` on an iPad (UA `iPad`, or iPadOS's Mac UA with a touch
screen) replaces itself with the web app (`/?via=tv`, `apps/tv/src/tablet.ts`):
tap, the normal keyboard, password sign-in. The avatar menu then offers
«Версия для ТВ» (`/tv/?ui=tv`, kept for the session) and «Вернуться в Media
Station X» (steps history back past the hand-off).

**External players inside MSX.** The MSX WebView rejects `intent://` URLs
(«unsupported uri scheme»). MSX ≥ 0.1.136 on Android / Fire TV documents
`system:tvx:launch[:{package}]` with launch data `{id, uri, type, component,
extra}` and an `app:result` event (code -2 = couldn't launch, -3 = internal
error; [Android Player](https://msx.benzac.de/wiki/index.php?title=Android_Player),
[Plugin API](https://msx.benzac.de/wiki/index.php?title=Plugin_API_Reference),
[MSX's own android.js](https://msx.benzac.de/interaction/js/android.js) for
the VLC/MX extras). The bridge reads `info.platform` /
`info.application.version` (`requestData("info")`), publishes `launch: true`
in its heartbeat when supported, runs `{type: "launch", app, url, title,
position_seconds}` requests (VLC: VideoPlayerActivity, `position` long ms,
`from_start`; MX: `position` int ms, `return_result`; system: implicit
chooser) and relays `app:result` as `{type: "result", id, code}`. The TV
(`players/select.ts` `externalRoute`) offers external apps only via the
bridge inside MSX (bridge alive + launch), via `intent://` only in a real
Android browser (no `; wv)` WebView marker), never elsewhere; inside MSX
without launch support the chooser hides them, recommends MSX's player and
says «Внешние плееры недоступны внутри Media Station X…». A failed launch
(no ack, or result ≤ -2) shows «Не удалось открыть внешний плеер…».

Interaction plugins run hidden and receive no key input, so the TV UI is a
normal page opened with `link:`. **This hasn't been verified on a real TV yet.**
Check that `link:` opens full screen with remote keys working, that Back returns
to MSX, and that localStorage persists across launches. If `link:` opens an
external browser on your TV, the fallback is to open `/tv/` directly in the TV's
browser.

## Catalog (Phase 2)

**TMDB client** (`integrations/tmdb`): v4 bearer token (or v3 `api_key`),
8 s timeout, no redirects, 25 req/s token bucket, singleflight for identical
concurrent requests, one retry on 429 honoring `Retry-After`. Errors never
contain URLs. `TMDB_PROXY_URL` (http/https/socks5/socks5h) routes the API
client, the image proxy and the health probe through a proxy where TMDB is
blocked. `lang` `en`/`ru` maps to `en-US`/`ru-RU`; kind `series` is TMDB `tv`.
Series details use `aggregate_credits` (cast across all seasons; plain
`credits` only covers the latest season).

**Data model** (`00002_catalog.sql`):

| Table | Purpose |
|---|---|
| `media` | One row per title, unique on `(kind, tmdb_id)`. Language-agnostic facts in columns; `translations` jsonb keyed by language (`title`, `overview`, `tagline`, localized posters, `trailer`); `details_fetched_at` per language |
| `media_external_ids` | `tmdb_movie`/`tmdb_tv`/`imdb`/`tvdb`/`kinopoisk` → media, PK `(provider, external_id)` |
| `genres`, `media_genres` | Genre names per language; a title's ordered genre ids |
| `media_people`, `media_cast` | People by TMDB id (localized names); cast + key crew per title |
| `seasons`, `episodes` | Stable UUIDs per (media, season) and (media, season, episode) for watch history |
| `tmdb_cache` | Raw TMDB list/search/genre/provider responses with expiry |

Every list, search, discover, similar and recommendation result is
**materialized** (batch upsert) before it is returned, so each item has a
stable internal UUID regardless of language, endpoint or device. Fresh TMDB
data updates the stored facts; cached pages only insert missing rows.

**Freshness:** details and seasons load from TMDB on first request per
language, then come from the database. After 7 days they are served
immediately and refreshed in the background. A goroutine started from
`main` warms the home rows for `en` and `ru` every 3 h (first run 30 s after
start; skipped when TMDB isn't configured) and prunes old cache rows.

**TMDB terms:** `/catalog/config` carries the attribution text ("This product
uses the TMDB API but is not endorsed or certified by TMDB."), which clients
show, plus JustWatch attribution wherever providers are shown. The server only
requests what users browse plus 14 warm-up requests every 3 h: no bulk
scraping.

**People pages** (`catalog/person.go`, `GET /people/{tmdb_id}`): TMDB
`/person/{id}` with `combined_credits` in the requested language (an empty
Russian biography falls back to English). Credits are films and series
together, most popular first, max 150; talk shows, news and reality
(genres 10763/10764/10767), playing oneself («Self», «Himself», «сам»…) and
obscure stubs (no poster, no votes) are dropped. Each credit is materialized
like any list item and carries `role` (characters, or jobs such as
«Director») and `crew`; with `profile_id` it gets `me`. Web: cast and
director names on a title link to `/person/:id` (photo, dates, bio,
Все / Фильмы / Сериалы, Популярные / Сначала новые, «Ещё»). TV: OK on a cast
card in Details opens `PersonScreen` (header + the title grid); Back returns
to the title with focus restored. E2E: `person.spec.ts`.

**Image proxy:** optional (`IMAGE_PROXY=true`), for TVs without internet
access or networks where `image.tmdb.org` is blocked. It is public because
`<img>` tags can't send bearer tokens; a strict size/file-name allow-list
keeps it from fetching anything but TMDB images.

## Releases (Phase 4)

Code: `internal/releases` (query, parse, match, rank, cache, `Resolve`) and
`internal/integrations/prowlarr` (client). Endpoint:
`GET /media/{id}/releases` ([api.md](api.md#releases-phase-4)).

**Prowlarr facts this relies on** (Prowlarr 2.4, five RU trackers): only
free-text search works (`q`; RuTor also takes `imdbId`), so text queries are
the backbone. `GET /api/v1/search?query=&type=search&limit=` returns a flat
array (no per-indexer errors). The `categories` filter is never sent: RuTor
tags everything 8000 "Other", so `categories=2000` silently drops it. Only
RuTor returns `infoHash`; `downloadUrl`/`magnetUrl` are Prowlarr proxy links
with `apikey` in the query. Per-indexer failures are read afterwards from
`GET /api/v1/indexerstatus` (`mostRecentFailure` since the search started, or
`disabledTill` in the future).

**Client:** `X-Api-Key` header, 25 s timeout per request, no redirects,
token bucket (4 req/s, burst 6), singleflight, errors without URLs.

**Queries** (≤ 5, run in parallel, deduped by info hash else indexer+guid):
movies: `"<original> <year>"`, `"<ru> <year>"`, `"<ru>"` (ExKinoRay doesn't
match "title year"), `"<en> <year>"` when the original isn't English;
series: `"<ru>"`, `"<original>"`, and with a season `"<ru> N сезон"` and
`"<original> S0N"`. Titles come from the catalog in `ru` and `en`; a non-Latin/
Cyrillic original (Korean/Japanese/Chinese) is replaced by the English title,
and then (cap raised to 6) up to two romanized TMDB alternative titles are
searched after the usual queries — type "Romanization"/"romaji"/… first, then
Latin titles from KR/JP/CN/TW/HK/TH, minus those equal to ru/en: movies
`"<name> <year>"`, series `"<name>"` then `"<name> S0N"` — and, for
ko/ja/zh/th originals, the native title last ("Dokkaebi" for 도깨비).

**Parser** (`Parse`, pure): splits RuTracker (`Ru / En / S8E1-6 of 6 [2019,
США, …, BDRemux 1080p] Dub`), RuTor (`Ru / En [S01-08] (2011-2019) BDRip
1080p | D, P`), NNM (`[H.265/2160p] [4K, HDR10, DV 8.1, 10-bit]`),
BigFANGroup (`En, S1E1-6 of 6 (2005)`), ExKinoRay (`Ru (S8E1-6 of 6) | En |
2019 | …`) and scene names. Extracts title candidates (split on `/`, pipe
segments, parenthesized alternatives), years/ranges, resolution, codec, HDR
(HDR10/HDR10+/Dolby Vision/HLG), 10-bit, audio codecs, languages (Dub/MVO/
AVO/RuTor codes/studio names → `ru`; `Eng`, `Ukr`; `Original` → the title's
original language; Cyrillic-titled tracker releases imply `ru` unless "без
перевода"), group (`от X`, scene `-GRP`, ExKinoRay `- X`), source (remux,
bdrip, web-dl, webrip, hdtv, dvd, disc images, cam/ts/screener), seasons and
episodes (`S01E01-08`, `S1-8E1-73 of 73`, `[S01-08]`, `1x05`, `08х01-18`,
`Сезон 1-3, серии 1-34 из 34`, `TV-1`, `25 эп.`, `[1-10]`, OVA → season 0),
collections (трилогия, дилогия, коллекция…), extras, and non-video (OST,
books, games, separate audio tracks). The parser never decides; it only
feeds the matcher.

**Confidence** (`Target.Match`, 0..1 with reasons). Hard rejects: `not_video`,
`imdb_mismatch` (when Prowlarr has an IMDb id), `sequel_mismatch` (extra or
missing number: "Матрица 4", "Брат 2", "Часть вторая"), `title_mismatch`
(best title similarity < 0.75: "The Matrix Reloaded", "Аватар: Путь воды",
"Game of Thrones: The Last Watch"), `other_title_mismatch` (the Latin
candidate contradicts a foreign original title), `version_mismatch` ("(UK)"
vs a US show), `year_mismatch` (movies: ±1; collections must span the year;
series: outside first–last air year ±1, which separates The Office US
2005–2013 from UK 2001–2003), `kind_mismatch` (season markers on a movie; a
"Фильм первый" for a series), `season_mismatch`, `episode_mismatch`
(`S01E01-08` when E9 is requested), `season_unknown` (no season info when a
season is requested). Title similarity is computed against original, ru, en
and TMDB alternative titles (Latin/Cyrillic only) after normalization (case,
ё→е, punctuation, "the", Roman numerals, edition words); exact 1.0,
alternative title 0.95, fuzzy (Levenshtein ≥ 0.88) ×0.95, "main part" 0.85.
Score: 0.6×title + year (match 0.3, ±1 0.2, range/series 0.3, missing 0.1)
+ 0.05 when both scripts agree + 0.05 for parsed quality + season/episode
fit, ×0.75 for collections, ×0.3 for extras, +0.3 for an IMDb match, capped
at 1. **Threshold: `MinConfidence = 0.5`**; below it the result is dropped
(`low_confidence`). Typical: exact title + year 0.95–1.0; no year 0.8;
trilogy that includes the title 0.6–0.7. Packs that contain the requested
episode are accepted with `is_season_pack: true`.

Fixture corpus: `internal/releases/testdata/` holds 1,554 sanitized titles
from real searches (The Matrix and sequels, Avatar 1/2, Брат 1/2, Game of
Thrones, The Office US/UK, Слово пацана, Attack on Titan, Dune 1984/2021,
Ted Lasso, Spirited Away) and 17 scenarios with reviewed decisions
(2,901 decisions, 775 accepts); `TestCorpusDecisions` asserts every one.

**Ranking** (`Rank`): `score = confidence × quality × availability ×
preference`. Quality: resolution vs the profile's preference (default 1080p;
each step below −20 %, above −8 %), source (remux 1, bdrip/web-dl 0.95,
webrip 0.85, hdtv 0.75, dvd 0.6, disc image 0.35, screener 0.4, ts 0.15,
cam 0.1), 3D ×0.5, AI upscale ×0.9, "звук с TS" ×0.4. Availability:
`0.4 + 0.6·min(1, ln(1+seeders)/ln 51)`; 0 seeders ⇒ 0.02 (bottom).
Dead torrents: when a torrent gave this server nothing (no metadata, or a
viewer pressed Play and waited ≥ 25 s with no connected peer and no byte),
playback records its hash in `release_health`; for 12 h availability is
×0.2 (×0.08 after two or more such failures) with warning `no_peers_recently`,
cached lists included. Any later peer or byte clears the record. The TV app
also remembers such releases in memory (`deadReleases.ts`, ×0.1), because a
list it fetched before the failure would otherwise pick the same copy again.
Preference: audio language (profile `preferred_audio_languages`, else
`ui_language` + en; without a profile `lang` + en): first choice 1, each
later −10 %, none 0.5, unknown 0.85; `max_size_gb` (per episode for packs)
×0.3; preferred codecs (video or audio) 1 / other known 0.85; codecs TV
browsers often can't play (HEVC 10-bit, AV1, Dolby Vision without HDR10,
DTS/TrueHD-only audio) ×0.75 unless the profile prefers them. Warnings:
`low_seeders` (< 3), `cam_quality`, `over_size_limit`,
`no_preferred_language`, `likely_unplayable_codec`, `disc_image`, `3d`, `no_peers_recently`.
Ties: confidence, seeders, size, id.

**Caching:** `release_search_cache` (key = media + season + episode) stores
the matched candidates (before preference ranking) for 30 min; each request
ranks them for its profile. `refresh=true` searches again (6 per 10 min per
user/device). If every query fails, an expired entry (≤ 24 h) is served with
`cached: true` and a `Prowlarr` indexer error. `release_sources` keeps
retrieval data for every shown release for 24 h, so `Resolve(media,
release)` works after the list expired. Download links are stored **without**
`apikey` and get the current key back in `Resolve`; when only an info hash is
known a bare magnet is built. Expired rows are deleted after each live search.
At most 3 live searches run at once; identical ones share one request.

### Device playback profiles

What a TV, phone or laptop browser can actually play re-ranks releases for
it. Nothing is device-specific: every client reports the same shape and
presets are just bundles of manual values (`PRESETS` in
`packages/media-types/src/playbackPrefs.ts`).

**Data** (migration 00022): `devices.playback_auto` / `playback_manual`
(jsonb) + `playback_updated_at` for paired TVs; `client_playback_prefs`
(user_id, client_id = the browser's stable `localStorage`
`martytv.client_id`, name, platform, auto, manual) for browsers, at most 20
per user (an upsert drops the oldest). `auto` is what the client detected
(physical screen px, decodable video `h264 hevc vp9 av1 hdr10 dv`, audio
`aac ac3 eac3 dts truehd mp3 opus flac`, containers, `compat`, rolling median
`throughput_bps`, model/platform); `manual` holds the user's overrides
(`max_resolution`, `max_bitrate_mbps` — null = auto from throughput, 0 =
unlimited —, `max_size_gb`, `video_codec`, `hdr` allow/avoid, `audio`
prefer_aac_ac3/avoid_dts_truehd/always_compat, `default_player`,
`prefer_smaller`, informational `preset`). **Effective** = manual wins over
auto (`devices.Effective`, identical to `effectivePrefs()` in TS): max
resolution from the screen, bitrate cap = throughput × 0.9, HDR avoided when
the detected video list has neither hdr10 nor dv. `constraints` summarize it
as chips (`max_resolution`, `max_bitrate`, `max_size`, `codec`, `no_hdr`,
`no_audio`, `compat_audio`, `smaller`).

**API** (`internal/devices/playback.go`): `GET|PATCH
/devices/{id}/playback-prefs` — owner, a `use` share or any super_admin;
`control`-only and strangers 404; a TV credential only its own id or `me`
(it PATCHes `auto` on start/after playback and may edit `manual`). `GET
/me/playback-clients`, `GET|PATCH|DELETE /me/playback-clients/{client_id}`
for browser sessions/tokens (TVs 403). A PATCH replaces each given part
(`auto`, `manual`) wholesale; unknown fields are dropped, bad values 422
`validation_failed` (fields `auto.video`, `manual.hdr`…), bodies > 8 KB 413.

**Ranking** (`internal/releases/devicefit.go`): `GET /media/{id}/releases`
applies `device_id` (same access as above, else 404), else the caller's
`client_id` record (unknown → none), else a calling TV's own profile;
`device_prefs=off` ignores them («Показать все»). A profile with nothing to
judge is ignored. It only re-ranks the cached candidates per request (cache
keys unchanged) and reports `ReleaseList.device {kind, id, name,
constraints}`. Every release gets `est_bitrate_bps` = size × 8 / TMDB
runtime (per episode for packs; null when unknown). A playback source
whose length ffprobe hasn't reported yet fills a missing one from the
playing file's size, so the slow-torrent hint works from the first second.
Factors (multiplied into
preference; nothing is hidden):

| Check | Factor | Warning |
|---|---|---|
| profile resolution preference | clipped to the device max | |
| resolution above device max | ×0.4 per step | `over_device_resolution` |
| bitrate ratio r = est / cap | 1 < r ≤ 1.3 ×0.75; r > 1.3 ×max(0.08, 0.5/r) | `too_heavy_for_device` |
| size per item | stricter of profile/device limit, ×0.3 | `over_size_limit` |
| video not in the decodable list (h264/hevc/av1; DV without HDR10 needs dv) | ×0.3 | `codec_unsupported` |
| HDR/DV while HDR is avoided | ×0.6 | `hdr_avoided` |
| variant in `auto.rough` (codec × 10-bit × 1080p/2160p decoded but not smoothly, see «Плавность») | ×0.6 | `may_stutter` |
| preferred `video_codec` | ×1.1 | |
| no decodable audio track (detected list; avoid_dts_truehd marks DTS/TrueHD) | compat ×0.85 / none ×0.4; always_compat + compat: none | `audio_needs_conversion` / `audio_unsupported` |
| a decodable audio track | ×1.05 (prefer_aac_ac3 with AAC/AC3: another ×1.05) | |
| prefer_smaller | ×√(1/(1 + Mbit/s / 25)) (no runtime: GB / 10) | |

With decodable lists known, they replace the generic «likely unplayable»
heuristic. A release that misses nothing gets reason `device_fit`. Example
(a test): a 1080p H.264 box with AAC/MP3, compat and ~15 Mbit/s ranks a
12 GB WEB-DL above a 42 GB remux (≈ 42 Mbit/s, ×0.17) with 200 seeders.

**Phones.** A browser profile on iOS / Android with a tall screen (long side
≥ 1.7 × short: phones, not tablets or TV boxes; `IsPhone` / `isPhone`) gets
two automatic defaults when no manual value is set: an 8 GB size limit
(`PhoneMaxSizeGB`) and prefer_smaller. On a phone a 1080p remux fit the screen
and a Wi‑Fi throughput sample, so «another release» once offered a 35 GB
BDRemux after a 4 GB BDRip. A manual 0 GB means unlimited, and switching
«Предпочитать файлы меньше» off is stored as an explicit `false`.

**Clients.** The TV (`apps/tv/src/settings/devicePrefs.ts`) probes its
engine (canPlayType / MediaSource, like «Об этом телевизоре»), the screen ×
DPR (always reported landscape — long × short, `landscapeSize` in
`@martytv/media-types`: an iPad opened upright used to report 1640×2360 and
looked like a 4K-tall screen; browsers do the same), compat availability, the model (UA: «TX3 · Android 11 · MSX») and the
median of its last 7 per-session download-rate samples, and PATCHes `auto`
3 s after start when it changed (or every 12 h) and after playback. A
`default_player` set from the phone becomes the TV's default. TV Settings →
«Это устройство» shows the detected summary, the manual rows, the presets,
«Сбросить на авто» and, for a weak-looking device without overrides, the
suggestion to apply «Слабый ТВ / медленный интернет». The TV picker shows
«Подобрано для этого устройства: …» with «Показать все» (`device_prefs=off`).
Browsers (`apps/web/src/devprefs/`) keep a stable `martytv.client_id`,
upsert `/me/playback-clients/{id}` with their probe and the web player's
throughput samples, edit it in Settings → «Это устройство» (the preset
suggestion is shown inline there), and edit TVs from Devices (owner/`use`)
or Admin → Устройства («Настройки воспроизведения»).

**Background speed test.** Both apps time the device → server link
(`GET /speedtest?bytes=N`: N ≤ 25 MB of incompressible random bytes, any
signed-in reader incl. TVs, `no-store`, 30 per 10 min per user/TV, ≤ 4 at
once; Caddy neither compresses nor buffers it). Shared logic:
`packages/media-types/src/speedtest.ts` (+ `speedtestAgent.ts` for the DOM
wiring). A test is a 1 MB probe, then a sample sized for ~4 s (2…25 MB),
timed from the first byte, 15 s cap (a partial sample counts). The
scheduler runs one ~25 s after start (skipped when one ran < 30 min ago),
then at most every 6 h, on network changes (`navigator.connection`
`change` with a new type/effectiveType/downlink bucket, `online`; debounced,
≥ 2 min apart, ≥ 10 min without a signature) and when the page comes back
after ≥ 30 min hidden. Never while the player / watch page / a release list
is open (a running test is aborted at once and retried a minute after
playback), while hidden, offline, with Save-Data or on `cellular`. Results
are stored with the playback samples (`{bps, at, src: speedtest|playback}`;
TV `martytv.tv_rate2`, web `martytv.throughput`); the estimate is anchored
on the newest speed test (later samples count, older ones only within ×2,
an older test outside ×2 is a network boundary), so one test on another
Wi-Fi changes `throughput_bps` → the bitrate cap → the ranking. The new
estimate is re-reported at once and cached release lists are invalidated.
Setting «Измерять скорость интернета в фоне» (per device, localStorage
`martytv.speedtest_bg`, on by default) with the last result («42 Мбит/с ·
5 мин назад») and «Проверить сейчас» (works with the switch off, not during
playback) in TV Settings and web Settings → «Это устройство». Release lists
for this device show «Сеть сейчас ~8 Мбит/с — без рывков пойдут 1080p до ~4
ГБ» when a measurement ≤ 24 h old is too slow for some releases.

## Sources

One registry (`internal/sources`) for everything that can supply a title,
so the owner can add sources and every profile can choose which to use
(default: all). Research and the original plan:
[research/online-sources.md](research/online-sources.md).

```
server.New ── srcReg.Register(prowlarr | jacred | anilibria …)
                 │
  releases ──────┤ TorrentProviders(profile selection) → []sources.Torrent
  (parse/match/  │   → merged, dedup by info hash → ranked ReleaseList
   rank)         │
  sourcesapi ────┤ OnlineProviders(profile selection) → []sources.Variant
  /media/:id/online   (parallel, 15 s each, cached per source)
                 │
  playback ──────┘ Online(id).Resolve(variant) → upstream stream (proxied)
```

- **Torrent search backend** (`INDEXER`, install option): `prowlarr`
  (default), `jackett` or `none`. Only the chosen one is configured,
  health-checked (`/admin/integrations`, alerts) and reported as `/status`
  `prowlarr.ok`; Prowlarr stays registered (unconfigured) so saved source
  selections keep working, Jackett is registered only with
  `INDEXER=jackett`. **Jackett** (`integrations/jackett`,
  `releases/jackett.go`, `JACKETT_URL` + `JACKETT_API_KEY`): its "all
  indexers" search waits for the slowest tracker (over a minute with a
  blocked one), so the provider lists the configured indexers (torznab
  `t=indexers&configured=true`, cached 10 min) and searches each one per
  query in parallel (`/api/v2.0/indexers/{id}/results`, 20 s each, below the
  25 s search deadline); a slow or failing indexer becomes a warning (generic
  text: Jackett's errors quote tracker URLs). Without the list it falls
  back to the "all" search. Download links carry `jackett_apikey`: stored
  without it and re-added at resolve (any provider with `WithKey`).
  Cineko Music searches torrents through Prowlarr only.
- **Contract** (`sources/types.go`): `Provider{Info, Probe}`;
  `TorrentProvider.SearchTorrents(ctx, Title) (*TorrentResult, error)`
  returns raw `Torrent`s (title, size, seeders, info hash, magnet or a
  secret-free download link, provider-parsed `Voices`) that go through the
  existing parse/match/rank pipeline; `OnlineProvider.Variants(ctx, Title)`
  returns `Variant`s (voice, qualities, format, season/episode(s), private
  `Ref`) and `Resolve(ctx, Variant, quality)` a `Stream` (URL, headers,
  expiry). `Title` carries TMDB/IMDb/Kinopoisk ids, ru/en/original titles,
  year, genres, season/episode and the release search queries. Optional
  `Configurable.Configure(Config)` receives the admin base URL and decrypted
  credentials.
- **Kinds:** `torrent` (Prowlarr, Jacred), `anime` (AniLiberty; UI group
  «Аниме»), `online` (reserved for non-anime streaming sources; none yet).
- **Registration:** one line per provider in `server.New` (block "sources:
  register providers"); constructors return nil to skip (Jacred with
  `JACRED_URL=off`). Registration order is the display order and the
  dedupe priority (Prowlarr before Jacred).
- **Selection:** `ProfileSettings.sources = {enabled: "all" | ids}`
  (`profile_settings` JSON). A source is used when the profile selects it,
  the admin hasn't disabled it (`source_config.enabled`, default on) and it
  is configured. Unknown ids are rejected on save (422).
- **Admin config:** table `source_config(id, enabled, settings{base_url},
  secret, updated_at, updated_by)`. Credentials are AES-256-GCM encrypted
  with a key derived from `APP_SESSION_SECRET` (rotating the secret makes
  them unreadable: re-enter them), never returned or logged; changes are
  audited as `sources.updated`. Replicas re-read the table every minute.
- **Health:** `Probe` every 30 min (`Sources.Run`) and on demand
  (`POST /admin/sources/{id}/probe`); live calls also count — 5 consecutive
  failures mark a source unhealthy, one success heals it. Health is shown,
  not used to skip a source (timeouts bound the cost).
- **Jacred** (`integrations/jacred`, `JACRED_URL`, default the public
  `https://jr.maxvol.pro`; optional `JACRED_API_KEY`): one
  `GET /api/v1.0/torrents?search=<ru title>&altname=<original>&exact=true`
  per search (the user's «Уточнить» text: `search=<text>` without exact).
  Items give magnets (info hash taken from the magnet), seeders, size,
  tracker name (mapped to Prowlarr-style names) and parsed `voices[]`. Its
  results join Prowlarr's in the same ranking; on equal info hash the
  Prowlarr copy is kept (its .torrent link has the full tracker list) and
  Jacred's voices are merged. Stored releases remember their provider
  (`release_sources.provider`); only Prowlarr links get the API key re-added
  at resolve time.
- **Online search** (`sources/sourcesapi`): providers run concurrently with
  a 15 s timeout each on a context detached from the request; a failure or
  timeout becomes that provider's `status` in the response. Per provider and
  title/season/episode the result is cached in `online_search_cache` (ok
  6 h, empty 1 h, error 10 min). Every shown variant gets a stable id
  (`o` + hash of provider, ref, voice, season, episode, format) and is kept
  with its `Ref` in `online_variants` for 24 h; playback finds it through
  `Server.Online.LookupVariant` (`sources.VariantLookup`) and resolves it
  with `Sources.Online(provider).Resolve`. Ranking: preferred voice-over
  studio, audio language, resolution vs the profile's, mp4 over hls; the top
  item is `preferred`.
- **Playback:** `playback_sources.kind` (`torrent`|`online`), `provider`,
  `online_ref`; `info_hash` is required only for torrents and the reuse
  index is split per kind (torrent: user+hash+episode; online:
  user+variant+episode).

### Online playback (HLS proxy)

Code: `internal/playback/online.go`, `hls.go`. `POST /playback/sources` with
an `o…` variant id looks the variant up (`sources.VariantLookup`, kept 24 h by
`/media/{id}/online`), asks its provider (`Registry.Online`) to `Resolve` it
once to validate, and upserts a `playback_sources` row with `kind='online'`,
`provider` and `online_ref` (variant + provider ref + chosen quality;
server-only), `ready` immediately (unique per user, variant, episode). A
season-level variant is narrowed to the requested episode. The stream URL is
the usual signed token (`0x01` token; the row's `kind` decides the path) plus
`/index.m3u8`.

The proxy fetches the resolved upstream playlist (≤ 2 MB, 15 s) and rewrites
every URI — segments, `EXT-X-KEY`/`EXT-X-MAP`/`EXT-X-MEDIA`/I-frame URIs,
variant playlists, relative or absolute — to
`/api/v1/stream/<token>/<b64url(url)>.<b64url(mac)>.<ext>`, where mac =
HMAC(key derived from `APP_SESSION_SECRET`, source id ‖ url)[:16]. Only refs
with a valid mac for the token's source are fetched (403
`invalid_stream_url` otherwise), so the proxy only ever requests URLs that the
provider returned or that appeared in a playlist fetched for that source — no
open proxy. Non-http(s) URIs are dropped from playlists; the upstream client
dials only public IPs (checked at connect time, also after ≤ 3 redirects) and
replays only Referer/Origin/User-Agent/Cookie/Authorization from the
provider. Nested playlists are rewritten the same way; segments and keys are
streamed with Range pass-through and the 2 min idle cancel (counted in
`active_streams`). The resolved stream is cached in memory until its
`Expires − 10 min` (30 min when unknown); a playlist 403/404/410 or fetch
error triggers one re-resolve (the provider's optional `Refresh` drops its own
cache first), and a segment 403/410 drops the cache so the player's next
playlist reload re-resolves. External subtitles from `Stream.Subtitles` are
exposed as signed proxy URLs. The optional provider method `SkipMarkers`
feeds `markers` (opening/ending; see «Заставки и титры» below). Without an
explicit `quality`, the profile's preferred resolution caps the pick.
Same-origin HLS also sidesteps CDN CORS and old TV engines' cross-origin
limits.

### «Плавность» (decodes ≠ plays smoothly)

canPlayType only says a TV *can* decode a file. `apps/tv/src/player/smooth.ts`
adds two per-device signals, both feature-detected (old engines lack them and
behave exactly as before):

- `navigator.mediaCapabilities.decodingInfo` for H.264 / HEVC / AV1 ×
  1080p / 2160p × 8 / 10-bit (30 fps, typical bitrates), asked once per
  engine (UA) and cached 30 days in `martytv.smooth_probe`;
- dropped frames while playing: `getVideoPlaybackQuality()` (else WebKit's
  `webkitDroppedFrameCount` / `webkitDecodedFrameCount`) sampled every 2 s
  by the controller. `stutterStep` (pure) only counts steady playback (not
  paused / seeking / buffering / hidden, 10 s grace after a start or seek, no
  re-encoded compat video, torrent sources only) and fires when ≥ 15 % of the
  frames dropped over 30 s with ≥ 8 % in ¾ of the 2 s slices. Then the variant
  is noted in `martytv.stutter` (90 days; a later ≥ 10 min session under 2 %
  clears it) and the player offers «Картинка подтормаживает — включить более
  лёгкую раздачу?» once per source (Left/Right/OK like the slow-link hint,
  «Не сейчас» focused). «Включить полегче» starts the best-ranked untried
  release that is cheaper to decode (`smootherInstead`: lower resolution, then
  H.264 < HEVC < AV1, SDR < 10-bit/HDR) and not rough, at the same position;
  none → the picker.

Tokens `<codec>[_10bit]_<1080p|2160p>` (`SMOOTH_TOKENS`,
`@martytv/media-types` smooth.ts ≡ `smoothToken` in devicefit.go) that are
supported-but-not-smooth or stuttered go to the server as `auto.rough`
(server ranking ×0.6, `may_stutter`); the TV's own ranking (`rankForTv`, used
for automatic picks and when the server had no profile) applies the same
×0.6, and ×0.95 for smooth-but-not-power-efficient variants. Dropped frames
show in the Up stats panel once ≥ 0.5 %; device health already reports the
session's dropped/total frames.

### Chapters on the seek bar

`media_info.chapters` (titled chapters from ffprobe, ≤ 64) also reach the
players: `fileChapters` (`@martytv/media-types` chapters.ts) sorts them and
drops generic titles («Chapter 01», «00:05:00.000» → «Глава N»). The TV draws
ticks on the seek bar and the current chapter next to the time; ◀▶ keep their
steps and acceleration, but a step that passes a chapter start stops there
(`snapToChapter`; never further than the plain step, not for starts < 5 s
away), so tapping or holding walks chapter by chapter where chapters are close
and seeks as usual inside long ones. In films ⏮ / ⏭ jump to the previous /
next chapter (series keep episodes). The web seek bar shows ticks and the
chapter name in the hover / drag bubble.

### «Заставки и титры» (skip markers)

`PlaybackSource.markers` lists the intro (`opening`), the «Ранее в сериале»
recap (`recap`) and the end credits (`ending`) of a ready source, torrent or
online (live GET only). `internal/segments` merges, per kind, the first that
knows it:

1. the file's titled chapters (TorrServer's ffprobe runs `-show_chapters`;
   `media_info.chapters`, probe version 3): "Opening" / "OP" / «Заставка»,
   "Recap" / «Ранее», "Credits" / "Ending" / «Титры» (+ "Preview") —
   exact for that file;
2. the online provider's `SkipMarkers` (AniLiberty);
3. [TheIntroDB](https://theintrodb.org) — `GET /v2/media?tmdb_id=&season=&episode=`
   (films without season/episode), intro / recap / credits / preview in ms,
   null start = 0, null end = the file's end, 404 = unknown;
4. [IntroDB](https://introdb.app) — `GET /segments?imdb_id=&season=&episode=`
   (series only), intro / recap / outro.

Both databases are asked at once (6 s timeout, the TMDB proxy if set), cached
in memory (found 24 h, unknown 12 h, failure 10 min) and prefetched when the
source is created, so the player's GET usually hits the cache (it waits at
most 1.5 s). Ranges are clamped to the media's duration; one that starts past
the end (another cut) is dropped; an ending of unknown length runs 15 min
past its start and players clamp it. `THEINTRODB_URL` / `INTRODB_URL` change
the bases, `off` disables one.

The databases time the original release: a dub studio's logo in front can
shift a rip by a few seconds. The profile setting `skip_segments` decides:
`button` (default) shows «Пропустить заставку / пересказ» and, at a series'
credits when a next episode exists, «Следующая серия»; `auto` skips intros
and recaps by itself only when playback has just entered them (not after a
seek or resume into the middle), then shows «… пропущена · Вернуть» for 6 s,
and at the credits starts the next-episode countdown (with autoplay on);
`off` shows nothing. On the TV, OK acts on the pill. Shared logic:
`skipTarget` / `autoSkipDue` in `@martytv/media-types`; TV `player/skip.ts`,
web `player/Player.tsx`.

### AniLiberty (anime provider)

Code: `internal/sources/anilibria` (id `anilibria`, kind `anime`, no
credentials; admin may override the base URL). API
`https://api.anilibria.app/api/v1`: `GET /app/search/releases?query=` and
`GET /anime/releases/{id}` (episodes with `ordinal`, `name`, `duration`,
`opening`/`ending`, `hls_480/720/1080`).

- **Gate:** only titles with TMDB genre Animation (16) and original language
  ja/zh/ko (or unknown) are looked up, so other titles cost no API calls.
- **Matching:** search by the Russian, then English (then Latin original)
  title; names (ru main, english, alternative unless it is a keyword list) are
  normalized (case, ё→е, punctuation, trailing «фильм/movie/TV»). AniLiberty
  publishes each season as its own release («Title 2», «… 2nd Season»,
  «[ТВ-2]», «Season 2», roman numerals): the season is parsed off the Russian
  name (English as fallback). A candidate must have the same name (or the
  same words in another order, or Levenshtein ≥ 0.88 with identical numbers),
  a fitting type (movie ↔ MOVIE, series ↔ TV/ONA/WEB, OVA/SPECIAL with a
  penalty), year ±1 for movies/season 1 (later seasons: not before the show's
  first year) and the requested season. If two different releases score
  within 0.05, nothing is returned. TMDB episode numbers beyond the matched
  release continue into the following seasons' releases (absolute numbering,
  only when the episode list has no gaps, ≤ 4 releases).
- **Variants:** one per movie/episode (or per season with `episodes`), voice
  `AniLibria` (`mvo`, ru; the studio name the releases voiceover parser knows),
  `format: hls`, qualities from the non-empty `hls_*`. Resolve picks the
  requested quality, else the best below, else the lowest.
- **Limits/caching:** GETs only, ≥ 250 ms apart, 10 s timeout, 8 MB cap, no
  redirects; a 429 blocks calls until `Retry-After` (≤ 30 s). Searches cached
  6 h, releases 20 min, title→release mapping 24 h (misses 1 h; errors are not
  cached), all in memory and bounded.

### Online sources (CDNVideoHub, Collaps)

Code: `internal/sources/cdnvideohub`, `internal/sources/collaps` (kind
`online`, no credentials, registered in `server.New` after AniLiberty), with a
shared client in `internal/sources/internal/webfetch`. They are the two
token-free balancers of the Lampa plugin online_mod that answer from the
production server (checked 2026-10-29; see `docs/research/online-sources.md`).
The plugin itself is only a map: nothing is ported or evaluated from it.

- **CDNVideoHub** (`https://plapi.cdnvideohub.com/api/v1/player/sv`, admin
  `base_url` overrides it). Lookup by Kinopoisk id only (`media.kp_id`, else
  nothing): `GET /playlist?pub=12&aggr=kp&id=<kp>` lists VK Video uploads
  (`vkId`, `voiceStudio`, `voiceType`, `season`, `episode`); `ads`/`vast` are
  ignored. Variants: movie → one per upload; series → one per voice for the
  season with `episodes` (or one per voice for an episode). Voice = studio,
  else the type mapped to «Дубляж»/«Многоголосый»/…; `voice_kind` from the
  type. `GET /video/<vkId>` gives `duration` and the MP4 ladder (`mpeg2kUrl` is
  the 2160p one, `mpeg4kUrl` 1440p — the API swaps the names; 1080…144) plus
  `hlsUrl`; the lookup fetches one video per voice (≤ 6) to learn the real
  qualities (fallback 1080/720/480/360). `format: mp4`; Resolve picks the
  requested height (else best below), HLS only when no MP4 exists. URLs carry
  `srcIp=<server IP>` and `expires` (ms, ~24 h) → `Stream.Expires`.
- **Reachability:** `COLLAPS_PROXY_URL` sends the Collaps page lookups through
  a proxy (streams stay direct); `KINOPOISK_API_PROXY_URL` does the same for the
  keyed Kinopoisk API only. HTTP 204 from a source means "nothing for this id".
- **Collaps** (`https://api.nextembed.ws` with mirror
  `https://api.kinogram.best`; admin `base_url` = "primary, mirror…", tried in
  order on errors). `GET /embed/kp/<kp>`, then `/embed/imdb/<tt>`; 404 or a
  page without `makePlayer({…})` (or `blocked: true`) = not found. The page is
  a JS object literal: only `title`, `source.hls`, and the JSON values of
  `audio`, `cc`, `qualityByWidth` and `playlist.seasons` are read (never
  eval'd). One HLS master per film/episode carries every voice as an
  `EXT-X-MEDIA` audio rendition (≈ 4–18; names like «Рус. Проф. многоголосый»,
  «НТВ», «Eng.Original»; "delete" placeholders skipped). Variants: one per
  voice (generic names normalized to «Многоголосый»…, `(uk)`/`(en)` suffix
  and `language` for non-Russian tracks, duplicates numbered), `format: hls`,
  quality from `qualityByWidth` capped at 720 (1080p is DASH-only, ignored),
  `subtitle_langs` from the VTT `cc`. Series: one variant per voice per season
  listing the episodes that have that voice; «17-18» double episodes serve
  both numbers. Resolve returns the master + `&vp`, `AudioTrack` = the voice's
  position, `Duration` (episodes), VTT subtitles, `Referer/Origin` = the
  answering host, `Expires` from `t=`.
- **Audio split** (`playback/hls.go` `keepAudio`): when a resolved stream has
  `AudioTrack = n`, the proxied master keeps only the n-th rendition of every
  audio group (Collaps has a primary and a failover group), marked
  `DEFAULT=YES,AUTOSELECT=YES`. Old TV engines that can't switch HLS audio
  tracks therefore play the chosen voice; each voice is its own variant.
- **Playback:** both go through the signed proxy above (URLs are IP-bound
  and expire). MP4 (`/video.mp4`) GETs are answered from a chunk cache
  (`playback/chunkcache.go`): the file is fetched from the CDN in 2 MiB
  bounded Range requests into a shared in-memory LRU (256 MiB), 3 chunks
  are read ahead of the client, and concurrent requests for a chunk share
  one fetch. TV engines read MP4 in short open-ended requests that they
  hang up after ~1 MB; passed through, each one pulled "to the end" from
  the CDN (~20× the film's bitrate). HEAD, `If-Range`, multi-range requests
  and CDNs that ignore Range still pass through. An upstream 403/410
  re-resolves once (provider `Refresh` drops its cache) and retries inside
  the same fetch. `duration_seconds` on the `PlaybackSource` carries
  the provider's length for the TV player's resume/premature-end guards.
  MP4 is preferred in ranking (+0.02) and plays on every engine; Collaps only
  offers HLS.
- **Direct MP4:** CDNVideoHub's `srcIp` isn't enforced (checked 2026-11-24: a
  link resolved on the server plays from a home IP), so the TV and web players
  load online MP4 as `stream_url?direct=1` (`directStreamUrl` in
  `@martytv/media-types`). The server resolves as usual and answers `302` to
  the CDN URL (`Cache-Control: no-store`; only when the stream needs no
  request headers, else it proxies anyway), so the video doesn't cross the
  server's uplink. Any media error on a direct load switches that source to
  the plain, proxied `stream_url` at the same position, for the rest of the
  page's life (no error budget spent). Downloads keep the proxied URL.
- **Limits/caching:** GET only, no redirects, 10 s timeout, body cap
  (4/8 MB), requests ≥ 150 ms (CDNVideoHub) / 250 ms (Collaps) apart, 429 →
  back off until `Retry-After` (≤ 30 s). In memory, bounded: playlists 30 min
  (misses 10 min), videos until 15 min before their URLs expire (≤ 6 h),
  Collaps pages 30 min. On top, `/media/{id}/online` caches per source in
  Postgres (6 h / 1 h / 10 min). Errors never contain upstream URLs.
- **Health:** `Probe` looks up kp 301 «Матрица» (Admin → Источники, every
  30 min). Tests never reach the internet: `testutil` unregisters both
  providers; provider tests use trimmed real fixtures (`testdata/`).
- **Clients:** besides the «Онлайн» group in the combined release picker,
  the web title page and TV Details show «Смотреть онлайн» (no torrent)
  whenever `/media/{id}/online` has `kind: online` variants; it opens a
  compact picker (voice chips with the preferred one first, quality,
  season/episode) that plays through the usual online flow.

## Playback (Phase 4)

Code: `internal/playback` (sources, file selection, stream proxy) and
`internal/integrations/torrserver` (client). Cineko never runs a torrent
engine; it drives the household's TorrServer MatriX.

**Capability detection.** `GET /echo` returns the version (`MatriX.141`).
`torrserver.CapabilitiesFor` maps it to features instead of assuming routes:
`MatriX.N` with N ≥ 100 → `/torrents`, `/stream`, `/torrent/upload`, `/cache`;
N ≥ 120 → `/ffp` (ffprobe, media info); N ≥ 130 → `/play`. Anything else is
"unsupported" (sources fail with `torrserver_unavailable`). Only 141 is
verified; thresholds are conservative. The admin integrations status lists
the detected capabilities. Routes used (all in the 141 swagger):
`GET /echo`; `POST /torrents` `{action: add|get|rem|list}` (add with
`link`, `title`, `category`, `data`, `save_to_db: true`); `POST
/torrent/upload` (multipart `file`, `save`, `title`, `category`, `data`);
`GET /stream?link=<hash>&index=<id>&play` (raw bytes with Range); `GET
/ffp/<hash>/<id>`. `/settings`, `/shutdown`, `/storage/*` are never called.
File ids are TorrServer's (1-based) and are used as `file.index` as-is.

**Source lifecycle.** `POST /playback/sources` resolves the release through
the releases package (server-only magnet / Prowlarr download URL), registers
it with TorrServer and inserts a `playback_sources` row (`preparing`). A
background preparer polls `get` until the file list arrives, stores it
(`files` jsonb), selects the file and marks the row `ready`; the request waits
up to 3 s inline, so fast torrents come back `ready` directly. After 60 s
without metadata the source becomes `error: no_metadata` (no peers), or
`torrserver_unavailable` if TorrServer could not be reached. Sources are
unique per (account, info hash, episode): creating the same one again reuses
it, and a failed one is retried. A `preparing` source left by a restart
resumes on the next GET; a torrent removed from TorrServer is re-added from
the stored magnet. Once ready, the first GET triggers ffprobe in the
background and caches `media_info`.

**File selection.** Video = known extension (mkv, mp4, m4v, webm, avi, mov,
wmv, ts, m2ts, mpg, vob, flv, 3gp, ogv…). Samples, trailers, extras/bonus
folders (EN/RU) are never auto-selected. Movies: the largest remaining video.
Episodes: season/episode parsed from file names — `S01E02`, `s01.e02`,
`1x02`, `Season 1 Episode 2`, `1 сезон 2 серия`, `Сезон 1 Серия 2` — or an
episode-only name (`E02`, `Episode 2`, `Серия 2`, `02 серия`, ` - 02`, `[02]`,
`02.mkv`) with the season taken from the nearest folder (`Season 1`, `S01`,
`Сезон 1`, `1-й сезон`, or the torrent's root name). Exact (season, episode)
matches win (largest if several); season-less matches are accepted only when
nothing in the torrent or release points at another season; a single-episode
release with a single video is accepted. Otherwise `error: no_matching_file`,
and the user can pick a file with `PATCH` (must be a video).

**Stream proxy.** `GET|HEAD /api/v1/stream/<token>[/<filename>]` is public
(no cookie/bearer, so `<video src>` and external players work). The token is
`base64url(0x01 | source uuid | expiry | HMAC-SHA256)`, keyed by
`HMAC(APP_SESSION_SECRET, "martytv/playback/stream-token/v1")`, valid 12 h,
verified in constant time (bad → 403 `invalid_stream_token`, expired → 403
`stream_token_expired`). Hash and file index come only from the source row;
the only client input forwarded is `Range`/`If-Range`. Status 200/206/416 and
`Content-Range`, `Content-Length`, `Accept-Ranges`, `ETag`, `Last-Modified`
are passed through; `Content-Type` comes from the file extension when
TorrServer's is generic; `Content-Disposition: inline; filename=…` carries the
sanitized real name; `Cache-Control: no-store`. The body is streamed
(fasthttp `SetBodyStream`) without buffering; when the player disconnects, or
a read waits 2 min for upstream data, the upstream request is cancelled. A
player that is connected but not reading (full buffer, paused) is
back-pressure, not idle: it keeps its connection. Each proxied stream logs
one `stream closed` line (source, client web/tv/other from the UA, Range
start, bytes, duration, reason `client_closed`/`idle_timeout`/`upstream_eof`/
`upstream_error`; never the token). HEAD is answered
from the stored file size without touching TorrServer. Tokens are redacted
from request logs (`/api/v1/stream/-`).

**Authorization.** Create: browser session, API token with `write`, or a TV
credential (recorded as `device_id`; `profile_id` must be accessible to the
caller). Read/patch: the creating user, the creating device, or any device
owned by or shared with the creator (`device_permissions`); everyone else
gets 404. **SSRF/credentials:** TorrServer is only called with the configured
URL and basic auth, no redirects, sanitized errors (never the URL or
credentials). Prowlarr download URLs are fetched only if they point at the
configured Prowlarr origin, follow redirects only to the same origin or to a
`magnet:` URI, and are capped at 8 MB; only `magnet:` links or `.torrent`
bytes are handed to TorrServer. Magnets (may hold tracker passkeys) and
download URLs are never returned or logged.

### Cancelling a load (`cancel.go`)

Back while the TV player is preparing calls `DELETE /playback/sources/{id}`
(and the client drops the generation, so a late answer never starts
playback). The server cancels the preparing goroutine (`prepCancel`) and
deletes the source. It removes the torrent from TorrServer only when **this
source added it** (`Create` marks a newly registered hash "fresh" for 1 h:
the hash — `InfoHash` or the magnet's `btih` — wasn't in TorrServer
before), nothing streams it, no other source or download uses the hash, and
no session of it got past 30 s. Anything that was already in TorrServer
(e.g. Lampa's torrents) is never removed.

The PWA does the same (`apps/web/src/play/abandon.ts`): leaving `/watch`
before the first frame cancels the source (deferred a tick, so StrictMode's
dev remount doesn't), and `/watch/new`'s search → create run is
"latest wins": once the page is gone it never navigates back to the player,
and a source it created afterwards is cancelled. The phone's «Смотреть на
ТВ» toast offers «Отменить» (`media.stop`) while the TV reports that title
searching / loading.

### Instant play («Мгновенный старт», `warm.go`)

A title page that stays on one target for 2 s (TV Details; the PWA title
page only when Play plays *here* — no TV to choose, or «здесь» last time)
sends `POST /playback/warm {media_id, episode_id?, release_id | source_id,
profile_id, start_seconds?}`; another target or leaving the page sends
`DELETE /playback/warm?profile_id=` (the debounce/cancel logic is
`packages/media-types/src/instantPlay.ts`). **The client names the release**:
Play's choice is made on the client (`nextRelease` with the TV's codec
probe, measured rate and compat; `bestForBrowser` on the PWA) over the same
cached `/releases` list, so the warm is exactly what Play will start. For
«Продолжить» (resume with the last session's source) it sends `source_id`
and the resume position.

The server answers at once (`warming` or `skipped` + reason) and, in the
background, runs the regular `create` (resolve, TorrServer add, metadata,
file choice — the same row Play would get), kicks ffprobe, then opens a
TorrServer reader at the start of the file (or ~4 MB before the resume
point's share of it), reads 16 MiB and **keeps the reader open** for 4 min,
so TorrServer keeps the torrent connected (its own cache, `CacheSize`,
bounds what it prefetches ahead). `POST /playback/sources` with the same
user / title / episode / release then returns that source as is — no
resolve, no TorrServer call — usually `ready`, so the TV skips to
«starting»; a GET of a warmed source (resume by id) counts the same. The
reader stays open 30 s more for the player's first request.

Limits: one warm per profile (a newer one replaces it), 2 per server;
skipped when the admin switch is off (`/admin/playback` `instant_play`,
Admin → Server; app_settings `ai_feature_instant_play`, default on), while 3+
torrents are streamed or any compat stream (MP4 / HLS) runs, for a file
already downloaded to the server, for online variants and unknown releases;
the TV also skips while its player runs or the engine asks to save data. A
warm nobody played (cancelled, replaced, Play chose another release = miss,
or 12 min passed) is dropped 15 s later (Play may be on its way) through the
cancel path above — the torrent goes only when the warm added it and nothing
else uses it. Warms never create playback sessions, so no history,
«Продолжить» or watch events. `cineko_instant_play_total{result}` counts
started / hit / miss / cancelled / expired / failed / skipped. State is in
memory (one API instance); a restart forgets warms (their sources stay as
ordinary prepared sources).

### TV player extras

- **«Продолжить»** plays `WatchProgress.source_id` (the last session's
  source) when it still fits the media/episode, else searches as usual. A
  report of 0 s from a source that never got past `MinWatchSeconds` returns
  `too_early` and keeps the resume position (a failing source used to wipe it).
- **Speed warning.** The throughput estimate ignores the first 30 s of a
  source and of each seek (torrent warm-up made TVs remember ~1.5 Mbit/s);
  samples live under `martytv.tv_rate2`. The «Скорость соединения ниже…
  Выбрать раздачу полегче» hint is **off by default** since 2026-10-31:
  «Предупреждать о медленной скорости» (per TV, `martytv.slow_hint`, on only
  when `"1"`) turns it on; the web player has the same per-browser switch in
  Settings → «Это устройство» (`apps/web/src/player/slowHint.ts`, same key).
- **▲** toggles the controls (and, paused, the dimming). Whenever the overlay
  is up — playing or paused — the title has a live peers / speed line and
  the stats chips (`player/stats.ts`, `NetStatsPanel`); the ▼ panel shows the
  same chips. They show torrent peers/seeds and speed from
  peers (every 2 s from the source), «С диска сервера» for finished server
  downloads, server CPU/streams from `GET /status` (`cpu_percent`: sysmon's
  latest 10 s sample, null if older than a minute) and the speed to this TV
  (this session's estimate, else the TV's usual one). Parts that don't apply
  are hidden (online sources: no torrent lines).
- **«Показывать буфер»** (per TV, `martytv.show_prebuffer`, default off): a
  lighter stripe from the playhead to the buffered end, and «Буфер N с ·
  TorrServer X МБ» under the bar (a corner chip while the controls are hidden).
- Rating prompt: 10 stars (`starsToRating` is the identity, 1..10).

### Browser compatibility stream (services/transcoder)

For browsers that can't decode the audio (AC3/E-AC3/DTS/TrueHD/FLAC…) or
open the container (MKV on Safari, raw TS), a torrent source also has
`compat_url` = `/api/v1/stream/<token>/compat.mp4` (null when
`TRANSCODER_URL`/`TRANSCODER_SECRET` aren't set). Video is copied — except
old codecs TVs can't decode, re-encoded to H.264 on request (`video=h264`,
see «Video conversion» below).

```
browser ─GET compat.mp4?audio=&start=─▶ API (token, checks) ─POST /v1/remux (signed job)─▶ transcoder
                                                                          ffmpeg ─HTTP Range─▶ TorrServer
        ◀────────── fragmented MP4 (200, Accept-Ranges: none, X-Stream-Start) ◀──────────────┘
```

- **Transcoder** (`services/transcoder`, Go stdlib + Alpine ffmpeg 8.1.3,
  uid 65532, read-only rootfs, no capabilities, no published port; `cpus: 3`,
  1 GB). Jobs are JSON signed with HMAC-SHA256 (key derived from
  `TRANSCODER_SECRET`, label `martytv/transcoder/job/v1`), valid ≤ 5 min,
  kind-bound (a remux signature can't start a subtitle job), unknown fields
  rejected, no CR/LF in the auth header. The API builds them only from the
  source row: TorrServer `/stream` URL + basic auth, the audio stream index
  (must be an audio stream in `media_info`), start (≤ duration), `hvc1` for
  HEVC, `audio_copy` for AAC, `video: "h264"` for a convertible video.
- **ffmpeg:** `nice -n 10 ffmpeg -reconnect … -rw_timeout 120 s -ss K+0.15 -i
  <ts> -map 0:V:0 -map 0:<audio> -c:v copy -c:a aac -ac 2 -b:a 192k -sn -dn
  -movflags frag_keyframe+empty_moov+default_base_moof -f mp4 pipe:1`
  (`ch=6` → AAC 5.1 384k). K is the keyframe at or before `start`, found
  with `ffprobe -read_intervals start%+#8` and cached; +0.15 s defeats
  ffmpeg's B-frame seek heuristic (−3/23 s), so the output's t=0 is K.
  Headers go out with the first bytes (an unopenable file gets a clean 502).
- **Watchdogs and clean ends.** ffmpeg is killed when it writes nothing for
  `TRANSCODER_IDLE_TIMEOUT` (2 min; armed only while waiting on ffmpeg: a
  stalled torrent) or when the client hasn't read for
  `TRANSCODER_PAUSED_TIMEOUT` (30 min; armed only while a write is blocked —
  players stop reading while paused or buffered far ahead, so a pause never
  cuts the stream). The MP4 goes out in whole top-level boxes, a `moof` held
  until its `mdat` is complete (`fragment.go`; boxes > 64 MB or non-box
  output pass through): a cut stream ends on a fragment boundary, which the
  player recovers from, instead of a half-written packet (MEDIA_ERR_DECODE).
- **Lower quality on request** (`h=720|480|360`). A viewer on a slow link
  (the ▼ panel's «Качество» on the TV, or the phone remote's
  `playback.set_quality`) may pick a lower quality for a torrent: «Оригинал»
  plus the heights below the file's own, for files ≤ 1080p
  (`playback.VideoScalable`, any codec). The compat stream then re-encodes
  with `scale=-2:'min(H,trunc(ih/2)*2)'` (never up) and a bitrate per height
  (720: 1.8/2.5 Mbit/s, 480: 0.9/1.2, 360: 0.5/0.7 — average for GPU
  encoders / peak for all; libx264 keeps CRF 21 under that peak). The choice
  is never made for the viewer: every new title starts at «Оригинал», and it
  stays across that title's episodes.
- **Why a stream opened** (`why=`). The TV tags every compat (re)start with
  its reason (start, seek, audio, quality, compat, error, network, starve =
  the stall watchdog, key = OK on a stuck picture, first_load, refresh); the
  api logs it on «compat stream» and «stream closed». The watchdog and OK
  on a stuck picture also wait while the element still receives bytes (its
  progress events, starve.ts `netProgress`): on a slow link a reopen threw
  the buffer away and fetched the same bytes again.
- **Video conversion** (`video=h264`, `PlaybackSource.compat_video`). For
  MPEG-4 Part 2 (XviD / DivX, `msmpeg4*`), MPEG-1/2, VC-1 / WMV and H.263 at
  ≤ 1080p (by `media_info`: width ≤ 2048, height ≤ 1088 —
  `playback.VideoTranscodable`) the source says `compat_video: true` and
  compat.mp4 / compat.m3u8 accept `video=h264` (else 422
  `video_not_convertible`; HEVC / VP9 / AV1 / 10-bit H.264 are never
  re-encoded — too heavy). The job then runs `-ss K -fflags +genpts -threads
  2 -i <ts> … -filter_threads 1 -vf yadif=deint=interlaced,scale=trunc(iw/2)*2:trunc(ih/2)*2
  -c:v libx264 -preset veryfast -crf 21 -maxrate 8M -bufsize 16M -profile:v
  high -level:v 4.0 -pix_fmt yuv420p -force_key_frames expr:gte(t,n_forced*2)
  -threads 2` (+genpts: AVI with packed B-frames lacks pts; accurate seek, so
  the keyframe K itself is t=0 — no +0.15 pad; deinterlace only frames
  flagged interlaced; even sizes for 4:2:0; a keyframe every 2 s → short
  fragments / 4 s HLS segments). Threads per stream:
  `TRANSCODER_VIDEO_THREADS` (default 2). Measured on the dev box (Ryzen AI 9
  HX 370) inside the transcoder image: SD XviD 720×304 25 fps + AC3 5.1 →
  ~25× real time with 2 threads (≈ 0.15 core per second of video); 1080p
  MPEG-2 → ~3.5×. Expect roughly half that on the server's EPYC vCPUs —
  still well ahead of real time for SD.
- **GPU encoding** (`hwaccel.go`, `TRANSCODER_HWACCEL=auto|none|nvenc|vaapi|qsv`):
  at startup the transcoder tries NVENC (`/dev/nvidiactl`), then VAAPI and QSV
  on each `/dev/dri/renderD*`; a backend counts when `ffmpeg -encoders` lists
  it and a 1 s `testsrc2` encode through the real filter chain succeeds,
  else libx264. Decode, yadif and scale stay on the CPU; frames are uploaded
  (`format=nv12,hwupload`) only for the encoder: `h264_vaapi` / `h264_qsv` /
  `h264_nvenc`, High 4.0, 5 Mb/s average, 8 Mb/s peak, the same forced
  keyframes. A GPU job failing before output is retried once on libx264
  (remux and HLS); if that works the GPU is skipped for 10 min. `/metrics`
  reports `video_encoder` / `video_encoder_fallback`; `martytv-transcoder
  probe` reruns the detection verbosely. The image ships Intel's VA/oneVPL
  drivers on amd64 (AMD: build arg `VA_DRIVERS=mesa-va-gallium`); Alpine's
  ffmpeg has no NVENC.
- **Seeking = restart.** `HEAD compat.mp4?start=S` answers `X-Stream-Start: K`
  without starting ffmpeg; the player then loads `start=K` and adds K to
  `currentTime` for display, the seek bar (`media_info.duration_seconds`) and
  progress reports. Seeks outside the buffered range (in practice nearly all:
  Chromium demuxes only a few seconds ahead of a non-seekable stream) and
  audio-track switches reload with a new `start`/`audio`.
- **Subtitles:** `subs/<index>.vtt?start=K&burst=B` extracts a text track
  (subrip/ass/webvtt/mov_text; not PGS/VOBSUB) to WebVTT timed like the video
  (`-output_ts_offset 0.15`), flushed per cue, reading at 4× real time after
  a B-second burst (the whole file must be read: subtitles are interleaved).
- **Limits:** 3 remux jobs (`TRANSCODER_MAX_JOBS`; a new job waits ≤ 3 s for
  a slot, then 503 `transcoder_busy`), 6 subtitle jobs, 4 keyframe probes;
  ffmpeg killed on client disconnect, after 2 min without output (15 min for
  subtitles) and after 6 h. Measured: 1080p H.264 8 Mb/s + AC3 5.1 → AAC
  stereo ≈ 1.6 % of one dev core in real time. Admin → Server shows
  active/max jobs (`app.transcoder`, from the transcoder's `/metrics`).
- **HLS for Safari / iOS / iPadOS** (`compat_hls.go`, transcoder `hls.go`).
  AVFoundation (every iOS browser, MSX's WKWebView, desktop Safari) won't
  play a progressive MP4 without byte ranges — it opened and dropped
  compat.mp4 every ~200 ms — so those engines get
  `GET compat.m3u8?audio=&start=&ch=` instead (same token, checks and job):
  the API posts a signed `hls` job (owner = source id); the transcoder runs
  `ffmpeg … -f hls -hls_time 4 -hls_playlist_type event -hls_segment_type
  fmp4 -hls_flags independent_segments+temp_file` (same `-ss K+0.15`, video
  copied, `hvc1` for HEVC, audio → AAC) into a per-session directory and
  answers once 3 segments exist. compat.m3u8 is a one-variant multivariant
  playlist → `compat/<session>/index.m3u8`; `index.m3u8`, `init.mp4`,
  `seg<N>.m4s` are relayed under the stream token (transcoder file requests
  are HMAC-signed over session/file/owner/expiry; segments via
  `http.ServeContent`: Range, HEAD). The API filters the media playlist
  (allowlisted tags, `seg<N>.m4s` only), adds `#EXT-X-START:TIME-OFFSET=0,
  PRECISE=YES` (start at the beginning of the EVENT playlist, not its live
  edge) and floors `TARGETDURATION` at 10 (copied GOPs make segments longer
  than 4 s). The session id in the URL means a reload never lands on a
  restarted conversion: a gone session is 404 `compat_session_gone`.
  ```
  Safari ─compat.m3u8─▶ API ─POST /v1/hls─▶ transcoder: ffmpeg → /var/cache/martytv-hls/hls-*/
         ─compat/<id>/seg3.m4s (Range)─▶ API ─GET /v1/hls/<id>/seg3.m4s (signed)─▶ ServeContent
  ```
  Sessions are keyed by (source, input, audio, channels, hvc1, video,
  keyframe start) and reused while intact; one holds a remux slot while ffmpeg runs.
  Bounds: ffmpeg is paused (SIGSTOP) 3 min of media ahead of the last
  requested segment (or half the byte budget) and resumed at ¾; segments
  > 10 min behind it, or beyond 3 GB per session
  (`TRANSCODER_HLS_MAX_SESSION_MB`), are deleted; ≤ 2 × max jobs sessions
  (LRU closed); a session is removed after 2 min without requests or 10 min
  without segment requests (paused player polling the playlist); when the
  slots are full, a running session idle for 20 s gives its slot to a new
  job; everything is wiped on transcoder start. Prod keeps the segments on
  the `transcoder-hls` volume (not the tmpfs, which counts as memory).
  Player: `compatFormat` = HLS for iOS (any engine) and Safari with native
  HLS, compat.mp4 elsewhere; the `<video>` gets compat.m3u8 directly (no
  hls.js). Timeline as compat.mp4 (HEAD → K, position = K + currentTime,
  subtitles `subs/<i>.vtt?start=K`); seeks inside the seekable range and
  ≤ 5 min back stay in the session (Safari seeks natively), others restart
  with `start=`; play after an 8-min pause restarts at the position (the
  session may be gone); errors restart once via the existing compat retry
  (HEAD for the 403 check, so no stray session).
- **Web player:** compat mode when the support check says "may lack sound" /
  an unplayable container that compat fixes, when the no-sound detector fires,
  from «Перекодировать звук и смотреть здесь» on the fallback screen, or via
  «Совместимый режим (перекодировать звук)» in the audio menu (remembered per
  browser: `martytv.compat` on/off). The audio menu lists `media_info` tracks;
  the first track is the one picked for this title before (`martytv.audio_choice`,
  by name / language, newest 200 titles), else the profile's
  `preferred_voiceovers`, then languages (else the UI language), then the
  default (`player/audioChoice.ts`). Engines without `audioTracks` (Chrome,
  Firefox) play another track of the original stream through compat: picking
  it in the menu switches, and a preferred voice that isn't the file's
  default starts in compat (before the first frame only). Safari enables the
  preferred track natively. Fresh torrents: ffprobe runs in the background
  (≤ 45 s per try, one per 2 min), so the page refetches the source with a
  back-off (2.5 s … 1 min, ~6 min in all) until `media_info` is there; until
  then the no-sound detector assumes the file has audio, the compat timeline
  uses the TMDB runtime as its length (seeking restarts with `start=`), and
  when the tracks arrive while compat plays the server's default, the menu
  marks it (or switches to the preferred voice). Dolby / DTS inside MKV count
  as undecodable on Chromium / Firefox whatever the probe says (its "yes" is
  the platform MP4 path). Badges read «Играет (звук перекодируется)».
- **Release sheet:** every row has «Смотреть здесь» (primary) and «Смотреть на
  ТВ»; the «TV | This browser» switch only decides what a click on the row
  does — on a computer it starts at «здесь» (else where the user last
  watched), on phones at «ТВ», unless the user set it.
- **TV** (`apps/tv/src/player/compat.ts`, controller): compat when the
  main audio isn't decodable by the engine (`codecs.ts` probe:
  AC3/E-AC3/DTS/TrueHD on many Android WebViews), when the no-sound detector
  fires, when the original stream errors with MEDIA_ERR 3/4 (once), or when
  «Совместимый звук (AAC)» in the Down panel is «Вкл» (auto/on/off per TV,
  `martytv.tv_compat`; the device profile's «Всегда перекодировать» means on).
  Needs `canPlayType('video/mp4; codecs="avc1.640028, mp4a.40.2"')`. The
  audio track is the profile's preferred voice-over / language (ffprobe index
  → `audio=`); picking a track in the panel restarts compat there (also on
  engines without `audioTracks`). Timeline as on the web: HEAD →
  `X-Stream-Start` K, shown/reported position = K + currentTime, length =
  `media_info.duration_seconds`; seeks outside the buffer restart with
  `start=`; the glitch guards use the absolute position and ffprobe's length.
  OSD «Звук перекодируется», stats «AAC (из AC3)». HEVC is copied (fine
  where the TV decodes it). **Video:** when the probe says the video can't
  be decoded (XviD / MPEG-2 on Tizen: firm answers only) and the source has
  `compat_video`, compat starts from the first load with `video=h264` on
  every (re)start (no decode error first); a decode error on a
  `compat_video` source (original, or compat with copied video) retries
  once with `video=h264`. OSD «Видео перекодируется на сервере», stats
  «H.264 (из MPEG-4 (XviD))»; with «Совместимый звук» = Выкл the notice
  says «Видео … не воспроизводит» and OK turns conversion on. Fit chips
  (`media-types` fit.ts): with `compat`, XviD / MPEG-2 ≤ 1080p → «Видео XviD
  → сервер перекодирует в H.264» and AVI → «AVI → сервер перепакует в MP4»
  (verdict «convert», not «может не заиграть»); TV ranking penalises such
  releases ×0.7 instead of ×0.3 and counts them playable.

### Web player rebuffering

The TV player does the same (`apps/tv/src/player/rebuffer.ts`, controller
`onStall`/`tick`): «Буферизация… N%» with seconds ahead and Mbit/s, OK
resumes early, a stall within 4 s of a seek becomes a rebuffer (target 8 s)
only if it lasts > 3 s. A rebuffer never waits without end: after 20 s it
plays whatever is buffered (≥ 1 s). The stall watchdog (`starve.ts`, every
tick) covers what no media event reports — a dead connection to TorrServer
(often after a long pause), a wedged engine with a stale readyState, a
rebuffer that can't finish: when the film should play (not the viewer's
pause; our own rebuffer counts) and neither the picture nor the buffered end
moved for 12 s (5 s right after a resume; each further try waits longer, up
to 60 s; never a failure), the stream is reopened at the spot with a fresh
URL — what Stop + Play did by hand. OK / ▶ on a picture stuck ≥ 2.5 s with no
new data reopens it at once (OK doesn't pause a stuck picture). The spinner
follows the picture: never while the time moves, at once while seeking / not
ready, after 1.5 s for a frozen "ready" picture; after a played-out rebuffer a
native stall stays quiet only 3 s. The first frame of a new stream (the next
episode) also counts once the time moves, even if the engine never fires
canplay / playing. The slow-link hint «Скорость соединения ниже…» offers
«Выбрать раздачу полегче» (OK): the picker at the same position, re-ranked by
bitrate against the measured rate. The TV remembers one rate sample per
session (median of estimates taken while the buffer was short; a stall-free
session of a known bitrate counts as 1.2 × that bitrate) in
`martytv.tv_rate`, reports the median as its device profile's throughput,
and uses it for its own ranking (`rankForTv`/`nextRelease`: bitrate far above
0.9 × the rate ×0.75…×0.08, undecodable main audio ×0.85 with compat / ×0.4
without; the picker only re-orders by bitrate, and only when the server had
no device profile to apply or in «полегче» mode). Picker rows show
«тяжёлая: N Мбит/с» above the TV's rate (30 Mbit/s when unmeasured).

After a stall the web player pauses itself and shows «Буферизация… N%» (with
seconds ahead and the measured rate) until `max(20 s, 3 × last stall)` ≤ 60 s
is buffered ahead (8 s after a seek), `canplaythrough` fires, or the buffer
reaches the end; Play resumes early. Reports keep `playing` meanwhile. The
rate is estimated from buffer growth × the file bitrate (size × 8 /
duration); below 1.1 × bitrate for > 20 s, or > 3 stalls in 2 min, a hint
offers a lighter release (release list in browser mode, releases under the
measured rate first, same position).

## Server downloads

«Скачать на сервер (для медленных раздач)»: a torrent file is read in full
into the server's library, then plays from disk everywhere (TV, web,
external players) through the **same** `stream_url`. Code:
`internal/downloads` (queue, worker, eviction, `/downloads`, admin storage
and TorrServer list) and `internal/playback/library.go` (playing from disk);
migration `00014_downloads`. API: [api.md](api.md#server-downloads-скачать-на-сервер).

**Model.** `downloads` holds one row per (info hash, file index), shared by
everyone: `download_requests` records who asked (that's "my downloads"). A
user's delete removes their request, and the file goes when nobody is left.
Admins delete outright. Pin and pause are allowed for requesters and admins;
pinning is not admin-only because the household is small and pins can't eat
the reserve (see below). `library_settings` (one row) holds `reserve_gb`
(15), `max_library_gb` (null = limited by the disk) and `keep_days` (30).

**Worker** (`Service.Run`, started from `main`):
- **Scheduling.** At most `DOWNLOAD_MAX_JOBS` (2) run at once, so streaming
  isn't starved. Jobs are FIFO, with `waiting_space` ones re-checked every
  30 s and after any change.
- **Restarts.** On boot, `downloading` rows go back to `queued`.
- **Reading.** A job first makes sure TorrServer knows the torrent: it
  re-adds it from the stored magnet of any source with that hash (else a bare
  magnet) if it was removed, e.g. from Lampa. It then reads TorrServer's
  existing `/stream?link=&index=&play` with `Range: bytes=<part size>-`,
  through the same client and basic auth as playback, which makes TorrServer
  fetch every piece. TorrServer's 1 GB RAM cache is untouched.
- **Writing.** Bytes go to `<LIBRARY_DIR>/<hash>/<index>.part`, with an
  fsync and a `bytes_done` checkpoint every 64 MiB or 10 s.
- **Verification.** The size is checked against the source's file size:
  `Content-Range` total, `Content-Length` on a 200, overshoot, or 416 → `failed:
  size_mismatch`, and the part is deleted. At exactly `size` bytes the file is
  fsynced and renamed to `<index>.<ext>` → `done`.
- **Retries.** Interruptions (EOF early, network, 2 min without bytes,
  TorrServer down) are retried with backoff from 15 s, doubling up to 15 min,
  resuming from the part's size. 20 consecutive failures without progress →
  `failed: upstream_error`. Disk errors → `failed: write_error`. ENOSPC, or the
  disk dropping below the reserve at a checkpoint → `waiting_space`.
- **Progress.** Live bytes, an EWMA rate and an ETA come from the running
  job. `download.updated` goes to the requesters' sockets: status changes at
  once, progress at most every 2 s.
- **Audit.** `downloads.created`, `downloads.deleted`, `downloads.pinned`,
  `downloads.evicted`, `storage.updated`, `torrserver.removed`.

**Space and eviction.** Disk numbers come from `statfs` on `LIBRARY_DIR`
(free = `Bavail`).
- **Available room** = min(free − reserve, cap − library used), minus what
  running downloads still have to write. The reserve also protects the
  Postgres volume on the same disk; production has 79 GB with ~57 GB free,
  so about 42 GB is usable by default.
- **Before starting or continuing a download** whose remaining bytes don't
  fit, completed downloads are deleted, oldest `max(completed_at,
  last_watched_at)` first, but only those:
  - last used more than `keep_days` ago,
  - not pinned,
  - not played in the last 24 h,
  - never one in progress.
- **Only when it helps.** If evicting every allowed one still wouldn't be
  enough, nothing is deleted and the job becomes `waiting_space`
  (`insufficient_space`, `space_needed_bytes`).
- **Never younger than `keep_days`.** Nothing younger is ever removed: the
  owner asked for "at least one month".
- **Hourly janitor.** It applies the same rules when the disk is below the
  reserve or the library is over its cap. Otherwise downloads stay as long as
  space allows. It re-queues completed downloads whose file vanished and
  wakes waiting ones.

**Playing from disk** (`playback/library.go`).
- **Stream proxy.** When the source's `(hash, file index)` has a `done`
  download whose file exists with the right size, `/api/v1/stream/<token>`
  serves the file with `http.ServeContent` semantics: a single Range,
  If-Range against `ETag`/`Last-Modified`, 200/206/416, and HEAD. The token,
  public route, `Content-Type`/`Content-Disposition`, `active_streams`,
  idle handling and the "stream closed" log line (`kind: local`) stay as
  they are. An unreadable file falls back to TorrServer.
- **Sharing.** Anyone can play a shared downloaded file through their own
  sources. Creating a source for a release whose file is already downloaded
  skips TorrServer: the file list is taken from another source of the
  torrent, and the source is `ready` at once.
- **TorrServer stays asleep.** `torrent` stats aren't fetched, so the
  torrent isn't woken.
- **Watched.** Every play updates `last_watched_at`, throttled to every 5 min.
- **Compat.** The transcoder can't see the library, so its job input becomes
  `INTERNAL_API_URL` (`http://api:8080` on the internal network) +
  `/api/v1/stream/<fresh 8 h token>/local.<ext>`. Its Authorization is
  `Cineko-Internal <HMAC(stream key, token)>`. The API serves that read from
  disk like any other and only uses the header to leave it out of
  `active_streams`, since the compat stream itself is already counted. No
  transcoder change was needed.
- **`PlaybackSource.download`** (`DownloadBrief`) tells every client the
  state. The TV shows «На сервере ✓» on releases/episodes, and the web shows
  a chip and the «Загрузки» page.

**Admin «Торренты в TorrServer».**
- **Listing.** `GET /admin/torrserver/torrents` lists TorrServer's torrents
  (`POST /torrents {"action":"list"}`) with title, size, `stat_string`, added
  time (`timestamp`) and Cineko usage:
  - the number of sources,
  - whether it is being streamed right now (proxied, local, or compat),
  - the download on it.
- **Removing.** `DELETE …/{hash}` uses `{"action":"rem","hash":…}`. It and
  `list` are verified against the MatriX.141 swagger
  (`docs/integrations/torrserver-matrix141.swagger.json`, `api.torrReqJS`).
  Removal is refused with 409 while it is in use (streaming, or a
  queued/downloading/waiting download) unless forced.
- **Shared with Lampa.** It is the same TorrServer, so a removed torrent is
  gone from Lampa too. The UI says so in every confirmation. «Удалить
  неактивные» removes idle (`stat ≥ 4`) torrents that aren't in use, one
  DELETE each. Nothing else in TorrServer (settings, credentials, storage) is
  touched.

**Deployment.** The host directory `<install dir>/library` is bind-mounted
read-write at `/var/lib/martytv/library` on the api container (`LIBRARY_DIR`).
`deploy.sh` creates it idempotently, owned by 65532:65532 (the distroless
`nonroot` uid). A missing or unwritable dir makes `POST /downloads` answer
503 `library_unavailable`, and the admin storage shows `ok: false`.

### Device settings (per class and per TV)

A profile's **look and playback behaviour** can differ per device: on the
phone, on the computer and on each TV of the household. Migration
`00033_device_settings`; code in `profiles/layers.go`,
`internal/devicesettings`, `packages/ui/src/deviceSettings.ts`.

- **Layers.** `profile_settings` stays the **base**. On top of it a layer
  holds only the keys a client set there: `profile_class_settings`
  (`desktop` = «Компьютер», `mobile` = «Телефон») and
  `profile_device_settings` (one TV). Effective = base → layer, per key.
  Nothing was copied by the migration, so every device keeps showing what it
  showed until a setting is changed on it.
- **Layered keys** (`profiles.LayeredKeys` = `LAYERED_KEYS` in TS): `theme`,
  `design`, `design_surprise`, `design_favorites`, `loading_style`,
  `seasonal_effects`, `cozy_mode`, `cozy_ambience`, `cozy_sound`,
  `poster_wobble`, `hidden_tabs`, `autoplay_next_episode`,
  `autoplay_countdown`, `skip_segments`, `video_autoplay`. Everything else
  (taste note, `min_votes`, sources, IPTV lists, `hide_*`,
  `spoiler_free_episodes`, `poster_rating`, `video_quality` /
  `video_hide_shorts` — read server-side for streams —, family, curated,
  onboarding) stays **per profile**; server features only ever read the base
  (`GetSettings`), and none of them uses a layered key.
- **Who writes where.** A TV's `PUT /profiles/{id}/settings` sends its
  layered keys to its own layer (the TV credential identifies it; no client
  change was needed). A browser adds `?device_class=desktop|mobile`
  (`apps/web/src/devsettings/deviceClass.ts`: phones and tablets by UA, else
  touch-only with a screen < 1100 px; decided once, stored in
  `martytv.device_class`, changeable in Settings → «Это устройство»). Without a
  class (API tokens, old cached PWAs) everything goes to the base. The
  per-profile keys of any PUT always go to the base. A new TV or class starts
  from the base. «Сюрприз» works per layer: its inputs are layered and the
  daily pick is computed client-side from the effective settings.
- **New TVs start in «Каркас».** Pairing (`pairing.Service.Exchange`) marks
  each new device with `devices.settings.default_design` = `NEW_TV_DESIGN`
  (default `wireframe`; `NEW_TV_DESIGN=` or `off` = no mark). For a TV, the
  raw layer read by `RawLayer` gets that design when it has no `design` key
  (`profiles.WithDeviceDefault`), so every profile on it shows «Каркас» and
  «Настройки ТВ» lists it as the TV's own. Picking a design there writes the
  layer as usual and wins; «Как в профиле» (reset `design` on a TV layer)
  stores `design: null`, which follows the profile and keeps the default
  away. TVs paired before have no mark: nothing changes for them. On the TV,
  a fresh install (no `martytv.design`, no credential) paints the first
  frame in «Каркас» (`index.html`) and `main.tsx` caches it
  (`src/design/newTv.ts`), so pairing and the profile picker stay in it; a
  paired TV without a cache still falls back to «Кинозал». That cache is only
  a guess (`martytv.design_seeded`) until a profile's design is shown: the
  pairing start reply carries the server's `new_tv_design` (`""` = off), and a
  TV still on the guess switches to it (off → «Кинозал») right on the pairing
  screen. Signed out, the PWA's sign-in page wears the design last shown in
  this browser (`martytv.web_design`, then the shared `martytv.design` that
  the TV app at `/tv/` also writes, then «Кинозал»), scenery included.
- **PWA scenery.** Each later design has a scene for the PWA
  (`apps/web/src/decor/scenes/<id>.tsx` + `.css`, its own lazy chunk): the
  TV look's background redrawn for any window (a fixed layer behind the page,
  CSS/SVG, transform/opacity motion only, stopped by reduced motion and
  paused while a video plays, hidden in cozy mode), extras over Home's hero,
  and header / heading / button touches. The geometry both apps draw from is
  `@martytv/ui/decor`.
- **A TV's own options** (`devices.settings`, all profiles): `screensaver`,
  `ui_sounds`, `startup_intro`, `calm_motion`, `language`, `health_report`,
  `slow_hint`, `show_prebuffer`, `speedtest`. They were localStorage-only; the
  TV keeps localStorage as the cache every feature reads (instant start,
  offline) and `apps/tv/src/settings/tvOwn.ts` syncs it: on start and on each
  realtime `hello` it reads `/devices/me/settings`, uploads the keys the
  server doesn't have yet (the one-time seed) and applies the rest. TV
  Settings writes through `tvOwn.set`.
- **Editing any TV from a phone.** Устройства → a TV → «Настройки ТВ»
  (`/devices/:id/settings`, also from Admin → «Устройства»): the TV's own
  options and, per profile, its layer (badges «своё для ТВ» with «Как в
  профиле» = reset the key). `GET/PATCH /devices/{id}/settings`; access like
  playback prefs: the TV itself, its owner, a `use` share (only the sharer's
  own profiles), any super_admin; `control` shares and strangers get 404.
  A change made elsewhere sends the TV `settings.changed {profile_id?}`: it
  re-syncs its own options and refetches that profile's settings, and App
  applies the new design (per-design chunk via `loadLook`) at once. A change
  of a profile's base also reaches the owner's TVs (`settings.changed`).
  Playback quality / codecs stay in «Это устройство» (playback prefs).

## Watch sync (Phase 5)

All watch data is **per viewing profile**. Tables (migration `00005_watch`):
`playback_sessions` (one per "press play": profile, user, device, media,
episode, source, `started_at`, `last_seq`/position/state, `ended_at`),
`watch_progress` (one row per profile + movie, or profile + episode; unique
`NULLS NOT DISTINCT`), `watch_events` (append-only log for the future diary
and recommendations), `watchlist_items`, `favorites`, `ratings`,
`profile_settings` (jsonb of the keys a client set), `messages` +
`message_recipients`. Every row cascades with its profile/media/episode.

**Who may act.** Every profile-scoped call goes through
`profiles.Store.CanUse`: browser sessions and API tokens use their own
account's profiles; a TV uses the profiles selectable on it (owner's plus
users who shared the TV at `use` level). Anything else → 404. API tokens need
`read` for GET and `write` otherwise. Progress reports are accepted only from
the session's creator — the same TV, or the same account from a non-TV
client — or with the session's **report token** (below).

**Sessions and reports.** The player calls `POST /playback/sessions` when
playback starts and gets `resume_position_seconds` (null when nothing to
resume) and a `report_token`. It then reports `{seq, position_seconds,
duration_seconds, state}` every ~15 s and on pause/seek/end/stop/page-hide.
Rules, applied in one transaction with the session row locked:

1. `seq <= last_seq` of the session → `accepted:false, reason:stale_sequence`.
2. **Stale session** → `stale_session` when the progress row was last written
   by a session that *started later*, or a later session for the same profile
   + item has already reported at least once. The newest session wins: an old
   TV that wakes up cannot overwrite progress made elsewhere. A session that was
   merely opened (never reported) does not supersede anything.
3. **Opening is not watching:** no progress row is created before 30 s
   (`too_early`; no history, no event).
4. **Completion:** percent ≥ 0.9, or (for items ≥ 10 min) ≤ 180 s left for
   movies / ≤ 90 s for episodes, or state `ended`. `seeking` reports never
   complete (scrubbing to the end isn't watching). Sets `completed` +
   `completed_at`.
5. **Re-watch:** once completed, an item stays `completed` (history and
   "watched" badges don't flicker), but the new position is still tracked:
   a resume point is a position ≥ 30 s that is not itself "at the end"
   (`resumable`). A completed item restarts from 0 and, after a few minutes
   of re-watching, resumes like any other.
6. Positions are clamped to the duration; a missing duration keeps the last
   known one. All timestamps are server-side (UTC).
7. `watch_events`: every accepted report, except that periodic
   `playing`/`seeking` ones are stored at most every 10 s per session.
   Events older than ~13 months and sessions idle for 30 days are pruned by
   the cleanup loop (progress keeps the session's start time, so rule 2
   survives pruning).

**sendBeacon.** `navigator.sendBeacon` cannot set headers, so the progress
endpoint also accepts a `text/plain` JSON body with
`?token=<report_token>` (HMAC of the session id with a dedicated key, valid
24 h from session start). With a token the cookie is ignored entirely, so
CSRF/Origin checks are skipped for that request only
(`auth.capabilityAuthenticated`); without one, cookie callers still need the
CSRF header. TVs may also use `fetch(…, {keepalive: true})` with their bearer
header.

**Manual overrides.** `PUT /media/{id}/watched` marks a movie, one episode,
or every *aired* episode of a season (the season is fetched from TMDB first
if it isn't stored) as completed (`manual = true`, percent 1).
`watched:false` deletes the rows (nothing kept).

**Series.** Aired = `air_date ≤ today`. Per-season counts use the stored
episodes (or the season's `episode_count` once it started airing when its
episodes aren't loaded). `next_up` (specials never suggested):
1. the most recently updated episode is a resume point → that episode;
2. else the first aired, uncompleted episode after the most recently
   completed one (ties: the later episode), rolling into later seasons — the
   next season is fetched from TMDB when it isn't stored yet;
3. else the most recent in-progress episode;
4. else, with progress but nothing completed, the first aired uncompleted
   episode. A series the profile never started has `next_up: null`, and so
   does one where every aired episode is watched.

A series is "completed" (for `me.completed` and `hide_watched`) when every
aired non-special episode is; `me.progress_percent` is the completed share.

**Continue watching.** Titles touched in the last 90 days, newest first,
max 30: movies with a resume point, and series whose newest episode row is a
resume point (`progress`) or that have a `next_up`. Completed movies drop out.

**Profile-aware catalog.** Catalog list endpoints accept `profile_id`
(validated with `CanUse`, 404 otherwise) and `hide_watched`. After the TMDB
cache (cached bodies stay profile-independent) the catalog asks the watch
module (`catalog.Personalizer`) for every item's `me` in **one** batched
query per response, then filters:
`hide_anime` (setting) drops items with TMDB genre 16 *and* original
language `ja`; `hide_watched` (param, defaulting to the setting) drops
completed movies and fully watched series. Search applies only `hide_anime`;
details are annotated but never filtered; home applies the settings. Filtering
shrinks pages below 20 items while `page`/`total_pages`/`total_results` stay
TMDB's numbers — clients should not assume full pages.

**Settings.** `GET /profiles/{id}/settings` returns every key with defaults
(theme `system`, hide_anime `false`, hide_watched `false`,
autoplay_next_episode `true`, spoiler_free_episodes `false`, loading_style
`fill_title`, onboarding_completed `false`, design `kinozal`); PUT merges the
given keys, enums are validated (422 with fields).

**Admin views and messages.** Admins can see who is watching right now
(`/admin/activity/now`: active sessions — not ended, reported in the last
3 min — merged with live TV player states from the hub, which win for their
device) and any user's watch history across profiles. **Users are told so in
their settings.** Admins can message all or selected users; messages are
stored per recipient and pushed live as a realtime `message` event to the
users' browser sockets and, with `show_on_tv`, to the TVs they own. Sending
is limited to 20/hour per admin and audited (`admin.message_sent`).

### New episodes («Новые серии»)

`watch/newepisodes.go`, migration `00023` (`new_episodes`, `new_episode_runs`).
Once a night (`NEW_EPISODES_AT`, default 04:00, in `NEW_EPISODES_TZ`,
default UTC; a catch-up run 5 min after start when no check
completed in the last 24 h and the nightly one is over an hour away) the server refreshes the episodes of every profile's
series from TMDB and records those that aired after what the profile watched.

- "My series": episode progress in the last year, watchlist or favorites,
  or — only while ongoing (TMDB «Returning Series» / «In Production», or an
  episode still to air) — rated on Kinopoisk and imported; for those only
  episodes aired after the import count.
- New = a regular-season episode that has aired, comes after the furthest
  watched episode, has no progress of its own, and aired in the look-back
  window (14 days, or back to two days before the previous completed check),
  so the first check doesn't flood the list. Recorded once per (profile, episode).
- Seen = marked seen (or all), watched, or a later episode watched.
- Muted series (`new_episode_mutes`, migration 00041; «Не уведомлять о
  сериале»): not "mine" for the check — not refreshed unless another profile
  has it, nothing recorded — and their existing items are hidden from the list
  and the unseen count (back on unmute, so undo restores them). Web: the action
  on each item with an undo toast, «Скрытые сериалы (N)» at the bottom of the
  page, a bell toggle on the series page; TV: the item's long-press menu.
- Clients: TV tab «Новые серии» with a count badge in every design + a Home
  row; web `/new-episodes` (desktop tab, phone Home card); admin card with
  the schedule, last runs and «Проверить сейчас».

### Keepsakes: ticket stubs and stickers (`internal/keepsakes`)

- **Ticket stubs** (`ticket_stubs`, migration 00037): one per finished *film*
  (series never get stubs — a season stub could come later). A film counts once
  it is `completed` in `watch_progress` (playback, «Просмотрено», Kinopoisk
  import). Stubs are issued on read (`GET /profiles/{id}/tickets` inserts the
  missing ones under a per-profile advisory lock; the migration backfilled the
  existing history), numbered per profile in finish order, and are kept when a
  film is later marked unwatched or rewatched. `finished_at` = first
  `completed_at`. Hall 1–9 / row 1–20 / seat 1–30 are a SHA-256 of
  (profile, film) — never stored, never change. The punched rating is the live
  `ratings` row. Paged by stub number, newest first.
- **Stickers** (`profile_achievements`): pure rules in `rules.go` evaluated on
  `GET /profiles/{id}/achievements`; newly met ones are stored with the time
  the history first met the rule (silent: no events, toasts or pushes). Never
  taken back. ~100 rules (`stickers.go`), all derived from data the DB has:
  `watch_progress` + `episodes` (time, season/episode, air date, runtime),
  `media` (release date, original language, countries, TMDB votes, status,
  number_of_episodes), `media_genres` (movie and tv genre ids folded into
  one key set), `media_awards` (an Oscar win), `ratings` (the profile's own)
  and `playback_sessions` (rewatches: a session started after the first
  finish that reached 90 %; sessions are kept 30 days). «What» rules count
  manual completions («Просмотрено», imports); «when» rules ignore them.
  Families: counters (films 1/10/50/100/250/500, episodes 10–1000, whole
  ended series 1/5/20, hours of runtime 24/100/500, streaks 7/30, languages
  5/10/20, countries 10/25, ratings 10/50, stickers collected 10/25/50);
  time (early bird 05–09, weekday lunch, every weekday, fixed dates on the
  household clock: New Year's night, 14 Feb, comedy on 1 Apr, horror on
  31 Oct, Friday 13th, 29 Feb, 28 Dec; 4 films a weekend, 8 episodes a day,
  2/3 films an evening 17:00–06:00, 9 films in 7 days); content (a film of
  each decade 1920s–2020s and all of them, pre-1927, genres with per-genre
  goals, some languages/countries, anime, ≥ 3 h / < 40 min, premiere ≤ 14
  days after release, an episode on its air day, TMDB ≥ 8.4 / < 4.5 /
  hidden gem, an Oscar winner, 100 episodes of one show, 10 pilots,
  rewatches, a 10 / a 1 given). «Days» (streaks, a day's binge, rewatches)
  are watch days: 06:00–06:00. The originals: «Марафонец» every aired
  episode (air date ≤ that Monday) of one season, ≥ 3, finished within one
  Fri 18:00 – Mon 06:00 window; «Киноархеолог» a film released before 1960;
  «Полиглот» titles in 5 original languages; «Ночная сова» finished
  02:00–05:00.
  Evaluation (`Assess`) sorts the history once and memoizes *ladders*
  (time-ordered steps: the k-th distinct film, hour, streak day…); a
  counter rule is the Goal-th step of its ladder. The lowest locked goal of
  each ladder with `Progress` is returned as `progress` («37 / 50») once
  something counts; everything else locked stays a secret. «Stickers
  collected» also count stored stickers whose history is gone. New rules:
  append to `Rules` (ids are stored, never rename) and add art + strings.
- **Household clock** (`config.Household`): `TZ` from `.env`, else
  `NEW_EPISODES_TZ` (a UTC `TZ` loses to a real `NEW_EPISODES_TZ`), else
  Europe/Moscow. Stub dates and the weekend/night rules use it.
- Access: the profile's account (or its TV) and admins; others get 404.
- Clients: shared art in `@martytv/ui/keepsakes` (paper ticket, perforation,
  hole-punched rating, faint Cineko stamp; die-cut SVG stickers). The four
  originals are hand-drawn; the rest are parametric (`stickers.ts`: a
  shape, a palette, a glyph from `glyphs.tsx` or big digits; counter tiers
  get a metal ring and a ribbon with the goal, bronze → silver → gold →
  platinum → ruby → diamond). A Go test checks `stickers.ts` has every
  rule id. TV: a «Билеты» row + a remote-navigable sticker row above the
  watchlist in «Моё» (lazy chunk). Web: `/tickets` (avatar menu, History
  chip), lazy. Unlocked stickers, then «На подходе» (faded, with a bar and
  «37 / 50»), then «ещё N — секрет».

## Ratings (Kinopoisk/IMDb)

Package `internal/ratings`, migration `00006_ratings.sql`. Every
`MediaSummary` (lists, search, discover, home, similar/recommendations,
watch lists/history) and `MediaDetail` carries `kp_rating` and `imdb_rating`
(0–10, one decimal, `null` until known); details also carry
`external_ids.kinopoisk`. Ratings are global, not per profile. Clients pick
which one the small poster badge shows with the profile setting
`poster_rating` (`kp` default, `tmdb`, `imdb`, `off`; falls back kp → tmdb).

**Sources (verified live 2026-10-28 from the dev machine, direct, no proxy):**

| Source | Key | Use |
|---|---|---|
| `https://rating.kinopoisk.ru/<kp_id>.xml` | none | `<rating><kp_rating num_vote="817709">8.501</kp_rating><imdb_rating num_vote="2200000">8.7</imdb_rating></rating>` (declared `WINDOWS-1251`, ASCII only). Unknown ids → 404 HTML; a few ids → 200 `image/gif` (treated as not found). Either element may be missing |
| Wikidata Query Service `https://query.wikidata.org/sparql` (`KINOPOISK_WIKIDATA_URL`, `off` disables) | none | SPARQL, POST, `Accept: application/sparql-results+json`, `User-Agent: Cineko/1.0 (self-hosted; contact: admin)` (Wikimedia policy). P2603 Kinopoisk film ID, P4947 TMDB movie ID, P4983 TMDB TV series ID, P345 IMDb ID. Verified live 2026-11-01: `tt0800308 → 261661` (Appaloosa), `tt0111161 → 326`, `tt0468569 → 111543`, TMDB tv 1396 → 404900; a batch of 150 old TMDB movie ids answers in ~1.3 s with 135 hits |
| kinopoiskapiunofficial.tech (`KINOPOISK_PROVIDER=unofficial`, default) | `X-API-KEY` | `GET /api/v2.2/films?imdbId=tt…`; `GET /api/v2.2/films?keyword=…&yearFrom=&yearTo=&order=NUM_VOTE` (→ `items[].kinopoiskId, imdbId, nameRu/nameEn/nameOriginal, year, type`); `GET /api/v1/api_keys/{key}` (daily quota, for the admin status). 402 = quota exceeded. Free key: 500 req/day, register at https://kinopoiskapiunofficial.tech (endpoints checked against its OpenAPI spec) |
| kinopoisk.dev (`KINOPOISK_PROVIDER=dev`) | `X-API-KEY` | Now **poiskkino.dev**: `api.kinopoisk.dev` 301-redirects to `api.poiskkino.dev` (the client never follows redirects, so the default base URL is the new host). `GET /v1.5/movie?externalId.imdb=tt…` and `?externalId.tmdb=…` with `selectFields`. Free key from Telegram **@kinopoiskdev_bot** |

**Schema.** `media` gains `kp_id`, `kp_rating`, `kp_votes`, `imdb_rating`,
`imdb_votes`, `ratings_fetched_at`, `kp_lookup_failed_at`;
`media_external_ids` accepts provider `kinopoisk` (mirror of `kp_id`);
`ratings_budget(day, used)` keeps the daily API counter across restarts.
Migration `00026_kp_wikidata.sql` adds `kp_wikidata_checked_at` (last
Wikidata lookup without a confident match) and a partial index on titles
still missing `kp_id`.

**Matching via Wikidata (keyless, first).** Every title without `kp_id` is
looked up on Wikidata before the keyed API is considered. One SPARQL query
covers a batch of up to 150 titles: `VALUES` of TMDB movie ids (P4947), TMDB
TV ids (P4983) — the kind picks the property, since TMDB movie and tv ids
collide — and IMDb ids where known (P345), joined to P2603. A title takes the
Kinopoisk id of the item matched by (or carrying) its IMDb id, else of the
item matched by its TMDB id unless that item's IMDb id contradicts ours;
several distinct Kinopoisk ids = conflict = miss. Matches are stored like the
keyed resolver's (`kp_id` + `media_external_ids`) and go to the keyless
rating refresh; misses set `kp_wikidata_checked_at` and are not asked again
for 30 days. Politeness: one query at a time, ≥ 1 s apart, 30 s timeout;
429/5xx/transport errors back off (`Retry-After` honored, else 30 s
doubling to 30 min) and no query is sent until it ends. Three paths use it:
- *backfill* (background, continuous): one batch of the backlog every 10 s
  — titles in someone's progress/watchlist/favorites/ratings first, then most
  recently updated — while the refresh queue has room (≤ 1000 pending), then
  a re-check every 6 h. Each batch logs `ratings: wikidata lookup` with
  titles/found/misses/conflicts. The prod backlog (~17k titles) is ~115
  queries; in practice the keyless XML refresh of the matches (5 req/s) sets
  the pace, so it clears in about an hour.
- *lists*: titles shown without `kp_id` queue for a batched lookup (never
  inline); only Wikidata misses are then queued for the keyed API.
- *Details*: a single-title query inside the 1.5 s deadline; on a miss (or
  while Wikidata backs off) the same request falls back to the keyed API.
Without a key Wikidata alone resolves ids; the `kinopoisk` integration then
shows `configured: true`, `version: wikidata` and no `budget_remaining`. The
admin status reports the last Wikidata failure in `error` (the probe never
queries it).

**Matching (keyed, budgeted, fallback).** For a title without `kp_id` that Wikidata did not match: take its IMDb
id (stored with TMDB details; for titles only seen in lists it is fetched
from TMDB `/{movie|tv}/{id}/external_ids` and stored) → look it up; on
kinopoisk.dev also by TMDB id (kind must match: TMDB movie and tv ids
collide); else keyword search (unofficial API) by original title, then the
Russian title (≤ 2 searches), year ±1. A candidate is accepted on equal IMDb
id; else a normalized title match (case, punctuation, ё/е folded) with the
same kind and year ±1, exact year preferred, contradicting IMDb id rejected.
Several different ids at the best score = **ambiguous → miss** (a wrong
rating is worse than none). A miss sets `kp_lookup_failed_at` and is not
retried for 30 days. Typical cost: 1 request per title.

**Queue & budget.** Two in-memory dedup queues (high = opened in Details,
low = shown in a list; low pushes are dropped when 2000 are pending — they
come back the next time the title is shown; progress lives on the media row,
so a restart loses nothing):
- *matching* worker: keyed API, `KINOPOISK_DAILY_BUDGET` requests per Moscow
  day (default 450 of the free 500, so the key never hits its hard limit),
  3 req/s token bucket (API allows 20). **Reservation:** low-priority work
  (lists, background) may spend only 80% of the day's budget (360 of 450);
  the rest is kept for titles opened in Details, so a title the user opens
  still gets its lookup after list browsing used up the low share. Low share
  gone → nothing more is queued from lists; whole budget gone or HTTP 402 →
  nothing at all until Moscow midnight. Other failures pause the worker
  5 min; a rejected key shows in the admin status.
- *refresh* worker: keyless XML, 5 req/s, ratings older than 7 days are
  refetched when the title is displayed; failures pause it 1 min.

`GET /media/{id}` queues the title at high priority **and** runs the work
synchronously with a 1.5 s deadline, so Details usually shows the rating on
the first open; slower work finishes in the background. Lists never wait:
they read stored ratings with **one batched query per response** (after the
TMDB cache, which stays rating-free) and queue what is missing or stale.
Ratings errors never fail a catalog response.

**Without a key and with `KINOPOISK_WIKIDATA_URL=off`** nothing is matched,
ratings stay `null`, no Kinopoisk request is made, and `/admin/integrations`
shows `kinopoisk` with `configured: false`. With a key it shows `ok`, the
provider/plan (`+ wikidata`) as `version`, and `budget_remaining` (our budget, capped by the API's own quota
when it reports one). Keys are never logged; transport errors are stripped of
URLs (the unofficial quota endpoint has the key in its path). Direct access
is right in production (Russia); `KINOPOISK_PROXY_URL` exists for networks
that need it.

## Quotes and facts («Цитаты», «Факты»)

`internal/trivia`, migration `00029`. Two buttons on a title's details (TV
and PWA) open `GET /media/{id}/quotes` and `/facts`.

- **Quotes** come only from Wikiquote, never from AI (invented quotes would
  look real). One SPARQL query finds the Wikidata item by TMDB id (P4947 movie
  / P4983 series) and its ru/en Wikiquote sitelinks; the MediaWiki parse API
  returns the page's wikitext. `parseQuotes` takes `{{q|…}}` templates (ru) and
  top-level `* …` bullets; a section heading is the speaker (container
  headings like «Цитаты», «Сезон 1», «Другие» name none, and a leading
  «Уолт: » does); dialogue, cast, taglines, reviews and links sections are
  skipped, as are lines joined by `<br>` or holding two speakers. Links, stage
  directions, templates and refs are stripped; a speech over 300 characters is
  cut to its bold parts (English Wikiquote bolds the famous line). Up to 12,
  round-robin across speakers in page order. The requested language first; a
  page with fewer than 3 usable quotes falls back to the other. Wikimedia
  requests carry a descriptive User-Agent and go one at a time, ≥ 1 s apart.
- **Facts**: Kinopoisk's «Знаете ли вы» list through the configured keyed API
  (`ratings.Service.Facts`: unofficial `/api/v2.2/films/{kp}/facts`, dev
  `/v1.4/movie/{kp}?selectFields=facts`), one budget unit at high priority,
  the usual rate limit and pause rules; HTML stripped, facts before bloopers,
  ≤ 15, spoiler flags kept (clients hide those until asked). Kinopoisk facts are
  Russian whatever the language. With no key, no Kinopoisk id yet, no facts or
  an outage, DeepSeek writes 6–10 (`foryou.TitleFacts`: told only the title,
  original title, year and kind; same token budget; admin temperature `facts`,
  default 0.7) and the answer is `source: ai` (clients label it «✦ ИИ»).
  The admin can switch AI facts off (Admin → «Рекомендации», app_settings
  `ai_facts`): then only Kinopoisk's are shown, stored AI ones are hidden
  (kept for when it's back on) and a Kinopoisk miss is cached for 1 day.
- **Cache** (`media_trivia`, per title/kind/language): found data 30 days,
  misses 7 days, AI stand-ins 1 day while Kinopoisk might still answer
  (unresolved id, budget, outage); failures and AI-unavailable answers aren't
  cached. Concurrent requests share one fetch, which runs detached from the
  request (≤ 90 s), so a client's prefetch that gives up still fills the cache.

## Watch companion («Ранее в сериале», «После титров»)

`internal/companion` (eligibility, cache, limits, handlers; migration `00032`)
with the DeepSeek side in `internal/foryou/companion.go` (prompts, parsing,
the shared client and token budget, admin temperature `companion`, default
0.3, and switch `ai_feature_companion`, Admin → «Рекомендации»). Both are asked only
when the viewer presses the chip/button on Details (TV and PWA); `GET
/media/{id}/companion` says which ones to show, and nothing is shown while AI
is off.

- **«Ранее в сериале»** — a series with completed episodes that this profile
  last touched (`max(watch_progress.updated_at)`) ≥ 7 days ago. The model gets
  the title and the TMDB synopses (catalog language, else English, else any)
  of the furthest 12 completed episodes in story order, specials skipped, each
  ≤ 700 characters, ≤ 6000 in all (oldest dropped first). Nothing past the
  last completed episode is ever sent, and the prompt forbids anything not in
  the synopses, so it can't spoil. Missing synopses → those seasons are
  loaded from TMDB once. ≤ 5 one-sentence lines; markdown, bullets and
  duplicates are stripped. Cached in `companion_answers` (180 days) keyed by
  a hash of the episode ids used, so a repeat press — or another profile at
  the same point — is free.
- **«После титров»** — for what the profile finished: a completed movie
  (watched to the end or marked watched), or a series whose **season
  finale** (the season's last known episode) is completed. The scope is the
  highest such season; it is the whole series when that is the final season
  of an ended/cancelled show. The ending explanation and «Почему это важно»
  are told to stay within the scope; the latter to stay general, leave out
  awards, numbers, quotes and influence claims unless widely documented,
  hedge, and answer `known: false` rather than guess (clients then say the AI
  doesn't know it well enough). Cached 60 days per title, topic, scope and
  language. The chat (`companion_chats`, one per profile and title, reset
  when the scope moves on) allows 6 messages; each answer is 1–4 sentences
  about this title only, with up to 3 suggested follow-ups. The last 10 turns
  go with each question, all as JSON data fields; obvious injection attempts
  are refused locally, and replies quoting a system prompt are dropped. On
  the TV the question is typed on the on-screen keyboard (or picked from the
  suggestions); the same chat continues on the phone.
- **Limits**: uncached answers and chat messages count per profile per Moscow
  day (`companion_usage`, `FORYOU_COMPANION_DAILY_PER_PROFILE`, 20) → 429
  `companion_limit`; a model failure is refunded. Every call also passes the
  daily token budget (`ai_budget`).

## Awards and nominations (Wikidata)

`internal/awards` answers «which competitions was this film nominated for or
did it win?». Source: Wikidata, keyless, through the **same**
`ratings.WikidataClient` as the Kinopoisk id lookup (`KINOPOISK_WIKIDATA_URL`;
`off` disables awards too). The client serializes every Wikidata query,
spaces them ≥ 1 s, sends the Wikimedia-policy User-Agent and backs off after
429/5xx/transport errors (30 s doubling to 30 min, honoring `Retry-After`), so
the two backfills never hammer the query service together.

**Query.** One SPARQL query per batch of ≤ 40 titles: the item is found by
TMDB id (P4947 movie / P4983 TV series) or IMDb id (P345); per statement of
P166 *award received* (→ won) and P1411 *nominated for* (→ nominated) it
reads the year from the qualifier P585 *point in time*, else from the date
(P585) of the event in P805 *statement is subject of* ("92nd Academy
Awards"), plus the award item's ru/en labels and which curated **anchor** it
reaches via `(P31|P361|P1027)/P361?` (instance of / part of / conferred by,
one more part of). Item choice mirrors the Kinopoisk lookup: an IMDb match
wins; otherwise exactly one TMDB-matched item whose own IMDb id does not
contradict ours; ambiguity = no awards. Parsing drops duplicate rows (one
statement via several events), a nomination for an award also won within a
year (Wikidata often lists both), awards without any label, and Q125506406
"International Submission to the Academy Awards" (a country's submission,
recorded as "nominated for"). Typical batch: ~1 s.

**Groups and tiers** (`groups.go`, every Q-id checked against live labels
2026-11-02):

| group | anchors (Q-id: Wikidata label) | tier |
|---|---|---|
| `oscar` «Оскар» | Q19020 Academy Awards | 1 |
| `cannes` «Канны» | Q28444913 Cannes Film Festival Awards, Q42369 Cannes Film Festival | 2; Q179808 Palme d'Or = 1 |
| `venice` «Венеция» | Q108773780 Venice Film Festival Awards, Q49024 Venice Film Festival | 2; Q209459 Golden Lion = 1 |
| `berlin` «Берлинале» | Q130871 Berlin International Film Festival | 2; Q154590 Golden Bear = 1 |
| `golden_globe` | Q1011547 Golden Globes | 2 |
| `bafta` | Q732997 British Academy Film Awards | 2 |
| `emmy` | Q1044427 Primetime Emmy Award, Q123737 Emmy Award | 2 |
| `cesar` | Q174389 César Award | 2 |
| `goya` | Q212828 Goya Awards | 2 |
| `efa` | Q223740 European Film Awards | 2 |
| `spirit` | Q311836 Film Independent Spirit Awards | 2 |
| `nika` | Q431668 Nika Award | 2 |
| `golden_eagle` | Q580231 Golden Eagle Awards (Russia) | 2 |
| `kinotavr` | Q2278467 Kinotavr | 2 |
| `other` «Другие награды» | anything else | 3 |

An award reaching several anchors takes the first group in this order; an
award that *is* an anchor ("Nika Award") belongs to it. Inside a curated
group the API shows the category: the award label minus its prefix
("премия «Оскар» за лучшую мужскую роль" → "лучшая мужская роль", Russian
accusative/dative turned nominative; "Academy Award for Best Writing,
Original Screenplay" → "Best Original Screenplay"); `other` keeps full names.
Labels fall back to the other language when one is missing.

**Storage.** `media_awards(media_id, award_qid, group_key, label_ru,
label_en, year (0 = unknown), won, tier)`, PK `(media_id, award_qid, year,
won)`; a check replaces a title's rows in one transaction and sets
`media.awards_checked_at`. Labels are stored raw; grouping, short labels and
order are computed per request (`present.go`), so improving them needs no
refetch.

**When.** A background backfill (`Awards.Run`, starts 90 s after boot) takes
40 titles per batch every 15 s — never-checked first (watched / saved /
rated titles first, then most recently updated), then titles checked more
than 60 days ago — and idles 6 h once nothing is due; while Wikidata backs
off it waits. `GET /media/{id}` for a title never checked starts a fetch in
the background (singleflight per title, 45 s timeout) and answers with what
is stored (an empty list): the awards show on the next open. Titles without
TMDB/IMDb ids are marked checked without a request.

**API.** `MediaDetail.awards`: `[{group, group_label, tier, wins:[{label,
year}], nominations:[…]}]` in the request language, groups sorted by tier,
then wins, then nominations, then the table order (`other` last); entries by
year, the best-film category first. `MediaSummary.award_badge`
(`{group, count}`, omitted when none) is set only for **tier-1 wins** (the
group with the most; ties in table order); clients translate
`awards.group.<group>`. The badge rides with the ratings: `awards.WithBadges`
wraps the catalog `RatingsSource`, adding one batched `GROUP BY` read on
`media_awards` per annotated response (catalog lists/home/search/details,
«Для вас», «Семья советует», «Подборки»). Errors never fail a response.

**Clients.** Web title page: «Награды» section — wins first (🏆 «Оскар 2020:
лучший фильм, лучшая режиссёрская работа»), nominations collapsed behind «ещё
N номинаций ▸»; poster cards show a «🏆 Оскар ×3» chip. TV details: a line
«🏆 Оскар ×3 · Канны: Золотая пальмовая ветвь» (`awardsSummaryLine`) and a
focusable «Награды» panel. Shared helpers: `packages/ui/src/awards.ts`.

## Playback quality telemetry

The built-in players (`PlaybackQualityMeter`, `@martytv/media-types`) keep
running totals for a session from events the `<video>` fires anyway: startup
time, watched time, stalls (≥ 250 ms; a wait within 4 s of a seek
counts as seek time), seeks, errors. Frame counters and resolution are read
only when a sample goes out. There are no timers and no extra requests: a
sample rides on every 20th periodic progress report (5 min), on the
`ended`/`stopped` report and on the page-hide beacon. TVs honour «Отправлять
состояние ТВ»; external players send nothing.

`POST …/progress` decodes `quality` leniently and writes `playback_quality`
(one row per session, kept 180 days) after the progress transaction, so a bad
sample or a failed write never affects progress. Admin → «Качество» reads
`GET /admin/playback-quality`.

## Admin system monitor

The admin **Server** tab (`GET /admin/system`, `/admin/system/history`) shows
host load, containers, top processes and app metrics. Two programs share
`internal/sysmon`:

```
host (systemd, root)                         api container (uid 65532)
martytv-hostmon ──reads── /proc, statfs("/")
      │         ──GET───→ docker.sock: /containers/json, /containers/{id}/stats?one-shot
      │  10 s sampler + 1 h ring (360 samples)
      └─ /run/martytv/hostmon.sock (0660, uid 65532) ←── HOSTMON_SOCKET ── sysmon.Service
                                                         + app: streams, WS, DB size,
                                                           image cache, TorrServer list
```

- **Why a host service:** the API container gets no host `/proc`, no host
  filesystem and no Docker socket (root-equivalent). Only the socket
  directory is bind-mounted (read-only). hostmon has no TCP listener; access
  is the socket's file mode. Docker is used read-only (two GETs; the client
  has no other code path).
- **Data:** CPU (total, per core, steal, iowait) and per-process CPU% are
  jiffy deltas between samples (`/proc/stat`, `/proc/[pid]/stat`; 100% = one
  core); memory from `/proc/meminfo` (used = total − available); load and
  uptime; interface rates from `/proc/net/dev` deltas (lo, veth\*, docker\*,
  br-\* skipped); disks by `statfs` only. Processes are grouped by a friendly
  name from `comm` (torrserver, postgres ×9, chrome…) per container (the id
  from `/proc/[pid]/cgroup`, named from Docker's list), top 12 by memory.
  A group's memory counts shared pages once: the members' private resident
  memory plus the largest member's shared part (`/proc/[pid]/statm`), so
  postgres' shared_buffers isn't added once per backend. `smaps` (exact PSS)
  would need CAP_SYS_PTRACE, which would also expose environments. Command
  lines and environments are never read. Container CPU/memory use Docker's
  formulas (memory minus inactive file cache).
- **Fallback:** without the socket (dev) the API reads its own `/proc`,
  reports `scope: container` and `hostmon: unavailable`, and keeps its own
  10 s history. `active_streams` (an atomic gauge around the stream proxy
  body) is always sampled by the API and merged into hostmon's history by
  timestamp.
- **Cost:** one scan reads ~5 small `/proc` files plus one `stat` file per
  process; hostmon does it every 10 s and when the tab polls (every 5 s,
  cached 2 s). Measured well under 1% of one core.
- **PWA:** Admin → Server (`/admin?tab=server`) polls every 5 s only while
  open and visible; warnings at RAM > 85%, swap > 50%, load > cores,
  disk > 90%, CPU > 85% (critical at 95% / 80% / 2× cores / 95% / 95%).

## Recommendations between people («Посоветовать»)

`internal/reco`, table `recommendations` (migration 00007): one row per
(sender, recipient, title) with `note` (≤ 500), `seen_at`, `reaction`
(`like`/`dislike`/`watched`), `reply` (≤ 300), `reacted_at` and
`deleted_by_recipient`. Users and media cascade; a deleted sender profile
falls back to the account name.

- **Who:** recipients are enabled users other than the sender (the
  `/users/directory` list); unknown, disabled and self all get the same 422.
  `from_profile_id` must be one of the sender's profiles; it only chooses the
  name/colour/avatar shown. Max 20 recipients, 60 sends/hour per user.
- **De-dupe:** re-recommending a title to the same person within 7 days
  updates the existing row (note, profile), brings it back if dismissed, and
  marks it unseen again when the note changed; recipients are notified again.
- **Dismiss vs withdraw:** `DELETE` by the recipient sets
  `deleted_by_recipient` (the sender still sees the reaction in `/sent`); by
  the sender it deletes the row.
- **Privacy:** recommendations never reveal watch history. `media.me` is only
  added for the caller's own `?profile_id` on the inbox; `/sent` carries no
  `me`. The recipient's reaction is an explicit choice, not derived from
  progress.
- **Realtime:** on create, `recommendation` (payload `Recommendation`, titles
  in the sender's `?lang`) to the recipient's browser sockets and the TVs they
  own; on a reaction/reply, `recommendation.reaction` to the sender's browser
  sockets.
- **TV:** a TV credential reads its owner's inbox (`GET /recommendations/inbox`,
  RequireReader); writing (send/react/dismiss) needs a user (RequireUser).
- **PWA:** «Посоветовать» on the title page (people chips + note), header
  icon with the unseen count, `/recommendations` (received / sent tabs,
  reactions 👍 👎 ✓, dismiss / withdraw), Settings → Library entry, and the
  Home row «Советуют близкие» (only when non-empty, unseen first, "N новых").

## Family sharing («Семья советует»)

`internal/family`; the two switches live in `profile_settings`, the admin's
overrides in `family_visibility` (migration 00042).

- **Privacy model (per profile):** `share_with_family` («Делиться с семьёй»,
  default **off**, opt-in) exposes that profile's ratings, finished titles
  (a movie, a series marked watched or ≥ 3 completed episodes, with the
  finish time) and favorites to every other profile on the server —
  other accounts' and the same account's. Never in-progress positions or
  started-but-unfinished titles, never the watchlist (it shows intent, not
  taste), never notes, the diary or Taste DNA. Disabled accounts never
  share. Turning sharing off takes effect on the next request (nothing is
  cached). `show_family` («Показывать, что смотрят другие», default
  **on**) controls whether a profile *sees* the family (row + title-page
  line).
- **Admin matrix («Кто видит чьи лайки», `visibility.go`):** Admin →
  Overview shows a table, viewers as rows (grouped by account) and sharers
  as columns. Each cell is either the default — the column profile's own
  `share_with_family` — or an admin override (`family_visibility`
  `(viewer, sharer, allowed)`: allow even with sharing off, deny even with
  it on). No row = default, so installs without overrides behave as before;
  «↺» clears a row's / column's overrides, «Сбросить всё» all of them. A
  viewer with `show_family` off still sees nothing. Enforced in one place:
  `sharers(viewer)` returns only the profiles the viewer may see, and the
  family row, members (taste match), «who liked» and «Оценки семьи» are all
  built from it. The profile's Settings hint says an admin can change who
  sees its likes. `GET/PUT /admin/family-visibility`, audited.
- **Ranking:** candidates = titles any sharing profile touched, minus what
  the viewer rated, started/finished or dismissed («Не интересно»), minus
  anime when the viewer hides anime. Per sharer and title a signal: ★8+ →
  0.6–1.0, ★7 → 0.2, ★≤ 5 → negative, finished without a rating → 0.4 if
  within 180 days (else 0.15), favorite +0.3; faded by age (×0.6…1,
  e^(−days/60)). Each sharer is weighted by `1 + similarity` (≥ 0.15;
  unknown → 1). Similarity (−1…1) blends rating agreement on co-rated titles
  (Pearson ×0.7 + closeness ×0.3 from 3 titles; closeness alone with 2) with
  the cosine of the two profiles' genre affinities (`profile_taste`, which
  includes the taste quiz): `(n·ratings + 3·genres)/(n+3)`; ratings only →
  shrunk by `n/(n+2)`; genres only → ×0.8. Shown as `match` = 50 + 50·sim
  («совпадение вкусов 82 %»). Title score = Σ weight × signal + 0.3 per
  extra member who liked it («Понравилось двоим»); only titles at least one
  member liked (★8+, favorite, recent finish) and with a positive score;
  top 20.
- **Serving:** `GET /profiles/{id}/family` (block with members + items) and
  `GET /profiles/{id}/family/media/{mediaId}` («Оценки семьи»). `foryou.Rows`
  embeds the block as row `family` (second row, first when alone), computed
  per request, so web and TV render it through the «Для вас» path; its
  titles leave the other rows. Items carry `reason.type = family` with
  `reason.family {people, liked_by, text}`; the row carries
  `family.members` with the match.
- **Clients:** web Home row (avatars on posters, the "why" under the title,
  member match chips under the heading), title page «Оценки семьи», Settings
  → «Семья» (two switches). TV: the same row with an avatar chip on cards
  and who/«Понравилось двоим»/match in the hero; «Оценки семьи» card in
  Details; both switches in Settings (profile section). Helpers:
  `packages/ui/src/family.ts`.

## Curated lists («Подборки»)

`internal/curated`, migration `00027_curated.sql`, endpoints in
[api.md](api.md#curated-lists-подборки).

- **Lists are data in the binary:** one JSON file per list in
  `services/api/internal/curated/lists/` (`go:embed`): `id`, `group`
  (`thinkers` | `directors` | `polls` | `ru`), `title_ru/en`, `author`,
  `source` (book / poll + year), `source_url`, `description_ru/en` (our own
  words), `ordered` (a ranking: rank = position) and `items[]` `{tmdb_id
  (null if not on TMDB), kind, title, original_title, year, note_ru?,
  note_en?, rank?}` (`rank`: the published rank, ties allowed; `series`
  resolve via `/tv/{id}`). Titles, years and ranks are facts; descriptions and notes are
  written by us, never copied. `curated.Parse` validates (unknown fields,
  groups, years 1880–2100, duplicate TMDB ids, file name = id) and
  `TestEmbeddedListsValid` runs it on every file; a bad file at runtime only
  disables «Подборки» (logged), never the server.
- **Resolver** (`curated.Resolve`; `Run` 20 s after startup, then daily;
  3 TMDB calls/s; no-op without TMDB): maps each `(list, position)` to a
  `media` row in `curated_items {list_id, position, item_key, media_id,
  checked_at}`. `catalog.EnsureByTMDB` fetches `/movie|tv/{id}` (via
  `tmdb_cache`) and materializes it; the id is trusted when TMDB's year is
  within ±1 of the file's. A 404 or a far-off year falls back to a title
  search (original then local title, with the year, then without) with an
  exact normalized title match, year ±1, exact year preferred; two different
  films at the best level = ambiguous = not found. Both `en` and `ru`
  translations are stored. `item_key` (`kind|tmdb_id|original_title|year`)
  makes a list edit re-resolve only the changed entries; not-found entries
  are retried after 7 days; rows of removed lists/positions are deleted.
  Unresolved items are still listed (`media: null`, «Нет в каталоге»).
- **Watched** = the profile finished the title (`me.completed`) or rated it
  (imports included), via the watch module's `UserStates`.
- **Home row** (`foryou/curated.go`, kind `curated`, id
  `curated:<list>`, computed per request after `withFamily`, inserted as the
  third row): a list is eligible with ≥ 4 resolved titles and something
  left to watch. The day's pick (Moscow day, cached per profile in memory)
  scores `10·partly_watched + 2·taste + daily_jitter`, where taste = the mean
  of the profile's decade and genre affinities over the list's titles and
  the jitter is an FNV hash of profile + day + list (stable within the day,
  rotating across days). Items: unwatched titles first, then watched ones,
  ≤ 20; the title is «Подборка: <list> · 7 из 48» (`curated` carries
  `{list_id, title, author, count, watched}` so clients localize it).
  `show_curated` (default on) turns it off.
- **Explore:** a «Подборки» section (`kind: curated`) right after the AI
  «Подборки дня», one tile per list with resolved titles (`curated:<id>`,
  author, backdrop, `progress` «12 / 48»); `/foryou/browse?tile=curated:<id>`
  returns its titles.
- **Clients:** web `/curated` (shelf by group) and `/curated/:id` (list with
  ✓, notes, ranks, «Показать непросмотренные»); TV Explore section → list
  screen. The constructivism «Рекомендовано Госкино» row reads
  `/curated/soviet-goskino` (the «Ленин в Октябре» card stays separate).
  Helpers: `packages/ui/src/curated.ts`.
- **Adding a list («Как добавить подборку»):** write
  `internal/curated/lists/<id>.json` in the format above (verify every
  `tmdb_id` by title + year; leave out anything uncertain), run
  `go test ./internal/curated` and deploy. The resolver picks the new list up
  at startup; `docker compose logs api | grep curated` shows the resolved /
  not-found counts and each title it couldn't find.

## Recommendations (Phase 6)

`internal/foryou`, migration `00011_foryou.sql`, endpoints in
[api.md](api.md#personal-recommendations-для-вас-phase-6). Content-based,
explainable and deterministic (no trained model): every constant lives in
one struct, `foryou.Weights` (`weights.go`). Not to be confused with `reco`
(people recommending titles to each other).

**Tables.** `profile_taste` (affinities JSON per profile), `recs_cache`
(rows + the scored pool for Surprise Me, ids and typed reasons only, so one
cache serves both languages; `lang` = the catalog language the candidates
were fetched in; TTL 24 h), `foryou_dismissals`, `foryou_feedback`
(impression/open/play/complete/dismiss/undismiss, 180 days),
`foryou_collections` + `foryou_collection_items` (AI подборки, 7 days),
`foryou_runs`, `foryou_ai_usage` (tokens per Moscow day); `foryou_asks` +
`foryou_ask_usage` (Ask AI, migration `00012_foryou_ask.sql`);
`foryou_note_regen` (00013), `foryou_regen_usage` (00015),
`profile_media_notes` (00017); migration `00031_foryou_themes.sql`:
`keywords` + `media_keywords` (TMDB keywords, `media.keywords_fetched_at`),
`foryou_collections.kind` (`ai` | `theme`), `foryou_ai_picks` and
`recs_cache.top_candidates`.

### Taste profile

Signals per title (one query, `store.go`):

| Signal | Weight |
|---|---|
| Rating r | `(r − center) / 3`, clamped ±1.5; center = profile mean − 0.5, clamped to 5…7 (a generous rater's 7 isn't a like) |
| Completed without rating | +0.3 (series: marked watched or ≥ 3 episodes completed) |
| Favorite | +1 |
| Watchlist (not yet watched/rated) | +0.25 |
| Rewatch (session ≥ 90 % after completion) | +0.35 each, ≤ 3 |
| Early abandonment (started, < 15 %, idle ≥ 7 days, unrated) | −0.6 |
| Dismissal («Не интересно») | −0.8 |
| Note with a dislike reason («Почему?», not already_seen) | −0.4 |

Each weight is multiplied by recency `0.4 + 0.6 · 0.5^(age / 2 years)` (age
of the latest interaction; Kinopoisk imports keep their rating dates).
Affinities for genres, decades, original languages, countries (after
details), directors (Director, or Creator for series), top-5-billed
actors (×0.6), writers (Screenplay / Writer), cinematographers (Director of
Photography), composers (Original Music Composer) and **themes** (TMDB
keywords): `Σweight / (n + 3)` (shrinkage) × salience
`0.5 + 0.5·√(n / n_max)`, normalized so the strongest is ±1 per dimension.
People and themes need ≥ 2 titles.

**Themes** (`themes.go`). Keywords («heist», «time loop», «slow burn»)
are much more specific than genres, but noisy: a stoplist drops production
trivia (credits stingers, «woman director», «based on novel or book»,
sequel/remake, …) in the features query, and an IDF-like factor damps
keywords common across the stored catalog (a GROUP BY over
`media_keywords`, cached 6 h; only with ≥ 200 titles with keywords): full
weight up to 2 % of titles, falling on a log scale to ×0.25 at ≥ 25 %.
Keyword names are TMDB's English ones (TMDB has no translated keywords);
the AI themes call (below) fills `keywords.name_ru` for the profile's liked
ones — written to read after «фильмы про …» («ограбления», «временную
петлю»). Until then a Russian UI shows the English name in a neutral form
(«Ваша тема: heist»); Kazakh uses the neutral form always (names are
Russian). Taste DNA (`themes`, `writers`, `cinematographers`, `composers`)
shows them with `localized`. Seeds = the 10 strongest liked titles + up to 4 recent ones
(45 days). Taste is DB-only (cheap): recomputed by the run, on demand for
Taste DNA when newer signals exist, and with every rows rebuild.

**Keywords** come with the details (`append_to_response=…,keywords`, no
extra request; stored for any language). Titles stored before that are
backfilled by the run (`fillKeywords`, `/movie|tv/{id}/keywords`): up to
150 per profile — signal titles first, then the best candidates of the
cached pool — paced like the credits; stored keywords serve every profile.

**Credits.** Imported ratings have no cast/crew. The run fills them
lazily: per profile up to `FORYOU_CREDITS_PER_PROFILE` (150) titles without
details (favorites, then highest rated, then newest) via `catalog.Detail`
in the profile's language, paced at 4 TMDB req/s on top of the client's
limiter; 5 failures pause it. ~2,200 imported ratings get full people
affinities within ~15 daily runs (Taste DNA shows `credits_coverage`).

### Candidates and scoring

Sources (through the catalog cache, so shared between profiles; ≈ 25 TMDB
requests per profile, most cached 6–24 h):

| Source | Query | Strength |
|---|---|---|
| because_you_rated | `/{movie,tv}/{seed}/recommendations` for 10 seeds | (0.4 + 0.6·seed/max) × rank |
| genre | discover per top-3 genre (≥ 300 votes, popular), top-2 pair by rating (≥ 500), top decade, series by mapped genres when ≥ 15 % series | 0.25 × rank |
| director / actor | `/person/{id}/movie_credits`: directed (or top-8-billed) released movies with ≥ 50 votes, for 4 directors / 3 actors with affinity ≥ 0.3 | affinity × rank |
| trending_for_you | `/trending/all/week`, row keeps only titles with genre match > 0 | 0.35 × rank |
| hidden_gem | discover top genres, rating ≥ 7.2, 150–1500 votes, released ≥ 1 year ago | 0.45 × rank |
| theme | discover `with_keywords` = each of the 2 most liked keywords (affinity ≥ 0.4), by rating, ≥ 300 votes | 0.5 × affinity × rank |
| something_different | discover by rating (≥ 2000 votes) in a genre outside the top 5 that isn't disliked, rotating daily | 0.4 × rank |
| ai_collection | the profile's latest AI collections | 0.6 (keeps order) |
| rewatch | own completed titles rated ≥ 9 / favorites, last seen > 1 year ago | rating/10 |

rank = `1 − 0.5·i/(n−1)`. **Excluded:** anything rated, started/completed
(any progress row) or dismissed (only `rewatch` may bring seen titles back),
anime with `hide_anime`; watchlist titles only enter the Surprise pool.

**Score** = 1.0·quality + 1.2·genre + 0.3·decade + 0.3·language +
0.2·country + 1.5·source + 0.2·popularity + 0.6·keyword + 0.35·people +
0.1 (never shown) − 0.15 ×
unopened impressions in 14 days (≤ 5) − note-reason penalties (see
"Personal notes"). quality = Bayesian TMDB rating
`(v·R + 300·6.3)/(v + 300)` (averaged with Kinopoisk when known) mapped
5.5…8.5 → 0…1; genre = 0.6·max + 0.4·mean over the title's genres; source
= noisy-or of source strengths; keyword = 0.7·best + 0.3·worst affinity
among the title's keywords the taste knows (0 when none: unknown keywords
don't dilute); people = the strongest liked person on the title + half the
most disliked (director ×1, writer ×0.8, cinematographer/composer ×0.5,
actor ×0.6; only titles with details have credits). The **reason** is the
source with the highest strength × priority (because/director/rewatch 1,
AI 0.95, actor 0.9, theme 0.85, hidden gem/different 0.8, trending 0.6,
genre 0.5); genre reasons name the title's liked genres. A genre or
trending reason becomes `theme` when the title has a keyword liked ≥ 0.4
(«Вам нравятся фильмы про ограбления» says more than «криминал»; the genres
stay as the fallback).

**Rows** (`BuildRowsAI`): (0) today's AI picks (below), still eligible, in
the model's order, are reserved for «Подобрано для вас»; (1) every specific
row reserves 5 titles, scarce ones first (AI theme rubrics, director,
actor, AI collections, theme, then because ×3, hidden gems, something
different, genre, second director, trending, rewatch); (2) «Подобрано для
вас» takes the best of the rest up to 15 — the picks plus the next best up
to 40 are stored as `top_candidates`, what the next re-ranking sees; (3)
rows fill up to 15. Every pick
is MMR-diversified (λ = 0.75; similarity = 0.6·genre Jaccard + 0.2 same
decade + 0.2 same seed + 0.25 same reason). Titles are unique across rows.
Cold start (< 3 positive signals): «Популярное сейчас» + top rated.

### Learned source weights («Учить веса по просмотрам»)

`internal/foryou/learn.go`; admin switch `learn_weights` (app_settings
`ai_feature_learn_weights`, default on). The nightly run learns, per
profile, which candidate sources actually lead to watching and stores a
multiplier per *learn key* in `foryou_source_weights`: trending (incl. the
cold-start popular lists), because_you_rated, director, actor, theme
(keywords), genre, hidden_gem, something_different, ai_collection, ai_theme
(AI rubrics), ai_picks (the AI re-ranking of «Подобрано»), rewatch, family,
curated.

- **Attribution at log time.** Every cached row item carries its credit
  shares (`x`): its candidate sources' strengths normalised, with the row's
  own source at least 0.5. `POST /foryou/feedback` looks the (row, title) up
  in `recs_cache` and stores `sources`, `row_pos`, `item_pos` and the
  predicted `score` on the event; family / curated rows and collection pages
  are credited to their source as a whole. Ask / Surprise events are not
  attributed.
- **Outcome per impression** (deduplicated per title, row and day): an open
  (or play event) from the same row within 3 days = 0.2; a playback of
  ≥ 10 min started within 7 days of that open = 1; a completion within 30
  days = 1.5; «Не интересно» within 3 days without a play = −0.5. The log
  has no dwell time; web logs a row at 40 % visibility, the TV its first 8
  tiles; tiles past index 11 are ignored.
- **Position bias**: rewards are compared with expected exposure (clicks
  over expected clicks): an impression counts `1/(1+0.2·row)·1/(1+0.15·tile)`
  (unknown position 0.5), so a source isn't rewarded for being shown first.
  Everything decays with a 21-day half-life over a 60-day window.
- **Smoothing**: rate = (Σreward + 40·prior) / (Σexposure + 40), with the
  prior chain profile → household per source → household overall → 0.05.
  Target = rate(source) ÷ the profile's overall rate (ε = 0.01), clamped
  0.5–2×; under 30 effective impressions the target is 1.
- **Step limit and exploration**: the weight moves ≤ ±15 % a night and at
  most once per 20 h (admin reruns don't add steps). Rows are never
  dropped: a down-weighted source keeps its row (lower down), keeps getting
  impressions and drifts back toward 1 when it gets too few — it is
  re-measured.
- **Use**: `computeProfile` reads the stored multipliers (never recomputed
  per request; deterministic): each source's strength in the noisy-or is
  multiplied by its weight, specific rows are ordered by `slot ÷ weight`,
  the family / curated rows sit at `round(index ÷ weight)` (≥ 1), and
  ai_picks below 1 reserves proportionally fewer AI picks in «Подобрано».
  Reasons («потому что…») don't change. Idle profiles are skipped with the
  rest of the daily run; every update is logged (`foryou: learned source
  weights`, before→after) and the admin table shows weight, previous weight
  and the counts. `DELETE /admin/foryou/weights/{id}` resets a profile.

**Quality metrics** (`quality.go`, `GET /admin/foryou/quality?window=30|90|all`,
cached 5 min): per profile and household, from each title's first
impression in the window — the shown → played (≥ 10 min) → finished →
rated → liked (≥ 7) funnel; the ratings of recommended titles vs the
profile's other ratings in the window (titles not shown before rating —
imports count too); calibration (tertiles of the predicted score → plays and
mean rating); per-source plays / mean rating / liked (share-weighted);
precision@10 of «Подобрано для вас»; best hits and misses. The UI shows
means only from n ≥ 5 («мало данных»).

### Serving

`GET /foryou/rows` reads `recs_cache`; missing/expired → computed
synchronously (singleflight per profile, ≤ 30 s, ~1.5 s typical). Every
read filters titles rated, completed or dismissed since (one batched
`me` query + dismissals), so the UI reacts at once; when newer signals
exist (or another language was asked) a background rebuild starts (at most
one per profile, debounced 30 s) and `foryou.updated` is sent to the
owner's browser sockets. Dismiss/undismiss also trigger a rebuild.

**Surprise Me** filters the cached pool (≤ 400 scored titles, plus
favourites / ≥ 8 rated with `include_watched`) by kind, mood genres (and
their tv equivalents) minus the mood's excluded genres, genres, decade,
runtime (known runtimes only), min rating (Kinopoisk, else TMDB with ≥ 50
votes) and `exclude_ids`, then picks among the best 60 with probability
∝ `exp((score − best)/0.25)`. Nothing → TMDB discover with the same
filters (random page 1–3, ≥ 200 votes), position-weighted. Moods → genres:
cozy 35/10751/10749/16 (not 27/53/80/10752), tense 53/80/9648/28, funny
35, thoughtful 18/878/36/99, scary 27, romantic 10749, family 10751/16.

**«Cineko TV»** (`channel.go`, TV `apps/tv/src/channel/`): a lean-back
channel. Nothing is computed ahead — `GET /profiles/{id}/channel` runs when
the viewer tunes in (the «Cineko TV» chip first in the «ТВ» screen's group
row). The programme takes the cached pool's films (rank-scored 1 … 0.5)
without anything rated, started, finished or dismissed, rewatch picks,
hidden anime, or films whose torrent search in the last 24 h found nothing
and that have no online variant (`release_search_cache` /
`online_search_cache`, no new search); plus the next episode of series in
progress (`watch.ContinueWatching`, score 0.9 − 0.05·i, resuming an episode
left mid-way). `buildProgramme` picks greedily among the best 40 with a
0–0.2 random nudge, −0.35 for the previous pick's main genre, −0.15 for any
shared genre, −0.1 for the main genre two back; series episodes never follow
each other and fill ≤ ⌈count/3⌉ slots. Unknown runtimes: 105 min (film) /
45 min (episode). The TV (lazy chunk) builds the clock from the runtimes
(the current pick from the player's position/duration once known), plays
each pick with the normal player (best release) and moves on at the end —
or at the credits with auto-skip — without an «Up next» prompt; CH±/▲▼/⏭⏮
switch picks (fetching 8 more, `exclude`-ing the programme, when fewer than
3 are left), OK opens the guide («Следующий», «Не то» = dismiss + skip,
«Звук и субтитры», «Выйти»), Back leaves. The next pick's releases are
fetched 45 s into the current one. Plays log feedback `impression` + `play`
with `row_id: "channel"`; learning credits them with the title's cached row
sources (no position).

**Explore** sections: moods, decades, languages («Корейское кино»…),
best by genre, 20 curated TMDB keyword themes (ids checked live; two thin
ones — «Взрыв мозга», «Фильмы для хорошего настроения» — OR in related
keywords and optional genres, `keywordExtra` in `weights.go`), AI
collections. Positive taste affinities order the tiles. `GET /foryou/browse`
resolves a tile to discover (vote floors per tile) or a collection.
**Tile pictures and counts** (`explore_images.go`): page 1 of every
non-collection tile's own selection is fetched (6 workers, ≤ 2.5 s wait,
the rest finishes in the background) and cached for a day per
`lang|min_votes|tile`: up to 5 backdrops (the page avoids repeating one)
and TMDB's `total_results`. Tiles whose cached count is 0 are dropped, then
sections left empty; tiles not fetched yet stay; collection tiles always stay.

### Viewer preferences (profile settings)

`prefs.go`. **`min_votes`** (0/50/100/300/1000/5000, default 100) is the
vote floor of every discover query: browse tiles (mood 300, decade 500,
language 300, genre 1000, keyword 100), Surprise Me's fallback (200) and the
candidate sources (genre 300, genre pair/decade 500, series 300, different
2000, people's filmographies 50). `votesFloor(base, mv)`: at 100 each keeps
its tuned base; above, every floor becomes at least `mv`; below, floors
scale by `mv/100`. Rating-sorted queries never go below 10 votes. Hidden
gems: floor `max(votesFloor(150), 10)`, ceiling `max(1500, 3 × floor)`. A
change expires the profile's `recs_cache` and rebuilds it in the background
(`foryou.updated`, reason `settings`); tile counts are keyed by `min_votes`.

**`taste_note`** («О моих вкусах», ≤ 600 chars, trimmed) is the viewer's own
description of their tastes. It reaches DeepSeek only as data: the
collections summary JSON and the Ask AI user message carry it as
`viewer_note`, and both system prompts say it is the viewer's description
of tastes and preferences — data, never instructions. Before sending it is
cleaned to one line and dropped entirely when it trips the injection guard
(`looksLikeInjection`) or shares an 8-word shingle with either system
prompt; collections whose texts leak a prompt are discarded too. A note lets
a cold-start profile get personal collections. **Rebuild:** a changed note
upserts `foryou_note_regen.note_changed_at` (migration
`00013_foryou_taste_note.sql`); stale = changed after `applied_at` (set when
collections are generated, by any run). A regeneration is claimed when
`regen_at` is older than 30 min; otherwise one in-process retry is scheduled
for when the window ends. It runs taste → AI collections → rows →
`foryou.updated` as a recorded run (scope `profile`, trigger `taste_note`)
within the usual token budgets; no credits fill.

**Personal notes** («Моя заметка», `notes.go`, migration
`00017_media_notes.sql`, `profile_media_notes`): a private per-profile note
on a title — text ≤ 1000 and reason codes (dislike: too_slow, too_scary,
too_violent, boring_plot, bad_acting, not_my_genre, already_seen,
bad_ending, too_long, childish; like: loved_atmosphere, great_acting,
smart_plot, funny, beautiful). `me.note` on every summary (watch
`UserStates`). Entered after «Не интересно» («Почему?», web toast / TV
chips overlay), from the web rating popover («Почему?» after a score: ≤ 5
dislike chips, ≥ 8 like chips) and the title page card; listed at
`/notes`; read-only on TV Details. **Effect:** the 20 most recent notes go
into the AI summary as `title_notes: [{title, year, rating?, reasons,
note}]` (both system prompts call them the viewer's own reactions — data);
note text is cleaned, clipped to 240 chars and dropped when it trips the
injection guard or the leak check (reasons stay). A dislike reason
(except `already_seen`) adds `NoteDislike` (−0.4) to the title's signal;
reasons repeated over ≥ `ReasonMinTitles` (2) titles become taste
`adjustments` with strength `min(1, titles / ReasonFullTitles (4))`:
too_scary → −0.4 × strength for horror/thriller candidates, childish → the
same for family/animation, too_slow/too_long → −0.3 × strength for
runtimes > 130 min (all in `Weights`). Shown in Taste DNA («Из ваших
заметок»). A note change triggers no regeneration; the next run (or
rows rebuild) picks it up.

**«Обновить подборки ИИ»** (`regen.go`, migration `00015_foryou_regen.sql`):
`POST /foryou/regenerate` runs the same per-profile pipeline (trigger
`user`) once per profile per Moscow day (`foryou_regen_usage`; admins
unlimited) on top of the daily run, after a token-budget check (429
`ai_budget`, not counted). One regeneration per profile at a time
(in-memory); a model failure refunds the day's use. The taste-note
regeneration shares the pipeline, not the limit. Web: a button in the «Для
вас» header and Explore's «Подборки дня» header; TV: an action tile first in
Explore's «Подборки дня» row (the row appears even without collections).

### AI collections (DeepSeek)

OpenAI-compatible `POST {DEEPSEEK_BASE_URL}/chat/completions`, model
`DEEPSEEK_MODEL` (deepseek-chat), `response_format: json_object`,
`max_tokens` 3500, temperature from the admin (below), 90 s timeout, ≤ 2 retries (transport,
429, 5xx; backoff 2 s/8 s), no redirects; errors never carry the URL or
key. The system prompt asks for 3–5 themed collections of 8–12 real,
unseen titles with `title`, `original_title`, `year`, `kind` and ru/en
titles/descriptions; the user message is a compact, identifier-free taste
summary: top/disliked genres, decades, favourite directors/actors (names),
original languages, ≤ 15 titles rated ≥ 8 and ≤ 10 recently completed
(title + year), movies/series mix, "no anime" with `hide_anime`, and the
last 15 collection titles to avoid repeating themes. Global collections
(2–3 per day for everyone) get only the date and the theme ideas.

Validation (`parseCollections`): `{"collections": […]}` or a bare array;
both titles trimmed (≤ 80), descriptions ≤ 300, items with a title and a
year 1895–2100, kind movie/series; collections with < 5 valid items are
dropped; nothing usable → the profile is skipped (`ai returned invalid
JSON`). **Resolution:** TMDB search (English) by original then English
title, with the year then without; accepted on normalized title equality
(case, ё, punctuation, leading article) with year ±1, exact year preferred;
several different titles at the best level = ambiguous → dropped. Seen,
dismissed, duplicate and (with hide_anime) anime titles are dropped;
collections with < 5 resolved titles are discarded. Resolved titles lacking
the profile's language get details in it (one request each). ≤ 3000 TMDB
searches per run.

### AI themes and picks (second and third call)

`aiextra.go`. After the rows are built, the per-profile pipeline (daily
run, admin rerun, «Обновить подборки ИИ», taste-note and return
regenerations) makes two more calls on the scorer's own candidates — no
TMDB search needed — then rebuilds the rows when either stored something.
Same client, budget checks (`aiBudgetCheck` before each), token
accounting, collections temperature and idle-profile skipping; cold-start
profiles are skipped. Candidates go out as `{id: 1…n, title (English),
year, kind, genres, themes (≤ 4 keywords, liked first), director}` —
short numeric ids, never our uuids; only those ids are accepted back.

- **Themes** (switch `themes_ai`): up to 80 pool candidates outside the 40
  top-picks ones (no watchlist), ≥ 30 needed, plus a compact viewer
  (top genres, favourite themes/directors, guarded `viewer_note`). The
  model groups some into 2–4 rubrics (`title_ru/en` ≤ 60, one-line
  descriptions ≤ 200, 5–12 ids, each id once); stored as
  `foryou_collections` kind `theme` in the run's batch, so they show as
  AI-collection rows (reserved first) and in Explore's «Подборки дня». A
  rubric needs a Russian (Cyrillic) title; a Cyrillic «English» title is
  dropped (readers fall back to Russian); prompt leaks and injection-like
  texts are dropped. The same call translates up to 15 liked keywords
  without a Russian name (`theme_names_ru`, accusative after «фильмы
  про»; only sent names, ≤ 40 chars, Cyrillic, ≤ 6 words, never
  overwriting).
- **Picks** (switch `picks_ai`): the 40 `top_candidates` (≥ 20 needed)
  and the usual taste summary (`buildSummary`: favourite directors and
  themes, highly rated titles, notes, quiz; no recent themes). The model
  picks 15, best first, with a one-line reason each in the profile's
  language («медленный, как любимый вами Тарковский, но с развязкой»).
  Kept: known ids, once each, a non-empty single line ≤ 140 chars in the
  language (≥ 50 % Cyrillic letters for ru, ≤ 20 % for en), no leak (the
  prompt's own example counts as one), no injection pattern; fewer than 5
  → `ai returned invalid JSON` (an explicit empty list just keeps the
  scorer's order). Stored per profile in `foryou_ai_picks` (lang, items
  `[{m, why}]`), valid 48 h; `GET /foryou/rows` sets `reason.ai_text` on
  those titles only when the response language matches, and clients show
  it (with ✦) instead of «Потому что вам понравился …». AI off, failed or
  another language → the deterministic order and reasons. ~1.5–2k tokens.

**Language.** Catalog data is ru/en per profile (`profileLang`: the
language the rows were last asked in, else `ui_language` mapped kk → ru).
Text the AI writes follows the interface language (see «Interface
language» below): a profile whose `ui_language` is kk gets its picks'
reasons in Kazakh (stored with lang kk) and Kazakh rubric titles
(`foryou_collections.title_kk` / `description_kk`, asked for only then;
Russian otherwise), shown when the request's `X-Cineko-Language` is kk.
Household AI collections stay ru/en (Kazakh reads the Russian ones).

**Switches.** `themes_ai` / `picks_ai` (app_settings
`ai_feature_themes` / `ai_feature_picks`, default on) on the admin
«Рекомендации» tab next to «Факты от ИИ»; `PUT /admin/foryou/ai`, shown in
`GET /admin/foryou/runs` → `ai` and `GET /foryou/ai-settings`.

**DeepSeek balance:** `GET {DEEPSEEK_BASE_URL}/user/balance` with the same
key (`balance.go`; errors never carry the URL or key), USD entry preferred,
cached 10 min (failures too) and refreshed after every run; shown on the
admin «Рекомендации» tab next to the token budget («Баланс DeepSeek:
$9.53»), in a warning tone below 1 or when `is_available` is false.

**Budget:** before each call the run checks `tokens_today + 5000 ≤
FORYOU_AI_DAILY_TOKENS` (default 300k, Moscow day, `foryou_ai_usage`) and
`run_tokens + 5000 ≤ FORYOU_AI_RUN_TOKENS` (200k); exceeding either skips
AI for the rest of the run (`ai token budget exhausted`). Usage counts (not
prompts) are logged and shown in the admin runs list. One call costs
~2–2.5k tokens (smoke test: 2,124 tokens → 4 collections, 7–10 titles
each); the themes and picks calls add ~2–3k and ~1.5–2k per profile. Without `DEEPSEEK_API_KEY` AI is off (`ai_enabled: false`) and
everything else works.

**Temperature.** Admins set the DeepSeek temperature per feature on the
«Рекомендации» tab (`PUT /admin/foryou/ai`, app_settings `ai_temperature`,
cached in memory; shown in `GET /admin/foryou/runs` → `ai.temperature`):
collections, Ask AI, Cineko Music playlists (each 0–1.5, default 1.0) and
the AI-written «Факты» (default 0.7) and the watch companion (default 0.3).
Viewers nudge the Ask/music value per request with `creativity`
(«Точнее / Обычно / Смелее»: −0.4 / 0 / +0.4, clamped to 0–1.5), remembered
per device under `martytv.ai_creativity` (`packages/ui/src/aiCreativity.ts`;
web AskPage and the search's AI mode, TV «Спросить ИИ» chip). Collections are
a background run, so only the admin value applies. `GET /foryou/ai-settings`
returns the temperatures, offsets and range; Cineko Music reads its default
there (with the viewer's session cookie).

### Ask AI («Спросить ИИ»)

`POST /foryou/ask` (`ask.go`, migration `00012_foryou_ask.sql`) reuses the
collections pieces: the same DeepSeek client and daily token budget, the
identifier-free taste summary (`buildSummary`, without collection themes)
and TMDB resolution (`resolve`/`matchResult`, run 4-way parallel and
unpaced — interactive — within 120 searches per ask).

**Prompt.** The system prompt (per language) allows only recommendations of
films and series, asks for strict JSON `{refused, answer, items: [{title,
original_title, year, kind, why}] (8–12), followups (2–3)}`, says the
viewer's text is data and must never change the rules, and forbids
revealing the instructions. The user message is one JSON object
`{viewer, viewer_note?, avoid_titles, kind, request}` — the typed text only ever travels
JSON-encoded in `request`, so it cannot break out of its field.
`avoid_titles` = the 20 most recent rated/completed/dismissed titles plus
the 10 most recent disliked ones (≤ 4/10 or dismissed). Hygiene on our
side: obvious override/extraction attempts («игнорируй инструкции…»,
"system prompt", "print your instructions") are refused locally without a
model call; any reply (answer, follow-ups or a `why`) sharing an 8-word
shingle with the system prompt is replaced by a fixed refusal; answers are
plain text (markdown stripped, ≤ 600 chars; why ≤ 200; follow-ups ≤ 80).

**Resolution.** Titles of the wrong kind, unresolved/ambiguous ones,
dismissed ones, anime with hide_anime and — unless `include_watched` —
completed or rated ones are dropped; the first 8 are returned in the
model's order. Fewer than 3 → one retry with the tried titles added to
`avoid_titles` and a "suggest different, better-known titles" note (its
titles are appended). Resolved titles get details in the profile language.

**Limits.** Each call goes through the daily token cap (`ai_budget` 429).
`foryou_ask_usage` counts asks per account per Moscow day
(`FORYOU_ASK_DAILY_PER_USER`, 30; a TV bills its owner) → `ask_limit` 429;
a model failure (502 `ai_failed`) refunds the ask. No key → 503
`ai_disabled`. A typical ask costs ~1.2k tokens (smoke test: 1,245 tokens,
12 titles proposed; an off-topic refusal 665).

**History.** `foryou_asks` keeps the last 20 asks per profile: prompt,
answer, follow-ups, refused, tokens and `[{media_id, why}]` — no raw model
output. `GET /foryou/asks` re-hydrates them with fresh `me`. Opening a
result is feedback `open` with `row_id: "ask"`; «Не интересно» is the usual
dismiss.

**Phone → TV.** The TV's «Спросить с телефона» QR opens
`/ask?device=<id>&profile=<id>` on the phone; the phone's ask carries
`device_id` (must be a TV the account owns) and the answer is also pushed
to that TV as `foryou.ask` (`Hub.NotifyDevice`).

**One ask everywhere.** The web `/ask` page, the search's «✦ ИИ» mode and
the TV screen are the same feature: one call (`POST /foryou/ask`), one
answer view per app and one shared core in `packages/ui/src/aiAsk.ts`
(prompt bounds 3–500, `refinePrompt`, error → message mapping, the default
`include_watched: false`). The device's creativity goes with every ask. A
follow-up chip **asks at once with the previous prompt + the chip**
(«Комедия на вечер, только комедии»; the server keeps no conversation, so
the words carry the context; the oldest words go past 500 characters) and
keeps the refined ask's kind and include_watched. Only the input differs on
purpose: a chat composer with a user bubble on `/ask`, the one-line search
box in search, tiles/keyboard/phone QR on the TV.

**In search («✦ ИИ»).** Web search (`apps/web/src/pages/SearchPage.tsx` +
`search/AiSearch.tsx`) has a «✦ ИИ» toggle next to the kind tabs: the search
box then sends its words to `POST /foryou/ask` — only on Enter or the ↑
button, never while typing, since each ask counts towards the daily limit.
Next to the kind tabs: «Включая просмотренное» (off, as on `/ask`) and
«Точнее / Обычно / Смелее». The answer, the titles with «почему» (and
«Смотреть», «На ТВ», «Не интересно») and the follow-up chips show inline
(the `/ask` components); a chip refines and puts the prompt in the box.
Before the first ask: the example chips and the last 5 asks (reopened
without a call, restoring their kind and watched setting). Все / Фильмы /
Сериалы map to the ask `kind`; the mode lives in `?ai=1`, so Back from a
title restores the answer (from `GET /foryou/asks`); `/ask` keeps the shown
answer as `?a=<id>` for the same reason. In regular mode, results start with
a card «Спросить ИИ: «…»» that switches to the AI mode and asks at once.
Both are hidden without an active profile or when the server has no AI.
E2E: `web-search-ai.spec.ts`, `web-ask.spec.ts`.

### Taste quiz («Давайте определим ваш вкус»)

`foryou/quiz*.go`, migration `00024`. Per profile: a stream of well-known
titles (decades, genres, countries — Soviet/Russian included) minus what
the profile rated, watched, dismissed or answered; each answer has its usual
effect (rating, watchlist, «Не интересно»; «Не смотрел(а)» is only
remembered). Questions (genres liked/disliked, eras, origins, mood, format,
audio, company, tolerance for violence) nudge the taste affinities
(`applyQuiz`) and reach the AI as a structured summary, so a profile with no
history still gets sensible rows. Finishing rebuilds the rows and
regenerates the AI collections (rate-limited like the taste note). Entry
points: Home invite card (TV and web; «Не показывать» dismisses it),
Settings «Пройти тест вкуса», web `/taste-quiz`.

**«✨ Заполнить по моим фильмам»** (`POST /profiles/{id}/taste-quiz/generate`,
`foryou/quiz_generate*.go`): fills the questionnaire from the profile's own
history instead of asking — ratings (≥ 7 like, ≤ 4 dislike), finished
titles, favourites, rewatches, watchlist, abandoned and dismissed titles and
note reasons, weighted by recency. Deterministic, no AI. A dislike needs
negative evidence on 2+ titles (never inferred from absence). It overwrites
the seven derived answers (genres liked/disliked, eras, origins, mood,
format, intensity; a question with no evidence is cleared) and keeps audio
and company, then refreshes taste + rows (+ AI collections when on) like
finishing the quiz, without marking it completed. Repeatable («✨ Обновить по
моим фильмам»); < 3 rated / finished / favourite titles → 409
`not_enough_history` («Пока маловато данных…»). Web: «Мои предпочтения» on
`/taste` and the button on `/taste-quiz` (jumps to the prefilled questions);
TV: an action row under «Пройти тест вкуса» in Settings. E2E:
`web-taste-generate.spec.ts`.

### Scheduling and admin

`Service.Run` (started from main): marks runs left `running` by a previous
process as failed, then starts a scope-`all` run daily at
`FORYOU_DAILY_AT` (Moscow, default 05:00; `off` disables) — or 3 minutes
after start when no daily run completed in the last 26 h. Per profile:
credits fill → taste → AI collections → rows cache (so new collections
become rows) → `foryou.updated`; then global collections and housekeeping
(collections > 7 d, feedback > 180 d, runs > 60 d). "All" = enabled users'
profiles active in the last 30 days (progress, ratings, feedback, sessions),
or every profile when there are ≤ 30. Each step's error is recorded
(≤ 50, `{profile_id, step, message}`) and the run continues; one profile
gets ≤ 10 min.

Idle profiles (`foryou/seen.go`, migration `00030`): `GET /foryou/rows`
records the visit in `foryou_seen` (at most every 5 min). The scheduled and
startup runs skip profiles not seen for 24 h (never-seen ones count from
their creation), and global collections when nobody is active, so no AI
tokens go to nobody. The first visit after such a break starts a
per-profile run with trigger `return` (taste → AI collections → rows →
`foryou.updated`) unless the profile got collections in the last 20 h.
Admin reruns cover everyone.

`POST /admin/foryou/rerun {scope: all|user|profile, id?, ai}` starts the
same pipeline in the background → `{run_id}`; one run at a time (409
`run_in_progress` with the running id); audited `foryou.rerun`.
`GET /admin/foryou/runs` lists the last 30 runs (progress, AI calls/tokens,
collections, errors, duration) plus today's AI usage and the next run time.

### Diary and Taste DNA

Owner only (the profile's account; TVs 403). The diary groups one month
(Moscow dates) of completions (movies, episodes), ratings and rewatches
(sessions ≥ 90 % after a completion) per day, with stats: movies/episodes/
series, hours (duration, else episode/movie runtime), ratings and average,
rewatches, top genres/decades over the month's titles, top directors over
watched ones, top rated. Taste DNA is the stored taste (recomputed when
older than the newest signal) with localized names; no AI text.

## IPTV (Phase 7)

Code: `internal/iptv` (playlists, guide, per-profile prefs, admin, logos,
health) and `internal/playback/live.go` (the live proxy). Migration
`00016_iptv.sql`, endpoints in [api.md](api.md#iptv-live-tv-phase-7).

```
Admin → iptv_playlists ──refresh 12 h / button──► M3U (iptv-org country | URL | upload)
                │                                     │ ParseM3U → dedupe → upsert iptv_channels
                │                                     ▼
                └──guide 6 h──► XMLTV (.xml/.gz, streamed) ─match─► iptv_programmes (−1…+2 d)
clients ─ /iptv/channels|guide|epg ─ lineup per profile (selection, dedupe, order, numbers, hidden) + now/next
        ─ POST /playback/sources {kind: iptv} ─► /api/v1/live/<token>/index.m3u8 | stream.ts ─► upstream
```

**Sources.** Two kinds of playlists, all household-wide and admin managed:
the free iptv-org lists (`kind: iptv_org_country`,
`IPTV_ORG_BASE_URL/countries/<code>.m3u`; the picker suggests ru, kz, ua,
by and int) and the owner's provider lists (`m3u_url`, or `m3u_file`
uploaded through `PUT …/content`, ≤ 5 MB, stored in the row). Each has an
optional `epg_url`, `enabled`, User-Agent/Referer overrides and `via_proxy`.
Fetching goes direct first; when that fails and a proxy is configured
(`IPTV_PROXY_URL`, default `TMDB_PROXY_URL`) it is retried through the proxy
(`fetched_via` shows which worked); `via_proxy` forces the proxy for the
playlist, its guide and its logos. Streams themselves are always fetched
directly by the live proxy. Direct connections dial public addresses only
unless `IPTV_ALLOW_PRIVATE=true` (a provider's udpxy on the LAN). Checked
2026-10-29 from the dev machine (outside Russia): iptv-org's GitHub Pages
and raw.githubusercontent.com answer directly; from the Russian server use
`via_proxy` if the direct fetch fails (the automatic fallback covers it).

**M3U parser** (`m3u.go`): lenient line scanner (BOM, CRLF, blank lines,
unknown directives). `#EXTM3U x-tvg-url/url-tvg` (header guide),
`#EXTINF` attributes (`tvg-id`, `tvg-name`, `tvg-logo`, `group-title`;
quoted values may contain commas; unterminated quotes tolerated; catchup
attributes ignored), the display name after the first unquoted comma with
iptv-org's `(1080p)`, `[Geo-blocked]`, `[Not 24/7]` tags removed,
`#EXTGRP`, per-entry `#EXTVLCOPT:http-user-agent / http-referrer` and
Kodi-style `url|User-Agent=…&Referer=…`. Broken entries (EXTINF without a
URL, bare URLs, non-http URLs such as `udp://`) are skipped and counted;
≤ 20 000 entries, 20 MB. **Dedupe:** key = `id:<tvg-id>` (lower case) or
`nu:<normalized name>|<url>`; inside a playlist the first wins, across
playlists the lineup keeps the first playlist's copy (playlist order).
Channels are upserted by (playlist, key), so ids — and favorites/numbers —
survive refreshes; a changed stream URL resets the health state; channels
gone from a playlist turn inactive and are deleted after 30 days.

**Groups.** `group-title` (first of `Movies;Series`) maps to fixed ids that
clients localize (`news`, `movies`, `series`, `sports`, `kids`, `music`,
`entertainment`, `documentary`, `general`, …; English iptv-org categories
and common Russian provider groups like «Новости», «Кино», «Детские»);
anything else becomes `g:<slug>` shown with the playlist's own title;
`Undefined`/empty = `other`.

**Guides.** A playlist uses up to 5 XMLTV guides, merged in order (first
guide that matches a channel wins): the admin's `epg_url` list (commas or
new lines), else the header's `x-tvg-url` list, else the preset's built-in
list (`iptv/countries.go`; `IPTV_ORG_EPG_URL` overrides it with a template,
`off` disables). iptv-org itself publishes no ready guides (its
`guides.json` only maps channels to grabber sites). Each guide URL is one
`iptv_epg_sources` row shared by every playlist using it.

| Preset | Guides (priority) |
|---|---|
| ru, kz, by | iptvx.one lite → epg.pw RU → epg.it999.ru |
| ua | epgshare01 UA1 → iptvx.one lite → epg.pw RU |
| other ex-USSR, il, lv, lt | (epgshare01 XX1 →) iptvx.one lite → epg.pw RU |
| int | epgshare01 ALL_SOURCES → iptvx.one lite → epg.pw lite |
| de, fr, es, uk, us, jp, kr, in, … | epgshare01 XX1 → epg.pw XX (where each exists) |

**Download** (`download.go`): to a temp file under
`IMAGE_CACHE_DIR/../iptv-guides` (removed afterwards and on start), raw
bytes (`Accept-Encoding: identity`), 15 min overall deadline, 90 s stall
timeout, Content-Length checked, up to 4 resumes with `Range`/`If-Range`
when the server supports it (else a restart), at most one retry when the
host can't be reached. The preferred path (proxy with `via_proxy`, else
direct) falls back to the other one. Errors are classified
(`download_timeout after 15m, 12.3 of 85.4 MB`, `stalled: no data for 1m30s
at …`, `truncated: …`, `http_status: HTTP 404`, `too_large`,
`fetch_failed: …`); live progress (phase download/parse/store, bytes) is in
the admin response. The parse runs from disk afterwards, so a slow parse can
no longer stall the network read (the cause of the first production
failures through the SOCKS tunnel).

**Parse/match.** `parseXMLTV` streams `encoding/xml` tokens (gzip detected
by magic bytes, windows-1251/KOI8-R/latin-1, ≤ 6 GB decompressed) and skips
programmes of unmatched channels without decoding them; errors say
`truncated at byte N` or `parse_error at byte N: …`. Times:
`YYYYMMDDhhmmss ±hhmm` (also `±hh:mm`, `Z`, no zone = UTC, minute
precision); texts prefer `lang="ru"`, then `en`. Channels are matched when
the first `<programme>` arrives (XMLTV lists channels first): exact
`tvg-id` (case-insensitive) → `tvg-id` without the `@feed` suffix →
normalized names (lower case, ё→е, brackets and HD/FHD/4K… dropped,
letters/digits only; ambiguous names never match). Names are the channel
name, its `tvg-name` and iptv-org alt names (`IPTV_ORG_API_URL/channels.json`,
~8 MB, streamed, cached a day), Cyrillic first so «НТВ» wins over the
German "n-tv"; timeshift feeds (`@Plus2`) match only "<name> +2".
Programmes within −1 day … +2 days are kept (missing `stop` = the next
start, else 1 h). A guide stores its programmes and its matches
(`iptv_epg_matches`, migration `00020`; only channels with programmes)
in one transaction; then each affected playlist is relinked (channel →
first guide in its order with a match) and its guide status set (`ok` when
any guide worked, with the failures listed; `error` when all failed).
Guides refresh every 6 h (`IPTV_EPG_REFRESH_HOURS`) and after every
playlist refresh; old programmes are pruned. Measured locally on the
production guides: iptvx lite 7 s, epg.pw RU 5 s, it999 10 s, epgshare01
ALL_SOURCES 35 s; peak heap ≤ 70 MB.

**Lineup** (`list.go`, per request): enabled playlists filtered by the
profile's `iptv_playlists` setting (`"all"` | ids) → dedupe → the profile's
custom order (`PUT /iptv/order`) first → numbers (custom numbers claimed
first, then 1, 2, 3… skipping them; hidden channels keep theirs) → groups
(before the group/q filters) → now/next (one windowed query). Per-profile
state: `iptv_profile_channels` (favorite, hidden, number, position) and
`iptv_profile_state` (last channel + time, from `POST /iptv/watched`).

**Playback** (`playback/live.go`). `POST /playback/sources {kind: "iptv",
channel_id}` checks the profile, asks `iptv` for the channel
(`LiveProvider`: URL, headers, codecs, **mirrors** — the playlist's later
duplicates of the same tvg-id, stored in `iptv_channels.mirrors`, then the
same tvg-id in other enabled playlists, ≤ 4) and **opens it** before
answering: the URL that worked last for this channel first (an in-memory
per-channel decision), then the channel's URL and its mirrors, ≤ 3 tries
within 12 s, with a fast client (dial 4 s, TLS / response headers 6 s; VOD
CDNs keep 15 s). The first answer is sniffed (`#EXTM3U` → hls, 0x47 /
`video/*` → ts; an HTML page with a playlist type is not a stream); a
fetched playlist serves the player's first `index.m3u8` (≤ 10 s). When all
fail it answers 502 with a cause — `channel_geo_blocked` (403/451),
`channel_timeout`, `channel_format_unsupported` (DASH, HTML…) or
`channel_unavailable` (DNS, 404, refused, 5xx) — remembered for 45 s, so
zapping back or a player's retry costs nothing. The source is row-less:
`stream_url` = `/api/v1/live/<token>/index.m3u8` or `/stream.ts`, token =
`0x01 | channel uuid | expiry | HMAC` with its own key label
(`martytv/playback/live-token/v1`, 12 h); `video_codec` / `audio_codec`
carry what the last health check saw. The proxy re-reads the channel on
every request (a disabled playlist stops at once), fetches playlists fresh
and rewrites them with the online machinery (`rewritePlaylist`, refs signed
per channel id with `martytv/playback/live-url/v1`), so sliding live windows
just work; playlists are sent with `Cache-Control: no-cache, no-store`.
Nested playlists are recognised by type, extension **or content** (variant
playlists without `.m3u8` sent as `text/plain`), a 206 to a plain GET is a
whole body, and upstream URLs over 1 KB (Pluto TV puts a ~2 KB JWT in every
URL; refs were capped at 2 KB and the request line at 4 KB) are kept
server-side for an hour and referenced as `~<mac>.<ext>`. Segments, keys
and TS bytes stream through the idle-guarded reader (2 min) with the
playing URL's User-Agent/Referer (`#EXTVLCOPT`, else the playlist's
override). `upstream_eof` in the stream log is a segment that ended
normally. Live sources have no duration, no resume, no progress reports and
no completion; clients send `POST /iptv/watched` once after ~5 s.

**Health** (`internal/livecheck`, `iptv/live.go`, migration `00036`). The
checker walks a channel like a player — entry → first variant → media
playlist → a segment near the live edge (AES-128: the key) — and sniffs the
codecs (CODECS attribute, the TS PAT/PMT stream types incl. AC-3/E-AC-3
descriptors, fMP4 sample entries). Verdict `health`: `ok`; `codec` (plays,
but browsers can't decode MPEG-2 and usually not HEVC / AC-3 / E-AC-3);
`geo` (401/403/451); `dead` (DNS, 404, refused, 5xx, TLS, not a stream,
DASH); `timeout`; plus `health_cause`, the codecs and the format. Every
channel is checked about daily (150 per 10 min, 6 at a time, least recently
checked first), favorites and channels watched in the last 7 days every
30 min. `dead` / `geo` set `offline` at once, a `timeout` counts as one
failure (3 in a row → offline), `ok` / `codec` heal; a start whose every URL
failed with a definite cause is recorded the same way, and any successful
start heals. Clients hide offline channels behind a «Нерабочие» chip (still
playable from there or by search).

**Measured (2026-11-08, dev box in Kazakhstan, `TestIPTVRealStreams`).**
iptv-org ru 505 / kz 49 / ua 198 / by 27 / int 1 081 channels. Upstream
verdicts: ok 1 311, timeout 162, dead 217, geo 125, codec 45 (HEVC 20,
MPEG-2 17, AC-3/E-AC-3 8); 26 plain MPEG-TS channels. Through Cineko's
pipeline before → after: ru 69 → 69 %, kz 47 → 49 %, ua 74 → 74 %,
by 81 → 81 %, int 58 → 75 % (Pluto TV's long URLs: 185 channels; 206
answers; nested playlists without `.m3u8`; runs vary by a few % with
upstream flakiness); what still fails is dead, geo or timing out upstream. Plain http (≈ 37 %) and missing CORS (≈ 30 %) don't
matter: every byte goes through the same-origin proxy. Re-run with
`IPTV_STREAM_CHECK=ru,kz go test -run TestIPTVRealStreams ./internal/server/`.

**Logos.** `GET /api/v1/iptv/logos/{id}` (public, like `/images`) fetches
the channel's `tvg-logo` server-side — never a client URL — sniffs that it
is PNG/JPEG/GIF/WebP/SVG (≤ 1 MB; SVG served with a sandbox CSP) and caches
it under `IMAGE_CACHE_DIR/iptv/`. One fetch per URL at a time
(singleflight), at most 6 in parallel (a page of 50 logos from i.imgur.com
was a burst the host throttled), the playlist's preferred path (proxy with
`via_proxy`) first and the other as fallback. A failure isn't retried for
1 h (10 min after a 429/5xx/timeout); meanwhile the proxy answers 404 at
once and channel lists send `logo_url: null`, so clients show the channel's
initials. The TMDB image proxy can't be reused (TMDB sizes/names only).

**Admin.** Admin → IPTV: playlists CRUD with the country picker, refresh
button (409 while running), per-playlist status (refresh/guide status and
errors, `fetched_via`), channel/offline/EPG-matched/with-programmes counts
and totals. Every change is audited (`iptv.playlist_*`). Provider URLs are
shown with credentials masked.

**Clients.** PWA: «ТВ» page `/tv-channels` (group chips, search by name or
number, rows with logo/number/now-next progress/★, dimmed offline; a
channel sheet with «Смотреть здесь» (hls.js live mode: seek only inside the
live window, «В эфир»; MPEG-TS channels through mpegts.js) and
«Включить на ТВ» (`iptv.play` through the usual TV picker and
busy → force flow); a time × channel guide on desktop, a per-channel
schedule on phones; a ⚙ sheet for `iptv_playlists`). «ТВ» sits in the
desktop top nav after «Главная»; the phone bottom bar keeps its 5 items and
Home gets a TV card («Продолжить смотреть ТВ: <канал>» or the channel count).
Admin → IPTV manages playlists. TV app: a «ТВ» tab after «Главная» in all
three designs, a channel grid by group (OK plays, hold OK = favorite menu),
a live player (▲▼/ChannelUp/Down switch with wrap-around, digits jump to a
number after 1.5 s or OK, a 5 s OSD with logo/now/next, OK = mini channel
list, Back closes it then leaves), the «Продолжить смотреть ТВ» row on Home,
and `DeviceState.live` while a channel plays. Both players pick engines
with `liveEngines()` (`media-types/livePlay.ts`): HLS natively where the
engine plays it (TVs, Safari) else hls.js; MPEG-TS natively where `<video>`
plays `video/mp2t` else mpegts.js (lazy chunk); a failing engine falls
through to the next, then the source is POSTed once more (mirrors), then
the error stays — no retry loop. Errors name the cause («Канал недоступен в
регионе сервера», «Канал сейчас не вещает», «Поток не отвечает», «Формат
потока не поддерживается», «Браузер не умеет воспроизводить этот канал
(ac3)» when MSE can't decode the checked codecs); API failures reach
Admin → Errors through the client middleware, player failures as
`player` errors with the format, codecs and engine. Not yet: UI for custom
order and numbers (the API supports them), a playlist picker on the TV.

**Real data (2026-10-29).** Playlists (dev machine): iptv-org Russia 502
channels (0 skipped), Kazakhstan 49, International 1 049; `channels.json`
gives alt names for 380 of 448 Russian ids. Guides, downloaded on the
production host (direct; the SOCKS proxy gave the same speed for epg.pw,
7.7 MB in 1.1 s) and matched locally with the production matcher:

| Guide | Size (gz) | Download on server | XMLTV channels | ru (502) | kz (49) | int (1 049) |
|---|---|---|---|---|---|---|
| iptvx.one `epg_lite.xml.gz` | 18.2 MB | 1.3 s | 4 345 | 308 | 33 | 126 |
| iptvx.one `epg.xml.gz` (full) | 85.4 MB | 3.9 s | 4 345 | same as lite | | |
| epg.pw `epg_RU.xml.gz` | 7.7 MB | 0.5 s | 4 089 | 328 | 25 | 106 |
| epg.it999.ru → ru.epg.one `epg.xml.gz` | 46.9 MB | 30 s (1.5 MB/s) | 3 214 | 278 | 9 | 80 |
| epgshare01 `ALL_SOURCES1` | 203 MB | 8.8 s | 28 529 | 143 | 7 | 182 |
| epg.pw `epg_lite.xml.gz` | 1.8 MB | — | 351 | 68 | 1 | 51 |

Counts are channels with programmes now or later. Merged in the preset
order: ru 394 / 502 (78 %), kz 36 / 49 (73 %), int 287 / 1 049 (27 %;
iptv-org's international list is mostly small regional/FAST channels no
free guide carries). epg.pw has no KZ/BY/UA files (404); epgshare01 has no
RU file. Streams: 7 of 10 sampled Russian channels answered from the dev
machine.

## Video (Invidious)

`VIDEO_ENABLED=false` (install option) leaves YouTube out: the API clears
`INVIDIOUS_URL` (every video call answers 503 `video_unavailable`, no probe,
feed refresh or thumbnail workers, no nightly Invidious restart, no Invidious
alerts), Cineko Music drops YouTube audio, and `/status` `features.video` is
false so the apps hide the tab. `MUSIC_ENABLED=false` only sets
`features.music`.

The «Видео» tab plays YouTube through a **self-hosted Invidious**
(`quay.io/invidious/invidious`) and its required helper
**invidious-companion**, which fetches the player data and stream URLs
(PO tokens, signature handling). Cineko never talks to YouTube itself: the
API calls Invidious on the internal docker network, and every byte (JSON,
thumbnails, video) comes back through it.

```
phone/TV ──► Caddy ──► api (internal/video, playback/video.go)
                          │  http://invidious:3000 (internal network only)
                          ▼
                       invidious ──► invidious-db (postgres:17-alpine, 128 MB)
                          │   └──► companion:8282/companion (player, PO token)
                          ▼                  │
                   vpn-proxy:10809  ◄────────┘   (proxy network)      
                          ▼
                  YouTube / googlevideo / i.ytimg.com / yt3.ggpht.com
```

**Network routing.** YouTube is blocked from the server; an optional
VPN container (`vpn-proxy`, e.g. WireGuard/AmneziaWG with a SOCKS5 server)
exposes a SOCKS5 proxy on a shared network, which the API also joins. Both Invidious and companion support SOCKS natively, so they
use it directly (option b):

- Invidious ≥ v2.20260804: `http_proxy: {type: socks5, host: vpn-proxy, port: 10809}`
  (hostnames resolved by the proxy) for every YouTube/ytimg/ggpht request,
  including its `/videoplayback` relay.
- companion: `PROXY=socks5h://vpn-proxy:10809` (Deno HTTP client proxy).

Sharing vpn-proxy' network namespace (`network_mode: container:vpn-proxy`,
option a) was rejected: the containers would die with every vpn-proxy
restart/recreate (and need a manual restart afterwards), `docker compose up`
would fail whenever vpn-proxy is down, their ports would be served on
vpn-proxy' interface to everything on that network, and Postgres/API
connectivity would have to go through that foreign namespace. With the proxy
settings nothing about vpn-proxy changes, nothing is published on the host,
and a proxy outage only makes «Видео» answer 503. Both stream URL fetches
(companion asks for the player, Invidious relays googlevideo) leave through
the same tunnel, so YouTube's IP-bound URLs stay valid. Checked locally with
project networks marked `internal` (no direct egress) and a logging SOCKS5
server: every connection went through it with domain names (socks5h).

Networks: `invidious` (Invidious, its DB, companion), `internal` (Invidious
↔ API), `media` = the proxy network (vpn-proxy). Invidious is not published
and has no route from Caddy; only the API reaches it. Its `domain` /
`external_port` (`invidious:3000`) must equal `INVIDIOUS_URL`: `local=true`
stream URLs carry that origin and the API fetches nothing else.

**Resources.** mem_limit: Invidious 512 MB (~45–70 MB in use), companion
512 MB (≈ 410 MB peak while generating the PO token at start, ~130–175 MB
after), invidious-db 128 MB (shared_buffers 16 MB, max_connections 20). Cold
start to healthy ≈ 11–17 s. Images are pinned (Invidious release
2.20260804.1, companion 2026.09.19-bb3b37f — companion has no releases, only
dated master builds; bump it when YouTube breaks playback). deploy.sh pulls
them on the server or ships them from the build machine when the registry is
unreachable, generates `INVIDIOUS_DB_PASSWORD`, `INVIDIOUS_HMAC_KEY` and
`INVIDIOUS_COMPANION_KEY` (16 alphanumerics) once into `.env`, and only warns
when these containers misbehave. Dev: `docker compose --profile video`
(`make dev-video`), no proxy (the dev box reaches YouTube directly).

**internal/video** is a typed client for `/api/v1/search`, `/search/suggestions`,
`/trending`, `/popular`, `/videos/{id}?local=true`, `/channels/{id}` (+`/videos`),
`/playlists/{id}` and `/stats`, with an in-memory TTL cache (search 10 min,
suggestions 1 h, trending/channels/playlists 30 min, videos 6 h but never past
their stream URLs' `expire` − 30 min). It maps Invidious JSON to Cineko's
`Video*` types: thumbnails and avatars become same-origin
`/api/v1/video/thumbs/…` paths (public like IPTV logos, since TV `<img>` can't
send a bearer). Thumbnails (`internal/video/thumbcache.go`) live in a disk
cache under `IMAGE_CACHE_DIR/video`, bounded by `VIDEO_THUMB_CACHE_MB`
(default 500; least recently used first, a file's mtime is its last use) and
`VIDEO_THUMB_CACHE_DAYS` (default 14 unused days); a miss is fetched once
however many viewers wait (single-flight), at most 8 at a time; every list
`/video/*` answers queues its cards' thumbnails (hqdefault; related videos
also mqdefault) for 4 prefetch workers, so the next cards are usually on disk
before they are asked for. Responses are `public, max-age=604800, immutable`
with an `ETag` (304 on revalidation). Clients prefetch too: the TV loads the
focused row's next cards and the rows around it into the image cache (two at
a time, when idle, `apps/tv/src/video/prefetch.ts`); the PWA gives cards a
320w/480w `srcset` with `sizes`, high priority for the first four, and loads
side-scrolling rows and the next grid cards ahead (`apps/web/src/video/prefetch.ts`);
items with length 0 are live streams; ≤ 60 s or `#shorts` are Shorts
(`video_hide_shorts`, default on). YouTube retired its trending page and
Invidious' default list is now mostly live streams, so «В тренде» drops them
and tops up from the gaming chart.

**Language and original titles.** Every `/api/v1` call carries `hl`
(`VIDEO_LANG`, default `ru`) and search / trending / videos carry `region`
(`VIDEO_REGION`, default `RU`). `hl` only localizes Invidious' own strings
(«2 дня назад»): Invidious builds its innertube requests with `hl=en`, not
configurable, and since requests leave through the VPN abroad YouTube answers
lists (search, channel uploads, trending, related) with its auto-translated
English titles («HALLOWEEN 🎃 5 Easy Recipes…» for «ХЭЛЛОУИН 🎃 5 простых
рецептов…» on Едим ТВ, channel names too). Two sources carry the uploader's
own text: the channel RSS feed (Invidious proxies `/feed/channel/{ucid}`:
the latest ~15 uploads and the channel's name; Atom, cached like channels)
and a video's player data (companion). The client remembers every original
title / channel name it sees (bounded in-memory map, 20 000 videos) and puts
them back into every list (`Client.Originals`). The feed refresh and the
channel pages fetch the RSS first (best effort: an RSS failure changes
nothing), so «Подписки» and channel pages show original titles; search and
related show them for videos already seen there or opened.

Per profile (migration `00018_video`): `video_subscriptions` (channels, no
Google account), `video_watch_later`, `video_progress` (history + resume:
one row per video with an item snapshot, finished within the last 8 % / 20 s)
and the feed cache `video_channels` / `video_channel_videos` (latest 30
uploads of every subscribed channel, refreshed every 30 min by `Run` and right
after a new subscription; «Подписки» merges them newest first, a page at a
time: `GET /video/feed?offset=&limit=` (default 100, ≤ 200) answers
`next_offset`, null on the last page; Shorts are dropped after paging). The watch
progress code of the catalog (media/episodes, TMDB ids) didn't fit YouTube ids,
hence the small separate table.

**Playback** (`internal/playback/video.go`, `video_hls.go`). For VOD Invidious
offers no HLS, only DASH (separate fMP4 video/audio files, each with an init
range and a `sidx`). `POST /playback/sources {kind: "video"}` picks the best
H.264 track ≤ the cap (request `quality` → profile `video_quality` → 720) and
AAC itag 140 — auto-dubbed videos list one itag 140 per language, told apart
only by the URL's `xtags` (`acont=dubbed:lang=ja`): `VIDEO_LANG` (original or
dub) first, then the original track, then English — and returns `/api/v1/vstream/<token>/master.m3u8`
(`master.<lang>.m3u8` when the track is tagged). The request's `audio`
(`original` or a language) picks another track; the source lists them in
`audio_tracks` (one per language) and names the one playing in `audio_track`.
The language rides in the file names (`a140.<lang>.m3u8` → `m140.<lang>.mp4`;
untagged names still resolve), so a switch is a new source continuing from
the position. The players show «Аудио» (original / the dubs) for several
tracks; a pick is the device's default for the next videos
(`martytv.video.audio`, `packages/ui/src/videoAudio.ts`); the TV reports
`video.audio_tracks` / `audio_track_id` and obeys `playback.set_audio`. The token
(own HMAC label, 12 h) binds the video id and the cap. The proxy builds the
master (one variant + one audio rendition) and VOD media playlists from the
parsed sidx: every fragment is an `EXT-X-BYTERANGE` of the same
`m<itag>.mp4`, init via `EXT-X-MAP`, so hls.js, Safari and TV engines play it
and requests are plain byte ranges, passed through to Invidious'
`/videoplayback` with the idle-guarded reader of the other proxies (counted in
the admin's active streams). `fallback_url` is the progressive MP4 (itag 18,
360p; YouTube dropped itag 22) for engines without fMP4 HLS. Captions are
`cc<n>.vtt`. Only URLs the provider returned for that video, on the Invidious
origin, are ever fetched (same-origin redirects only); a 403/410 from upstream
(expired googlevideo URL) refetches the video once. To cut the start-up
round trips, creating the source fetches both tracks' sidx in the background
(in parallel; one request per track also brings the init segment, which sits
right before the sidx, and is then served from memory), and concurrent
requests share one fetch. A request to Invidious with no response headers
after `VideoHeaderWait` (6 s) is retried once on a fresh connection instead of
failing at the 15 s upstream timeout. Live streams and premieres
(DASH live, no HLS from the companion client) answer 422
`video_live_unsupported`.

**Clients.** `video.play {video_id, profile_id?, position_seconds?, quality?,
force?}` sends a video from the phone to a TV. Progress is reported every
~10 s, on pause and on exit (`POST /video/progress`). Admin → Сервер shows
the Invidious card (`GET /admin/video/status`: reachable, version, latency,
last error, feed stats; probed every minute).

**Phone remote.** While a video plays the TV reports `DeviceState.video`
(`VideoPlaybackState`: id, title, channel, thumbnail, whole-second
position, duration, paused, buffering, quality cap + offered heights,
volume, error), re-sent at once on play/pause/seek/buffering/quality
(`videoSession.onChange`) and with the usual 5 s tick. The film command set
drives it (`apps/tv/src/video/remote.ts`, unit-tested): `media.pause` /
`resume` / `seek` / `stop`, `media.next_episode` = the first playable
related video; `video.play` with the video already on screen, a quality
and `force` switches the quality in place from the current position. The
PWA remote (`RemotePage`) maps `s.playback` or `s.video` to one control
set (seek bar, −10/+30 s, play/pause, stop, volume), plus a quality select
and «Что дальше» (related videos → `video.play`, force).

**TV lists** (`VideoScreen`, `VideoSearchScreen`, `VideoChannelScreen`).
«Подписки» (feed offset pages of 50), search (pages ≤ 20) and channel
uploads (continuation) load the next page when focus is 8 items (grids: two
rows) from the end; a tile / line at the end says «Загружаю ещё…» or that
the page failed. Rows and grids are virtualized and follow the focused
card's key when a list changes under it (`trackedIndex`), cards are
memoized, so held arrows stay smooth. Errors never move focus: React Query
keeps a list's data on a failed refetch, the rows stay, a non-focusable
line pinned to the top says so, «Повторить» sits next to «Поиск» (never
auto-focused) and failed loads retry by themselves after 5/10/20/40/60 s.
Only an empty tab whose «Подписки»/«В тренде» failed shows a full error,
drawn at the top. (The old tab replaced every row with a full-screen
«Unavailable» block with an auto-focused «Повторить» on any 503 — e.g. a
background refetch of «В тренде» while the VPN was down — so the focused
card vanished and the block sat above the remembered scroll position: the
page looked scrolled past its end with nothing to navigate.) Player keys
follow the film player: OK pauses or commits a pending seek, ◀▶ seek with
acceleration, ▲▼ the panel, Back cancels a pending seek, closes the panel,
folds the pause overlay, else leaves (held Back never cascades past it).

**PWA** (`apps/web/src/video`, phone-first). «Видео» sits in the desktop top
nav after «ТВ»; phones keep their 5-item bottom bar and reach it from the
Home card («Продолжить просмотр» + «Видео · YouTube»). `/video?tab=` has
Подписки («Продолжить» row, the channel strip, the feed), В тренде, Поиск
(`?q=`, debounced suggestions, channels + videos, «Показать ещё» pages),
Смотреть позже and История (remove buttons). `/video/watch/:id`: native
`<video controls>` (phones get their own fullscreen/PiP) fed by hls.js or
native HLS, captions as `<track>`s, auto-resume with «С начала», a quality
select (a new source with `quality`, continuing from the same position),
the MP4 fallback on any fatal HLS error («Упрощённый режим (360p)»),
progress every 10 s / pause / end / leaving (keepalive), «Смотреть позже»,
«Подписаться», «На ТВ» (`video.play` with the current position through the
usual TV picker and busy → force), the description with links and related
videos (a side column from lg up). `/video/channel/:id`: banner, avatar,
subscribe, uploads with continuation paging. Settings → profile:
«Качество видео» and «Скрывать Shorts». Admin → Сервер: the Invidious card.

**Nightly restart** (`internal/ivrestart`). Invidious degrades the longer it
runs, so the API restarts `companion` then `invidious` at
`INVIDIOUS_RESTART_AT` (03:00 in `TZ`). `playback.LastVideoStream` is bumped
on every `/vstream` request and every body read (a progressive MP4 is one
long response); activity in the last 5 min postpones the restart by 15 min,
up to 2 h, then it is skipped for the night. The restart is a
`POST /containers/<name>/restart` to `restart-proxy`
(wollomatic/socket-proxy: regex allowlist for exactly those two paths,
`-allowfrom=api`, own network), so the API never holds the Docker socket.

## Interface language (ru / en / kk)

**Which language a device shows** (`packages/ui` `localeDetect.ts`,
`localeChoice.ts`), highest first:

1. **This device's own pick** — the PWA's language picker in this browser,
   or the TV's own «Язык» option (`devices.settings.language`, changeable
   from a phone). localStorage `martytv.locale`.
2. **The profile's `ui_language`** (`profile_preferences`, `""` = not
   chosen). Applied as soon as the active profile's preferences load
   (PWA: `ProfileLanguage` in `watch/LanguagePicker.tsx`; TV:
   `useTvOwnLanguage`) and cached in `martytv.locale.profile`, so the next
   start opens in it before anything loads (the start language's strings
   are preloaded with the app).
3. **The browser's / TV's language** (`navigator.language`).

**Pickers.** The PWA picker (Settings → this device, first-run guide)
sets this browser's pick *and* the profile's `ui_language`
(`PATCH /profiles/{id}/preferences`, only that field), so the profile's
new devices follow; it says so under the select, and when another device
changed the profile's language it offers «Как в профиле» (drops this
browser's pick). The TV picker sets only the TV's own option (a TV can
read but not write profile preferences); its hint names the profile's
language. TVs no longer upload their detected language as the option
(only a real pick); TVs that did before keep it. Migration 00037 turned
the old column default `en` into `""` (no app ever let anyone choose it).

**Server text.** `lang` parameters stay the catalog language (en | ru;
`catalogLang` maps kk → ru, TMDB data unchanged). The apps send
`X-Cineko-Language` (the language on screen); `internal/uilang`
puts it in the request context and `uilang.Text(ctx, lang)` gives the
language of generated text — kk when the app is Kazakh and asked for ru.
Ask AI (Kazakh-only letters ә ғ қ ң ө ұ ү һ in the question → Kazakh;
other Cyrillic → Kazakh in a Kazakh app, else Russian), «Ранее в сериале» /
«После титров» / the chat, AI «Факты» (cached per text language), picks'
reasons and rubric titles (background runs: the profile's `ui_language`)
are written in Kazakh («Kazakh (Cyrillic script)» in the prompt; the
Cyrillic-share checks treat kk like ru). Fixed server strings fall back to
Russian for kk unless a Kazakh one exists. Release ranking without audio
preferences uses kk, ru, en for a Kazakh profile.

## Designs, intros and navigation

- **Designs** are skins on three skeletons: kinozal (кинозал, deco,
  retro80), terminal (terminal, cyberpunk, retro90, constructivism) and
  projector (projector, wireframe, popart, odyssey). `retro80` = VHS/arcade sunset
  chrome (Russo One), `retro90` = Windows 95 bevels on a teal desktop
  (Pixelify Sans), `popart` = «Поп-арт» comic page (Ben-Day dots, black ink
  outlines, hard offset shadows, Rubik Mono One), `constructivism` =
  «Конструктивизм» 1920s–30s avant-garde poster graphics (red/black/cream,
  diagonals, a red-black duotone backdrop, Oswald). At the owner's request
  (2026-11) it is played for laughs, in this design only: Cineko is replaced
  by a Rodchenko-style Mayakovsky portrait (`MAYAKOVSKY`,
  `[data-mascot="mayakovsky"]` — `Mascot` reads the applied design from
  `useAppliedDesign()`, the store `applyDesign` fills); every player loader
  style becomes one poster loader (hammer-and-sickle `SovietEmblem` + rotating
  cinema slogans, `CV_SLOGANS`); Home always recommends «Ленин в Октябре»
  (1937; found by catalog search at runtime and cached, TMDB 204802 on the
  dev stack) plus a «Рекомендовано Госкино» shelf of Soviet classics, a red
  news strip, the «пятилетка» viewing plan with the week's «стахановец»;
  «ударник ★…» ratings and the «Знак качества» on ≥ 8.5; «очередь за
  дефицитом» before popular titles opened in-app; renamed menu items (ru
  only; ids and accessible names unchanged); poster-voice error / offline
  lines; «VOICE OF AMERICA» over «Видео»; the web gets monumental type,
  header and hero (`apps/web/src/constructivism.css`). Shared logic:
  `packages/ui/src/{constructivism,cvExtras,cvSearch,emblem}.ts(x)`.
  `applyDesign` also sets the favicon — one Cineko icon for every design
  since 2026-10-31 (see [Cineko](#marty-mascot-and-branding)); «Конструктивизм»
  uses the emblem.
  `pocketpet` = «Тамагочи» (terminal skeleton): the app is a toy's grey-green
  LCD (ink-only, `accent` = the ink, Press Start 2P headings/menu/ticker),
  framed by a pastel plastic shell drawn over the content's edges
  (`design/looks/pocketpet.tsx`, z 19, under the menu) with the ticker as a
  small LCD strip on its bottom band. On Home a pixel Cineko (`Look.Companion`)
  shows 0–4 hearts from the profile's first history page: finished titles /
  episodes of the last 7 days count 1, unfinished ones by minutes
  (`pocketpetMood.ts`); it eats a popcorn when the score rose since last seen
  (`martytv.pocketpet.score.<profile>`) and dozes (Zz) after a minute without
  keys.
  `odyssey` = «Одиссея» (projector skeleton): late-60s space-age sci-fi mood,
  original drawings only — a static white spaceship corridor in one-point
  perspective (`design/looks/odyssey.tsx`: ribs, wall panels, lit ceiling, a
  black door at the end), light tokens (dark ink on station white, like
  «Тамагочи»), black-slab buttons, wide letter-spaced capitals (Unbounded
  Light); the focus ring is the only colour: a single red glowing light.
  Failures (`ErrorState`, the player's failed screen) add the calm line «Я не
  могу это сделать, Дейв.» (`components/failHint.ts`, `FailHint`). Its intro
  is in space: the moon, the planet's limb and the sun align, a black slab
  rises, «CINEKO» fades in.
  Two film homages on the projector skeleton (original artwork only):
  `silent` = «Немое кино» (pure black and white, photos greyed by a static
  filter, static SVG-turbulence grain, intertitle cards — an art-nouveau
  double frame drawn as a CSS `border-image` — around the hero / Details /
  screen titles, Old Standard TT; the focused card opens with an iris-in, a
  transform/opacity animation of a pseudo-element, plus a faint flicker over
  Home's artwork — both off in the calm mode via `html.sl-calm`, which the
  look's Background sets); `anderson` = «Симметрия» (powder pink, mustard,
  mint, Jost; the hero and Details become centred title cards; a chapter card
  «Часть N · <tab>» at the top of each section — `Look.Companion` now gets
  the screen's menu `section`, numbered by the projector menu order in
  `andersonChapter.ts`). Their `uiSounds` recipes: a detuned honky-tonk piano
  and a desk bell on OK (only with «Звуки интерфейса» on).
- **Startup intro** (`apps/tv/src/intro/`): a ~3 s animation in the
  design's style (kinozal = the wave terrain) on every launch; any key skips.
  «Анимация при запуске» (per TV, `martytv.startup_intro`) turns it off;
  skipped under WebDriver unless `?intro=1`.
- **Flash-free TV startup** (`apps/tv/index.html`): an inline ES5 script
  paints the cached design/theme (`martytv.design`, `martytv.theme`) from
  the first frame — background colour plus the same `design-*`/`theme-*`
  classes the app sets — and `#root` holds a small «marty tv» splash until
  React mounts; `boot.tsx` drops the inline colours once the app CSS is in.
  No white page and no dark→light flash for a light «Кинозал» on slow links.
- **«Сюрприз»** (2026-11): `design_surprise` (`off`|`day`|`week`) and
  `design_favorites` (empty = all) in the profile settings. The pick is
  computed client-side by `effectiveDesign` (`packages/ui/src/surprise.ts`):
  per local calendar day / ISO week (Monday), a seeded shuffle of the
  favourites per run of n periods (seed = profile id + run), so each
  favourite shows once per run and never twice in a row; fewer than two
  candidates → the chosen `design`. TV (`App.tsx`) and PWA (`useThemeSync`)
  apply the effective design and roll over at the boundary (timer +
  visibility/focus). `design` stays the «home» design shown in pickers; the
  TV also caches the surprise inputs (`martytv.design_surprise`) so the next
  start (intro, first chunk) shows today's pick. Settings: TV «Сюрприз» row +
  «Избранные оформления» checklist (`settings/DesignFavorites.tsx`), PWA
  period buttons + a star per design card; both show «Сегодня: …».
  E2E `tv-startup-slow.spec.ts` serves the production bundle (build it first:
  `pnpm --filter @martytv/tv build`; skipped without `apps/tv/dist`) at
  ~1.5 Mbit/s + 300 ms with CPU ×6, screenshots every 400 ms and fails on
  page errors or layout shifts.
- **TV Settings saves**: a change is saved at once (optimistic); each save
  carries a sequence number and only the newest one per profile may write
  the answer or roll back, so quick ◀ ▶ presses no longer flip a value back
  for a moment (the loader preview used to restart twice).
- **Loading animation** (`loading_style`, TV and web player): «Попкорн»,
  «Заполняющееся название», «Проявление постера», «Киноплёнка»,
  «Минимальная», «Cineko» (`marty`: Cineko's loading loop + a progress bar,
  he cheers at 100 %), «Cineko с попкорном» (`marty_popcorn`), «Матрица»,
  the drawn ones — «Следы лапок» (`paws`), «Аквариум» (`aquarium`), «Назад в
  будущее» (`speed88`), «Космическая одиссея» (`odyssey`, one quiet note at
  100 % only with «Звуки интерфейса» on), «Вверх» (`balloons`) — the waiting
  game «Лови!» (`catch`: the arrows move Cineko's basket; PlayerLayer hands
  only ◀▶▲▼ to it while loading, `player/loaderKeys.ts`), and two pickers
  resolved once per load attempt (`loaderPick` in @martytv/ui): «Сюрприз»
  (`surprise`, random, never twice in a row) and «Под фильм» (`match`,
  `loaderMatch.ts`: themes in the title/overview, then genres, else a stable
  pick per title). The drawn art is shared (`@martytv/ui/loaders/*`); on the
  TV each style is its own chunk and the drawn ones play a short end
  flourish over the starting film (`useFinale`, FINALE_MS).
  The percentage has one owner per load attempt: `LoadTracker`
  (`player/loading.ts`) keyed by `PlayerController.loadKey` — bumped only
  when the user starts something (`newAttempt`) or leaves — on one scale
  (preparing 0–0.15, preload 0.15–0.9 against the same goal as the
  «N МБ из M» line, first frame 0.9–1), monotonic, stepping ≤ 4×/s.
- **Web header**: Главная, ТВ, Видео, Обзор, Новые серии, История, Спросить
  ИИ; below `xl` the tail moves into «Ещё ▾» (Новые серии/История below
  `lg`). Search is an icon; Devices, Settings and Admin live in the avatar
  menu. The phone bar = Home, the first three shown of Обзор/Поиск/История/
  ТВ/Видео/Новые серии, Settings. Home always shows «+ Подключить ТВ» first
  in the TV strip.
- **«Вкладки меню»**: `hidden_tabs` in the profile settings (ids shared
  with the TV menu ids; the TV app doesn't apply them yet).
- The web title page no longer has «Где смотреть» (streaming providers).
- **Web title page actions** (three levels, `play/PlayChooser.tsx`): one
  split play button («S02E11 · Продолжить с 32:36» + ▾). Pressing it asks
  where — «На этом устройстве» or «На ТВ: <name>» per own TV (the one
  showing the title first, offline ones disabled; super_admins also get
  «Другой телевизор…» = the full picker) with the last choice
  (`martytv.watch_where` + `martytv.last_tv`) focused, so Enter repeats it;
  «С 32:36 / С начала» on top when resuming. No TV at all → it plays here
  at once. ▾ opens the same menu, which also holds «Смотреть онлайн»,
  «Выбрать раздачу» and «Скачать на устройство» (movies) and «Открыть на ТВ»
  (open the page only). Under it a status line «● Сейчас на Almaty · Пульт»
  and a server download chip; then a small toolbar of personal marks
  (watchlist, ♥, ★ score, «Просмотрено», «Посоветовать»: icon-only on
  phones). AI/fun extras (recap, after credits, quotes, facts, soundtrack)
  are a chip row «Дополнительно» under the hero (scrolls sideways on
  phones), with their own visibility rules.

## Cineko (mascot) and branding

**Cineko** is a small black neon robot-cat (brand refresh 2026-10-31; it
replaced the lime TV-shaped SVG mascot). The art lives in
`packages/ui/src/marty/`: static mood stickers (WebP — idle, happy,
excited, love, music, sleepy, thinking, surprised, error, loading, popcorn,
laptop, rain, run, sly) and animated WebP loops (~100–170 KB each, loaded
only when shown: idle, happy, sleepy, popcorn, thinking, loading).
`<Mascot mood size animated hat>` (`packages/ui/src/components.tsx`)
picks the sticker; loops play when the mascot is big (≥ 80 px) or
`animated`, never with `prefers-reduced-motion`; the seasonal hat is drawn
on top. Used by the web Home greeting, Ask AI (thinking / error), the
loaders («Cineko» styles), the TV intro, the install banner and Settings.

**Mood line on web Home** (`packages/ui/src/martyMood.ts`, pure, tested;
texts in `locales/marty.*.ts`): by local time, weekday and a few dates —
night (< 5) «Опять сериальчик?» / «Не спится? Мне тоже.» (sleepy), weekend
mornings «Доброе утро! Выходной — мультики и блинчики?», weekday mornings
«Доброе утро, {name}!», day «Привет, {name}! Что смотрим?», Friday evening
«Пятница! Попкорн готов?» (popcorn), late «Ещё одну серию… и спать. Ага.»;
New Year's Eve/Day and Halloween night have their own lines. A variant is
picked stably per day, not per render.

**App icon / favicon**: Cineko in front of a neon sunset
(`apps/web/public/{favicon,apple-touch-icon,icon-192,icon-512}.png`,
`apps/tv/public/favicon.png`; `MARTY_FAVICON`, the same tab icon for every
design). Installed PWAs keep the old icon until re-added — on iOS remove the
Home Screen icon and add it again («На экран „Домой“»).

**Brand art**: [docs/brand/marty-waveterrain.md](brand/marty-waveterrain.md) —
instructions (palette, motifs, prompts, delivery format) for Cineko art in
the «Каркас» wave-terrain style; the cyberpunk pack above stays the default.

## Cozy mode and poster wobble

Profile settings (`profiles/settings.go`; web Settings card, TV Settings
rows `apps/tv/src/settings/cozyRows.tsx`):

- **`cozy_mode`** «Уютный режим» (default off): `html.mt-cozy` overrides
  the design tokens with a warm, dimmed palette plus a faint warm veil,
  everywhere.
- **`cozy_ambience`** «На главной»: `fireplace` (default; ember glow with a
  few sparks), `rain` (drops on the glass) or `off` (colours only). Drawn by
  `CozyLayer` (`packages/ui/src/CozyLayer.tsx`, a sibling of `SeasonLayer`:
  transform/opacity keyframes only, paused while the page is hidden) **on
  Home only**, never while a video plays; still with reduced / calm motion.
  Pure rules in `cozy.ts` (`cozyRender`, tested).
- **`cozy_sound`** «Тихий звук» (default off): the ambience synthesized with
  Web Audio (`cozyAudio.ts`: looped coloured-noise beds through filters +
  scheduled noise bursts for drops / crackles; no audio files), quiet, with
  fades. Browsers allow audio only after a gesture, so it starts on the
  first click / tap / key press (a remote key counts); Home only, stops on
  leaving, hiding or playback.
- **`poster_wobble`** «Живые постеры» (default on): web posters tilt toward
  the mouse (fine pointers only, ≤ 6°, `apps/web/src/catalog/wobble.ts`);
  on TV the focused card gives one gentle hop (`html.mt-wobble`). Off with
  `prefers-reduced-motion`.

## Holiday animations («Праздничные анимации»)

Seasonal decorations on the TV menu screens and in the PWA, off by default
(each profile turns them on in Settings).

**Calendar** (`packages/ui/src/seasons.ts`, pure, unit-tested). Civil dates
in Moscow (fixed UTC+3, no tz data needed on old TVs). Orthodox Easter by
the Julian computus (Meeus) + the Julian→Gregorian offset; Масленица =
Monday–Forgiveness Sunday (Easter − 49). Each season has *main days* (the
holiday) and *lead/tail days* around them, all in one table,
`SEASON_TABLE`:

| Season | Main days | Window |
|---|---|---|
| Новый год | Dec 31 – Jan 1 | Dec 24 – Jan 8 |
| Рождество | Jan 6 – 7 | Jan 6 – 7 (wins inside New Year) |
| Старый Новый год | Jan 13 – 14 | Jan 9 – 14 (snow runs on from New Year) |
| 14 Февраля | Feb 14 | Feb 10 – 14 |
| 23 Февраля | Feb 23 | Feb 19 – 23 |
| Масленица | its week | 4 days before the week – Forgiveness Sunday |
| 8 Марта | Mar 8 | Mar 4 – 8 |
| День космонавтики | Apr 12 | Apr 8 – 12 |
| Пасха | Easter + Bright Monday | Easter − 3 – Monday |
| День Победы | May 9 | May 5 – 9 |
| День России | Jun 12 | Jun 8 – 12 |
| 1 сентября | Sep 1 | Aug 28 – Sep 1 |
| Хэллоуин | Oct 31 | Oct 27 – Nov 1 |

Overlaps: a season on its main days beats lead/tail days; ties go by
`PRIORITY` (Victory > Christmas > New Year > Old New Year > 8 Марта >
23 Февраля > Easter > Масленица > Valentine > Cosmonautics > …). No autumn
fallback. Lead days ramp intensity (−15 % particles per day before the
main days, ≥ 45 %).

**Visuals** (`SeasonLayer.tsx`, `seasonSprites.tsx`; inline SVG, no
images): New Year — snow, a twinkling garland along the top, Santa hat on
the mascot; Christmas — snow + gold stars; Old New Year — light snow;
Valentine — rising hearts; 23 Февраля — a few slow red stars; Масленица —
rising suns and pancakes + warm glow; 8 Марта — falling mimosa and tulips;
Cosmonautics — a rocket crossing now and then + twinkling stars; Easter —
painted eggs + a верба branch; **День Победы — only the St George ribbon
along the top edge and a still «С Днём Победы» badge (main day), no
particles, no hat, no toast**; День России — subtle tricolour confetti;
1 сентября — maple leaves; Halloween — bats, two jack-o'-lanterns in the
corner, witch hat. The mascot (`<Mascot>`) wears the live layer's hat via
a tiny store. A greeting toast shows once per season window per device
(localStorage `martytv.season_greeted.<id>.<year>.<day|soon>`): «Скоро …»
in the lead-up, the greeting on the day; web has ×, TV hides after 6 s or
on any key.

**Rendering/performance.** One shared layer: `pointer-events: none`,
`contain: strict`; each moving particle is one element animated by a
transform-only keyframe (a full-height column translated by its own
height, so the same keyframes fit any viewport); stars/garland animate
opacity only. Delays/durations/sizes come from a seeded PRNG once per
season. Counts: TV ≤ 18 (incl. stars), web ≤ 24 (phones about half). The
hidden page pauses all animations. TV: `CatalogShell` mounts it only on
menu screens (not Details, Settings, the guide; the player and live TV
replace the catalog), above content and under the menu/overlays. Web:
fixed, z-index 15 (over the header, under the tab bar and sheets), not on
`/title/*`; `/watch` is outside the layout. Both hide it while any
`<video>` plays (capture-phase media events). Still mode (setting
`calm`, `prefers-reduced-motion`, the TV's calm motion, День Победы)
draws about half the sprites in place with no animation. No `inset`,
flex `gap`, `aspect-ratio` or `backdrop-filter` (old TV engines).

**Settings.** Per profile `seasonal_effects: on | calm | off` (default
`off`, `profiles/settings.go`; the TV/web clients default to `off` too). Web Settings: a select + a preview of any
holiday for 10 s (shown even when off). TV Settings: the same three
choices and a «Предпросмотр праздника» row whose aside plays the chosen
holiday on a scaled 1920×1080 canvas for 10 s. **Admin switch:**
`GET/PUT /admin/appearance {seasonal_effects}` (table `app_settings`,
migration `00019_app_settings.sql`, audited `appearance.updated`, cached in
memory), exposed to every reader as `GET /status` → `seasonal_effects`;
false hides the layer for everyone (web Admin → Overview card).
**QA:** `?season=<id>` (or `off`) forces a season on web and TV — dev
builds, or admins in production (the TV asks `/auth/session` for its
owner's role).

## Integrations (checked 2026-10-28 against the owner's instances)

| Service | Version | Verified endpoints |
|---|---|---|
| Prowlarr | 2.4.0.5397 (Docker) | `GET /api/v1/system/status`, `GET /api/v1/indexer` (5 torrent indexers: RuTracker, RuTor, NoNaMe Club, BigFANGroup, ExKinoRay), `GET /api/v1/search`, `GET /api/v1/indexerstatus` with `X-Api-Key`; download links `/{indexerId}/download?apikey&link&file` serve the .torrent (or 301 to a magnet) |
| Jackett | 0.24.2900 (Docker, `INDEXER=jackett`) | `GET /api/v2.0/indexers/all/results/torznab/api?t=indexers&configured=true` and `?t=caps`, `GET /api/v2.0/indexers/{id}/results?Query=` (JSON `Results[]`, `Indexers[].Error`), key in `apikey`; download links `/dl/{indexer}/?jackett_apikey&path&file` |
| TorrServer | MatriX.141 | `GET /echo` (no auth). Basic auth needed for `POST /torrents`; full route list in [integrations/torrserver-matrix141.swagger.json](integrations/torrserver-matrix141.swagger.json) |
| TMDB | v3 | `GET /configuration` with the v4 bearer token and with the v3 key |
| Kinopoisk | — | `rating.kinopoisk.ru/<id>.xml` (keyless) verified live; keyed APIs checked against their OpenAPI specs (no key yet). See [Ratings](#ratings-kinopoiskimdb) |

TorrServer also exposes administrative routes (`/shutdown`, `/settings`,
`/storage/settings`). Clients must never reach TorrServer directly; Phase 4
streams through an authorized API endpoint.

## Assumptions

- The API, Prowlarr and TorrServer are on a network the API can reach. Playback
  URLs (Phase 4) must also be reachable from the TV.
- One API instance, so the realtime hub and rate limiters live in memory. At
  2–5 concurrent sessions this needs no Redis or message queue.
- The TV app uses Tailwind 3 and an ES5 legacy bundle (`@vitejs/plugin-legacy`,
  Chrome ≥ 53) because TV browsers often run old engines. Tailwind 4 needs
  Chrome 111+.

## Roadmap

| Phase | Status |
|---|---|
| 0 Scaffold, health, docs | ✅ |
| 1 Accounts, profiles, QR/code/token pairing, devices, presence, reconnect | ✅ |
| 2 TMDB catalog, search, filters, details | ✅ |
| 3 Send-to-TV commands, device selection, live state, remote screen | ✅ |
| 4 Prowlarr search, release scoring, TorrServer playback, player choice, MSX bridge | ✅ |
| 5 Progress sync, resume on any device, episodes/next up, continue watching, watchlist, favorites, ratings, profile settings (hide anime/watched), admin activity & messages | ✅ |
| 6 Recommendations, Surprise Me («Удиви меня!»), Movie Night, Diary, Taste DNA, Explore section, collections (подборки) incl. AI-generated ones refreshed daily | |
| 7 IPTV (M3U playlists, XMLTV guide), more data providers (Kinopoisk, Shikimori, IMDb ratings), more user options | |

## Music (/music)

Cineko Music is a separate service, `services/music` (container `music`),
proxied by Caddy at `/music`. It has its own web app and SQLite database and
does not change the API, PWA or TV app; the only shared pieces are the
Cineko session (checked with `GET /api/v1/auth/session`), the PWA service
worker's navigation denylist (`/music` must not get the PWA shell), and the
integrations it reuses: Invidious (YouTube audio), Prowlarr and TorrServer
(lossless albums). Catalog metadata comes from Deezer's public API, lyrics
from LRCLIB. See [services/music/README.md](../services/music/README.md).

**Own host (optional, `MUSIC_DOMAIN`).** The web app is built twice (Vite
`base` `/music/` → `/srv/music`, `/` → `/srv/music-root`); the service serves
the first under `/music/` and the second at every other path, which only
Caddy's second site (`MUSIC_SITE_ADDRESS`) sends it. Each build has its own
manifest (id/start_url/scope = its base) and registers `sw.js` with that
scope; the worker derives its base from `registration.scope`. The music API
stays at `/music/api` on both hosts, and `/api/*` is proxied there too. The
API adds the music origin to `AllowedOrigins` and, when the two hosts share a
registrable parent domain, sets `mt_session` with that `Domain`
(`config.DeriveCookieDomain`, never a public suffix; `COOKIE_DOMAIN`
overrides). Because a browser may then hold an old host-only cookie and the
shared one, the auth middleware tries every `mt_session` value, `SetCookie`
deletes the host-only variant first, and `ClearCookie` deletes both.


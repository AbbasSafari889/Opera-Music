# Unstream Core (backend)

> **Vendored into Opera Music** as this repo's `engine/` folder (MIT — see `LICENSE`).
> The Node server spawns it on demand; `engine/.venv` is created from `uv.lock`
> on first use. Integration details live in the root
> [README → Downloads](../README.md#downloads-youtube--library). The document
> below describes the engine itself.

The standalone backend of [Unstream](https://github.com/amiralibg/unstream) — a **keyless music
metadata and download engine** exposed as a FastAPI service. Paste a Spotify / Deezer / Apple
Music / YouTube / SoundCloud URL, or search four catalogs at once, and get tagged audio files
(mp3 at 128/192/320 kbps, or the original stream untouched) with cover art and lyrics embedded.

This is the extracted core: **the whole Python service and its test suite, nothing else.** No
frontend, no desktop shell, no container files. It is meant to be dropped into another project
or run on its own.

```
backend/
├── app/
│   ├── main.py         FastAPI app — every route, search fan-out, origin guard, SPA fallback
│   ├── models.py       Provider-agnostic Track / Collection / SearchResult dataclasses
│   ├── jobs.py         In-memory job registry, thread pool, cancel/retry generations, sweeper
│   ├── downloader.py   find audio → encode/remux → tag (the per-track pipeline)
│   ├── lyrics.py       LRCLIB → Genius → lyrics.ovh, SQLite cache, circuit breaker
│   ├── deezer.py       Deezer public API — search, artists, URLs
│   ├── itunes.py       iTunes Search API — search, Apple Music URLs
│   ├── soundcloud.py   SoundCloud api-v2 (scraped client id) — search, resolve
│   ├── embed.py        Spotify embed pages + pathfinder top-up for long playlists
│   ├── ytdlp.py        yt-dlp as a provider — YouTube/SoundCloud URLs, search, anti-bot config
│   ├── library.py      On-disk library: scan, tag reading, cover/lyrics endpoints, path jail
│   ├── limits.py       Per-IP rate limits and per-client job caps
│   ├── analytics.py    Local SQLite counters behind ADMIN_TOKEN (off unless set)
│   ├── net.py          The one way out: proxy routing (system / off / URL), failure classification
│   └── __init__.py
├── tests/              pytest suite — cancel semantics, sweeper, staging dirs, lyrics, proxies, jail, limits
├── pyproject.toml
└── uv.lock
```

---

## Requirements

| | |
| --- | --- |
| **Python** | 3.12+ |
| **ffmpeg** | on `PATH` — encoding (`128/192/320`) and the `original` remux both need it |
| **JS runtime** | `deno`, `bun`, `node` or `qjs` on `PATH` — yt-dlp needs one to solve YouTube's JS challenges; without it YouTube returns videos with **no audio streams** |
| **uv** | recommended package manager ([docs](https://docs.astral.sh/uv/)) |

`pip install -r` equivalent: the dependencies are `fastapi`, `uvicorn[standard]`, `yt-dlp`,
`mutagen`, `certifi`, `bgutil-ytdlp-pot-provider` (see `pyproject.toml`).

---

## Quick start

```sh
cd backend
uv sync                      # or: pip install -e . with the dev group for tests
uv run uvicorn app.main:app --reload --port 8000
```

```sh
curl http://127.0.0.1:8000/health
# {"status":"ok"}
```

Run the test suite:

```sh
uv run pytest -q
```

Some tests exercise real ffmpeg remuxing and skip themselves if `ffmpeg`/`ffprobe` are absent;
the rest are fully offline (network calls are faked).

---

## How it works

### Metadata is keyless, audio comes from public pages

Nothing here downloads from a streaming service — they are DRM-protected and nothing is
circumvented. Catalogs (Spotify, Deezer, Apple Music, SoundCloud) supply **metadata only**, from
public endpoints that need no account and no API key. The audio itself is fetched by **yt-dlp**
from public YouTube / SoundCloud pages.

Deliberately **no Spotify Web API**: since 2025 it requires the app owner to hold an active
Premium subscription. Spotify links are read from the public embed pages instead.

### Resolving a URL — `resolve_any()` in `main.py`

```
deezer.com     → deezer.py      public JSON API
music.apple.com→ itunes.py      public JSON API (?i= narrows a song on an album)
soundcloud.com → soundcloud.py  api-v2 (fallback: yt-dlp)
youtube/youtu.be/soundcloud     → ytdlp.py     flat extraction, source_url kept on every track
open.spotify.com                → embed.py     __NEXT_DATA__ JSON; playlists >100 rows are
                                               topped up from the pathfinder GraphQL endpoint
                                               with the anonymous token the embed widget mints
anything else                   → ProviderError (400)
```

Tracks that already point at a downloadable page carry `source_url`, so the downloader skips the
search step for them.

### Search — `search_any()` in `main.py`

Fans out to **Deezer, iTunes, SoundCloud and (unless `UNSTREAM_YOUTUBE_DISABLED`) YouTube** in
parallel with a hard 20 s budget, dedupes by `kind + name + lead artist`, and orders the merged
page by a relevance score (fuzzy ratio over name and name+artist, boosted by prefix/substring
matches, weighted per source: Deezer > iTunes > SoundCloud > YouTube). Every provider pages
independently; a slow or dead source never blocks the others, and a search where *everything*
hung raises instead of silently returning nothing.

### The download pipeline — `download_track()` in `downloader.py`

Per track, up to 4 attempts:

1. **Find the audio.** Attempt 1 uses `track.source_url` when there is one. Otherwise a flat
   `ytsearch8:` search picks the result whose duration is closest to the catalog's
   (±20 s — this is what rejects live versions and hour-long mixes). The final attempt switches
   to `scsearch5:` (SoundCloud) instead of YouTube. Failed uploads are excluded from later tries.
2. **Download + encode.** `bestaudio` through yt-dlp. For `128/192/320` the FFmpeg postprocessor
   encodes mp3 (with a manual salvage pass if it leaves raw audio behind). For **`original`**
   nothing is re-encoded: the upload's own stream is remuxed copy-codec into a pure-audio
   container — `.opus` for YouTube's webm, `.m4a` for a combined mp4, otherwise untouched.
3. **Tag.** mutagen writes title/artists/album/track/date, cover art, and (optionally) lyrics —
   ID3 for mp3, iTunes atoms for m4a, Vorbis comments for opus/ogg. A time-synced lyric, when
   found, is also written next to the audio as a `<stem>.lrc` sidecar.

Cancellation travels as its own exception (`Cancelled`), never an ordinary failure, so pressing
stop can never be mistaken for a broken upload and trigger three more attempts. Partial files
are cleaned up on the way out.

### Jobs — `jobs.py`

Jobs live **in memory** (a restart loses in-flight progress; the files on disk are the durable
artifact). A small thread pool (`DOWNLOAD_WORKERS`, default 3) runs the tracks. The important
machinery is the **generation counter**: every cancel or per-track retry bumps the track's
generation, and every worker checks that it is still *the* attempt that owns the track before it
writes a status or keeps a file. That is what makes these three cases correct:

- a cancel settles every unfinished track immediately, and later progress cannot revive one;
- retrying one track does not clear the stop for any other;
- a stale pool submission stands down instead of racing the fresh attempt into one filename.

A background sweeper runs every 10 minutes: job folders older than `DOWNLOADS_TTL_HOURS` are
deleted, then anything over `MAX_DOWNLOADS_GB` is evicted oldest-first. Either limit is disabled
with `0`. Running jobs are never touched.

### Lyrics — `lyrics.py`

Three sources, in order: **LRCLIB** (keyless, the only one with time-synced LRC) → **Genius**
(page-scraping; the one that can read Persian-script titles) → **lyrics.ovh** (unverifiable, so
it is last and refused below 120 characters).

- LRCLIB is asked up to 4 ways, because our own providers hand back several shapes of the same
  song: decorations stripped (`(feat. …)`, `- 2013 Remaster`), primary artist only, and the
  Latin half of a mixed-script field (`"Gole Yakh  گل یخ"`). Persian orthography is folded
  (Arabic/Persian letter twins, ZWNJ, diacritics, both digit families) so one song has one
  cache key.
- Every hit is verified against duration (±60 s; ±90 s even on an exact name match — an exact
  name is not an exact recording).
- **Circuit breaker:** a source that fails 3 times in a row is rested for 15 minutes, then one
  request is let through to see whether it is back. This is what stops an album from paying a
  ~1.7 s Cloudflare timeout per track.
- The SQLite cache (next to the service's data dir) distinguishes three states and **never
  collapses them**: `found`, `absent` (all sources answered, none has the song — cached a week),
  `unavailable` (sources could not be reached — cached 15 minutes, never recorded as "no
  lyrics"). `refresh=1` bypasses only a cached outage and resets the breakers.

### Networking — `net.py`

Every provider's `urlopen` and yt-dlp go through one opener, so the proxy is a single setting
(`UNSTREAM_PROXY`, or `POST /api/desktop/config` at runtime):

- `system` (default) — the OS proxy, **re-read per request** (a VPN switched on after start is
  picked up);
- `off` — direct;
- a URL — `http://host:port` or `socks5://…`, always resolved remotely (`socks5h`) because
  local DNS is exactly what filtering intercepts.

Failures are classified into an `error_kind` (`bot_check`, `tls`, `dns`, `timeout`, `proxy`,
`blocked`, `encoding`, `not_found`, …) that the UI can translate, while the raw message stays in
`error` for debugging. `GET /api/desktop/diagnose` runs one check per service through the same
routing the real requests use.

### Anti-bot configuration — `ytdlp.py`

YouTube bot-checks datacenter addresses. Three knobs, all environment-driven so a server can be
fixed without a release:

1. `YTDLP_REMOTE_COMPONENTS` (default `ejs:github`) — lets yt-dlp fetch its JS-challenge solver;
2. `POT_PROVIDER_URL` — a proof-of-origin token provider sidecar (e.g. the
   `bgutil-ytdlp-pot-provider` plugin this project installs);
3. `YTDLP_COOKIEFILE` / `YTDLP_COOKIES_FROM_BROWSER` — last resort; a read-only mounted cookie
   file is copied to a writable location first, because yt-dlp saves rotated cookies back.

`GET /api/admin/extraction` reports what actually resolved — `js_runtime: null` means nothing
else is worth debugging first.

### Limits, analytics, library

- **`limits.py`** — sliding-window per-IP rate limits (search / resolve / download / file / zip /
  lyrics / collect) plus job caps that bound threads and memory (`MAX_ACTIVE_JOBS_PER_CLIENT`,
  `MAX_TRACKS_PER_JOB`). `RATE_LIMITS_ENABLED=false` switches off the fair-share budgets only;
  the failed-admin-token guard is never configurable. `X-Forwarded-For` is walked right-to-left
  through trusted private hops, so a spoofed entry can't impersonate anyone.
- **`analytics.py`** — local-only usage counters in SQLite. Callers are a
  `sha256(salt + ip + ua + day)` pseudonym (no raw IP, no cookie, no returning-visitor metric —
  by design). Writes go through a bounded queue that **drops events rather than slow anything**;
  the whole subsystem disables itself if the volume is unwritable. It exists only when
  `ADMIN_TOKEN` is set.
- **`library.py`** — scans the downloads folder into playable tracks (newest first), memoises tag
  reads on `(path, mtime, size)`, and serves files/covers/lyrics through ids that are content-free
  hashes; anything resolving outside the downloads root is refused.

---

## API

Base URL examples use `http://127.0.0.1:8000`.

| Method & path | Purpose |
| --- | --- |
| `GET /health` | Liveness. `{"status":"ok"}` |
| `GET /config.js` | Runtime config for a frontend (`defaultLocale`, `youtubeDisabled`) |
| `GET /api/search?q=&page=` | Fan-out search → `{results[], page, has_more}`; each result carries a server-computed `dedup_key` |
| `GET /api/artist/{id}` | Deezer artist page: profile + top tracks + full discography |
| `POST /api/resolve` `{"url", "find"?}` | URL → `{kind, name, owner, cover_url, tracks[]}`. With `find: true` each track also gets its audio page located inline (`source_url`, or `find_error` when none exists); unfinished lookups stay pending for download time |
| `POST /api/download` `{"url", "track_ids"?, "quality"?, "lyrics"?}` | Start a job → `{"job_id"}`. `quality`: `128 \| 192 \| 320 \| original` (default `192`) |
| `GET /api/jobs?ids=a,b,c` | Poll several jobs in one request; unknown ids are omitted, not 404 |
| `GET /api/jobs/{id}` | One job: per-track `status` / `progress` / `error` / `error_kind` / `ext` / `path` |
| `POST /api/jobs/{id}/cancel` | Stop a job; answers with its new state. Finished tracks keep their files |
| `POST /api/jobs/{id}/retry` | Re-queue every **failed** track (cancelled ones stay cancelled) |
| `POST /api/jobs/{id}/tracks/{tid}/retry` | Re-queue one failed/cancelled track |
| `GET /api/jobs/{id}/tracks/{tid}/file` | Download one finished track (correct `Content-Type`, RFC 5987 filename) |
| `GET /api/jobs/{id}/tracks/{tid}/path` | Absolute path of a finished track (for shells that can reveal it) |
| `GET /api/jobs/{id}/path` | Absolute path of the job's folder |
| `GET /api/jobs/{id}/zip` | ZIP of all finished tracks, **streamed** (stored, one chunk in memory) |
| `GET /api/lyrics?artist=&title=&album=&duration_ms=&refresh=` | Always 200: `{status: found\|absent\|unavailable, plain, synced, source}` |
| `GET /api/library` | Every playable file under the downloads folder, newest first |
| `GET /api/library/file/{id}` · `cover/{id}` · `lyrics/{id}` | Stream one file / its embedded art (ETag) / its on-disk lyrics |
| `POST /api/collect` | Analytics beacon from a browser (only whitelisted event names) |
| `POST /api/desktop/config` · `GET /api/desktop/config` | Runtime settings: `downloads_dir`, `cookies_from_browser`, `proxy` |
| `GET /api/desktop/proxy/detect` | Proxies a local VPN client is serving on common ports |
| `GET /api/desktop/diagnose` | Reachability of each service + cookie/ffmpeg/js-runtime status |
| `GET /api/admin/stats?days=` · `/api/admin/events` · `/api/admin/extraction` | Dashboard & diagnostics — `Authorization: Bearer $ADMIN_TOKEN` (503 when unset) |
| `GET /{path}` | SPA fallback to `index.html` when `UNSTREAM_STATIC_DIR` is set (unmatched `/api/*` is always 404) |

### End-to-end example

```sh
# 1. resolve a link
curl -s -X POST localhost:8000/api/resolve \
  -H 'content-type: application/json' \
  -d '{"url":"https://www.deezer.com/album/302127"}' | jq '.name, (.tracks|length)'

# 2. start a job at 320 kbps
curl -s -X POST localhost:8000/api/download \
  -H 'content-type: application/json' \
  -d '{"url":"https://www.deezer.com/album/302127","quality":"320"}' | jq -r .job_id

# 3. poll it
curl -s "localhost:8000/api/jobs/<job_id>" | jq '{done,failed,total,finished}'

# 4. fetch a finished file
curl -OJ "localhost:8000/api/jobs/<job_id>/tracks/<track_id>/file"
```

---

## Configuration

Everything is optional; the code's defaults assume **a server shared with strangers** (downloads
expire, disk capped, limits on). For a private instance, turn the first two off — see the notes
in each row.

### Core

| Variable | Default | Effect |
| --- | --- | --- |
| `UNSTREAM_DOWNLOADS_DIR` | `backend/downloads` | Where finished tracks land (`<dir>/<job-id>/` — one folder per job, so same-named jobs never collide) |
| `DOWNLOADS_TTL_HOURS` | `24` | Hours before a finished job folder is deleted. `0` = never |
| `MAX_DOWNLOADS_GB` | `20` | Disk ceiling in GB; over it, finished jobs are evicted oldest-first. `0` = no cap |
| `DOWNLOAD_WORKERS` | `3` | Tracks downloaded in parallel. Raise cautiously — this is the request rate one address makes |
| `UNSTREAM_LIBRARY_MAX_FILES` | `20000` | Cap on the library walk |
| `UNSTREAM_STATIC_DIR` | unset | Serve a built SPA from this directory (with `index.html` fallback) |
| `ALLOWED_ORIGINS` | unset | Extra origins the cross-origin guard accepts, comma-separated |
| `UNSTREAM_YOUTUBE_DISABLED` | `false` | Drop YouTube-sourced search results; reported in `/config.js` |

### Limits

| Variable | Default | Effect |
| --- | --- | --- |
| `RATE_LIMITS_ENABLED` | `true` | Per-IP budgets. **Turn on for anything strangers can reach**; `false` on a single-user box |
| `RATE_SEARCH_PER_MINUTE` | `15` | Searches (each fans out to four providers) |
| `FIND_WORKERS` | `6` | Parallel per-track lookups during resolve's find phase |
| `FIND_BUDGET_SECONDS` | `45` | Max time resolve may spend finding audio; the rest is searched at download time |
| `RATE_RESOLVE_PER_MINUTE` | `30` | Pasted links and artist pages |
| `RATE_DOWNLOADS_PER_HOUR` | `20` | Job starts |
| `RATE_FILES_PER_MINUTE` / `RATE_ZIPS_PER_HOUR` | `60` / `30` | Files and ZIPs served |
| `RATE_LYRICS_PER_MINUTE` / `RATE_COLLECT_PER_MINUTE` | `30` / `30` | Lyric lookups / analytics beacons |
| `MAX_ACTIVE_JOBS_PER_CLIENT` | `3` | Concurrent running jobs per caller. `0` = unlimited |
| `MAX_TRACKS_PER_JOB` | `500` | Tracks in one job. `0` = unlimited |
| `MAX_POLL_IDS` | `50` | Job ids per poll request. `0` = unlimited |

### YouTube extraction

| Variable | Default | Effect |
| --- | --- | --- |
| `YTDLP_REMOTE_COMPONENTS` | `ejs:github` | The JS-challenge solver. Empty string refuses it — expect videos with **no audio** |
| `POT_PROVIDER_URL` | unset | Proof-of-origin token provider (e.g. `http://pot-provider:4416`) |
| `YTDLP_CACHE_DIR` | unset | Where solver/player caches land — give it a volume |
| `YTDLP_COOKIEFILE` | unset | cookies.txt from a **throwaway** account; copied to a writable location if the mount is read-only |
| `YTDLP_COOKIES_FROM_BROWSER` | unset | One of `chrome, chromium, brave, edge, firefox, safari, opera, vivaldi` |
| `YTDLP_PLAYER_CLIENTS` | unset | e.g. `tv,web` — player client order; a typo surfaces in yt-dlp's own error |
| `UNSTREAM_DESKTOP` | unset | Changes bot-check messages to name the UI setting instead of an env var |

### Networking

| Variable | Default | Effect |
| --- | --- | --- |
| `UNSTREAM_PROXY` | `system` | `system` \| `off` \| `http://host:port` \| `socks5://host:port` (remote DNS) |
| `SSL_CERT_FILE` | certifi | Set automatically from certifi when unset — fixes frozen/packaged OpenSSL builds |

### Lyrics, analytics, admin

| Variable | Default | Effect |
| --- | --- | --- |
| `LYRICS_DB_PATH` | `backend/data/lyrics.db` | Lyrics cache (a cache — deleting it costs one slow re-lookup) |
| `ANALYTICS_DB_PATH` | `backend/data/analytics.db` | Usage counters (the only copy of that history) |
| `ANALYTICS_RETENTION_DAYS` | `90` | Row retention |
| `ANALYTICS_UTC_OFFSET_MINUTES` | `0` | Which day an event counts in (`210` = Tehran) |
| `ADMIN_TOKEN` | unset | Unset ⇒ `/api/admin/*` returns 503 and analytics is off. Set a random value (`openssl rand -hex 24`) to enable them |

---

## Safety & operational notes

- **Cross-origin guard.** A request carrying an `Origin` that is neither absent, loopback, a
  local scheme (`tauri:`, `app:`), nor the request's own host is rejected with 403 before any
  handler runs. The `Host` header is checked first against the loopback set (plus
  `ALLOWED_ORIGINS` hosts and the test client's `testserver`): that is what stops DNS
  rebinding, where the fetch is same-origin and carries no `Origin` at all. CORS additionally
  only allows the dev/loopback origins. This exists because a loopback server is reachable by
  any page in the user's browser.
- **The job id is the capability.** Job/track routes are unauthenticated on purpose: ids are
  unguessable and holding one is the whole authorization model. Keep it that way if you add
  routes.
- **Path jail.** Library ids are SHA-1 of the relative path, resolved only inside the downloads
  root; the SPA fallback refuses any path that escapes its static directory.
- **In-memory by design.** Jobs, rate-limit windows and the analytics queue live in one process.
  That fits a single-container/single-process deployment; scaling out needs a shared store.
- **Admin is the only secret.** Unset it and the dashboard does not exist; failed tokens are
  rate-limited unconditionally.

---

## Project layout of a typical deployment

This repo is the service only. In the original full project it sat behind a reverse proxy or
nginx that served the SPA and proxied `/api`; on its own, point any HTTP client (or a frontend
dev server's proxy) at it. `uvicorn app.main:app` is the whole runtime — no worker queue, no
broker, no database server (two SQLite files, both optional).

---

## Tests

```sh
uv run pytest -q
```

| File | Covers |
| --- | --- |
| `test_jobs_cancel.py` | Cancel/retry/generation races — the hardest correctness in the codebase |
| `test_jobs_sweep.py` | TTL and disk-cap eviction, `0` = keep, running jobs untouched |
| `test_download_errors.py` | Which cause a failed track reports (bot-check wins over the last attempt's complaint) |
| `test_downloader.py` | `original` really is a pure-audio remux (needs ffmpeg) |
| `test_embed.py` | Spotify playlist top-up past the 100-row embed cap |
| `test_lyrics.py` | LRC parsing, Persian folding, query variants, breaker, three-state cache |
| `test_net.py` | Real HTTP/SOCKS proxies on loopback, `error_kind`, cookie-store handling |
| `test_library.py` | Scan, tag cache, cover ETag, path jail, sidecar lyrics |
| `test_limits_switch.py` | On/off semantics of every budget |
| `test_desktop_seams.py` | Origin guard, SPA fallback, `/config.js`, runtime config endpoints |

---

## Legal

MIT — see [LICENSE](LICENSE).

**Only download what you have the rights to.** Copyright compliance is yours; running your own
instance makes the responsibility yours too. This project is not affiliated with or endorsed by
Spotify, Deezer, Apple, YouTube or SoundCloud — those names describe what the software *reads*.
No DRM is circumvented: nothing is downloaded from any streaming service, and audio comes from
public YouTube and SoundCloud pages via yt-dlp.

---

Built by [amiralibgi](https://x.com/_amiralibgi) and [yazdanctx](https://x.com/yazdanctx) as the
core of [Unstream](https://github.com/amiralibg/unstream).

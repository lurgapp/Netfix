# NetFix Speed & Route

Real speed-test and route-diagnostics application for **https://netfix.lurg.pro/**.
The root of the domain serves the instrument; the previous Android promo landing is
preserved at **https://netfix.lurg.pro/about/**.

![NetFix Speed & Route](docs/desktop.png)

<sub>Client IP, ASN and provider are masked in the documentation screenshots.</sub>

## What it measures

- **Download:** 3 parallel `fetch` + `ReadableStream` requests of 20 MB each, live
  gauge updated every 80 ms, final result from bytes / wall-clock time.
- **Upload:** a 10 MB random `Blob` sent via `XMLHttpRequest` with real upload
  progress, white gauge arc, final result from bytes / wall-clock time.
- **Ping & jitter:** 6 sequential requests to `/api/ping`; the first is discarded.
  Ping is the minimum of the remaining samples, jitter is the mean absolute
  difference between consecutive samples.
- **Route:** client `navigator.onLine` + timed ping/HTTPS checks combined with a
  server-side `DNS → TCP :443 → TLS/HTTPS` probe, 2,600 ms limit per stage.

There are no presets, scenario switchers or simulated values. Every displayed
number comes from a live request.

## Repository layout

```
.
├── site/                  static frontend served at /
│   ├── index.html         speedometer + route card
│   ├── netfix.css         warm-graphite instrument theme
│   ├── netfix.js          real measurement engine
│   ├── fonts/             self-hosted Inter + JetBrains Mono (OFL)
│   ├── about/             previous promo landing, served at /about/
│   ├── app.js             clipboard helper used by /about
│   └── minimal.css        styles for /about
├── server/                zero-dependency Node.js API
│   ├── server.js
│   ├── server.test.js
│   ├── Dockerfile
│   └── package.json
├── scripts/
│   ├── deploy.sh          production rollout (SSH + Docker + nginx)
│   └── dev-server.js      local static server with /api proxy
├── deploy/
│   └── docker-compose.netfix.yml
├── nginx.netfix.conf      ingress block for netfix.lurg.pro
├── docs/                  screenshots
└── package.json
```

## API

All `/api/*` responses use
`Cache-Control: no-store, no-cache, must-revalidate, max-age=0`. The production
ingress also disables proxy caching and request/response buffering for `/api/`.

| Endpoint | Behaviour |
|---|---|
| `GET /api/meta` | Client IP (nginx `X-Real-IP`, Cloudflare fallback), ASN/provider via Team Cymru DNS, node identity. GeoIP is optional and cached. |
| `GET\|HEAD /api/ping` | Immediate `204 No Content`. |
| `GET\|HEAD /api/down?bytes=N` | Streams N random bytes from memory; 1,000,000–50,000,000, default 20,000,000. |
| `POST /api/up` | Consumes the body without touching disk. 50 MB API limit, 55 MB nginx limit. |
| `GET /api/probe?host=<domain>` | DNS → TCP :443 → TLS/HTTPS with a 2,600 ms limit per stage. DNS resolution is pinned before connecting; private, loopback, link-local and reserved addresses are rejected. |
| `GET /api/health` | Container health check. |

## Local development

Requires Node.js 20+.

```bash
npm test                    # node:test, no dependencies

# terminal 1
npm run dev:api             # API on http://127.0.0.1:8080

# terminal 2
npm run dev                 # site on http://127.0.0.1:8081, proxies /api
```

Open `http://127.0.0.1:8081/`.

## Production deployment

The production host runs the API as the `netfix-api` Compose service and mounts
`/opt/lurg/releases/netfix-site` into the existing nginx container.

```bash
./scripts/deploy.sh
```

The script backs up the current site, nginx config and compose file, syncs the
static site and API source, patches the NetFix nginx block in place, rebuilds the
container, validates and reloads nginx, and runs smoke checks.

Environment overrides:

```bash
NETFIX_SSH_HOST=root@host NETFIX_REMOTE_ROOT=/opt/lurg ./scripts/deploy.sh
```

The first rollout must insert the `BEGIN/END NETFIX SPEED & ROUTE 20261127`
markers into the host's `infra/nginx.prod.conf` once. `nginx.netfix.conf` is the
source block; subsequent deploys replace it in place.

## Limits and timeouts

- API download: 1–50 MB per request.
- API upload: 50 MB; nginx cap 55 MB.
- Probe stage: 2,600 ms.
- Download client watchdog: 45 s.
- Upload client timeout: 60 s.

## Operations notes

- Container: non-root `node` user, read-only filesystem, 128 MB / 0.5 CPU,
  `no-new-privileges`, healthcheck every 30 s.
- HTTPS reports from Chromium may show streamed `fetch` requests as
  `ERR_ABORTED` after the body has been fully consumed; this is a DevTools
  reporting quirk of `ReadableStream`, not a failed measurement. The browser
  console stays clean.
- The probe intentionally allows only public targets. It is not an open proxy:
  every resolved address is checked before the TCP/TLS stage.

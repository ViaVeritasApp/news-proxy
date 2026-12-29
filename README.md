# Proxy

This repository holds the intermediate proxy, a simple node.js application with the help of puppeteer to bypass Cloudflare protected sites.

## Setup

### Native

Install packages:

```shell
npm install
```

Install puppeteer chrome plugin:

```shell
npx puppeteer browsers install chrome
```

Start the proxy:

```shell
npm run start
```

### Docker

Use the `docker compose` command to create and start the container.

```shell
docker compose up --build -d
```

The server listens on `3000`; `docker-compose.yml` publishes it as `3123` on the host's loopback only and
joins `core_network`, where other containers reach it as `news_proxy:3000`. In the cluster
it is `news-proxy:3000`.

The docker image will not compile in MacOS as there are limitations with the system libraries that are required from `puppeteer`.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `NEWS_PROXY_TOKEN` | *(required)* | Shared secret every request carries as `X-Proxy-Token`. The service does not start without it |
| `HOST` | `0.0.0.0` | Listen address. Set `127.0.0.1` for a native start that only local callers use |
| `PORT` | `3000` | Listen port |
| `BROWSER_ENGINE` | `axios` | Engine when a request names none: `axios` (plain forward), `puppeteer`, `cloak` |
| `PROXIES_<CC>` | *(none)* | One per country, e.g. `PROXIES_JP`. The pool inline or a path to it |
| `DEBUG` | `false` | Per-attempt logging |
| `ALLOWED_PRIVATE_HOSTS` | *(empty)* | Comma-separated hostnames that may resolve to private addresses, for self-hosted targets |
| `RESPONSE_TIMEOUT` | `5000` | How long a browser engine waits for a challenge to clear |
| `RESPONSE_TIMEOUT_CAP` | `120000` | Upper bound on `X-Proxy-Timeout` |
| `MAX_RETRIES_CAP` | `3` | Upper bound on `X-Proxy-Max-Retries` |
| `NAV_TIMEOUT` | `30000` | Per-attempt request/navigation timeout |
| `BROWSER_CONCURRENCY` | `4` | Concurrent browser-engine requests, one Chrome each. At least `1` |
| `BROWSER_QUEUE` | `32` | Browser requests that may wait for a slot; past that they get `503 busy` |
| `AXIOS_CONCURRENCY` | `16` | Concurrent `axios` requests |
| `AXIOS_QUEUE` | `128` | `axios` requests that may wait for a slot; past that they get `503 busy` |
| `MAX_BODY_BYTES` | `20971520` | Response size ceiling, decompressed (the rendered document for the browser engines); past it `502 response-too-large` |
| `FORWARD_USER_AGENT` | Firefox 144 | Default `User-Agent` sent upstream by `axios`; `puppeteer` and `cloak` send their own |
| `FORWARD_ACCEPT` | browser `Accept` | Default `Accept` sent upstream; `cloak` sends its own |
| `FORWARD_ACCEPT_LANGUAGE` | `en-US,en;q=0.5` | Default `Accept-Language` sent upstream; `cloak` sends its own |

Everything is read in [`src/environment.ts`](src/environment.ts) via `envalid`.

## Request headers

`GET /<target url>`. Control headers are consumed here and never forwarded:

| Header | Purpose |
|---|---|
| `X-Proxy-Token` | Required on every request, equal to `NEWS_PROXY_TOKEN`; anything else gets `401` |
| `X-Browser-Engine` | `axios` \| `puppeteer` \| `cloak` |
| `X-Proxy-Country` | 2-letter code; a country with no pool falls back to a random proxy |
| `X-Proxy-Use` | `false` to connect directly |
| `X-Proxy-ID` | Pin one proxy by id |
| `X-Proxy-Max-Retries` | Rotations on a blocked attempt |
| `X-Proxy-Timeout` | Challenge wait budget |
| `X-Proxy-Wait-Until` | Browser engines: `load`, `domcontentloaded`, `networkidle0`, `networkidle2`. A page whose document is complete at the timeout is returned as it is |
| `X-C-<name>` | Override an outgoing header. Empty value removes it |

The target must be an `http` or `https` URL whose host resolves to public addresses, on
every redirect too: loopback, private, link-local, CGNAT, multicast and metadata addresses
answer `403 destination-refused`.

The browser engines send all of a page's traffic (subresources, redirects, popups, workers,
websockets) through a forward proxy on loopback opened for the request, which applies the
same check to every connection and adds the upstream proxy's credentials: Chrome never
holds them, and a site that answers `401` gets no credentials.

`X-C-*` headers other than `User-Agent`, `Accept` and `Accept-Language` (credentials, API
keys, cookies, anything else) go only to the target's origin: the browser engines add them
to the page's requests to that origin alone, and `axios` drops them on a redirect to
another origin.

`X-C-User-Agent` and `X-C-Accept-Language` are applied through the browser APIs on the
browser engines, so `navigator.userAgent` and `navigator.languages` stay consistent with
the headers. Connection-level headers (`Connection`, `Host`, `Content-Length`,
`Transfer-Encoding`, `Proxy-Authorization`, …) are dropped for every engine, and the
`Sec-Fetch-*` / `Sec-CH-*` families for the browser engines — Chrome computes them,
and a hand-written value contradicts the rest of the request.

## Proxy pool

Pools come from `PROXIES_<CC>` environment variables, one per country — there is no pool
file. A request naming a country with no pool, or naming none, draws at random from every
proxy loaded.

One `host:port:username:password` per line (commas also work). Blank lines and `#`
comments are ignored, malformed lines are counted and skipped rather than becoming a proxy
with a `NaN` port, and duplicates are dropped per pool. Counts are printed at startup —
**check them**, because an empty pool is not an error:

```
Proxy pool jp: 12 proxies from $PROXIES_JP
```

A value containing no `:` is treated as a path to a file instead, which is the escape
hatch for a pool too large for one variable: Linux caps a single environment variable at
128 KiB (`MAX_ARG_STRLEN`), roughly 2,800 proxies, past which `execve` fails with
`E2BIG` and the process never starts.

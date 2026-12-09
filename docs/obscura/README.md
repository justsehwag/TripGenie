# Obscura browser extraction (itinerary prices and opening hours)

This folder describes the optional Obscura step of the TripGenie itinerary. Obscura is a headless browser. When SearXNG found a page for an attraction but no price or no opening hours, the app asks Obscura to open that page and read it. All hostnames and secrets here are placeholders (`search.example.com`, `CHANGE_ME_...`). Never commit real values.

The feature is off by default. With the flag off, the itinerary behaves exactly as before.

## What it does and does not do

Does:

- Reads **attraction ticket prices** and **opening hours** for sight stops, from pages that SearXNG already returned for that stop (at most two pages per stop).
- Runs only for a stop that still has no accepted web price, or whose Google Places record has no opening hours.
- Passes every extracted price through the same validators as SearXNG prices before the itinerary shows it.
- Shows extracted opening hours under the label "Typical hours", only when Google Places gave none. It never changes a scheduled time.

Does not:

- **No flight or hotel lookups in this release.** SerpApi remains the only source of flight and hotel prices. The trigger helpers `needsFlightPrice` and `needsHotelPrice` exist in `lib/obscura/triggers.ts` but nothing calls them.
- **`/api/activity-prices` is not hooked.** Only the itinerary batch (`lib/itinerary/places-first-batch.ts`) uses Obscura.
- **Meals are excluded.** Restaurant and lunch stops are never attempted.
- It does not open search results pages, aggregator sites or any URL that SearXNG did not return.
- It does not use stealth mode, proxies or CAPTCHA solving.

"Wherever supported" means: a page is used only if it is https, passes the denylist, its robots.txt allows the path, it is not a block page, and its text holds a price or an hours pattern that the parsers accept. Many sites will give nothing (script-heavy pages, blocked pages, prices shown as images). In that case the stop keeps whatever SearXNG or the existing fallbacks gave it.

## Architecture

```mermaid
flowchart LR
  Browser["Traveller browser"] -->|"POST /api/ai"| App["Next.js on Amplify (SSR Lambda)"]
  App -->|"GET /search"| Caddy
  App -->|"POST /obscura/v1/render"| Caddy
  subgraph Host["EC2 or VPS (outside Amplify)"]
    Caddy["Caddy (80, 443, secret header check)"]
    Caddy -->|"/ (SearXNG header)"| SearXNG["SearXNG :8080"]
    Caddy -->|"/obscura/* (Obscura header)"| Sidecar["Sidecar :8787 (Bearer token)"]
    Sidecar -->|"CDP WebSocket + CDP token"| Obscura["Obscura :9222 (--obey-robots)"]
  end
  Obscura -->|"HTTPS"| Sites["Public attraction pages"]
```

Text description:

1. The itinerary batch builds the final stops, then calls `enrichStops` (`lib/itinerary/enrichment.ts`). SearXNG research runs first.
2. For each sight stop still without a price, or with Google hours missing, `enrichStops` collects an input. `lib/obscura/wiring.ts` supplies the extraction service, created once per Lambda instance. If the flag is off or the configuration is invalid, it supplies nothing and none of this runs.
3. The service (`lib/obscura/service.ts`) picks up to 2 candidate URLs per stop from the SearXNG snippets, applies the denylist, fetches the host's `robots.txt` through the sidecar, and checks the per-host gate.
4. Each allowed page is sent with `POST {OBSCURA_BASE_URL}/v1/render`. Caddy checks the Obscura secret header, strips `/obscura`, and forwards to the sidecar. The sidecar checks the Bearer token, opens a fresh browser context in Obscura over CDP and returns the page text.
5. The app runs the price and hours parsers on the text. Only validated numbers, the host and rebuilt hours text are kept. The page text is discarded.

Access path decision: the app talks to a small authenticated HTTP sidecar, not to Obscura's CDP port. CDP gives full control of a browser and has no per-request policy, so it stays on the internal Docker network and is never exposed. The sidecar accepts one narrow request shape and limits what it returns.

## Access rules

| Rule | How it is enforced |
|---|---|
| Non-stealth | Obscura runs without `--stealth`, without `--proxy`. Use an image tag without a `-stealth` suffix. |
| robots.txt, in Obscura | `serve ... --obey-robots` on every start (compose and EC2 template). |
| robots.txt, in the app | Before the first page of a host, the app fetches `https://{host}/robots.txt` through the sidecar. The user-agent token is `TripGenieBot`. The most specific group wins, then `*`. The longest matching rule wins and Allow wins a tie. Disallowed paths are skipped. If robots.txt cannot be fetched (error, block, timeout), the host is skipped. A 404 or 410 means no rules. Rules are cached per host. |
| User-agent | `TripGenieBot/1.0 (+{OBSCURA_USER_AGENT_CONTACT})`. The contact URL is required. |
| Default denylist | Never opened. Matches the host or any subdomain: `google.com/travel` (path prefix), `skyscanner`, `makemytrip`, `booking.com`, `expedia`, `agoda`, `kayak`, `goibibo`, `cleartrip`, `tripadvisor`. An entry without a dot (for example `skyscanner`) matches any host that has it as a whole label. |
| Extra denylist | `OBSCURA_DOMAIN_DENYLIST_EXTRA`: comma-separated hosts or `host/path` prefixes, same matching, added to the default list. Entries over 100 characters are dropped and at most 50 are kept. It cannot remove a default entry. |
| Stop on a block | HTTP 401, 403 or 429 from the page, or a challenge page (title or first 2000 characters mention captcha, "verify you are human", "access denied", "unusual traffic", "attention required" or "checking your browser"). The host is marked blocked, nothing more is opened on it, and no retry is made. |
| Block back-off | The larger of `OBSCURA_BLOCK_TTL_MS` and the `Retry-After` value, never more than 6 hours. |
| Per-host interval | One page open per host per `OBSCURA_DOMAIN_INTERVAL_MS` (default 5000 ms). **This is enforced per Lambda instance only.** Amplify can run several instances, and they do not share state, so the combined rate on one site can exceed the setting. Keep the value conservative. |
| Concurrency | At most `OBSCURA_MAX_CONCURRENCY` renders at once in one Lambda instance (default 2). The sidecar enforces its own cap (`SIDECAR_MAX_CONCURRENCY`, default 2) across all instances and answers 429 above it. |
| Size of crawl | At most 6 page opens per itinerary batch (robots.txt fetches not counted) and at most 2 URLs per stop. |
| Same-site navigation | The request lists `allowedHosts` (the host and its `www` pair). The sidecar fails document requests to any other host, and the app discards a result whose final URL left those hosts or hit the denylist. |

The operator must read each site's terms before relying on it. Add a host to `OBSCURA_DOMAIN_DENYLIST_EXTRA` when its terms forbid automated access.

## Fallback order

For one sight stop:

1. **Price:** SearXNG web price. If none, Obscura (this feature). If none, the existing price fallback (Google price info, then AI estimate) when that is enabled. Otherwise the stop shows no web price.
2. **Hours:** Google Places hours. If none, a SearXNG hours detail when one exists. If none, Obscura. If none, "Hours not listed".

Obscura never overwrites a price or hours value that already exists. Any error, timeout, block or exception leaves the SearXNG result unchanged, and the itinerary is returned normally. Obscura also runs only when SearXNG research itself is on and reachable: it needs `TRIPGENIE_WEB_PRICING_ENABLED` and `SEARXNG_BASE_URL`, because `enrichStops` returns early without them. A stop whose SearXNG check did not complete is skipped.

## Budgets and timeouts

| Item | Value |
|---|---|
| Itinerary batch budget (`BATCH_REQUEST_BUDGET_MS`) | 25 s |
| Enrichment gets | what is left of the batch budget, minus 0.5 s finalize reserve and 0.5 s response margin |
| SearXNG research (`RESEARCH_BUDGET_MS`) | up to 8 s, runs first |
| Obscura step | `min(OBSCURA_MAX_BUDGET_MS, time left after SearXNG, minus a 3 s reserve)`. Default setting 6 s, maximum 10 s. Skipped when under 0.8 s. |
| One page | `OBSCURA_PAGE_TIMEOUT_MS` (default 6 s), also capped by the time left. The client allows 1 s more for the sidecar to answer. |
| robots.txt fetch | up to 2 s |
| Sidecar request limit | 10 s per render (`timeoutMs` is clamped to 1000 to 10000), 15 s per HTTP request |
| Obscura container | navigation 5 s, script 3 s, fetch 5 s, CDP command 7 s |

The Obscura step is always bounded by the remaining batch budget, so enabling it does not extend the 25 s batch deadline. At the end of the budget, running work is abandoned and whatever finished is used. Stops that need a price are tried before stops that only need hours.

The client wait for one batch is 30 s (`BATCH_CLIENT_TIMEOUT_MS`). The Amplify platform time limit noted in `docs/searxng/README.md` applies here as well.

## Caching

All caches are in memory, per Lambda instance. They are lost when the instance is recycled.

| Cache | Lifetime | Notes |
|---|---|---|
| Extracted value (price or hours) | `OBSCURA_CACHE_TTL_MS` (default 24 h) | Keyed by page URL without query or fragment, plus data type. At most 200 entries, oldest evicted first. |
| "Nothing found" or failed page | 5 minutes (fixed) | Avoids reopening a page that gave nothing. |
| Blocked host | `OBSCURA_BLOCK_TTL_MS` (default 6 h, maximum 6 h) | Also kept in the host gate. |
| robots.txt rules | `OBSCURA_CACHE_TTL_MS`; 5 minutes after a failed fetch | At most 200 hosts. |

Two requests for the same page at the same time share one render.

## Provenance and what the traveller sees

Every extracted result records:

| Field | Meaning |
|---|---|
| `sourceUrl`, `sourceHost` | The page that was read (https, no fragment). |
| `retrievedAt` | ISO time of the extraction. |
| `method` | `obscura-text`, `obscura-markdown` or `obscura-eval`, as reported by the sidecar. |
| `accuracy` | `verified-on-page` when the stop name appears within 200 characters of the accepted figure. Otherwise `approximate`. Hours are always `approximate`. |

In the itinerary:

- A price shows with the web price badge, the source host as a link to the page, and the checked date. The basis text depends on accuracy: "Figure read on the {host} page for this place." or "Approximate figure from {host}. Check before you go."
- The source host is added to the itinerary's source list.
- Hours show on the stop as "Typical hours: ..." with the text rebuilt from parsed structure, for example `Mon-Fri 09:00-17:00; Sat 10:00-14:00`. The page is recorded in the stop's web details and source list.
- `method` and `accuracy` are kept in the extraction result and cache. Only the accuracy-based basis text reaches the traveller; the raw `method` value does not.

## Security

- **Two layers on the public path.** Caddy requires the Obscura secret header on `/obscura/*` and returns 403 otherwise. The sidecar then requires `Authorization: Bearer {OBSCURA_AUTH_TOKEN}`, compared in constant time.
- **Separate CDP token.** `OBSCURA_CDP_TOKEN` is shared only by the `obscura` and `sidecar` containers. It never goes to the app, Amplify or Caddy, and must differ from `OBSCURA_AUTH_TOKEN`. With the EC2 template it is generated on the host at every boot. Obscura refuses a non-loopback bind without a token of at least 32 bytes.
- **No published ports** except Caddy's 80 and 443. Obscura (9222), the sidecar (8787) and SearXNG (8080) are reachable only on the internal Docker network.
- **SSRF guard stays on.** `OBSCURA_ALLOW_PRIVATE_NETWORK` is not set. The sidecar also accepts only https URLs with a real DNS hostname (no IP literals, `localhost`, `.internal` or `.local`).
- **Fresh browser context** for every request, so no cookies or storage carry over.
- **Counts-only logs.** The app writes one line per extraction call, `[obscura-health] attempts=N ok=N blocked=N timeout=N failed=N skipped=N`. The sidecar writes `[obscura-sidecar] total=N ok=N unauthorized=N bad=N busy=N timeout=N failed=N`. No URL, host, page text, title, token or error message is logged.
- **Page text is data, not instructions.** It is sanitised (control and zero-width characters removed, length-limited), read only by the price and hours parsers, and never copied into a result or sent to a model.
- **Secrets are server-only.** None of the app variables has a `NEXT_PUBLIC_` prefix. In Amplify they are inlined into the server bundle by `next.config.ts`.
- **No SSH.** The EC2 template opens only 80 and 443 and uses Session Manager for access.

## App configuration (Amplify)

All 13 are server-only. Integer values are clamped to the bounds below. A malformed value falls back to the default.

| Variable | Default | Bounds | Meaning |
|---|---|---|---|
| `TRIPGENIE_OBSCURA_ENABLED` | off | `true` or `1` (case-insensitive) | Master switch. Anything else or unset is off. |
| `OBSCURA_BASE_URL` | none | https, no username or password | Sidecar base, for example `https://search.example.com/obscura`. The client appends `/v1/render`. Trailing slashes are removed. |
| `OBSCURA_AUTH_TOKEN` | none | at least 32 characters, no line breaks | Bearer token the sidecar expects. |
| `OBSCURA_SECRET_HEADER_NAME` | none | letters, digits, hyphen | Header name Caddy checks, for example `X-TripGenie-Obscura-Key`. |
| `OBSCURA_SECRET_HEADER_VALUE` | none | no line breaks | Secret Caddy expects. Name and value must both be set, otherwise no header is sent. |
| `OBSCURA_USER_AGENT_CONTACT` | none | https URL, no credentials, not `https://example.com/...` | Page describing the crawler, placed in the user-agent. Required: without a real value the feature stays off. |
| `OBSCURA_DOMAIN_DENYLIST_EXTRA` | empty | up to 50 entries of 100 characters | Extra hosts or `host/path` prefixes never opened. |
| `OBSCURA_DOMAIN_INTERVAL_MS` | 5000 | 1000 to 60000 | Minimum gap between opens of one host, per Lambda instance. |
| `OBSCURA_MAX_CONCURRENCY` | 2 | 1 to 4 | Parallel renders per Lambda instance. |
| `OBSCURA_PAGE_TIMEOUT_MS` | 6000 | 1000 to 10000 | Per-page timeout. |
| `OBSCURA_MAX_BUDGET_MS` | 6000 | 1000 to 10000 | Total Obscura time per itinerary batch. |
| `OBSCURA_CACHE_TTL_MS` | 86400000 | 60000 to 604800000 | Lifetime of a cached value and of robots.txt rules. |
| `OBSCURA_BLOCK_TTL_MS` | 21600000 | 60000 to 21600000 | Back-off after a block. |

The feature is active only when the flag is on **and** the base URL, the token and the contact URL are all valid (`obscuraRuntimeConfig()` in `lib/config.ts`). If any of them is missing or invalid, it silently stays off.

Other variables read in `lib/config.ts` that this feature depends on or sits beside:

| Variable | Role here |
|---|---|
| `TRIPGENIE_WEB_PRICING_ENABLED` | Must be `true` or `1`. `enrichStops` does nothing without it, so Obscura never runs. |
| `SEARXNG_BASE_URL` | Must be set. Obscura candidates come from SearXNG results. See `docs/searxng/README.md`. |
| `TRIPGENIE_SEARXNG_ENABLED` | SearXNG grounding flag. Independent of Obscura. |
| `SERPAPI_MONTHLY_SOFT_LIMIT` | SerpApi budget for flights and hotels. Unchanged by Obscura. |
| `TRIPGENIE_WIKIMEDIA_CONTACT` | Wikimedia user-agent contact. Unrelated to Obscura. |

On Amplify, all 13 Obscura names are listed in `next.config.ts` (`passthrough`) and in the `preBuild` loop of `amplify.yml`. They are inlined at build time, so any change needs a redeploy. Set them on the Amplify app and branch as for the other variables; do not use the console env-var editor, whose save can replace the whole set (see the comment at the top of `amplify.yml`).

## Sidecar configuration

These are set on the host (compose `.env`, or the EC2 template), not in Amplify.

| Variable | Default | Meaning |
|---|---|---|
| `OBSCURA_AUTH_TOKEN` | none (required) | Bearer token expected from the app, at least 32 characters. Same value as in Amplify. |
| `OBSCURA_CDP_TOKEN` | none (required) | Secret for the CDP WebSocket, at least 32 characters. Not the same as the auth token. The sidecar exits at start if either token is shorter than 32. |
| `OBSCURA_CDP_URL` | `ws://obscura:9222` | CDP endpoint on the internal network. |
| `SIDECAR_PORT` | 8787 | Listen port (1 to 65535). |
| `SIDECAR_MAX_CONCURRENCY` | 2 | Parallel renders (1 to 4). Over the cap returns 429. Keep it equal to `OBSCURA_MAX_CONCURRENCY`, or higher if several app instances share the sidecar. |
| `OBSCURA_SECRET_HEADER_VALUE` | none (required for compose) | Read by Caddy only. Must equal the app value. |
| `SEARXNG_SECRET_HEADER_VALUE` | none (required for compose) | Read by Caddy only. |
| `OBSCURA_NAV_TIMEOUT_MS`, `OBSCURA_SCRIPT_DEADLINE_MS`, `OBSCURA_FETCH_TIMEOUT_MS`, `OBSCURA_CDP_COMMAND_TIMEOUT_MS` | 5000, 3000, 5000, 7000 (set in compose) | Obscura container limits. |

Sidecar contract (`docs/obscura/sidecar/server.mjs`): `POST /v1/render` and `GET /healthz`, nothing else. The request body is at most 8 KB and holds `url`, `allowedHosts` (at most 6), `timeoutMs`, `userAgent` and `kind` (`page` or `robots`). A `robots` request always targets `/robots.txt` on the same host. The response is `{ finalUrl, status, title, text, method, retryAfterSec? }` with the title capped at 200 and the text at 20000 characters. Errors return `{ error: "<code>" }` with 400 (bad request), 401 (bad token), 429 (over the cap), 502 (blocked navigation or failure) or 504 (timeout).

## Request contract (what the client sends)

Source of truth: `lib/providers/obscura.ts`.

- **Method and path:** `POST {OBSCURA_BASE_URL}/v1/render`
- **Headers:** `Content-Type: application/json`, `Accept: application/json`, `Authorization: Bearer {token}`, plus the configured secret header. Redirects are not followed.
- **Body:** `url`, `allowedHosts`, `timeoutMs`, `userAgent`, `kind`.
- **Response fields read:** `finalUrl` (https, no credentials), `status` (integer 100 to 599), `title`, `text`, `method` and optional `retryAfterSec`.

| Result | When |
|---|---|
| `ok` | 2xx response, valid body, page status below 300, not a block page. |
| `blocked` | HTTP 401, 403 or 429 from the sidecar or Caddy, or a block page. |
| `not-found` | Page status 404 or 410. |
| `timeout` | No answer within the page timeout plus 1 s. |
| `failed` | Any other status, a redirect, a bad body, or a network error. |

Note that a 403 from Caddy (wrong header) and a 401 from the sidecar (wrong token) both count as `blocked` in the app, and the host is then backed off. See Troubleshooting.

## Deployment option A: docker compose

Use a VPS or any Docker host. This stack also runs SearXNG, so it replaces `docs/searxng/docker-compose.yml`.

1. Edit `docs/obscura/Caddyfile` and replace `search.example.com` with your hostname. Point its DNS A record at the host.
2. Pick an Obscura image tag or digest that is the non-stealth build. Replace `CHANGE_ME_PINNED_TAG_OR_DIGEST` in `docker-compose.yml`. Also pin `searxng/searxng` and `node:22-alpine`.
3. Create `docs/obscura/.env` (untracked) with four different random values, for example from `openssl rand -hex 32`:

   ```
   SEARXNG_SECRET_HEADER_VALUE=CHANGE_ME_SEARXNG_PROXY_SECRET
   OBSCURA_SECRET_HEADER_VALUE=CHANGE_ME_OBSCURA_PROXY_SECRET
   OBSCURA_AUTH_TOKEN=CHANGE_ME_APP_BEARER_TOKEN_AT_LEAST_32_CHARS
   OBSCURA_CDP_TOKEN=CHANGE_ME_CDP_TOKEN_AT_LEAST_32_CHARS_DIFFERENT_FROM_AUTH
   ```

4. Start it: `docker compose -f docs/obscura/docker-compose.yml --env-file docs/obscura/.env up -d`. Compose refuses to start if a variable is unset.
5. Confirm only Caddy publishes ports: `docker compose ps`. Check the logs with `docker compose logs sidecar obscura`.
6. Run the smoke script (below), then set the Amplify variables and redeploy.

The compose file sets `mem_limit: 1g` and `cpus: 1.0` for Obscura, 256 MB for the sidecar, a read-only filesystem and `cap_drop: ALL` for each service.

## Deployment option B: EC2 template

`docs/obscura/ec2-searxng-obscura.yaml` creates one Graviton instance (default `t4g.medium`, also `t4g.large`) with Amazon Linux 2023, SearXNG, Obscura, the sidecar and Caddy. Access is by Session Manager only. `docs/searxng/ec2-searxng.yaml` is not changed.

1. **Create three SecureString parameters** in the stack's region. Names are the template defaults, change them with the matching parameters:

   ```
   aws ssm put-parameter --type SecureString --name /tripgenie/searxng/header-secret --value "CHANGE_ME_SEARXNG_PROXY_SECRET"
   aws ssm put-parameter --type SecureString --name /tripgenie/obscura/auth-token --value "CHANGE_ME_APP_BEARER_TOKEN_AT_LEAST_32_CHARS"
   aws ssm put-parameter --type SecureString --name /tripgenie/obscura/header-secret --value "CHANGE_ME_OBSCURA_PROXY_SECRET"
   ```

   Skip the first if it already exists from the SearXNG stack. There is no parameter for the CDP token: the instance generates it at every boot.
2. **Upload the sidecar script to S3.** The template fetches it at boot, because the sidecar code does not fit in EC2 user data. The instance role may read only that one object.

   ```
   aws s3 cp docs/obscura/sidecar/server.mjs s3://CHANGE_ME_BUCKET/obscura/sidecar/server.mjs
   Get-FileHash -Algorithm SHA256 docs/obscura/sidecar/server.mjs
   ```

   Pass the hash as `SidecarSha256` so a replaced object is refused.
3. **Pin the Obscura image.** `ObscuraImage` defaults to a `CHANGE_ME` placeholder and setup stops with an error until you replace it with an arm64-capable, non-stealth image, ideally `name@sha256:...`. Pin `SearxngImage` and `SidecarNodeImage` too.
4. **Deploy the stack:**

   ```
   aws cloudformation deploy --template-file docs/obscura/ec2-searxng-obscura.yaml --stack-name tripgenie-search-obscura --capabilities CAPABILITY_IAM --parameter-overrides VpcId=vpc-CHANGE_ME SubnetId=subnet-CHANGE_ME SidecarS3Bucket=CHANGE_ME_BUCKET SidecarSha256=CHANGE_ME_HASH ObscuraImage=CHANGE_ME_IMAGE
   ```

   The subnet must be public and assign public IPv4 addresses. Setup progress is in `/var/log/searxng-setup.log` (open a Session Manager session).
5. **Read the stack outputs.** `SearxngBaseUrl` goes to `SEARXNG_BASE_URL`, `ObscuraBaseUrl` (`https://<ip>.sslip.io/obscura`) goes to `OBSCURA_BASE_URL`, and the header names go to the two `..._HEADER_NAME` variables.
6. **Run the smoke script** (below).
7. **Set the Amplify variables** (table above) and **redeploy** the app.

The hostname is derived from the public IP and the template has no Elastic IP. If the instance is stopped and started, the hostname changes: update `SEARXNG_BASE_URL` and `OBSCURA_BASE_URL` in Amplify and redeploy. For a stable name, put your own domain on an Elastic IP and adjust the Caddy block.

Differences from the compose stack: Obscura gets `--memory 1200m --cpus 1.5`, and the Caddy block in the template does not set the `request_body` size limits that `docs/obscura/Caddyfile` has.

## Enabling and disabling

- **Enable:** set `TRIPGENIE_OBSCURA_ENABLED=true` together with the other variables, after the smoke script passes. Redeploy.
- **Disable:** remove the variable or set it to anything other than `true` or `1`, then redeploy. The itinerary then makes no Obscura call, creates no extraction service and returns the same output as before the feature existed. The host stack can stay up or be stopped.
- **Emergency stop without a redeploy:** stop the `obscura` or `sidecar` container. The app then counts failures, skips Obscura for that request and carries on with the SearXNG result.

## Verification before enabling

The live smoke script is not part of the test suite. Run it from the app root:

```
$env:OBSCURA_BASE_URL = "https://search.example.com/obscura"
$env:OBSCURA_AUTH_TOKEN = "CHANGE_ME_APP_BEARER_TOKEN_AT_LEAST_32_CHARS"
$env:OBSCURA_SECRET_HEADER_NAME = "X-TripGenie-Obscura-Key"
$env:OBSCURA_SECRET_HEADER_VALUE = "CHANGE_ME_OBSCURA_PROXY_SECRET"
node scripts/obscura-smoke.mjs https://example.com/
```

It sends one `page` render and one `robots` render and prints only `status`, `textChars` and `finalUrlSameHost` for each, then `SMOKE PASS` or `SMOKE FAIL`. It exits 1 on failure. The page check needs a 2xx status, some text and a final URL on the same host. The robots check also accepts 404 or 410. Use a public page you are allowed to fetch.

A passing run also confirms the CDP assumptions listed under Known limitations. Do not enable the flag until it passes.

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Smoke script prints `status=403` and `textChars=0` | Caddy rejected the request: the Obscura header name or value is wrong or missing. Check `OBSCURA_SECRET_HEADER_NAME` and `OBSCURA_SECRET_HEADER_VALUE` against `OBSCURA_SECRET_HEADER_VALUE` on the host. |
| `status=401` | The sidecar rejected the Bearer token. `OBSCURA_AUTH_TOKEN` differs between the app (or the script) and the host. |
| `status=429` | The sidecar is at its concurrency cap, or the request limit of the target site. Lower `OBSCURA_MAX_CONCURRENCY` or raise `SIDECAR_MAX_CONCURRENCY`. |
| `status=502` or `504` | The sidecar could not finish: Obscura not reachable, CDP error, navigation to a host outside `allowedHosts`, or timeout. Read `docker compose logs sidecar obscura`. |
| App log shows `blocked` high and `ok=0` | A 403 from Caddy, a 401 from the sidecar and a 429 over the cap all count as `blocked`, and the app backs the host off for up to 6 hours (per instance). Fix the credential or cap first, then redeploy to clear the in-memory back-off. Genuine site blocks also show here. |
| `timeout` in the log | No answer within the page timeout plus 1 s. Check host CPU and memory, the `OBSCURA_*_TIMEOUT_MS` container limits, or raise `OBSCURA_PAGE_TIMEOUT_MS` (maximum 10000). The batch budget still applies. |
| `skipped` high | No budget left, robots.txt disallows or could not be read, per-host interval not elapsed, the 6-page cap reached, or no candidate URL passed the denylist. Normal for most stops. |
| `failed` high | Sidecar down, bad base URL, a redirect on the base URL, or a body the client could not parse. Use the exact final `https` URL as `OBSCURA_BASE_URL`. |
| Sidecar cannot reach `obscura:9222` (connection refused in the sidecar log) | The Obscura docs do not state the image's default bind address. Add `"--host", "0.0.0.0"` to the `command` of the `obscura` service (or after `serve` in the EC2 template's `docker run`) after checking `obscura serve --help`. The CDP token requirement for a non-loopback bind is already met. |
| Sidecar logs `cdp-connect` or the smoke test fails right after a 401 from Obscura | The Node WebSocket did not send the Authorization header, or the CDP tokens differ. See the CDP assumptions below. |
| Sidecar exits at start | `OBSCURA_AUTH_TOKEN` or `OBSCURA_CDP_TOKEN` is missing or shorter than 32 characters. |
| Feature does nothing and no `[obscura-health]` line appears | Flag off, a variable missing or invalid (check the contact URL is not `https://example.com/...`), `TRIPGENIE_WEB_PRICING_ENABLED` or `SEARXNG_BASE_URL` missing, or the variables were changed without a redeploy. |
| Setup stops on the EC2 instance | `ObscuraImage` is still the placeholder, the S3 object or hash does not match, or an SSM parameter is missing. See `/var/log/searxng-setup.log`. |

## Known limitations

- **The deployment files have not been run against a real Obscura.** `docker-compose.yml`, `Caddyfile`, `ec2-searxng-obscura.yaml` and `sidecar/server.mjs` were written from the Obscura documentation and checked for syntax only. Treat the first deployment as a test, and use the smoke script.
- **`cfn-lint` has not been run** on `ec2-searxng-obscura.yaml`.
- **CDP assumptions not verified** (listed in the header of `sidecar/server.mjs`): Node 22's global `WebSocket` accepts a `{ headers }` second argument to send the Authorization header; `Target.attachToTarget` supports `flatten: true`; `Network.responseReceived` is emitted for the main document with type `Document` and a numeric status (otherwise the status falls back to the navigation timing entry, then 200); `Fetch.requestPaused` may not fire for redirect hops (the sidecar re-checks the final location host); the shape of the `LP.getMarkdown` result; `Network.getResponseBody` on the robots.txt document returns `{ body, base64Encoded }`; and `Page.navigate` may resolve before load (the sidecar polls `readyState` for up to 1.5 s).
- **Rate limits are per Lambda instance.** The per-host interval, the page cap and the caches are not shared between instances. The sidecar's concurrency cap is the only global limit.
- **Coverage is partial.** Only text-based prices and hours that the parsers accept are used. Overnight hours and inconsistent tables are rejected rather than guessed.
- **Prices and hours are advisory.** The itinerary labels them with their source and check date, and the basis text asks the traveller to check before going.
- **Flights, hotels and `/api/activity-prices` are out of scope** for this release. SerpApi remains the only visible source for flights and hotels.

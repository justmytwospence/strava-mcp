# Configuration

Everything is an environment variable. With Compose they come from `.env` (copy `.env.example`, which lists them with the same descriptions): Compose reads it to interpolate `compose.yaml` and passes the whole file to the server container through `env_file`, so any variable on this page can be set there, listed in the example or not. Only the three marked required need a value, and an empty value is the same as unset. Running the image or the npm package directly, set them in the environment.

## Strava

| Variable | Default | Meaning |
|---|---|---|
| `STRAVA_CLIENT_ID` | required | Your Strava API application ([settings/api](https://www.strava.com/settings/api)). |
| `STRAVA_CLIENT_SECRET` | required | Its client secret. |
| `STRAVA_TOKEN_FILE` | `/data/tokens.json` in the image, `./state/tokens.json` otherwise | Where the OAuth token pair lives. Written by `strava-mcp-auth` and rewritten after every refresh (Strava rotates refresh tokens). Preferred over the variables below when it exists. |
| `STRAVA_REFRESH_TOKEN` | unset | A refresh token from your own OAuth flow; used only when the token file has none. |
| `STRAVA_ACCESS_TOKEN` | unset | A current access token (one is minted from the refresh token otherwise). |
| `STRAVA_AUTH_PORT` | `8765` | The port `strava-mcp-auth` listens on for Strava's redirect (`http://localhost:<port>/callback`); also `--port`. Publish the same port when running it through Compose (`-p <port>:<port>`). |
| `STRAVA_API_BASE` | `https://www.strava.com/api/v3` | Strava's [changelog](https://developers.strava.com/docs/changelog/) announces `https://api-v3.strava.com` as the new base URL, available from January 4, 2027; set it to switch early. |
| `STRAVA_UNITS` | the athlete's preference | `metric` or `imperial`, for how the prompts and the GPX export format distances, paces, elevation and weight. |

## MCP endpoint

| Variable | Default | Meaning |
|---|---|---|
| `MCP_TRANSPORT` | `http` in the image, `stdio` otherwise | `http` serves Streamable HTTP at `/mcp` (and `/`); `stdio` is for clients that spawn the process. |
| `PORT` | `8000` | HTTP port inside the container. `STRAVA_MCP_PORT` (default `8000`) is the host port Compose publishes it on. |
| `MCP_BEARER_TOKEN` | required by Compose, optional otherwise | Bearer token clients must send on `/mcp`. Unset leaves the endpoint open, which is only acceptable on a network you trust. |
| `MCP_ALLOWED_HOSTS` | any | Comma-separated hostnames clients use in the `Host` header (DNS-rebinding protection). Set it when the server is reachable through a reverse proxy, e.g. `strava.example.com`. `localhost` and `127.0.0.1` are always allowed. |

## Snapshot, export and sync

| Variable | Default | Meaning |
|---|---|---|
| `STRAVA_EXPORT` | `off` | `canonical` writes the canonical activity export after each snapshot publish ([Export API](reference/export.md#canonical-activity-export)) |
| `STRAVA_EXPORT_WEATHER` | `on` | With the canonical export: ask [Open-Meteo](https://open-meteo.com) for the weather along each outdoor activity's track (one point every 10 minutes: positions, altitudes and times are sent) and write it as `weather`; `off` writes `null` |
| `STRAVA_EXPORT_DIR` | `<data dir>/export` | Where it is written (`canonical-v1/` inside) |
| `EXPORT_TOKEN` | unset | Bearer for `/export/canonical/v1/`; disabled without it |
| `EXPORT_CORS_ORIGINS` | unset | Comma-separated browser origins allowed to read the export |
| `EXPORT_OIDC_ISSUER` | unset | An `https://` OIDC issuer: browser apps sign in there and the export accepts its JWTs issued to `EXPORT_OIDC_CLIENT_ID`. Unset: the server runs its own one-page sign-in (approve with `EXPORT_TOKEN`) |
| `EXPORT_OIDC_CLIENT_ID` | `effortcurve` | The OIDC client the browser app uses |
| `SNAPSHOT_TOKEN` | unset | Serve the read-only snapshot at `GET /snapshot.duckdb` and the live export at `GET /export/sync` ([Export API](reference/export.md)) to this bearer token. Unset: neither is served over HTTP. The Grafana and notebook profiles read the file from the volume and do not need it. |
| `STRAVA_SNAPSHOT_DIR` | `snapshot/` next to the mirror | Where the snapshot is published. |
| `STRAVA_WEBHOOK_URL` | unset | Public HTTPS URL for Strava's push events, with a secret path (`https://strava.example.com/webhook/<random>`). The server registers the subscription itself. Unset: the activity list is polled every 15 minutes. See [How sync works](sync.md#webhook). |
| `STRAVA_SYNC` | `on` | `off` disables the background sync and the snapshot timer: tools answer from the mirror and fetch what they are asked for. |
| `STRAVA_VERTMILL_DIR` | unset | Private absolute directory for the optional internal VertMill job. Requires HTTP transport and background sync. See [VertMill](#vertmill). |
| `STRAVA_VERTMILL_LEGACY_ATHLETE_ID` | unset | Explicit expected athlete ID for older token files without recorded athlete or scope metadata. The athlete is checked live; Strava enforces actual scopes. |
| `STRAVA_ROUTES_INTERVAL_MINUTES` | `60` | How often the route list (and so each route's starred flag, for which Strava sends no event) is refreshed, in minutes; `5` at the lowest. Each refresh costs one or two reads. Lower it when something consumes the starred flag promptly, such as [garmin-mcp's course cleanup](integrations/garmin-mcp.md). |
| `STRAVA_DB_PATH` | `/data/strava.duckdb` in the image, `./state/strava.duckdb` otherwise | The mirror file. Mount a volume. |

### VertMill

The integration is off by default and adds no MCP tools or HTTP routes. Strava's API policy restricts third-party MCP servers and certain data processing; enabling this feature does not establish Strava's authorization. The job uses the application's existing OAuth connection; it does not take another token. Older token files without athlete or scope metadata require an explicit `STRAVA_VERTMILL_LEGACY_ATHLETE_ID`; the service verifies the athlete live, while Strava enforces the actual read and write scopes. Explicitly mismatched stored metadata is never overridden.

`STRAVA_VERTMILL_DIR` must be a real, absolute directory owned by the service user, mode `0700`. Keep it outside Git and do not share it among service processes. The network-isolated Garmin evidence exporter writes `evidence.json`; the operator manages `control.json`. Both files must be owner-only (`0600`). Set `athleteId` to the expected numeric Strava athlete ID and `sinceUtc` to an explicit UTC timestamp. For writes, the cutoff must not precede ledger initialization. Keep `ledger.json` and `binding.key` private and intact across restarts; never reset them to retry an activity.

| `mode` | Behavior |
|---|---|
| `off` | Makes no Strava requests. Replace `control.json` atomically with this mode to pause the job, or unset `STRAVA_VERTMILL_DIR` and restart the service. A request already sent cannot be undone automatically. |
| `observe` | Initializes the ledger and checks eligibility with fresh reads; never edits an activity. |
| `next` | Set `untilUtc` to an explicit UTC time no more than 48 hours after `sinceUtc`. Selects the oldest qualifying future Watch App workout and permits one guarded correction. It does not automatically enable recurring sync. |
| `canary` | Requires `garminId`, the single numeric Garmin activity ID authorized for correction. It clears only the trainer flag after confirming the existing Strava activity already has the matching altitude stream and no map data. An uncertain write is verified with reads only, never retried. |
| `sync` | Requires `garminId` to name the verified canary. Set this mode only after confirming the activity has no map and the gain appears in the owner's **Progress → All Sports → Elevation**. Only newer eligible activities can be corrected. |

Keep ordinary Garmin-to-Strava sync enabled. The job cannot add missing altitude or guarantee All Sports credit. It does not upload or replace activities.

## Resources

| Variable | Default | Meaning |
|---|---|---|
| `DUCKDB_MEMORY_LIMIT` | `384MB` in the image | DuckDB's memory limit. The process needs roughly 300 MB on top of it. See [Operations](operations.md#memory). |
| `DUCKDB_THREADS` | `2` in the image | DuckDB threads. |
| `STRAVA_MCP_MEMORY` | `1g` | The container's memory limit in Compose. |

## Profiles

Only read when the profile is started.

| Profile | Variable | Default | Meaning |
|---|---|---|---|
| oauth | `OIDC_ISSUER` | required | Your identity provider's issuer URL (the `iss` claim of its tokens). |
| oauth | `OIDC_JWKS_URL` | required | Its JWKS endpoint, the `jwks_uri` of `<issuer>/.well-known/openid-configuration`. Every provider uses a different path; [Authentication](authentication.md#providers) lists the common ones. |
| oauth | `OIDC_CLIENT_ID` | required | The client registered at the provider for this server. |
| oauth | `OIDC_AUDIENCE` | `OIDC_CLIENT_ID` | The `aud` claim access tokens must carry. |
| oauth | `PUBLIC_URL` | required | Where your TLS reverse proxy exposes the gateway, e.g. `https://strava.example.com`. The MCP URL is `PUBLIC_URL/mcp`. |
| oauth | `OAUTH_PORT` | `3000` | Host port of the gateway. |
| oauth | `MCP_BUFFER` | `33554432` | Largest JSON-RPC body the gateway accepts, in bytes (uploads are the only large ones). |
| grafana | `GRAFANA_BIND`, `GRAFANA_PORT` | `127.0.0.1`, `3001` | Interface and host port Grafana is published on. Loopback only by default, because of the default login. |
| grafana | `GRAFANA_ADMIN_USER`, `GRAFANA_ADMIN_PASSWORD` | `admin` / `admin` | Grafana's admin login. Change the password before changing the bind. |
| notebooks | `MARIMO_BIND`, `MARIMO_PORT` | `127.0.0.1`, `2718` | Interface and host port of the notebook. Loopback only by default: the notebook has no login. |
| backup | `BACKUP_DIR` | `./backups` | Where archives are written on the host. |
| backup | `BACKUP_CRON_EXPRESSION` | `0 4 * * *` | Schedule (UTC). |
| backup | `BACKUP_RETENTION_DAYS` | `14` | Archives older than this are pruned. |

The whole `.env` reaches the server container, profile variables included, so keep the file private.

## Running without Docker

```sh
npx -y @justmytwospence/strava-mcp          # stdio transport, mirror in ./state/strava.duckdb
```

Set `STRAVA_CLIENT_ID` and `STRAVA_CLIENT_SECRET`, then run `npx -y --package @justmytwospence/strava-mcp strava-mcp-auth` once to write the token file (`./state/tokens.json`, or `STRAVA_TOKEN_FILE`). `MCP_TRANSPORT=http` serves HTTP on `PORT`. Each instance keeps its own mirror and its own share of the rate limits, so run one per account; the sync only runs while the process does. [Clients](clients.md#claude-desktop) shows a client that spawns it.

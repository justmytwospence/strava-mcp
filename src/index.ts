#!/usr/bin/env node

// Entry point: open the mirror, start the sync, and serve createServer() over stdio
// (default, for local clients that spawn the process) or Streamable HTTP
// (MCP_TRANSPORT=http, for running as a service). The protocol handling is the MCP
// SDK's, the HTTP routes are in http.ts; this file wires the pieces together.

import { dirname, join } from "node:path";
import { serve } from "@hono/node-server";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { CanonicalExporter } from "./canonical.js";
import { DEFAULT_DB_PATH } from "./constants.js";
import { setMirror } from "./context.js";
import { Database } from "./db/database.js";
import { ExportAuth } from "./export-auth.js";
import { createHttpApp } from "./http.js";
import { Mirror } from "./mirror.js";
import {
  applyUnitsFromEnv,
  createServer,
  resolveUnitsFromProfile,
  SERVER_NAME,
  VERSION,
  validateEnv,
} from "./server.js";
import { SnapshotPublisher } from "./snapshot.js";
import { limiter } from "./strava-client.js";
import { SyncEngine } from "./sync/engine.js";
import type { Usage } from "./sync/rate-limit.js";
import { startVertMill } from "./vertmill/job.js";
import { StravaWebhook } from "./webhook.js";

// `auth` runs the one-time authorization instead of the server (docker compose run ... auth).
if (process.argv[2] === "auth") {
  const { main } = await import("./auth.js");
  await main(process.argv.slice(3)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
  process.exit(0);
}

validateEnv();
const unitsFromEnv = applyUnitsFromEnv();

// ------------------------------------------------------------------ the mirror

// Empty variables count as unset: an env_file passes `VAR=` lines through as empty strings.
const dbPath = process.env.STRAVA_DB_PATH || DEFAULT_DB_PATH;
const db = await Database.open({
  path: dbPath,
  snapshotDir: process.env.STRAVA_SNAPSHOT_DIR || join(dirname(dbPath), "snapshot"),
  memoryLimit: process.env.DUCKDB_MEMORY_LIMIT || undefined,
  threads: process.env.DUCKDB_THREADS ? Number(process.env.DUCKDB_THREADS) : undefined,
});

// Carry today's rate-limit usage across restarts, and record every request.
async function lastUsage(prefix: "" | "read_"): Promise<Usage | null> {
  const last = await db.one<Record<string, number | string | null>>(
    `SELECT *, epoch_ms(observed_at)::DOUBLE AS at_ms FROM rate_sample
     WHERE ${prefix}limit_15min IS NOT NULL ORDER BY observed_at DESC LIMIT 1`,
  );
  if (!last) return null;
  return {
    usage15: Number(last[`${prefix}usage_15min`]),
    usageDay: Number(last[`${prefix}usage_daily`]),
    limit15: Number(last[`${prefix}limit_15min`]),
    limitDay: Number(last[`${prefix}limit_daily`]),
    observedAt: Number(last.at_ms),
  };
}
limiter.restore(await lastUsage(""), await lastUsage("read_"));
limiter.onSample((s) => {
  void db
    .run(`INSERT INTO rate_sample VALUES ($1::TIMESTAMPTZ, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`, [
      s.observedAt.toISOString(),
      s.method,
      s.path,
      s.status,
      s.priority,
      s.overall?.usage15 ?? null,
      s.overall?.usageDay ?? null,
      s.overall?.limit15 ?? null,
      s.overall?.limitDay ?? null,
      s.read?.usage15 ?? null,
      s.read?.usageDay ?? null,
      s.read?.limit15 ?? null,
      s.read?.limitDay ?? null,
    ])
    .catch((err) => console.error("rate_sample insert failed:", err));
});

const exporter =
  (process.env.STRAVA_EXPORT || "off").toLowerCase() === "canonical"
    ? new CanonicalExporter(
        join(process.env.STRAVA_EXPORT_DIR || join(dirname(dbPath), "export"), "canonical-v1"),
        `strava-mcp-export@${VERSION}`,
        {
          memoryLimit: "256MB",
          batch: 200,
          weather: !["off", "0", "false", "no"].includes(
            (process.env.STRAVA_EXPORT_WEATHER || "on").trim().toLowerCase(),
          ),
        },
      )
    : null;
const snapshot = new SnapshotPublisher(
  db,
  undefined,
  undefined,
  exporter ? (p) => exporter.run(p).then(() => undefined) : undefined,
);
const engine = new SyncEngine(db, { onChange: () => snapshot.markDirty() });
const mirror = new Mirror(db, engine);
setMirror(mirror);
let vertMill: ReturnType<typeof startVertMill> | undefined;
let closing = false;

// Push subscription: needs the public callback URL (with a secret path) and HTTP transport.
const webhookUrl = process.env.STRAVA_WEBHOOK_URL ?? "";
const webhook = webhookUrl
  ? new StravaWebhook(db, engine, webhookUrl, {
      clientId: process.env.STRAVA_CLIENT_ID ?? "",
      clientSecret: process.env.STRAVA_CLIENT_SECRET ?? "",
    })
  : null;
if (webhook) engine.pushStatus = () => webhook.status();

const syncEnabled = (process.env.STRAVA_SYNC || "on").toLowerCase() !== "off";
if (syncEnabled) {
  engine.start();
  snapshot.start();
}

async function closeMirror(): Promise<void> {
  webhook?.stop();
  snapshot.stop();
  await engine.stop();
  db.close();
}

// ------------------------------------------------------------------ transports

const transport = (process.env.MCP_TRANSPORT || "stdio").toLowerCase();
const status = `mirror: ${dbPath}, sync ${syncEnabled ? "on" : "off"}`;

if (transport === "stdio") {
  serveStdio(createServer);
  console.error(`${SERVER_NAME} ${VERSION} running via stdio (${status})`);
  const shutdown = async () => {
    await closeMirror();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else if (transport === "http") {
  const port = Number(process.env.PORT || 8000);
  const handler = createMcpHandler(createServer);
  const exportCorsOrigins = (process.env.EXPORT_CORS_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  const app = createHttpApp({
    handler,
    db,
    snapshot,
    webhook,
    allowedHosts: (process.env.MCP_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean),
    mcpToken: process.env.MCP_BEARER_TOKEN ?? "",
    snapshotToken: process.env.SNAPSHOT_TOKEN ?? "",
    exporter,
    exportToken: process.env.EXPORT_TOKEN ?? "",
    exportCorsOrigins,
    exportAuth: new ExportAuth({
      exportToken: process.env.EXPORT_TOKEN ?? "",
      corsOrigins: exportCorsOrigins,
      oidcIssuer: process.env.EXPORT_OIDC_ISSUER ?? "",
      oidcClientId: process.env.EXPORT_OIDC_CLIENT_ID || undefined,
    }),
  });

  const httpServer = serve({ fetch: app.fetch, port, hostname: "0.0.0.0" }, (info) => {
    console.error(`${SERVER_NAME} ${VERSION} listening on http://0.0.0.0:${info.port}/mcp (${status})`);
    // Registration makes Strava call the callback, so it waits for the listener.
    if (closing || !syncEnabled) return;
    webhook?.start();
    if (process.env.STRAVA_VERTMILL_DIR) {
      vertMill = startVertMill(mirror, () => snapshot.markDirty(), process.env);
    }
  });
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await vertMill?.stop();
    await handler.close();
    await closeMirror();
    httpServer.close(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else {
  console.error(`ERROR: MCP_TRANSPORT must be "stdio" or "http", got "${transport}".`);
  process.exit(1);
}

// After the transport is up, so it never delays the first exchange.
if (!unitsFromEnv) void resolveUnitsFromProfile();

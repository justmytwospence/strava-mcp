import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Database } from "../src/db/database.js";
import { createHttpApp, type HttpOptions } from "../src/http.js";
import { SyncEngine } from "../src/sync/engine.js";
import { StravaWebhook, type WebhookEvent, webhookConfig } from "../src/webhook.js";

const CALLBACK = "https://strava.mcp.example.com/webhook/s3cret";
let dir: string;
let db: Database;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "strava-webhook-"));
  db = await Database.open({ path: join(dir, "strava.duckdb"), snapshotDir: join(dir, "snapshot") });
  await db.run("INSERT INTO athlete (id, fetched_at) VALUES (42, now())");
});
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A fake Strava push_subscriptions API holding at most one subscription. */
function fakeStrava(existing: Array<{ id: number; callback_url: string }> = []) {
  const subs = [...existing];
  const calls: string[] = [];
  let webhook: StravaWebhook | null = null;
  const http = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    const id = Number(url.pathname.split("/").pop());
    if (method === "GET") return Response.json(subs);
    if (method === "DELETE") {
      subs.splice(
        subs.findIndex((s) => s.id === id),
        1,
      );
      return new Response(null, { status: 204 });
    }
    // Strava validates the callback before creating the subscription.
    const form = new URLSearchParams(String(init?.body));
    const check = webhook!.validate(
      new URLSearchParams({
        "hub.mode": "subscribe",
        "hub.challenge": "c1",
        "hub.verify_token": form.get("verify_token")!,
      }),
    );
    if (check.status !== 200 || check.body["hub.challenge"] !== "c1")
      return new Response("callback not verified", { status: 400 });
    subs.push({ id: 99, callback_url: form.get("callback_url")! });
    return Response.json({ id: 99 }, { status: 201 });
  }) as typeof fetch;
  return { subs, calls, http, bind: (w: StravaWebhook) => (webhook = w) };
}

async function registered(api: ReturnType<typeof fakeStrava>) {
  const engine = new SyncEngine(db);
  const w = new StravaWebhook(db, engine, CALLBACK, { clientId: "1", clientSecret: "x" }, api.http);
  api.bind(w);
  w.start();
  for (let i = 0; i < 50 && !w.active && (await w.status()).state === "registering"; i++)
    await new Promise((r) => setTimeout(r, 10));
  return { w, engine };
}

test("creates a subscription, answering Strava's validation", async () => {
  const api = fakeStrava();
  const { w } = await registered(api);
  assert.equal(w.active, true);
  assert.deepEqual(api.subs, [{ id: 99, callback_url: CALLBACK }]);
  assert.equal((await w.status()).callback_url, "https://strava.mcp.example.com/webhook/<secret>");
  w.stop();
});

test("reuses our subscription and leaves one that points elsewhere", async () => {
  const same = fakeStrava([{ id: 7, callback_url: CALLBACK }]);
  const a = await registered(same);
  assert.equal((await a.w.status()).subscription_id, 7);
  assert.deepEqual(same.calls, ["GET /api/v3/push_subscriptions"]);
  a.w.stop();
  const other = fakeStrava([{ id: 8, callback_url: "https://old.example.com/cb" }]);
  const b = await registered(other);
  assert.deepEqual(other.calls, ["GET /api/v3/push_subscriptions"], "nothing is deleted or created");
  assert.equal(other.subs.length, 1);
  const status = await b.w.status();
  assert.equal(status.state, "failed");
  assert.doesNotMatch(String(status.error), /old\.example/);
  b.w.stop();
});

test("rejects a validation with the wrong token", () => {
  const w = new StravaWebhook(db, new SyncEngine(db), CALLBACK, { clientId: "1", clientSecret: "x" });
  assert.equal(
    w.validate(new URLSearchParams({ "hub.mode": "subscribe", "hub.challenge": "c", "hub.verify_token": "nope" }))
      .status,
    403,
  );
  assert.equal(w.path, "/webhook/s3cret");
});

test("events queue re-fetches; foreign events are ignored", async () => {
  const api = fakeStrava();
  const { w } = await registered(api);
  const ev = (o: Partial<WebhookEvent>): WebhookEvent => ({
    object_type: "activity",
    object_id: 555,
    aspect_type: "create",
    owner_id: 42,
    subscription_id: 99,
    event_time: 1_800_000_000,
    ...o,
  });
  assert.match(await w.handle(ev({})), /queued activity 555/);
  const jobs = await db.all<{ kind: string; priority: number }>(
    "SELECT kind, priority FROM sync_job WHERE key = '555' ORDER BY kind",
  );
  assert.deepEqual(
    jobs.map((j) => [j.kind, j.priority]),
    [
      ["activity_detail", 5],
      ["activity_streams", 5],
    ],
  );
  assert.equal(await w.handle(ev({ owner_id: 1 })), "ignored: other athlete");
  assert.equal(await w.handle(ev({ subscription_id: 1 })), "ignored: other subscription");
  assert.equal(
    await w.handle(
      ev({ object_type: "athlete", object_id: 42, aspect_type: "update", updates: { authorized: "false" } }),
    ),
    "athlete deauthorized the app",
  );
  assert.equal((await w.status()).events_24h, 2);
  w.stop();
});

test("an active subscription slows the activity-list poll to a safety net", async () => {
  const engine = new SyncEngine(db);
  await db.run("DELETE FROM sync_job");
  await db.run("INSERT OR REPLACE INTO sync_state (name, value, updated_at) VALUES ('last:list_recent', $1, now())", [
    new Date(Date.now() - 30 * 60_000).toISOString(),
  ]);
  engine.setPushActive(true);
  await engine.schedule();
  assert.equal((await db.all("SELECT 1 FROM sync_job WHERE kind = 'list_recent'")).length, 0);
  engine.setPushActive(false);
  await engine.schedule();
  assert.equal((await db.all("SELECT 1 FROM sync_job WHERE kind = 'list_recent'")).length, 1);
});

const SECRET = "r".repeat(32);
const RECEIVER = {
  STRAVA_WEBHOOK_MODE: "receiver",
  STRAVA_WEBHOOK_URL: CALLBACK,
  STRAVA_WEBHOOK_OWNER_ID: "42",
  STRAVA_WEBHOOK_SUBSCRIPTION_ID: "77",
  STRAVA_WEBHOOK_RELAY_SECRET: SECRET,
};

test("a receiver needs every setting and never falls back to registering", () => {
  assert.equal(webhookConfig({}), null);
  assert.deepEqual(webhookConfig({ STRAVA_WEBHOOK_URL: CALLBACK }), { url: CALLBACK, relaySecret: "" });
  assert.deepEqual(webhookConfig(RECEIVER)?.receiver, { ownerId: 42, subscriptionId: 77 });
  for (const [name, value] of [
    ["STRAVA_WEBHOOK_MODE", "other"],
    ["STRAVA_WEBHOOK_URL", ""],
    ["STRAVA_WEBHOOK_URL", "http://strava.example.com/x"],
    ["STRAVA_WEBHOOK_OWNER_ID", ""],
    ["STRAVA_WEBHOOK_OWNER_ID", "0"],
    ["STRAVA_WEBHOOK_OWNER_ID", "-4"],
    ["STRAVA_WEBHOOK_OWNER_ID", "9007199254740993"],
    ["STRAVA_WEBHOOK_SUBSCRIPTION_ID", "7x"],
    ["STRAVA_WEBHOOK_RELAY_SECRET", ""],
    ["STRAVA_WEBHOOK_RELAY_SECRET", "short"],
  ])
    assert.throws(() => webhookConfig({ ...RECEIVER, [name]: value }), /STRAVA_WEBHOOK/, `${name}=${value}`);
});

function receiver(on = db) {
  const calls: string[] = [];
  const http = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return Response.json([]);
  }) as typeof fetch;
  const engine = new SyncEngine(on);
  const w = new StravaWebhook(on, engine, CALLBACK, { clientId: "1", clientSecret: "x" }, http, {
    ownerId: 42,
    subscriptionId: 77,
  });
  // Only the webhook routes are used.
  const app = createHttpApp({
    webhook: w,
    relaySecret: SECRET,
    db: on,
    allowedHosts: [],
    exportCorsOrigins: [],
  } as unknown as HttpOptions);
  const event = {
    object_type: "activity",
    object_id: 901,
    aspect_type: "create",
    owner_id: 42,
    subscription_id: 77,
    event_time: 1_800_000_000,
  };
  const post = (o: object | string = {}, auth: string | null = `Bearer ${SECRET}`) =>
    app.request(new URL(CALLBACK).pathname, {
      method: "POST",
      headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
      body: typeof o === "string" ? o : JSON.stringify({ ...event, ...o }),
    });
  return { w, engine, app, post, calls };
}

test("a receiver never contacts Strava, at startup or later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (let restart = 0; restart < 2; restart++) {
    const { w, engine, calls } = receiver();
    w.start();
    t.mock.timers.tick(13 * 3_600_000);
    await Promise.resolve();
    assert.deepEqual(calls, []);
    assert.equal((engine as unknown as { pushActive: boolean }).pushActive, false, "polling goes on");
    const status = await w.status();
    assert.equal(status.state, "receiver");
    assert.equal(status.subscription_id, 77);
    assert.equal(status.callback_url, "https://strava.mcp.example.com/webhook/<secret>");
    w.stop();
  }
});

test("a receiver takes the owner's relayed events only", async (t) => {
  const { app, post, engine } = receiver();
  const logged = t.mock.method(console, "error", () => {});
  const trace = () =>
    db.all(
      "SELECT kind, key FROM sync_job WHERE key LIKE '9%' UNION ALL SELECT kind, key FROM sync_log WHERE key LIKE '%:9%' ORDER BY 1",
    );
  assert.equal((await post({}, null)).status, 401);
  assert.equal((await post({}, "Bearer nope")).status, 401);
  assert.equal((await post({ owner_id: 43, object_id: 943 })).status, 403);
  assert.equal((await post({ subscription_id: 78 })).status, 403);
  for (const bad of ["{", "null", "[]", " ".repeat(5000)]) assert.equal((await post(bad)).status, 400);
  for (const bad of [
    { object_type: "x" },
    { aspect_type: "x" },
    { object_id: 0 },
    { owner_id: "42" },
    { event_time: -1 },
    { event_time: null },
    { pad: "x".repeat(5000) },
  ])
    assert.equal((await post(bad)).status, 400, JSON.stringify(bad).slice(0, 40));
  assert.deepEqual(await trace(), [], "nothing refused leaves a trace");
  const handshake = await app.request(
    `${new URL(CALLBACK).pathname}?hub.mode=subscribe&hub.challenge=c&hub.verify_token=x`,
  );
  assert.equal(handshake.status, 404);
  assert.equal((await post()).status, 200);
  assert.deepEqual(
    (
      await db.all<{ kind: string; priority: number }>(
        "SELECT kind, priority FROM sync_job WHERE key = '901' ORDER BY kind",
      )
    ).map((j) => [j.kind, j.priority]),
    [
      ["activity_detail", 5],
      ["activity_streams", 5],
    ],
  );
  t.mock.method(engine, "enqueue", async () => {
    throw new Error("activity 902 of athlete 42");
  });
  assert.equal((await post({ object_id: 902 })).status, 503);
  assert.doesNotMatch(JSON.stringify(logged.mock.calls.map((c) => c.arguments)), /90\d|42|43|s3cret/);
});

test("a receiver with an empty mirror takes nothing", async () => {
  const empty = await Database.open({ path: join(dir, "empty.duckdb"), snapshotDir: join(dir, "empty-snapshot") });
  try {
    assert.equal((await receiver(empty).post()).status, 403);
    assert.equal((await empty.all("SELECT 1 FROM sync_job")).length, 0);
  } finally {
    await empty.close();
  }
});

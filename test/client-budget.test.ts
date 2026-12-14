import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Mirror } from "../src/mirror.js";

test("legacy grants and connection verification fail closed in isolated clients", () => {
  const dir = mkdtempSync(join(tmpdir(), "vertmill-grant-"));
  const script = `
    import assert from "node:assert/strict";
    const { hasVertMillGrant, hasVertMillLegacyGrant } = await import("./src/strava-client.ts");
    const { createClient, verifyVertMillConnection } = await import("./src/vertmill/client.ts");
    const expected = JSON.parse(process.env.EXPECTED);
    assert.equal(hasVertMillGrant(2), expected.grant);
    assert.equal(hasVertMillLegacyGrant(2), expected.legacy);
    assert.equal(hasVertMillGrant(0), false);
    assert.equal(hasVertMillGrant(-1), false);
    const requests = [];
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      requests.push(url.pathname);
      if (expected.error) throw new Error("sensitive transport error");
      if (url.pathname.endsWith('/athlete')) return Response.json({ id: expected.owner });
      assert.equal(url.searchParams.get('page'), '1');
      assert.equal(url.searchParams.get('per_page'), '1');
      return Response.json([]);
    };
    assert.equal(await verifyVertMillConnection(2), expected.grant && expected.owner === 2 && !expected.error);
    let writes = 0;
    const client = createClient({ write: async () => { writes++; return { id: 1 }; } }, 2);
    if (!expected.grant || (expected.legacy && (expected.owner !== 2 || expected.error))) {
      await assert.rejects(client.clearTrainer(1), /^Error: write unavailable$/);
      assert.equal(writes, 0);
    } else {
      await client.clearTrainer(1);
      assert.equal(writes, 1);
    }
    if (!expected.grant) assert.equal(requests.length, 0);
    if (expected.grant && expected.owner !== 2 && !expected.error) assert.ok(requests.every(p => p.endsWith('/athlete')));
  `;
  try {
    const cases = [
      { token: {}, grant: false, legacy: false },
      { token: {}, override: "2", grant: true, legacy: true },
      { token: {}, override: "02", grant: false, legacy: false },
      { token: {}, override: "3", grant: false, legacy: false },
      { token: { scope: "activity:read_all" }, override: "2", grant: false, legacy: false },
      { token: { scope: "" }, override: "2", grant: false, legacy: false },
      { token: { scope: null }, override: "2", grant: false, legacy: false },
      { token: { athlete_id: 0 }, override: "2", grant: false, legacy: false },
      { token: { athlete_id: 3 }, override: "2", grant: false, legacy: false },
      { token: {}, override: "2", grant: true, legacy: true, owner: 3 },
      { token: {}, override: "2", grant: true, legacy: true, error: true },
      { token: { athlete_id: 2, scope: "activity:read_all,activity:write" }, grant: true, legacy: false },
    ];
    for (const item of cases) {
      const tokenFile = join(dir, "tokens.json");
      writeFileSync(
        tokenFile,
        JSON.stringify({ access_token: "synthetic", refresh_token: "synthetic", ...item.token }),
      );
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        STRAVA_TOKEN_FILE: tokenFile,
        EXPECTED: JSON.stringify({ owner: 2, ...item }),
      };
      delete env.STRAVA_VERTMILL_LEGACY_ATHLETE_ID;
      if (item.override) env.STRAVA_VERTMILL_LEGACY_ATHLETE_ID = item.override;
      execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], { env });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const rateHeaders = {
  "content-type": "application/json",
  "x-ratelimit-limit": "2000,20000",
  "x-ratelimit-usage": "10,10",
  "x-readratelimit-limit": "1000,10000",
  "x-readratelimit-usage": "10,10",
};

test("fake HTTP: explicit 401 replay counts both attempts; ambiguous writes and 429 are never replayed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "strava-client-budget-"));
  const env = { ...process.env };
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, {
    STRAVA_ACCESS_TOKEN: "synthetic",
    STRAVA_REFRESH_TOKEN: "synthetic",
    STRAVA_CLIENT_ID: "synthetic",
    STRAVA_CLIENT_SECRET: "synthetic",
    STRAVA_TOKEN_FILE: join(dir, "tokens.json"),
  });
  writeFileSync(
    join(dir, "tokens.json"),
    JSON.stringify({
      access_token: "synthetic",
      refresh_token: "synthetic",
      athlete_id: 2,
      scope: "activity:read_all,activity:write",
    }),
  );
  try {
    const { requestRaw, limiter } = await import("../src/strava-client.js");
    const samples: number[] = [];
    limiter.onSample((s) => samples.push(s.status));
    let calls = 0;
    globalThis.fetch = async (url) => {
      calls++;
      if (String(url).includes("oauth/token")) {
        return Response.json({ access_token: "synthetic", refresh_token: "synthetic", expires_at: 9999999999 });
      }
      return new Response("{}", { status: calls === 1 ? 401 : 200, headers: rateHeaders });
    };
    await requestRaw("GET", "/athlete", { maxWaitMs: 0 });
    assert.equal(calls, 3);
    assert.deepEqual(samples, [401, 200]);
    assert.deepEqual(limiter.status().attempts_this_process, { overall: 2, read: 2 });
    const { createClient } = await import("../src/vertmill/client.js");
    let landed = false;
    const mirror = {
      write: async (_method: unknown, _path: unknown, _body: unknown, landAs: { key: (value: object) => string }) => {
        landAs.key({ id: 99 });
        landed = true;
      },
    } as unknown as Mirror;
    const client = createClient(mirror, 2);
    await assert.rejects(client.clearTrainer(1), /write unavailable/);
    assert.equal(landed, false, "mismatched write response cannot be landed");
    await assert.rejects(createClient(mirror, 3).clearTrainer(1), /write unavailable/);

    const startUtc = "2026-01-01T12:00:00Z";
    const source = {
      garminId: 1,
      sha256: "a".repeat(64),
      startUtc,
      elapsedS: 300,
      ascentM: 60,
      trace: [
        [0, 0],
        [150, 30],
        [300, 60],
      ] as [number, number][],
    };
    const summary = { id: 1, start_date: startUtc, sport_type: "VirtualRun", elapsed_time: 300 };
    const requests: string[] = [];
    let fullPage = false;
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname.replace(/^\/api\/v3/, "");
      requests.push(path);
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal);
      const replies: Record<string, unknown> = {
        "/athlete": { id: 2 },
        "/athlete/activities": fullPage ? Array(200).fill(summary) : [summary],
        "/activities/1": {
          ...summary,
          athlete: { id: 2 },
          external_id: "garmin_ping_test",
          distance: 0,
          total_elevation_gain: 0,
          visibility: "only_me",
          trainer: true,
        },
        "/activities/1/streams": {
          time: { data: [0, 150, 300], resolution: "high", original_size: 3 },
          altitude: { data: [0, 30, 60], resolution: "high", original_size: 3 },
        },
      };
      if (path === "/athlete/activities") {
        assert.equal(url.searchParams.get("after"), String(Date.parse(startUtc) / 1000 - 120));
        assert.equal(url.searchParams.get("before"), String(Date.parse(startUtc) / 1000 + 120));
        assert.equal(url.searchParams.get("per_page"), "200");
      } else if (path === "/activities/1/streams") {
        assert.equal(url.searchParams.get("keys"), "time,altitude,distance,latlng");
        assert.equal(url.searchParams.get("key_by_type"), "true");
      }
      assert.ok(path in replies);
      return Response.json(replies[path], { headers: rateHeaders });
    };
    assert.deepEqual(await createClient(mirror, 3).match(source), { status: "unsafe_match" });
    assert.deepEqual(requests, [], "wrong grant must never reach the transport");
    const expected = ["/athlete", "/athlete/activities", "/activities/1", "/activities/1/streams"];
    assert.equal((await client.match(source)).status, "would_clear");
    assert.equal((await client.match(source)).status, "would_clear");
    assert.deepEqual(requests, [...expected, ...expected], "authorization and readback must bypass caches");
    fullPage = true;
    assert.equal((await client.match(source)).status, "unsafe_match");
    assert.deepEqual(requests.slice(8), expected.slice(0, 2), "a saturated window cannot be assumed unique");
    const capture = {
      async write(method: unknown, path: unknown, body: unknown, landAs: unknown, options: unknown) {
        assert.equal(method, "PUT");
        assert.equal(path, "/activities/1");
        assert.deepEqual(body, { trainer: false });
        assert.equal((landAs as { type: string }).type, "activity_detail");
        assert.deepEqual(options, { priority: "incremental", maxWaitMs: 20000, timeoutMs: 15000, retry401: false });
        return { id: 1 };
      },
    } as unknown as Mirror;
    await createClient(capture, 2).clearTrainer(1);
    calls = 0;
    globalThis.fetch = async (_url, init) => {
      calls++;
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal);
      return new Response("unauthorized", { status: 401, headers: rateHeaders });
    };
    await assert.rejects(
      requestRaw("PUT", "/activities/1", { body: { trainer: false }, maxWaitMs: 0, retry401: false, timeoutMs: 50 }),
    );
    assert.equal(calls, 1, "401 must not refresh or replay a PUT");
    calls = 0;
    globalThis.fetch = async (_url, init) => {
      calls++;
      assert.equal(init?.redirect, "error");
      throw new TypeError("redirect rejected");
    };
    await assert.rejects(
      requestRaw("PUT", "/activities/1", { body: { trainer: false }, maxWaitMs: 0, retry401: false, timeoutMs: 50 }),
    );
    assert.equal(calls, 1);
    calls = 0;
    globalThis.fetch = async (_url, init) => {
      calls++;
      await new Promise<void>((resolve) => {
        init?.signal?.addEventListener("abort", () => resolve(), { once: true });
        setTimeout(resolve, 100);
      });
      throw new Error("timeout");
    };
    await assert.rejects(
      requestRaw("PUT", "/activities/1", { body: { trainer: false }, maxWaitMs: 0, retry401: false, timeoutMs: 10 }),
    );
    assert.equal(calls, 1);
    calls = 0;
    globalThis.fetch = async () => {
      calls++;
      throw new TypeError("synthetic lost response");
    };
    await assert.rejects(requestRaw("POST", "/activities", { body: { name: "synthetic" }, maxWaitMs: 0 }));
    assert.equal(calls, 1, "ambiguous creation must not be replayed");
    let finishRefresh: ((response: Response) => void) | undefined;
    let refreshCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes("oauth/token")) {
        refreshCalls++;
        return new Promise<Response>((resolve) => {
          finishRefresh = resolve;
        });
      }
      return new Response("{}", { status: 401, headers: rateHeaders });
    };
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      await assert.rejects(requestRaw("GET", "/athlete", { timeoutMs: 10, maxWaitMs: 0 }), /refresh timed out/);
      await assert.rejects(requestRaw("GET", "/athlete", { timeoutMs: 10, maxWaitMs: 0 }), /refresh timed out/);
      assert.equal(refreshCalls, 1, "bounded callers must share the refresh owner");
    } finally {
      clearTimeout(keepAlive);
      finishRefresh?.(Response.json({ access_token: "synthetic", refresh_token: "synthetic", expires_at: 9999999999 }));
    }
    globalThis.fetch = async () => {
      calls++;
      return new Response("rate limited", { status: 429, headers: { ...rateHeaders, "retry-after": "1800" } });
    };
    await assert.rejects(requestRaw("PUT", "/activities/1", { body: {}, maxWaitMs: 0 }));
    assert.equal(calls, 2);
    await assert.rejects(requestRaw("GET", "/athlete", { maxWaitMs: 0 }), /rate limit/);
    assert.equal(calls, 2, "cooldown admission must not reach transport");
    assert.deepEqual(limiter.status().attempts_this_process, { overall: 19, read: 14 });
  } finally {
    globalThis.fetch = originalFetch;
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  }
});

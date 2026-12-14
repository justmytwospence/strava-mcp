import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { VertMillClient } from "../src/vertmill/client.js";
import { runOnce, startVertMill } from "../src/vertmill/job.js";

const minute = 60_000;
const initial = Date.parse("2026-01-01T12:00:00Z");
const start = initial + minute;
const ready = start + 20 * minute;
const iso = (ms: number) => new Date(ms).toISOString();
const source = {
  garminId: 1,
  sha256: "a".repeat(64),
  startUtc: iso(start),
  elapsedS: 300,
  ascentM: 60,
  trace: [
    [0, 0],
    [150, 30],
    [300, 60],
  ],
};

type Control = { mode: string; athleteId: number; sinceUtc: string; garminId?: number; untilUtc?: string };
function setup() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "vertmill-job-")));
  chmodSync(directory, 0o700);
  let writes = 0;
  let matches = 0;
  let dirty = 0;
  let current: Awaited<ReturnType<VertMillClient["match"]>> = {
    status: "would_clear",
    id: 10,
    visibility: "only_me",
    trainer: true,
  };
  const client: VertMillClient = {
    async match() {
      matches++;
      return current;
    },
    async clearTrainer(id) {
      writes++;
      current = { status: "already_credited", id, visibility: "only_me", trainer: false };
    },
  };
  const options = {
    directory,
    markDirty: () => {
      dirty++;
    },
    clock: () => ready,
  };
  const control = (mode: string, extra: Partial<Control> = {}) =>
    writeFileSync(
      join(directory, "control.json"),
      JSON.stringify({ mode, athleteId: 2, sinceUtc: iso(initial), ...extra }),
      { mode: 0o600 },
    );
  const evidence = (now: number, items = [source]) =>
    writeFileSync(join(directory, "evidence.json"), JSON.stringify({ version: 1, generatedUtc: iso(now), items }), {
      mode: 0o600,
    });
  const run = (now: number) => runOnce({ ...options, clock: () => now }, client, now);
  const initialize = async () => {
    control("observe");
    evidence(initial, []);
    await run(initial);
  };
  return {
    directory,
    client,
    options,
    control,
    evidence,
    run,
    initialize,
    get writes() {
      return writes;
    },
    get matches() {
      return matches;
    },
    get dirty() {
      return dirty;
    },
    setMatch(value: typeof current) {
      current = value;
    },
    cleanup() {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("disabled startup and invalid private inputs cannot contact Strava", async () => {
  const h = setup();
  try {
    const service = startVertMill({} as never, () => {}, {});
    await service.stop();
    await h.run(initial);
    h.control("canary", { garminId: 1 });
    h.evidence(ready);
    await h.run(ready);
    assert.equal(h.matches, 0, "write mode cannot initialize state");
    assert.equal(h.writes, 0);
    h.control("observe");
    chmodSync(join(h.directory, "control.json"), 0o644);
    await h.run(ready);
    assert.equal(h.matches, 0);
    rmSync(join(h.directory, "control.json"));
    symlinkSync(join(h.directory, "evidence.json"), join(h.directory, "control.json"));
    await h.run(ready);
    assert.equal(h.matches, 0);
  } finally {
    h.cleanup();
  }
});

test("configured observe startup probes once; off startup stays silent", async () => {
  const h = setup();
  const messages: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => messages.push(args.join(" "));
  try {
    h.control("off");
    let service = startVertMill({} as never, () => {}, { STRAVA_VERTMILL_DIR: h.directory });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await service.stop();
    assert.equal(messages.length, 0);

    h.control("observe");
    h.evidence(Date.now(), []);
    service = startVertMill({} as never, () => {}, { STRAVA_VERTMILL_DIR: h.directory });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await service.stop();
    assert.equal(messages.filter((message) => message.startsWith("VertMill: connection_")).length, 1);
    assert.ok(messages.includes("VertMill: connection_unavailable"));
  } finally {
    console.error = original;
    h.cleanup();
  }
});

test("next requires initialized state and a bounded future window", async () => {
  const h = setup();
  try {
    h.control("next", { untilUtc: iso(initial + 60 * minute) });
    h.evidence(ready);
    assert.equal(await h.run(ready), "invalid");
    await h.initialize();
    h.evidence(ready);
    for (const extra of [
      {},
      { untilUtc: iso(initial + 49 * 60 * minute) },
      { untilUtc: iso(initial) },
      { untilUtc: iso(initial + 60 * minute), garminId: 1 },
    ]) {
      h.control("next", extra);
      assert.equal(await h.run(ready), "invalid");
    }
    h.control("next", { untilUtc: iso(ready) });
    assert.equal(await h.run(ready), "off");
    h.control("next", { sinceUtc: iso(initial - 1), untilUtc: iso(initial + 60 * minute) });
    assert.equal(await h.run(ready), "off");
    assert.equal(h.matches, 0);
    assert.equal(h.writes, 0);
  } finally {
    h.cleanup();
  }
});

test("next binds the oldest eligible workout before PUT and never advances automatically", async () => {
  const h = setup();
  try {
    await h.initialize();
    const older = { ...source, garminId: 3, sha256: "c".repeat(64), startUtc: iso(initial - 2 * minute) };
    const newer = { ...source, garminId: 2, sha256: "b".repeat(64), startUtc: iso(start + 3 * minute) };
    h.control("next", { untilUtc: iso(initial + 60 * minute) });
    h.evidence(ready, [newer, older, source]);
    const matched: number[] = [];
    const client: VertMillClient = {
      async match(item) {
        matched.push(item.garminId);
        return h.client.match(item);
      },
      async clearTrainer(activityId) {
        const ledger = JSON.parse(readFileSync(join(h.directory, "ledger.json"), "utf8"));
        assert.equal(ledger.canaryId, 1);
        assert.equal(ledger.rows[0].status, "pending_verify");
        await h.client.clearTrainer(activityId);
      },
    };
    assert.equal(await runOnce({ ...h.options, clock: () => ready }, client, ready), "pending_verify");
    assert.ok(matched.every((id) => id === 1));
    h.evidence(ready + 6 * minute, [newer, source]);
    assert.equal(await h.run(ready + 6 * minute), "activity_verified");
    h.setMatch({ status: "would_clear", id: 11, visibility: "only_me", trainer: true });
    h.evidence(ready + 12 * minute, [newer, source]);
    await h.run(ready + 12 * minute);
    assert.equal(h.writes, 1);
    assert.equal(JSON.parse(readFileSync(join(h.directory, "control.json"), "utf8")).mode, "next");
  } finally {
    h.cleanup();
  }
});

test("next pins the first source even when its altitude is missing or already credited", async () => {
  for (const state of ["missing_altitude", "already_credited"] as const) {
    const h = setup();
    try {
      await h.initialize();
      h.control("next", { untilUtc: iso(initial + 60 * minute) });
      h.evidence(ready);
      h.setMatch(
        state === "missing_altitude"
          ? { status: state }
          : { status: state, id: 10, visibility: "only_me", trainer: false },
      );
      assert.equal(await h.run(ready), state);
      const ledger = JSON.parse(readFileSync(join(h.directory, "ledger.json"), "utf8"));
      assert.equal(ledger.canaryId, 1);
      const newer = { ...source, garminId: 2, sha256: "b".repeat(64), startUtc: iso(start + 3 * minute) };
      h.evidence(ready + 6 * minute, [newer]);
      h.setMatch({ status: "would_clear", id: 11, visibility: "only_me", trainer: true });
      assert.equal(await h.run(ready + 6 * minute), "waiting");
      assert.equal(h.writes, 0);
    } finally {
      h.cleanup();
    }
  }
});

test("next reconciles after expiry and terminal failures cannot select another workout", async () => {
  for (const failure of [false, true]) {
    const h = setup();
    try {
      await h.initialize();
      h.control("next", { untilUtc: iso(ready + minute) });
      h.evidence(ready);
      if (failure) h.setMatch({ status: "would_clear", id: 10, visibility: "only_me", trainer: false });
      assert.equal(await h.run(ready), failure ? "unsafe_match" : "pending_verify");
      const later = ready + 6 * minute;
      const newer = { ...source, garminId: 2, sha256: "b".repeat(64), startUtc: iso(start + 3 * minute) };
      h.evidence(later, [source, newer]);
      if (!failure) assert.equal(await h.run(later), "activity_verified");
      h.control("next", { untilUtc: iso(initial + 60 * minute) });
      await h.run(later);
      assert.equal(h.writes, failure ? 0 : 1);
      assert.equal(JSON.parse(readFileSync(join(h.directory, "ledger.json"), "utf8")).canaryId, 1);
    } finally {
      h.cleanup();
    }
  }
});

test("observation and cutoff never authorize mutations; sync needs no canary", async () => {
  const h = setup();
  try {
    await h.initialize();
    h.evidence(ready);
    h.control("observe");
    await h.run(ready);
    assert.equal(h.writes, 0);
    h.control("canary", { garminId: 2 });
    await h.run(ready);
    assert.equal(h.writes, 0);
    h.control("sync", { sinceUtc: iso(start + 1) });
    await h.run(ready);
    assert.equal(h.writes, 0, "cutoff applies to source start");
    h.control("sync");
    h.evidence(ready + 6 * minute);
    await h.run(ready + 6 * minute);
    assert.equal(h.writes, 1, "sync can correct a workout without a prior canary");
  } finally {
    h.cleanup();
  }
});

test("empty, stale, immature and unsafe sources never mutate", async () => {
  const h = setup();
  try {
    await h.initialize();
    h.control("canary", { garminId: 1 });
    h.evidence(ready, []);
    await h.run(ready);
    assert.equal(h.matches, 0);
    h.evidence(ready - 11 * minute);
    await h.run(ready);
    assert.equal(h.matches, 0);
    h.evidence(start + 6 * minute);
    await h.run(start + 6 * minute);
    assert.equal(h.matches, 0);
    h.evidence(ready);
    h.setMatch({ status: "unsafe_match" });
    await h.run(ready);
    assert.equal(h.writes, 0);
  } finally {
    h.cleanup();
  }
});

test("successful canary writes once, then reconciles without replay", async () => {
  const h = setup();
  try {
    await h.initialize();
    h.control("canary", { garminId: 1 });
    h.evidence(ready);
    await h.run(ready);
    assert.equal(h.writes, 1);
    assert.ok(h.matches >= 2, "two fresh preflights are required");
    assert.equal(h.dirty, 1);
    h.setMatch({ status: "already_credited", id: 10, visibility: "only_me", trainer: false });
    h.evidence(ready + 6 * minute);
    await h.run(ready + 6 * minute);
    assert.equal(h.writes, 1, "reconciliation must never replay");
    await h.run(ready + 6 * minute);
    assert.equal(h.writes, 1);
    const ledger = readFileSync(join(h.directory, "ledger.json"), "utf8");
    assert.ok(!ledger.includes("synthetic-token"));
    assert.ok(!ledger.includes("access_token"));
    assert.ok(!ledger.includes("only_me"));
    const [entry] = JSON.parse(ledger).rows;
    assert.equal(entry.status, "activity_verified");
    assert.equal(entry.binding, undefined);

    h.control("sync");
    const newer = ready + minute;
    const next = { ...source, garminId: 2, sha256: "b".repeat(64), startUtc: iso(newer) };
    h.evidence(newer + 20 * minute, [source, next]);
    h.setMatch({ status: "would_clear", id: 11, visibility: "only_me", trainer: true });
    await h.run(newer + 20 * minute);
    assert.equal(h.writes, 2, "sync corrects a distinct workout without a canary");

    const bounced = { ...next, garminId: 3 };
    h.evidence(newer + 26 * minute, [source, bounced]);
    const matches = h.matches;
    assert.equal(await h.run(newer + 26 * minute), "manual_review");
    assert.equal(h.matches, matches, "an already seen FIT reappearing under a new Garmin ID is not a new workout");
    assert.equal(h.writes, 2);
  } finally {
    h.cleanup();
  }
});

test("sync reconciles a pending workout before correcting another and never retries the mutation", async () => {
  const h = setup();
  try {
    await h.initialize();
    h.control("sync");
    const next = { ...source, garminId: 2, sha256: "b".repeat(64), startUtc: iso(start + 3 * minute) };
    h.evidence(ready, [source, next]);
    assert.equal(await h.run(ready), "pending_verify");
    assert.equal(h.writes, 1);

    h.setMatch({ status: "already_credited", id: 10, visibility: "only_me", trainer: false });
    h.evidence(ready + 6 * minute, [source, next]);
    assert.equal(await h.run(ready + 6 * minute), "activity_verified");
    assert.equal(h.writes, 1, "verification does not replay the first mutation");

    h.setMatch({ status: "would_clear", id: 11, visibility: "only_me", trainer: true });
    assert.equal(await h.run(ready + 12 * minute), "pending_verify");
    assert.equal(h.writes, 2, "the distinct second workout is corrected");
    assert.equal(JSON.parse(readFileSync(join(h.directory, "ledger.json"), "utf8")).canaryId, undefined);
  } finally {
    h.cleanup();
  }
});

test("changed mapping or control during fresh preflight prevents a write", async () => {
  for (const race of ["mapping", "control"]) {
    const h = setup();
    try {
      await h.initialize();
      h.control("canary", { garminId: 1 });
      h.evidence(ready);
      let calls = 0;
      let writes = 0;
      const client: VertMillClient = {
        async match() {
          calls++;
          if (calls === 2 && race === "control") h.control("off");
          return {
            status: "would_clear",
            id: calls === 2 && race === "mapping" ? 11 : 10,
            visibility: "only_me",
            trainer: true,
          };
        },
        async clearTrainer() {
          writes++;
        },
      };
      await runOnce({ ...h.options, clock: () => ready }, client, ready);
      assert.equal(writes, 0, `${race} race must not authorize a write`);
    } finally {
      h.cleanup();
    }
  }
});

test("concurrent ticks stay serialized and a stop during preflight prevents mutation", async () => {
  const h = setup();
  try {
    await h.initialize();
    h.control("canary", { garminId: 1 });
    h.evidence(ready);
    let release!: (value: Awaited<ReturnType<VertMillClient["match"]>>) => void;
    const blocked = new Promise<Awaited<ReturnType<VertMillClient["match"]>>>((resolve) => {
      release = resolve;
    });
    let stopping = false;
    const options = { ...h.options, shouldStop: () => stopping };
    const client = { match: () => blocked, clearTrainer: h.client.clearTrainer };
    const tick = runOnce(options, client, ready);
    assert.equal(await runOnce(options, client, ready), "busy");
    stopping = true;
    release({ status: "would_clear", id: 10, visibility: "only_me", trainer: true });
    assert.equal(await tick, "off");
    assert.equal(h.writes, 0);
  } finally {
    h.cleanup();
  }
});

test("delayed privacy change and expired intents hold for review without replay", async () => {
  for (const expire of [false, true]) {
    const h = setup();
    try {
      await h.initialize();
      h.control("canary", { garminId: 1 });
      h.evidence(ready);
      assert.equal(await h.run(ready), "pending_verify");
      const pending = JSON.parse(readFileSync(join(h.directory, "ledger.json"), "utf8")).rows[0];
      assert.match(pending.binding, /^[a-f0-9]{64}$/);
      if (expire) {
        h.evidence(ready + 24 * 60 * minute, []);
        const matches = h.matches;
        await h.run(ready + 24 * 60 * minute);
        assert.equal(h.matches, matches, "expiry must scrub even when the source is missing");
      } else {
        h.evidence(ready + 5 * minute);
        h.setMatch({ status: "already_credited", id: 10, visibility: "everyone", trainer: false });
        assert.equal(await h.run(ready + 5 * minute), "manual_review");
      }
      const settled = JSON.parse(readFileSync(join(h.directory, "ledger.json"), "utf8")).rows[0];
      assert.equal(settled.status, "manual_review");
      assert.equal(settled.binding, undefined);
      assert.equal(h.writes, 1);
    } finally {
      h.cleanup();
    }
  }
});

test("lost binding state cannot authorize a write", async () => {
  const h = setup();
  try {
    await h.initialize();
    rmSync(join(h.directory, "binding.key"));
    h.control("canary", { garminId: 1 });
    h.evidence(ready);
    await h.run(ready);
    assert.equal(h.writes, 0);
    assert.equal(h.matches, 0);
  } finally {
    h.cleanup();
  }
});

test("lost write reply is reconciled without a second mutation", async () => {
  const h = setup();
  try {
    await h.initialize();
    h.control("canary", { garminId: 1 });
    h.evidence(ready);
    let writes = 0;
    const client: VertMillClient = {
      match: h.client.match,
      async clearTrainer() {
        writes++;
        throw new Error("synthetic-token remote response");
      },
    };
    await runOnce({ ...h.options, clock: () => ready }, client, ready);
    assert.equal(writes, 1);
    h.setMatch({ status: "already_credited", id: 10, visibility: "only_me", trainer: false });
    h.evidence(ready + 6 * minute);
    await runOnce({ ...h.options, clock: () => ready + 6 * minute }, client, ready + 6 * minute);
    assert.equal(writes, 1);
    const ledger = readFileSync(join(h.directory, "ledger.json"), "utf8");
    assert.ok(!ledger.includes("synthetic-token"));
    assert.equal(JSON.parse(ledger).rows[0].status, "activity_verified");
  } finally {
    h.cleanup();
  }
});

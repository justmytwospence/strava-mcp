import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decide, parseBatch } from "../src/vertmill/evidence.js";

const fallback = {
  version: 1,
  generatedUtc: "2026-01-01T12:30:00+00:00",
  items: [
    {
      garminId: 1,
      sha256: "a".repeat(64),
      startUtc: "2026-01-01T12:00:00+00:00",
      elapsedS: 300,
      ascentM: 60,
      trace: [
        [0, 0],
        [150, 30],
        [300, 60],
      ],
    },
  ],
};
const raw = process.env.VERTMILL_FIXTURE
  ? readFileSync(process.env.VERTMILL_FIXTURE, "utf8")
  : JSON.stringify(fallback);
const now = Date.parse(JSON.parse(raw).generatedUtc);
const [source] = parseBatch(raw, now);
const detail = {
  id: 10,
  athlete: { id: 2 },
  sport_type: "VirtualRun",
  external_id: "garmin_ping_test",
  start_date: source.startUtc,
  elapsed_time: source.elapsedS,
  distance: 0,
  map: {},
  visibility: "only_me",
  trainer: true,
  total_elevation_gain: 0,
};
const streams = {
  time: { data: source.trace.map(([t]) => t), resolution: "high", original_size: source.trace.length },
  altitude: { data: source.trace.map(([, h]) => h + 10), resolution: "high", original_size: source.trace.length },
};

test("batch validates exact contract, freshness and uniqueness", () => {
  assert.equal(source.garminId, 1);
  const batch = JSON.parse(raw);
  for (const mutate of [
    (b: typeof batch) => {
      b.extra = 1;
    },
    (b: typeof batch) => {
      b.items.push({ ...b.items[0], garminId: 2 });
    },
    (b: typeof batch) => {
      b.items[0].startUtc = "2026-01-01T12:00:00";
    },
    (b: typeof batch) => {
      b.items[0].trace[1][1] = -1;
    },
    (b: typeof batch) => {
      b.items[0].trace[2][0] = 999;
    },
    (b: typeof batch) => {
      b.items[0].ascentM = 100;
    },
  ]) {
    const copy = structuredClone(batch);
    mutate(copy);
    assert.throws(() => parseBatch(JSON.stringify(copy), now));
  }
  assert.throws(() => parseBatch(raw, now + 600001));
  assert.throws(() => parseBatch(raw, now - 1));
});

test("matching validates owner, origin, map, curves, gain and privacy", () => {
  assert.equal(decide(source, 2, detail, streams), "would_clear");
  assert.equal(decide(source, 2, { ...detail, total_elevation_gain: 60 }, streams), "already_credited");
  assert.equal(decide(source, 2, { ...detail, trainer: false }, streams), "no_credit");
  assert.equal(decide(source, 2, detail, {}), "missing_altitude");
  for (const change of [
    { athlete: { id: 3 } },
    { sport_type: "Run" },
    { external_id: "other" },
    { distance: 2 },
    { map: { polyline: "x" } },
    { visibility: "unknown" },
    { visibility: ["everyone"] },
    { trainer: null },
    { total_elevation_gain: 5 },
  ])
    assert.equal(decide(source, 2, { ...detail, ...change }, streams), "unsafe_match");
  assert.equal(decide(source, 2, detail, { ...streams, altitude: { data: [10, 10, 10] } }), "unsafe_match");
  assert.equal(decide(source, 2, detail, { ...streams, latlng: { data: [[0, 0]] } }), "unsafe_match");
  assert.equal(decide(source, 2, detail, { ...streams, time: { data: [0, 0, 300] } }), "unsafe_match");
});

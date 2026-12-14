import { z } from "zod";

const timestamp = z.iso.datetime({ offset: true }).refine((s) => Number.isFinite(Date.parse(s)));
const item = z.strictObject({
  garminId: z.number().int().positive().safe(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  startUtc: timestamp,
  elapsedS: z.number().finite().positive(),
  ascentM: z.number().finite().min(10),
  trace: z
    .array(z.tuple([z.number().finite(), z.number().finite()]))
    .min(2)
    .max(86400),
});
const batch = z.strictObject({ version: z.literal(1), generatedUtc: timestamp, items: z.array(item).max(8) });
export type Evidence = z.infer<typeof item>;
export type Decision = "would_clear" | "already_credited" | "missing_altitude" | "no_credit" | "unsafe_match";

export function parseBatch(raw: string, nowMs: number): Evidence[] {
  if (Buffer.byteLength(raw, "utf8") > 4 * 1024 * 1024 || !Number.isFinite(nowMs)) throw new Error("invalid batch");
  const parsed = batch.parse(JSON.parse(raw));
  const generated = Date.parse(parsed.generatedUtc);
  if (generated > nowMs || nowMs - generated > 600000) throw new Error("invalid batch age");
  const ids = new Set<number>();
  const hashes = new Set<string>();
  const starts: number[] = [];
  for (const source of parsed.items) {
    const start = Date.parse(source.startUtc);
    const end = start + source.elapsedS * 1000;
    if (
      !Number.isFinite(end) ||
      end > generated ||
      generated - end > 86400000 ||
      ids.has(source.garminId) ||
      hashes.has(source.sha256) ||
      starts.some((s) => Math.abs(s - start) <= 120000)
    )
      throw new Error("invalid source");
    ids.add(source.garminId);
    hashes.add(source.sha256);
    starts.push(start);
    for (let i = 0; i < source.trace.length; i++) {
      const [t, h] = source.trace[i];
      const previous = source.trace[i - 1];
      if (t < 0 || t > source.elapsedS + 2 || h < 0 || (previous && (t <= previous[0] || h < previous[1])))
        throw new Error("invalid trace");
    }
    const first = source.trace[0];
    const last = source.trace[source.trace.length - 1];
    if (
      first[0] > 5 ||
      Math.abs(last[0] - source.elapsedS) > 2 ||
      last[1] <= first[1] ||
      Math.abs(last[1] - source.ascentM) > Math.max(2, source.ascentM * 0.01)
    )
      throw new Error("incomplete trace");
  }
  return parsed.items;
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const number = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const empty = (value: unknown) => value == null || (Array.isArray(value) && value.length === 0) || value === "";

export function decide(source: Evidence, athleteId: number, detail: unknown, streams: unknown): Decision {
  if (
    !object(detail) ||
    !object(streams) ||
    !object(detail.athlete) ||
    detail.athlete.id !== athleteId ||
    detail.sport_type !== "VirtualRun" ||
    typeof detail.external_id !== "string" ||
    !detail.external_id.startsWith("garmin_ping_") ||
    typeof detail.start_date !== "string" ||
    !timestamp.safeParse(detail.start_date).success ||
    Math.abs(Date.parse(detail.start_date) - Date.parse(source.startUtc)) > 2000 ||
    !number(detail.elapsed_time) ||
    Math.abs(detail.elapsed_time - source.elapsedS) > 2 ||
    !number(detail.distance) ||
    detail.distance < 0 ||
    detail.distance > 1 ||
    !empty(detail.start_latlng) ||
    !empty(detail.end_latlng) ||
    (detail.map != null &&
      (!object(detail.map) || !empty(detail.map.polyline) || !empty(detail.map.summary_polyline))) ||
    (detail.visibility !== "only_me" && detail.visibility !== "followers_only" && detail.visibility !== "everyone") ||
    typeof detail.trainer !== "boolean"
  )
    return "unsafe_match";
  const streamSet = streams;
  function data(key: string): unknown[] | undefined | null {
    const stream = streamSet[key];
    if (stream == null) return undefined;
    if (!object(stream) || !Array.isArray(stream.data)) return null;
    if (
      stream.data.length > 0 &&
      (key === "time" || key === "altitude") &&
      (stream.resolution !== "high" || stream.original_size !== stream.data.length)
    )
      return null;
    if (stream.original_size !== undefined && stream.original_size !== stream.data.length) return null;
    return stream.data;
  }
  const location = data("latlng");
  const distance = data("distance");
  const times = data("time");
  const heights = data("altitude");
  if (
    location === null ||
    distance === null ||
    times === null ||
    heights === null ||
    (location && location.length > 0) ||
    distance?.some((x) => !number(x) || Math.abs(x) > 1)
  )
    return "unsafe_match";
  if (!times?.length || !heights?.length) return "missing_altitude";
  if (times.length !== heights.length || times.length < 2 || !times.every(number) || !heights.every(number))
    return "unsafe_match";
  const t = times as number[];
  const h = heights as number[];
  if (
    t[0] < 0 ||
    t[0] > 5 ||
    Math.abs(t[t.length - 1] - source.elapsedS) > 2 ||
    t.some((v, i) => i > 0 && v <= t[i - 1]) ||
    Math.abs(h[h.length - 1] - h[0] - source.ascentM) > Math.max(2, source.ascentM * 0.01)
  )
    return "unsafe_match";
  const used = new Set<number>();
  const matched: [number, number][] = [];
  for (const [time, height] of source.trace) {
    let lo = 0;
    let hi = t.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (t[mid] < time) lo = mid + 1;
      else hi = mid;
    }
    const options = [lo - 1, lo].filter((i) => i >= 0 && i < t.length);
    options.sort((a, b) => Math.abs(t[a] - time) - Math.abs(t[b] - time));
    const j = options[0];
    if (j !== undefined && !used.has(j) && Math.abs(t[j] - time) <= 2) {
      used.add(j);
      matched.push([height, h[j]]);
    }
  }
  if (matched.length < 0.9 * source.trace.length) return "unsafe_match";
  const [baseFit, baseStrava] = matched[0];
  if (
    matched.filter(
      ([fit, strava]) => Math.abs(fit - baseFit - (strava - baseStrava)) <= Math.max(3, source.ascentM * 0.02),
    ).length <
    0.95 * matched.length
  )
    return "unsafe_match";
  const gain = detail.total_elevation_gain;
  if (!number(gain) || gain < 0) return "unsafe_match";
  if (Math.abs(gain - source.ascentM) <= Math.max(2, source.ascentM * 0.01)) return "already_credited";
  if (gain !== 0) return "unsafe_match";
  return detail.trainer ? "would_clear" : "no_credit";
}

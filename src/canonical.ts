/**
 * The canonical activity export (curves' schema v1): every activity's recorded stream in one Parquet file
 * (one row per whole second), plus a manifest, written from each published snapshot and served at
 * /export/canonical/v1/ with its own bearer (EXPORT_TOKEN). The exporter reads the snapshot through its own
 * in-memory DuckDB instance, because the live mirror's instance cannot write files.
 *
 * Power is exported only when it came from a power meter (Strava's estimate would pollute power curves); cadence
 * is written as Strava reports it (runs: one-leg steps per minute) with cadence_unit saying so.
 *
 * Each entry's `weather` is the modelled weather along the track (src/weather.ts), filled in within a request budget and
 * kept in weather-v1.json beside the export directory (never served).
 */
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { DuckDBInstance } from "@duckdb/node-api";
import { type Candidate, fillWeather, type Track, type Weather, WeatherCache } from "./weather.js";

const SERVABLE = /^(manifest\.json|segments\.json|activities\/strava-\d+\.parquet)$/;

/** A title that names a ski ergometer. */
export const SKI_ERG = /\bski[\s-]?erg\b/i;

/** A title that names roller skis. */
export const ROLLER_SKI = /\broller[\s-]?ski/i;

/** Nordic skiing is a technique on a surface: Strava gives the surface (NordicSki, RollerSki), the title the technique. */
const nordic = (skate: boolean, roller: boolean): string =>
  skate ? (roller ? "skate_roller_ski" : "skate_ski") : roller ? "classic_roller_ski" : "classic_ski";

/**
 * The technique a title names (curves' SPEC, Nordic skiing): skate for `skate` or `skating` without `classic`, classic
 * for `classic` alone (whole words, any case), else none. Garmin's own titles count too: Strava copies them from
 * Garmin Connect, and they name the type the watch recorded.
 */
export function titleSkate(name: string): boolean | null {
  const skate = /\bskat(e|ing)\b/i.test(name);
  const classic = /\bclassic\b/i.test(name);
  return skate === classic ? null : skate;
}

export function sportFromStrava(type: string, name = "", opts: { trainer?: boolean } = {}): string {
  const t = type.replace(/\s+/g, "").toLowerCase();
  if (["nordicski", "workout", "rowing", "virtualrow"].includes(t) && SKI_ERG.test(name)) return "ski_erg";
  if (t === "virtualrow" || (t === "rowing" && opts.trainer)) return "indoor_row";
  switch (t) {
    case "run":
      return "run";
    case "trailrun":
      return "trail_run";
    case "virtualrun":
      return "treadmill_run";
    case "ride":
      return "ride";
    case "gravelride":
      return "gravel_ride";
    case "mountainbikeride":
      return "mountain_bike";
    case "virtualride":
      return "virtual_ride";
    case "walk":
      return "walk";
    case "hike":
      return "hike";
    case "backcountryski":
      return "backcountry_ski";
    case "nordicski":
      return nordic(titleSkate(name) ?? true, ROLLER_SKI.test(name));
    case "rollerski":
      return nordic(titleSkate(name) ?? true, true);
    case "alpineski":
      return "resort_ski";
    case "swim":
      return "swim";
    case "rowing":
      return "row";
    case "kayaking":
    case "canoeing":
    case "standuppaddling":
      return "paddle";
    default:
      return "other";
  }
}

const FOOT = new Set(["run", "trail_run", "treadmill_run", "walk", "hike"]);
const WHEEL = new Set(["ride", "gravel_ride", "mountain_bike", "indoor_ride", "virtual_ride"]);
const ERG = new Set(["ski_erg", "indoor_row"]);
export const cadenceUnit = (sport: string): string | null =>
  FOOT.has(sport) ? "cycles" : WHEEL.has(sport) ? "rpm" : ERG.has(sport) ? "spm" : null;

interface SegmentEffort {
  segment: string;
  t0: number;
  t1: number;
  from: "strava";
  src: string;
  pr_rank?: number;
  kom_rank?: number;
  local_legend?: boolean;
}

const LOCAL_LEGEND = "segment_effort_count_leader";

function hasLocalLegend(raw: unknown): boolean {
  if (!raw) return false;
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return (
      Array.isArray(parsed) &&
      parsed.some((x) => x && typeof x === "object" && (x as { type?: unknown }).type === LOCAL_LEGEND)
    );
  } catch {
    return false;
  }
}

interface Entry {
  id: string;
  updated_at: string;
  sha256: string;
  fingerprint: string;
  [k: string]: unknown;
}

const iso = (ms: number) => new Date(ms).toISOString();
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** The canonical tags of Strava's workout type: runs 1 race, 2 long run, 3 workout; rides 11 race, 12 workout. */
export function tagsOf(workoutType: unknown): string[] {
  const w = Number(workoutType);
  if (w === 1 || w === 11) return ["race"];
  if (w === 2) return ["long_run"];
  if (w === 3 || w === 12) return ["workout"];
  return [];
}

const isIndoor = (a: Record<string, string | number | boolean | null>) => {
  const type = String(a.sport_type ?? a.type ?? "");
  const sport = sportFromStrava(type, String(a.name ?? ""), { trainer: Boolean(a.trainer) });
  return Boolean(a.trainer) || type === "VirtualRide" || type === "VirtualRun" || ERG.has(sport);
};

export interface ExporterOptions {
  memoryLimit: string;
  batch: number;
  /** model the weather along each outdoor activity's track (Open-Meteo); off by default here, on in the server unless STRAVA_EXPORT_WEATHER=off */
  weather?: boolean;
  /** the fetch weather requests go through (tests inject one) */
  weatherFetch?: typeof fetch;
}

export class CanonicalExporter {
  constructor(
    readonly outDir: string,
    private readonly importer: string,
    private readonly opts: ExporterOptions = { memoryLimit: "256MB", batch: 200 },
  ) {}

  /** Fill in the modelled weather of the activities that lack it (bounded, and never a reason to fail the export); each
   * activity's weather as cached for its current fingerprint. */
  private async weatherPass(
    acts: Array<Record<string, string | number | boolean | null>>,
    activitiesDir: string,
  ): Promise<Map<string, Weather | null>> {
    const cache = new WeatherCache(join(dirname(this.outDir), "weather-v1.json"));
    const cands: Candidate[] = acts.map((a) => ({
      id: `strava:${a.id}`,
      fingerprint: String(a.fingerprint),
      start_time: iso(Number(a.start_ms) + Number(a.t0) * 1000),
      indoor: isIndoor(a),
      manual: false,
    }));
    try {
      cache.forget(new Set(cands.map((c) => c.id)));
      const instance = await DuckDBInstance.create(":memory:");
      const con = await instance.connect();
      try {
        const readTrack = async (id: string): Promise<Track> => {
          const file = join(activitiesDir, `${id.replace(":", "-")}.parquet`).replace(/'/g, "''");
          const r = (
            await con.runAndReadAll(`SELECT t, lat, lng, alt FROM read_parquet('${file}') ORDER BY t`)
          ).getRowObjectsJson() as Array<{
            t: number;
            lat: number | null;
            lng: number | null;
            alt: number | null;
          }>;
          return { t: r.map((x) => x.t), lat: r.map((x) => x.lat), lng: r.map((x) => x.lng), alt: r.map((x) => x.alt) };
        };
        const stats = await fillWeather(cache, cands, readTrack, this.opts.weatherFetch ?? fetch, {
          log: (m) => console.error(m),
        });
        if (stats.fetched || stats.none || stats.failed) console.error(`export weather: ${JSON.stringify(stats)}`);
      } finally {
        con.closeSync();
        instance.closeSync();
      }
    } catch (e) {
      console.error("export weather failed:", e instanceof Error ? e.message : e);
    }
    return new Map(cands.map((c) => [c.id, cache.weather(c.id, c.fingerprint)]));
  }

  get manifestPath(): string {
    return join(this.outDir, "manifest.json");
  }

  async run(snapshotPath: string): Promise<{ activities: number; written: number; removed: number }> {
    const activitiesDir = join(this.outDir, "activities");
    mkdirSync(activitiesDir, { recursive: true });
    const base = dirname(this.outDir);
    const stage = join(base, "stage");
    const tmp = join(base, "tmp");
    mkdirSync(tmp, { recursive: true });
    const instance = await DuckDBInstance.create(":memory:");
    const con = await instance.connect();
    const rows = async <T>(sql: string) => (await con.runAndReadAll(sql)).getRowObjectsJson() as T[];
    const hashes = new Map<string, string>();
    let acts: Array<Record<string, string | number | boolean | null>>;
    let effortRows: Array<Record<string, string | number | null>> = [];
    let segmentRows: Array<Record<string, string | number | boolean | number[] | null>> = [];
    let koms: string[] | undefined;
    const previous = new Map<string, Entry>();
    try {
      await con.run(`SET memory_limit = '${this.opts.memoryLimit}'`);
      await con.run("SET threads = 1");
      await con.run(`SET temp_directory = '${tmp}'`);
      await con.run("SET preserve_insertion_order = true");
      await con.run(`ATTACH '${snapshotPath.replace(/'/g, "''")}' AS s (READ_ONLY)`);
      acts = await rows(`
        WITH st AS (
          SELECT activity_id, count(*) AS records, count(DISTINCT time) AS n, min(time) AS t0
          FROM s.activity_stream_point WHERE time IS NOT NULL GROUP BY 1)
        SELECT a.id::VARCHAR AS id, st.n::INTEGER AS n, st.t0::BIGINT AS t0,
               st.records || '|strava-api/' || a.id || '-' || left(coalesce(r.content_hash, ''), 12) AS fingerprint,
               epoch_ms(a.start_date)::BIGINT AS start_ms, a.utc_offset, a.sport_type, a.type, a.name, a.device_name,
               coalesce(a.trainer, false) AS trainer, a.workout_type,
               a.gear_id, coalesce(g.name, a.gear_summary->>'name') AS gear_name
        FROM s.activity a
        JOIN st ON st.activity_id = a.id
        JOIN s.raw_latest r ON r.object_type = 'activity_streams' AND r.object_key = a.id::VARCHAR AND r.status = 'ok'
        LEFT JOIN s.gear g ON g.id = a.gear_id
        WHERE a.deleted_at IS NULL AND NOT coalesce(a.manual, false) AND st.n > 0
        ORDER BY a.start_date, a.id`);
      const exported = new Set(acts.map((a) => String(a.id)));
      effortRows = (
        await rows<Record<string, string | number | null>>(`
        WITH st AS (SELECT activity_id, min(time) AS t0 FROM s.activity_stream_point WHERE time IS NOT NULL GROUP BY 1)
        SELECT e.activity_id::VARCHAR AS id, e.segment_id::VARCHAR AS seg, e.name,
               (epoch(e.start_date) - epoch(a.start_date) - st.t0)::BIGINT AS t0, e.elapsed_time::BIGINT AS et,
               e.pr_rank, e.kom_rank::INTEGER AS kom_rank, e.achievements::VARCHAR AS achievements
        FROM s.activity_segment_effort e JOIN s.activity a ON a.id = e.activity_id JOIN st ON st.activity_id = e.activity_id
        WHERE NOT coalesce(e.hidden, false) AND e.elapsed_time > 0 AND e.segment_id IS NOT NULL
        ORDER BY 1, 4, 2`)
      ).filter((e) => exported.has(String(e.id)) && Number(e.t0) >= 0);
      const segIds = [...new Set(effortRows.map((e) => String(e.seg)))];
      if (segIds.length > 0) {
        segmentRows = await rows(`
          SELECT id::VARCHAR AS id, name, activity_type, distance::DOUBLE AS distance, start_latlng::DOUBLE[] AS start_latlng,
                 end_latlng::DOUBLE[] AS end_latlng, coalesce(starred, false) AS starred,
                 coalesce(hazardous, false) AS hazardous
          FROM s.segment WHERE id IN (${segIds.map((i) => `${i}::BIGINT`).join(", ")})`);
      }
      try {
        const hasKoms = await rows<{ ok: number }>(
          "SELECT 1 AS ok FROM s.raw_latest WHERE object_type = 'athlete_koms' AND status = 'ok' LIMIT 1",
        );
        if (hasKoms.length > 0) {
          const komRows = await rows<{ id: string }>(
            "SELECT segment_id::VARCHAR AS id FROM s.athlete_kom ORDER BY segment_id",
          );
          koms = komRows.map((k) => `strava:${k.id}`);
        }
      } catch {
        // Snapshots built before migration 4 have no athlete_kom table.
      }
      if (existsSync(this.manifestPath)) {
        for (const e of JSON.parse(readFileSync(this.manifestPath, "utf8")).activities as Entry[])
          previous.set(e.id, e);
      }
      const need: string[] = [];
      for (const a of acts) {
        const old = previous.get(`strava:${a.id}`);
        if (!old || old.fingerprint !== a.fingerprint || !existsSync(join(activitiesDir, `strava-${a.id}.parquet`)))
          need.push(String(a.id));
      }
      for (let i = 0; i < need.length; i += this.opts.batch) {
        const ids = need.slice(i, i + this.opts.batch);
        rmSync(stage, { recursive: true, force: true });
        await con.run(`
          COPY (
            WITH r AS (
              SELECT p.activity_id, p.time, p.lat, p.lng, p.altitude, p.distance, p.heartrate, p.watts, p.cadence, a.device_watts
              FROM s.activity_stream_point p JOIN s.activity a ON a.id = p.activity_id
              WHERE p.activity_id IN (${ids.join(", ")}) AND p.time IS NOT NULL
              QUALIFY row_number() OVER (PARTITION BY p.activity_id, p.time ORDER BY p.distance DESC NULLS LAST, p.idx) = 1)
            SELECT activity_id,
                   (time - min(time) OVER (PARTITION BY activity_id))::INTEGER AS t,
                   round(lat * 1e7)::INTEGER AS lat, round(lng * 1e7)::INTEGER AS lng,
                   altitude::DOUBLE AS alt, distance::DOUBLE AS dist, heartrate::FLOAT AS hr,
                   CASE WHEN coalesce(device_watts, false) THEN watts::FLOAT END AS power, cadence::FLOAT AS cadence
            FROM r ORDER BY activity_id, t)
          TO '${stage}' (FORMAT parquet, COMPRESSION snappy, PARTITION_BY (activity_id), OVERWRITE_OR_IGNORE)`);
        for (const id of ids) {
          const dir = join(stage, `activity_id=${id}`);
          const parts = readdirSync(dir).filter((f) => f.endsWith(".parquet"));
          if (parts.length !== 1)
            throw new Error(`export: expected one parquet file for activity ${id}, found ${parts.length}`);
          const dest = join(activitiesDir, `strava-${id}.parquet`);
          renameSync(join(dir, parts[0]!), dest);
          hashes.set(id, sha256(dest));
        }
      }
    } finally {
      con.closeSync();
      instance.closeSync();
      rmSync(stage, { recursive: true, force: true });
    }
    const weathers = this.opts.weather
      ? await this.weatherPass(acts, activitiesDir)
      : new Map<string, Weather | null>();
    const now = iso(Date.now());
    const efforts = new Map<string, SegmentEffort[]>();
    for (const e of effortRows) {
      const t0 = Number(e.t0);
      const list = efforts.get(String(e.id)) ?? [];
      const komRank = e.kom_rank != null ? Number(e.kom_rank) : 0;
      const localLegend = hasLocalLegend(e.achievements);
      list.push({
        segment: `strava:${e.seg}`,
        t0,
        t1: t0 + Number(e.et),
        from: "strava",
        src: `strava:${e.id}`,
        ...(e.pr_rank != null ? { pr_rank: Number(e.pr_rank) } : {}),
        ...(Number.isInteger(komRank) && komRank >= 1 && komRank <= 10 ? { kom_rank: komRank } : {}),
        ...(localLegend ? { local_legend: true } : {}),
      });
      efforts.set(String(e.id), list);
    }
    for (const list of efforts.values())
      list.sort((x, y) => x.t0 - y.t0 || (x.segment < y.segment ? -1 : x.segment > y.segment ? 1 : 0));
    const entries = acts.map((a) => {
      const id = String(a.id);
      const old = previous.get(`strava:${id}`);
      const type = String(a.sport_type ?? a.type ?? "");
      const sport = sportFromStrava(type, String(a.name ?? ""), { trainer: Boolean(a.trainer) });
      return {
        id: `strava:${id}`,
        sources: [{ kind: "strava", id }],
        start_time: iso(Number(a.start_ms) + Number(a.t0) * 1000),
        utc_offset_min: Math.round(Number(a.utc_offset ?? 0) / 60),
        sport,
        source_sport: type || null,
        name: a.name ?? null,
        device: a.device_name ?? null,
        indoor: isIndoor(a),
        manual: false,
        cadence_unit: cadenceUnit(sport),
        tags: tagsOf(a.workout_type),
        weather: weathers.get(`strava:${id}`) ?? null,
        segment_efforts: efforts.get(id) ?? [],
        gear: a.gear_id ? { id: String(a.gear_id), name: String(a.gear_name ?? a.gear_id) } : null,
        n: Number(a.n),
        sha256: hashes.get(id) ?? old?.sha256 ?? sha256(join(activitiesDir, `strava-${id}.parquet`)),
        fingerprint: String(a.fingerprint),
        updated_at: hashes.has(id) ? now : (old?.updated_at ?? now),
        file: `activities/strava-${id}.parquet`,
      };
    });
    const tmpManifest = `${this.manifestPath}.tmp`;
    writeFileSync(
      tmpManifest,
      JSON.stringify({ schema_version: 1, importer: this.importer, generated_at: now, activities: entries }, null, 1),
    );
    renameSync(tmpManifest, this.manifestPath);
    const known = new Map(segmentRows.map((r) => [String(r.id), r]));
    const latlng = (v: unknown) =>
      Array.isArray(v) && v.length >= 2
        ? [Math.round(Number(v[0]) * 1e6) / 1e6, Math.round(Number(v[1]) * 1e6) / 1e6]
        : null;
    const names = new Map(effortRows.map((e) => [String(e.seg), e.name ?? null]));
    const segments = [...names.keys()]
      .sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : BigInt(x) > BigInt(y) ? 1 : 0))
      .map((id) => {
        const r = known.get(id);
        const type = r?.activity_type;
        return {
          id: `strava:${id}`,
          name: r ? (r.name ?? null) : (names.get(id) ?? null),
          sport: type === "Run" ? "run" : type === "Ride" ? "ride" : null,
          distance: r?.distance != null ? Number(r.distance) : null,
          start: latlng(r?.start_latlng),
          end: latlng(r?.end_latlng),
          starred: r ? Boolean(r.starred) : false,
          hazardous: r ? Boolean(r.hazardous) : false,
          from: "strava",
          created_from: null,
        };
      });
    const tmpSegments = join(this.outDir, "segments.json.tmp");
    writeFileSync(
      tmpSegments,
      JSON.stringify(
        {
          schema_version: 1,
          importer: this.importer,
          generated_at: now,
          segments,
          ...(koms !== undefined ? { koms } : {}),
        },
        null,
        1,
      ),
    );
    renameSync(tmpSegments, join(this.outDir, "segments.json"));
    const keep = new Set(entries.map((e) => e.file.slice("activities/".length)));
    let removed = 0;
    for (const f of readdirSync(activitiesDir)) {
      if (f.endsWith(".parquet") && !keep.has(f)) {
        rmSync(join(activitiesDir, f));
        removed++;
      }
    }
    return { activities: entries.length, written: hashes.size, removed };
  }

  /** The manifest or one activity's file; 404 for anything else. */
  serve(rel: string): Response {
    const path = join(this.outDir, rel);
    if (!SERVABLE.test(rel) || !existsSync(path) || !statSync(path).isFile())
      return new Response("Not found", { status: 404 });
    return new Response(Readable.toWeb(createReadStream(path)) as ReadableStream, {
      headers: {
        "content-type":
          rel === "manifest.json" || rel === "segments.json" ? "application/json" : "application/octet-stream",
        "content-length": String(statSync(path).size),
      },
    });
  }
}

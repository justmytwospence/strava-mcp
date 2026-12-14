import { StravaApiError } from "../errors.js";
import type { Mirror } from "../mirror.js";
import { hasVertMillGrant, hasVertMillLegacyGrant, requestRaw, safeJsonParse } from "../strava-client.js";
import { decide, type Evidence } from "./evidence.js";

type Visibility = "only_me" | "followers_only" | "everyone";
export type Match =
  | { status: "would_clear" | "already_credited"; id: number; visibility: Visibility; trainer: boolean }
  | { status: "missing_altitude" | "no_credit" | "unsafe_match" | "not_found" | "retry_later" };
export interface VertMillClient {
  match(source: Evidence): Promise<Match>;
  clearTrainer(id: number): Promise<void>;
}
const limits = { priority: "incremental" as const, maxWaitMs: 20000, timeoutMs: 15000 };
const obj = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const idValid = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
const validDate = (value: unknown): value is string =>
  typeof value === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));
async function get(path: string, params?: Record<string, unknown>): Promise<unknown> {
  const { text } = await requestRaw("GET", path, { ...limits, params });
  return safeJsonParse(text);
}

async function ownerMatches(athleteId: number): Promise<boolean> {
  const athlete = await get("/athlete");
  return obj(athlete) && athlete.id === athleteId;
}

export async function verifyVertMillConnection(athleteId: number): Promise<boolean> {
  try {
    if (!hasVertMillGrant(athleteId) || !(await ownerMatches(athleteId))) return false;
    return Array.isArray(await get("/athlete/activities", { page: 1, per_page: 1 }));
  } catch {
    return false;
  }
}

export function createClient(mirror: Mirror, athleteId: number): VertMillClient {
  return {
    async match(source) {
      try {
        if (!hasVertMillGrant(athleteId)) return { status: "unsafe_match" };
        if (!(await ownerMatches(athleteId))) return { status: "unsafe_match" };
        const start = Date.parse(source.startUtc) / 1000;
        if (!Number.isFinite(start)) return { status: "unsafe_match" };
        const list = await get("/athlete/activities", {
          after: Math.floor(start) - 120,
          before: Math.ceil(start) + 120,
          page: 1,
          per_page: 200,
        });
        if (!Array.isArray(list) || list.length >= 200) return { status: "unsafe_match" };
        if (
          list.some(
            (v) =>
              !obj(v) ||
              !idValid(v.id) ||
              typeof v.sport_type !== "string" ||
              !validDate(v.start_date) ||
              typeof v.elapsed_time !== "number" ||
              !Number.isFinite(v.elapsed_time),
          )
        )
          return { status: "unsafe_match" };
        const matches = list.filter(
          (v) =>
            v.sport_type === "VirtualRun" &&
            Math.abs(Date.parse(v.start_date) / 1000 - start) <= 2 &&
            Math.abs(v.elapsed_time - source.elapsedS) <= 2,
        );
        if (matches.length === 0) return { status: "not_found" };
        if (matches.length !== 1) return { status: "unsafe_match" };
        const id = matches[0].id as number;
        const detail = await get(`/activities/${id}`);
        if (!obj(detail) || detail.id !== id) return { status: "unsafe_match" };
        const streams = await get(`/activities/${id}/streams`, {
          keys: "time,altitude,distance,latlng",
          key_by_type: true,
        });
        const status = decide(source, athleteId, detail, streams);
        if (status === "would_clear" || status === "already_credited")
          return { status, id, visibility: detail.visibility as Visibility, trainer: detail.trainer as boolean };
        return { status };
      } catch (error) {
        if (error instanceof StravaApiError && error.statusCode === 404) return { status: "not_found" };
        return { status: "retry_later" };
      }
    },
    async clearTrainer(id) {
      if (!idValid(id) || !hasVertMillGrant(athleteId)) throw new Error("write unavailable");
      try {
        if (hasVertMillLegacyGrant(athleteId) && !(await ownerMatches(athleteId))) throw new Error("owner mismatch");
        const result = await mirror.write(
          "PUT",
          `/activities/${id}`,
          { trainer: false },
          {
            type: "activity_detail",
            key: (parsed) => {
              if (parsed.id !== id) throw new Error("invalid response");
              return String(id);
            },
          },
          { ...limits, retry401: false },
        );
        if (!obj(result) || result.id !== id) throw new Error("invalid response");
      } catch {
        throw new Error("write unavailable");
      }
    },
  };
}

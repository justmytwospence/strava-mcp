import { readFileSync } from "node:fs";
import { DEFAULT_TOKEN_FILE, STRAVA_API_BASE, STRAVA_TOKEN_URL } from "./constants.js";
import { StravaApiError } from "./errors.js";
import { type Priority, RateLimiter } from "./sync/rate-limit.js";
import { readTokenFile, writeTokenFile } from "./token-store.js";
import type { TokenResponse } from "./types.js";

/** Every request goes through this limiter; the sync engine reads its status. */
export const limiter = new RateLimiter();

/** Raised when a request would have to wait longer than its caller allows. */
export class RateLimitWaitError extends Error {
  constructor(public readonly delayMs: number) {
    super(`Strava rate limit: the next request of this kind is allowed in ${Math.ceil(delayMs / 1000)}s`);
    this.name = "RateLimitWaitError";
  }
}

/**
 * Parse JSON while converting integers with 16+ digits to strings
 * to prevent precision loss beyond Number.MAX_SAFE_INTEGER.
 * Uses a simple state machine to avoid modifying numbers inside strings.
 */
export function safeJsonParse(text: string): unknown {
  let result = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (inString) {
      result += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
    } else if (ch === '"') {
      inString = true;
      result += ch;
      i++;
    } else if (ch === "-" || (ch >= "0" && ch <= "9")) {
      let numStr = "";
      while (i < text.length && /[\d.eE+-]/.test(text[i])) {
        numStr += text[i];
        i++;
      }
      if (numStr.length >= 16 && /^-?\d+$/.test(numStr)) {
        result += `"${numStr}"`;
      } else {
        result += numStr;
      }
    } else {
      result += ch;
      i++;
    }
  }

  return JSON.parse(result);
}

let accessToken = process.env.STRAVA_ACCESS_TOKEN ?? "";
let refreshToken = process.env.STRAVA_REFRESH_TOKEN ?? "";
let refreshPromise: Promise<void> | null = null;

/**
 * The token store (STRAVA_TOKEN_FILE, see token-store.ts; the same default as
 * strava-mcp-auth). Strava can rotate the refresh token on any refresh, which would
 * leave the one in the environment dead after the next restart, so the stored pair is
 * preferred at startup and rewritten after every refresh.
 */
const tokenFile = process.env.STRAVA_TOKEN_FILE || DEFAULT_TOKEN_FILE;

const stored = readTokenFile(tokenFile);
if (stored) {
  refreshToken = stored.refresh_token;
  accessToken = stored.access_token;
}

// readTokenFile omits falsy metadata; retain explicit empty or malformed values so
// they cannot be mistaken for missing legacy metadata.
const grantMetadata: { athlete_id?: unknown; scope?: unknown } | null = (() => {
  if (!stored) return null;
  try {
    return JSON.parse(readFileSync(tokenFile, "utf8")) as { athlete_id?: unknown; scope?: unknown };
  } catch {
    return { athlete_id: null, scope: null };
  }
})();

function vertMillGrantMode(athleteId: number): "complete" | "legacy" | null {
  if (!Number.isSafeInteger(athleteId) || athleteId <= 0) return null;
  if (grantMetadata?.athlete_id !== undefined && grantMetadata.athlete_id !== athleteId) return null;
  if (grantMetadata?.scope !== undefined) {
    if (typeof grantMetadata.scope !== "string") return null;
    const scopes = grantMetadata.scope.split(",").map((scope) => scope.trim());
    if (!scopes.includes("activity:read_all") || !scopes.includes("activity:write")) return null;
  }
  if (grantMetadata?.athlete_id === athleteId && grantMetadata.scope !== undefined) return "complete";
  return process.env.STRAVA_VERTMILL_LEGACY_ATHLETE_ID === String(athleteId) && hasRefreshToken() ? "legacy" : null;
}

export function hasVertMillGrant(athleteId: number): boolean {
  return vertMillGrantMode(athleteId) !== null;
}

export function hasVertMillLegacyGrant(athleteId: number): boolean {
  return vertMillGrantMode(athleteId) === "legacy";
}

/** Whether a refresh token is available from the environment or the token file. */
export function hasRefreshToken(): boolean {
  return refreshToken !== "";
}

function saveTokens(data: TokenResponse): void {
  try {
    writeTokenFile(tokenFile, {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: data.expires_at,
      ...(stored?.scope ? { scope: stored.scope } : {}),
      ...(stored?.athlete_id ? { athlete_id: stored.athlete_id } : {}),
    });
  } catch (err) {
    console.error(`Could not write STRAVA_TOKEN_FILE (${tokenFile}):`, err);
  }
}

const clientId = process.env.STRAVA_CLIENT_ID ?? "";
const clientSecret = process.env.STRAVA_CLIENT_SECRET ?? "";

async function refreshAccessToken(): Promise<void> {
  if (!refreshToken || !clientId || !clientSecret) {
    throw new Error(
      "Cannot refresh the Strava token: set STRAVA_CLIENT_ID and STRAVA_CLIENT_SECRET, and either run strava-mcp-auth to create the token file or set STRAVA_REFRESH_TOKEN.",
    );
  }

  // Mutex: if a refresh is already in-flight, wait for it
  if (refreshPromise) {
    await refreshPromise;
    return;
  }

  refreshPromise = (async () => {
    const res = await fetch(STRAVA_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new StravaApiError(res.status, `Token refresh failed: ${text}`);
    }

    const data = (await res.json()) as TokenResponse;
    accessToken = data.access_token;
    refreshToken = data.refresh_token;
    saveTokens(data);
  })();

  try {
    await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

async function waitForRefresh(timeoutMs?: number): Promise<void> {
  if (timeoutMs === undefined) return refreshAccessToken();
  const signal = AbortSignal.timeout(timeoutMs);
  if (signal.aborted) throw new Error("refresh timed out");
  let abort: (() => void) | undefined;
  try {
    await Promise.race([
      refreshAccessToken(),
      new Promise<never>((_, reject) => {
        abort = () => reject(new Error("refresh timed out"));
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

export interface RequestOptions {
  params?: Record<string, unknown>;
  body?: Record<string, unknown> | FormData;
  /** Rate-limit class; tools are interactive, the sync worker background. */
  priority?: Priority;
  /** Give up with RateLimitWaitError rather than wait longer than this. */
  maxWaitMs?: number;
  retry401?: boolean;
  timeoutMs?: number;
}

/** The response body as text, exactly as Strava sent it, plus its status. */
export async function requestRaw(
  method: string,
  path: string,
  options: RequestOptions = {},
  retried = false,
): Promise<{ status: number; text: string; contentType: string }> {
  if (!accessToken) {
    await waitForRefresh(options.timeoutMs);
  }
  const priority = options.priority ?? "interactive";
  if (!(await limiter.acquire(priority, method, path, options.maxWaitMs))) {
    throw new RateLimitWaitError(limiter.delayFor(priority, method, path));
  }

  const url = new URL(`${STRAVA_API_BASE}${path}`);
  if (options.params) {
    for (const [key, value] of Object.entries(options.params)) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
  };

  let requestBody: string | FormData | undefined;
  if (options.body instanceof FormData) {
    requestBody = options.body;
  } else if (options.body) {
    headers["Content-Type"] = "application/json";
    requestBody = JSON.stringify(options.body);
  }

  const res = await fetch(url.toString(), {
    method,
    headers,
    body: requestBody,
    ...(options.timeoutMs !== undefined
      ? { signal: AbortSignal.timeout(options.timeoutMs), redirect: "error" as const }
      : {}),
  });
  limiter.observe(method, path, res.status, res.headers, priority);

  // On 401, try refreshing the token once
  if (res.status === 401 && !retried && options.retry401 !== false) {
    await waitForRefresh(options.timeoutMs);
    return requestRaw(method, path, options, true);
  }

  const text = await res.text();
  if (!res.ok) {
    throw new StravaApiError(res.status, text);
  }
  return { status: res.status, text, contentType: res.headers.get("content-type") ?? "" };
}

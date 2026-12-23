/**
 * Strava push subscriptions (webhooks): Strava calls us when an activity is created,
 * edited or deleted, or the athlete changes or deauthorizes, so the mirror learns of new
 * activities without polling the activity list.
 *
 * The callback URL (STRAVA_WEBHOOK_URL) is public, so its path carries a secret, and an
 * event is only a hint: it queues a re-fetch from the API, it is never stored as data.
 * Events for another subscription or athlete are ignored. Strava expects a 200 within
 * two seconds, so events are acknowledged first and handled afterwards.
 */
import { randomBytes } from "node:crypto";
import { STRAVA_API_BASE } from "./constants.js";
import type { Database } from "./db/database.js";
import type { SyncEngine } from "./sync/engine.js";

/** On-demand priority: an event is about something that just changed. */
const EVENT_PRIORITY = 5;
const RECHECK_MS = 6 * 3_600_000;
const RETRY_MS = [30_000, 120_000, 600_000, 3_600_000];

export interface WebhookEvent {
  object_type: "activity" | "athlete";
  object_id: number;
  aspect_type: "create" | "update" | "delete";
  owner_id: number;
  subscription_id: number;
  event_time: number;
  updates?: Record<string, string>;
}

export interface WebhookStatus {
  callback_url: string;
  subscription_id: number | null;
  state: "registering" | "active" | "failed" | "receiver";
  error: string | null;
  last_event_at: string | null;
  events_24h: number;
}

type Fetch = typeof fetch;

/** Another service holds the application's subscription and passes on one athlete's events. */
export interface Receiver {
  ownerId: number;
  subscriptionId: number;
}

export interface WebhookConfig {
  url: string;
  receiver?: Receiver;
  /** The bearer the relaying service sends; empty unless this is a receiver. */
  relaySecret: string;
}

const positiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * The webhook settings, or null when there is no webhook. A half-configured receiver throws:
 * falling back to registering would take the subscription from the service that holds it.
 */
export function webhookConfig(env: Record<string, string | undefined>): WebhookConfig | null {
  const url = env.STRAVA_WEBHOOK_URL ?? "";
  const mode = (env.STRAVA_WEBHOOK_MODE || "managed").toLowerCase();
  if (mode === "managed") return url ? { url, relaySecret: "" } : null;
  if (mode !== "receiver") throw new Error('STRAVA_WEBHOOK_MODE must be "managed" or "receiver"');
  if (!URL.canParse(url) || new URL(url).protocol !== "https:")
    throw new Error("STRAVA_WEBHOOK_MODE=receiver needs an https STRAVA_WEBHOOK_URL");
  const id = (name: string) => {
    const value = /^\d+$/.test(env[name] ?? "") ? Number(env[name]) : 0;
    if (!positiveId(value)) throw new Error(`STRAVA_WEBHOOK_MODE=receiver needs ${name}, a positive id`);
    return value;
  };
  const receiver = { ownerId: id("STRAVA_WEBHOOK_OWNER_ID"), subscriptionId: id("STRAVA_WEBHOOK_SUBSCRIPTION_ID") };
  const relaySecret = env.STRAVA_WEBHOOK_RELAY_SECRET ?? "";
  if (relaySecret.length < 32)
    throw new Error("STRAVA_WEBHOOK_MODE=receiver needs STRAVA_WEBHOOK_RELAY_SECRET of at least 32 characters");
  return { url, receiver, relaySecret };
}

/** The event in a relayed body, or null when anything about it is not as it should be. */
export function parseEvent(text: string): WebhookEvent | null {
  let e: WebhookEvent;
  try {
    e = JSON.parse(text);
  } catch {
    return null;
  }
  if (!e || typeof e !== "object") return null;
  if (e.object_type !== "activity" && e.object_type !== "athlete") return null;
  if (e.aspect_type !== "create" && e.aspect_type !== "update" && e.aspect_type !== "delete") return null;
  return [e.object_id, e.owner_id, e.subscription_id, e.event_time].every(positiveId) ? e : null;
}

export class StravaWebhook {
  readonly path: string;
  private readonly verifyToken = randomBytes(16).toString("hex");
  private subscriptionId: number | null = null;
  private state: WebhookStatus["state"] = "registering";
  private error: string | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Database,
    private readonly engine: SyncEngine,
    readonly callbackUrl: string,
    private readonly credentials: { clientId: string; clientSecret: string },
    private readonly http: Fetch = fetch,
    readonly receiver?: Receiver,
  ) {
    this.path = new URL(callbackUrl).pathname;
    if (receiver) this.subscriptionId = receiver.subscriptionId;
  }

  /** Strava's subscription validation: echo the challenge if the token is ours. */
  validate(query: URLSearchParams): { status: number; body: Record<string, string> } {
    if (query.get("hub.mode") === "subscribe" && query.get("hub.verify_token") === this.verifyToken) {
      return { status: 200, body: { "hub.challenge": query.get("hub.challenge") ?? "" } };
    }
    return { status: 403, body: { error: "verify token mismatch" } };
  }

  /** Handle one event. Returns what was queued (for logs and tests). */
  async handle(event: WebhookEvent): Promise<string> {
    if (this.subscriptionId !== null && event.subscription_id !== this.subscriptionId)
      return "ignored: other subscription";
    const athlete = await this.db.one<{ id: number | bigint }>("SELECT id FROM athlete LIMIT 1");
    if (athlete && Number(athlete.id) !== Number(event.owner_id)) return "ignored: other athlete";
    // A receiver shares its subscription with other people: without a match on both it takes nothing.
    if (this.receiver && (!athlete || event.owner_id !== this.receiver.ownerId)) return "ignored: other athlete";
    const key = String(event.object_id);
    let outcome: string;
    if (event.object_type === "activity") {
      // A detail re-fetch covers create, edit and delete (a 404 marks the activity deleted);
      // the planner then queues streams, zones and the rest for a new activity.
      await this.engine.enqueue("activity_detail", key, EVENT_PRIORITY, event.event_time);
      if (event.aspect_type === "create")
        await this.engine.enqueue("activity_streams", key, EVENT_PRIORITY, event.event_time);
      outcome = `queued activity ${key} (${event.aspect_type})`;
    } else if (event.updates?.authorized === "false") {
      outcome = "athlete deauthorized the app";
      console.error("strava webhook: the athlete deauthorized the app; sync will fail until re-authorized");
    } else {
      await this.engine.enqueue("athlete", "self", EVENT_PRIORITY);
      outcome = "queued athlete";
    }
    await this.db.run(
      "INSERT INTO sync_log (logged_at, kind, key, outcome, detail) VALUES (now(), 'webhook', $1, 'ok', $2)",
      [`${event.object_type}:${event.aspect_type}:${key}`, outcome],
    );
    return outcome;
  }

  /**
   * Make sure Strava's one subscription for this app points at our callback, retrying until it does.
   * A receiver never asks Strava, and keeps polling as if there were no webhook: relayed events
   * are a shortcut that may fail.
   */
  start(): void {
    if (this.receiver) {
      this.state = "receiver";
      return;
    }
    void this.register(0);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  get active(): boolean {
    return this.state === "active";
  }

  async status(): Promise<WebhookStatus> {
    const row = await this.db.one<{ last: string | null; n: number }>(
      `SELECT max(logged_at)::VARCHAR AS last, count(*) FILTER (WHERE logged_at > now() - INTERVAL 1 DAY)::INTEGER AS n
       FROM sync_log WHERE kind = 'webhook'`,
    );
    return {
      callback_url: this.callbackUrl.replace(this.path, "/webhook/<secret>"),
      subscription_id: this.subscriptionId,
      state: this.state,
      error: this.error,
      last_event_at: row?.last ?? null,
      events_24h: row?.n ?? 0,
    };
  }

  private async register(attempt: number): Promise<void> {
    try {
      this.subscriptionId = await this.ensureSubscription();
      this.state = "active";
      this.error = null;
      this.engine.setPushActive(true);
      if (attempt >= 0) console.error(`strava webhook: subscription ${this.subscriptionId} active`);
      // Re-check now and then: a deleted subscription would otherwise go unnoticed.
      this.timer = setTimeout(() => void this.register(-1), RECHECK_MS);
    } catch (err) {
      this.state = "failed";
      this.error = err instanceof Error ? err.message : String(err);
      this.engine.setPushActive(false);
      const wait = RETRY_MS[Math.min(Math.max(attempt, 0), RETRY_MS.length - 1)];
      console.error(`strava webhook: registration failed (${this.error}); retrying in ${wait / 1000}s`);
      this.timer = setTimeout(() => void this.register(Math.max(attempt, 0) + 1), wait);
    }
  }

  private async ensureSubscription(): Promise<number> {
    const { clientId, clientSecret } = this.credentials;
    const url = `${STRAVA_API_BASE}/push_subscriptions`;
    const auth = new URLSearchParams({ client_id: clientId, client_secret: clientSecret });
    const list = await this.http(`${url}?${auth}`);
    if (!list.ok) throw new Error(`listing subscriptions: HTTP ${list.status}`);
    const subs = (await list.json()) as Array<{ id: number; callback_url: string }>;
    const ours = subs.find((s) => s.callback_url === this.callbackUrl);
    if (ours) return ours.id;
    // An app has at most one subscription. One that points elsewhere may be another service's: leave it.
    if (subs.length) throw new Error("the application's subscription points at another callback; see docs/sync.md");
    const form = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      callback_url: this.callbackUrl,
      verify_token: this.verifyToken,
    });
    // Strava validates the callback (GET with hub.challenge) before answering this POST.
    const created = await this.http(url, { method: "POST", body: form });
    if (!created.ok) throw new Error(`creating subscription: HTTP ${created.status}`);
    return ((await created.json()) as { id: number }).id;
  }
}

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import type { Mirror } from "../mirror.js";
import { createClient, type Match, type VertMillClient, verifyVertMillConnection } from "./client.js";
import { type Evidence, parseBatch } from "./evidence.js";

const MINUTE = 60_000;
const TICK = 5 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const MAX_BYTES = 4 * 1024 * 1024;
const active = new Set<string>();
const id = z.number().int().positive().safe();
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const ms = z.number().int().nonnegative().safe();
const controlSchema = z.strictObject({
  mode: z.enum(["off", "observe", "canary", "sync", "next"]),
  athleteId: id,
  sinceUtc: z.iso.datetime({ offset: true }),
  garminId: id.optional(),
  untilUtc: z.iso.datetime({ offset: true }).optional(),
});
const rowSchema = z.strictObject({
  garminId: id,
  sha256: hash,
  startMs: ms,
  status: z.enum(["watching", "pending_verify", "activity_verified", "manual_review", "already_credited"]),
  attempts: ms,
  updatedMs: ms,
  binding: hash.optional(),
});
const ledgerSchema = z.strictObject({
  version: z.literal(1),
  createdMs: ms,
  canaryId: id.optional(),
  rows: z.array(rowSchema),
});
type Row = z.infer<typeof rowSchema>;
type Ledger = z.infer<typeof ledgerSchema>;
type Control = z.infer<typeof controlSchema>;
type BoundMatch = Extract<Match, { id: number }>;
type Outcome =
  | Match["status"]
  | "off"
  | "waiting"
  | "invalid"
  | "busy"
  | "pending_verify"
  | "activity_verified"
  | "manual_review";
export interface Options {
  directory: string;
  markDirty?: () => void;
  shouldStop?: () => boolean;
  clock?: () => number;
  expectedAthleteId?: number;
}

function privateDirectory(path: string): string {
  const info = lstatSync(path);
  if (
    !isAbsolute(path) ||
    resolve(path) !== realpathSync(path) ||
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o7777) !== 0o700
  ) {
    throw new Error("invalid directory");
  }
  return resolve(path);
}

function readPrivate(directory: string, name: string, max: number): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o600 || info.size > max) {
      throw new Error("invalid private file");
    }
    const buffer = Buffer.alloc(info.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const bytes = readSync(fd, buffer, count, buffer.length - count, null);
      if (bytes === 0) break;
      count += bytes;
    }
    if (count !== info.size) throw new Error("changed private file");
    return buffer.subarray(0, count);
  } finally {
    closeSync(fd);
  }
}

function syncDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeExclusive(path: string, data: Buffer): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function ledgerBytes(state: Ledger): Buffer {
  const data = Buffer.from(JSON.stringify(state));
  if (data.length > MAX_BYTES) throw new Error("ledger too large");
  return data;
}

function save(directory: string, state: Ledger): void {
  const temp = join(directory, `.ledger-${randomBytes(16).toString("hex")}`);
  const data = ledgerBytes(state);
  try {
    writeExclusive(temp, data);
    renameSync(temp, join(directory, "ledger.json"));
    syncDirectory(directory);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Preserve the original failure. The private temporary path is never read.
    }
    throw error;
  }
}

function readLedger(directory: string, mode: Control["mode"], nowMs: number): { ledger: Ledger; key: Buffer } {
  const data = readPrivate(directory, "ledger.json", MAX_BYTES);
  const key = readPrivate(directory, "binding.key", 32);
  if (!data && !key && mode === "observe") {
    const ledger: Ledger = { version: 1, createdMs: nowMs, rows: [] };
    const secret = randomBytes(32);
    writeExclusive(join(directory, "binding.key"), secret);
    writeExclusive(join(directory, "ledger.json"), ledgerBytes(ledger));
    syncDirectory(directory);
    return { ledger, key: secret };
  }
  if (!data || !key || key.length !== 32) throw new Error("invalid ledger files");
  const ledger = ledgerSchema.parse(JSON.parse(data.toString("utf8")));
  if (
    ledger.createdMs > nowMs ||
    new Set(ledger.rows.map((r) => r.garminId)).size !== ledger.rows.length ||
    ledger.rows.some((r) => (r.status === "pending_verify") !== !!r.binding) ||
    (ledger.canaryId !== undefined && !ledger.rows.some((r) => r.garminId === ledger.canaryId))
  ) {
    throw new Error("invalid ledger");
  }
  return { ledger, key };
}

function readControl(directory: string): Control | undefined {
  const data = readPrivate(directory, "control.json", 4096);
  if (!data) return undefined;
  const parsed: unknown = JSON.parse(data.toString("utf8"));
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    Object.keys(parsed).length === 1 &&
    "mode" in parsed &&
    parsed.mode === "off"
  ) {
    return undefined;
  }
  const ctl = controlSchema.parse(parsed);
  if (
    !Number.isFinite(Date.parse(ctl.sinceUtc)) ||
    (ctl.mode === "canary" || ctl.mode === "sync") !== (ctl.garminId !== undefined) ||
    (ctl.mode === "next") !== (ctl.untilUtc !== undefined) ||
    (ctl.untilUtc !== undefined &&
      (!Number.isFinite(Date.parse(ctl.untilUtc)) ||
        Date.parse(ctl.untilUtc) <= Date.parse(ctl.sinceUtc) ||
        Date.parse(ctl.untilUtc) - Date.parse(ctl.sinceUtc) > 2 * DAY))
  )
    throw new Error("invalid control");
  return ctl;
}

function readEvidence(directory: string, nowMs: number): Evidence[] {
  const bytes = readPrivate(directory, "evidence.json", MAX_BYTES);
  return bytes ? parseBatch(bytes.toString("utf8"), nowMs) : [];
}

function digest(key: Buffer, source: Evidence, athleteId: number, match: BoundMatch): string {
  return createHmac("sha256", key)
    .update(JSON.stringify([source.garminId, source.sha256, athleteId, match.id, match.visibility]))
    .digest("hex");
}

function isBound(match: Match): match is BoundMatch {
  return match.status === "would_clear" || match.status === "already_credited";
}

function sameBinding(a: string | undefined, b: string): boolean {
  return a !== undefined && timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function update(ledger: Ledger, row: Row): void {
  const i = ledger.rows.findIndex((value) => value.garminId === row.garminId);
  if (i === -1) ledger.rows.push(row);
  else ledger.rows[i] = row;
}

async function reconcile(
  directory: string,
  ledger: Ledger,
  key: Buffer,
  row: Row,
  item: Evidence,
  athleteId: number,
  client: VertMillClient,
  nowMs: number,
): Promise<Outcome> {
  if (nowMs - row.updatedMs < TICK && row.sha256 === item.sha256) return "pending_verify";
  let status: Row["status"] = "manual_review";
  if (row.sha256 === item.sha256) {
    const after = await client.match(item);
    if (after.status === "retry_later") return "pending_verify";
    if (
      after.status === "already_credited" &&
      "trainer" in after &&
      !after.trainer &&
      sameBinding(row.binding, digest(key, item, athleteId, after))
    )
      status = "activity_verified";
  }
  update(ledger, { ...row, status, updatedMs: nowMs, binding: undefined });
  save(directory, ledger);
  return status;
}

async function run(options: Options, directory: string, client: VertMillClient, nowMs: number): Promise<Outcome> {
  const control = readControl(directory);
  if (
    !control ||
    control.mode === "off" ||
    options.shouldStop?.() ||
    (options.expectedAthleteId !== undefined && control.athleteId !== options.expectedAthleteId)
  )
    return "off";
  const { ledger, key } = readLedger(directory, control.mode, nowMs);
  let changed = false;
  for (const row of ledger.rows) {
    if (row.status === "pending_verify" && nowMs - row.updatedMs >= DAY) {
      row.status = "manual_review";
      row.binding = undefined;
      row.updatedMs = nowMs;
      changed = true;
    }
  }
  // Keep the canary plus recent rows. Source age checks prevent old rows from
  // becoming write candidates again after the retention window.
  const retained = ledger.rows.filter(
    (row) =>
      row.garminId === ledger.canaryId ||
      row.status === "pending_verify" ||
      nowMs - Math.max(row.updatedMs, row.startMs) < 2 * DAY,
  );
  if (changed || retained.length !== ledger.rows.length) {
    ledger.rows = retained;
    save(directory, ledger);
  }

  const sources = readEvidence(directory, nowMs);
  for (const row of ledger.rows
    .filter((value) => value.status === "pending_verify")
    .sort((a, b) => a.updatedMs - b.updatedMs)) {
    const item = sources.find((source) => source.garminId === row.garminId);
    if (item) return reconcile(directory, ledger, key, row, item, control.athleteId, client, nowMs);
  }

  const cutoff = Date.parse(control.sinceUtc);
  const canary = ledger.rows.find((row) => row.garminId === control.garminId);
  if (control.mode === "canary" && ledger.canaryId !== undefined && ledger.canaryId !== control.garminId) return "off";
  if (control.mode === "sync" && (ledger.canaryId !== control.garminId || canary?.status !== "activity_verified"))
    return "off";
  if (control.mode !== "observe" && cutoff < ledger.createdMs) return "off";
  if (control.mode === "next" && nowMs >= Date.parse(control.untilUtc as string)) return "off";
  const item = sources
    .sort((a, b) => Date.parse(a.startUtc) - Date.parse(b.startUtc))
    .find((source) => {
      const start = Date.parse(source.startUtc);
      const age = nowMs - start - source.elapsedS * 1000;
      const prior = ledger.rows.find((row) => row.garminId === source.garminId);
      return (
        start >= cutoff &&
        (control.mode !== "next" ||
          (start < Date.parse(control.untilUtc as string) &&
            (ledger.canaryId === undefined || ledger.canaryId === source.garminId))) &&
        age >= 15 * MINUTE &&
        age < DAY &&
        (control.mode !== "canary" || source.garminId === control.garminId) &&
        (control.mode !== "sync" || (canary && start > canary.startMs)) &&
        (!prior ||
          (prior.status === "watching" && nowMs - prior.updatedMs >= (prior.attempts >= 3 ? 60 * MINUTE : TICK)))
      );
    });
  if (!item || options.shouldStop?.()) return "waiting";
  const prior = ledger.rows.find((row) => row.garminId === item.garminId);
  const row: Row = {
    garminId: item.garminId,
    sha256: item.sha256,
    startMs: Date.parse(item.startUtc),
    status: "watching",
    attempts: (prior?.attempts ?? 0) + 1,
    updatedMs: nowMs,
  };
  if (control.mode === "next" && ledger.canaryId === undefined) {
    ledger.canaryId = item.garminId;
    update(ledger, row);
    save(directory, ledger);
  }
  const record = (outcome: Outcome, status: Row["status"] = "watching"): Outcome => {
    if (control.mode === "next" && status === "manual_review") ledger.canaryId = item.garminId;
    update(ledger, { ...row, status });
    save(directory, ledger);
    return outcome;
  };
  if (
    (prior && prior.sha256 !== item.sha256) ||
    ledger.rows.some(
      (other) =>
        other.garminId !== item.garminId &&
        (other.sha256 === item.sha256 || Math.abs(other.startMs - row.startMs) <= 120_000),
    )
  )
    return record("manual_review", "manual_review");
  const candidate = await client.match(item);
  if (candidate.status === "already_credited") return record("already_credited", "already_credited");
  if (candidate.status !== "would_clear" || control.mode === "observe") return record(candidate.status);
  const first = "id" in candidate ? candidate : undefined;
  if (!first?.trainer) return record("unsafe_match", "manual_review");
  if (options.shouldStop?.()) return "off";
  const second = await client.match(item);
  const proof = digest(key, item, control.athleteId, first);
  if (second.status === "retry_later") return record("retry_later");
  if (
    second.status !== "would_clear" ||
    !("id" in second) ||
    !second.trainer ||
    !sameBinding(proof, digest(key, item, control.athleteId, second))
  )
    return record("manual_review", "manual_review");

  const moment = options.clock?.() ?? nowMs;
  if (!Number.isSafeInteger(moment) || moment < nowMs) return "invalid";
  const currentControl = readControl(directory);
  if (
    options.shouldStop?.() ||
    JSON.stringify(currentControl) !== JSON.stringify(control) ||
    (control.mode === "next" && moment >= Date.parse(control.untilUtc as string))
  )
    return "off";
  const currentSource = readEvidence(directory, moment).find((source) => source.garminId === item.garminId);
  if (
    !currentSource ||
    JSON.stringify(currentSource) !== JSON.stringify(item) ||
    moment - row.startMs - item.elapsedS * 1000 >= DAY
  ) {
    return record("manual_review", "manual_review");
  }
  const pending: Row = { ...row, updatedMs: moment, status: "pending_verify", binding: proof };
  if (control.mode === "canary" || control.mode === "next") ledger.canaryId = item.garminId;
  update(ledger, pending);
  save(directory, ledger);

  try {
    await client.clearTrainer(second.id);
    options.markDirty?.();
    if (options.shouldStop?.()) return "pending_verify";
    const immediate = await client.match(item);
    if (
      immediate.status === "unsafe_match" ||
      (isBound(immediate) && !sameBinding(proof, digest(key, item, control.athleteId, immediate)))
    ) {
      update(ledger, { ...pending, status: "manual_review", binding: undefined });
      save(directory, ledger);
      return "manual_review";
    }
  } catch {
    // An ambiguous response (or crash) must not cause another PUT. The durable
    // intent is all a later pass needs to know this source is verification-only.
    return "pending_verify";
  }
  return "pending_verify";
}

export async function runOnce(options: Options, client: VertMillClient, nowMs: number): Promise<Outcome> {
  try {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) return "invalid";
    const directory = privateDirectory(options.directory);
    if (active.has(directory)) return "busy";
    active.add(directory);
    try {
      return await run(options, directory, client, nowMs);
    } finally {
      active.delete(directory);
    }
  } catch {
    return "invalid";
  }
}

export function startVertMill(
  mirror: Mirror,
  markDirty: () => void,
  env: NodeJS.ProcessEnv,
): { stop(): Promise<void> } {
  const directory = env.STRAVA_VERTMILL_DIR;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> | undefined;
  let startup = true;
  if (!directory) return { stop: async () => {} };

  const tick = async () => {
    let outcome: Outcome;
    try {
      const control = readControl(privateDirectory(directory));
      if (startup && control?.mode === "observe" && !stopped) {
        let verified = false;
        try {
          verified = await verifyVertMillConnection(control.athleteId);
        } catch {
          // The readiness probe must never expose transport details.
        }
        if (!stopped) console.error(`VertMill: connection_${verified ? "verified" : "unavailable"}`);
      }
      startup = false;
      if (stopped) return;
      outcome =
        !control || control.mode === "off"
          ? "off"
          : await runOnce(
              {
                directory,
                markDirty,
                shouldStop: () => stopped,
                clock: Date.now,
                expectedAthleteId: control.athleteId,
              },
              createClient(mirror, control.athleteId),
              Date.now(),
            );
    } catch {
      outcome = "invalid";
    }
    if (outcome !== "off") console.error(`VertMill: ${outcome}`);
  };
  const schedule = (delay: number) => {
    if (!stopped)
      timer = setTimeout(() => {
        inFlight = tick().finally(() => schedule(TICK));
      }, delay).unref();
  };
  schedule(0);
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await inFlight;
    },
  };
}

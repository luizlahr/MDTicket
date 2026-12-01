import { appendFile, mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isPhaseName } from "./config.ts";
import {
  MdtError,
  fields,
  isErrnoCode,
  isNonEmptyString,
  isRecord,
  isNonEmptyStringArray,
  isTimestamp,
  oneOf,
  type Fields,
} from "./parse.ts";
import type {
  Checks,
  Cost,
  IssuesRoot,
  JobEvent,
  JobEventType,
  JobState,
  PullRequest,
  Review,
  ReviewStatus,
  Risk,
  RiskLevel,
  RunStatus,
  TicketId,
} from "./types.ts";

type EventOf<K extends JobEventType> = Extract<JobEvent, { readonly type: K }>;
type WithOptionalT<E> = E extends unknown ? Omit<E, "t"> & { readonly t?: string } : never;
export type JobEventInput = WithOptionalT<JobEvent>;

export const RISK_LEVELS = ["low", "medium", "high", "extreme"] as const satisfies readonly RiskLevel[];
export const UNRATED_RISK: RiskLevel = "high";

const isReviewStatus = oneOf(["pending", "running", "failed", "success"] as const satisfies readonly ReviewStatus[]);
const isFinishStatus = oneOf(["success", "failed"]);
export const isRiskLevel = oneOf(RISK_LEVELS);

function isAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPrNumber(value: unknown): value is number {
  return Number.isInteger(value) && typeof value === "number" && value > 0;
}

function isCostByModel(value: unknown): value is Record<string, number> {
  return isRecord(value) && Object.entries(value).every(([model, usd]) => model.trim() !== "" && isAmount(usd));
}

const builders: { readonly [K in JobEventType]: (t: string, f: Fields) => EventOf<K> | undefined } = {
  run_started: (t, f) => {
    const flow = f.required("flow", isNonEmptyString, "the flow or skill that runs");
    const phase = f.optional("phase", isPhaseName, "the column the run started in");
    const session = f.optional("session", isNonEmptyString, "a session id");
    const worktree = f.optional("worktree", isNonEmptyString, "a path");
    const model = f.optional("model", isNonEmptyString, "a model name");
    if (flow === undefined) return undefined;
    return {
      type: "run_started",
      t,
      flow,
      ...(phase === undefined ? {} : { phase }),
      ...(session === undefined ? {} : { session }),
      ...(worktree === undefined ? {} : { worktree }),
      ...(model === undefined ? {} : { model }),
    };
  },
  run_resumed: (t, f) => {
    const session = f.required("session", isNonEmptyString, "the session id that resumed");
    return session === undefined ? undefined : { type: "run_resumed", t, session };
  },
  moved: (t, f) => {
    const from = f.required("from", isPhaseName, "the column the ticket left");
    const to = f.required("to", isPhaseName, "the column the ticket entered");
    const by = f.optional("by", isNonEmptyString, "who moved it");
    if (from === undefined || to === undefined) return undefined;
    return { type: "moved", t, from, to, ...(by === undefined ? {} : { by }) };
  },
  usage: (t, f) => {
    const cost_usd = f.required("cost_usd", isAmount, "a dollar amount");
    const model = f.optional("model", isNonEmptyString, "a model name");
    const input_tokens = f.optional("input_tokens", isAmount, "a token count");
    const output_tokens = f.optional("output_tokens", isAmount, "a token count");
    const duration_ms = f.optional("duration_ms", isAmount, "a duration in milliseconds");
    const models = f.optional("models", isCostByModel, "an object of model names to dollar amounts");
    if (cost_usd === undefined) return undefined;
    return {
      type: "usage",
      t,
      cost_usd,
      ...(model === undefined ? {} : { model }),
      ...(input_tokens === undefined ? {} : { input_tokens }),
      ...(output_tokens === undefined ? {} : { output_tokens }),
      ...(duration_ms === undefined ? {} : { duration_ms }),
      ...(models === undefined ? {} : { models }),
    };
  },
  rated: (t, f) => {
    const risk = f.required("risk", isRiskLevel, RISK_LEVELS.join(" | "));
    const note = f.optional("note", isNonEmptyString, "why it is rated that way");
    if (risk === undefined) return undefined;
    return { type: "rated", t, risk, ...(note === undefined ? {} : { note }) };
  },
  pr_opened: (t, f) => {
    const url = f.required("url", isNonEmptyString, "the pull request url");
    const number = f.required("number", isPrNumber, "the pull request number");
    if (url === undefined || number === undefined) return undefined;
    return { type: "pr_opened", t, url, number };
  },
  merged: (t) => ({ type: "merged", t }),
  round_started: (t) => ({ type: "round_started", t }),
  review_set: (t, f) => {
    const reviews = f.required("reviews", isNonEmptyStringArray, "a list of review names");
    return reviews === undefined ? undefined : { type: "review_set", t, reviews };
  },
  review_result: (t, f) => {
    const review = f.required("review", isNonEmptyString, "a review name");
    const status = f.required("status", isReviewStatus, "pending | running | failed | success");
    const note = f.optional("note", isNonEmptyString, "a string");
    if (review === undefined || status === undefined) return undefined;
    return { type: "review_result", t, review, status, ...(note === undefined ? {} : { note }) };
  },
  checks: (t, f) => {
    const status = f.required("status", isFinishStatus, "success | failed");
    const note = f.optional("note", isNonEmptyString, "a string");
    if (status === undefined) return undefined;
    return { type: "checks", t, status, ...(note === undefined ? {} : { note }) };
  },
  flagged: (t, f) => {
    const note = f.required("note", isNonEmptyString, "what the human needs to decide");
    return note === undefined ? undefined : { type: "flagged", t, note };
  },
  unflagged: (t, f) => {
    const by = f.required("by", isNonEmptyString, "who removed the flag");
    return by === undefined ? undefined : { type: "unflagged", t, by };
  },
  note: (t, f) => {
    const text = f.required("text", isNonEmptyString, "a non-empty string");
    return text === undefined ? undefined : { type: "note", t, text };
  },
  run_finished: (t, f) => {
    const status = f.required("status", isFinishStatus, "success | failed");
    const note = f.optional("note", isNonEmptyString, "a string");
    if (status === undefined) return undefined;
    return { type: "run_finished", t, status, ...(note === undefined ? {} : { note }) };
  },
};

export const EVENT_TYPES: readonly string[] = Object.keys(builders);

function isEventType(value: unknown): value is JobEventType {
  return typeof value === "string" && Object.hasOwn(builders, value);
}

export function parseEvent(input: unknown, defaultT?: string): JobEvent {
  if (!isRecord(input)) throw new MdtError("invalid_event", "an event must be a JSON object");
  const problems: string[] = [];
  const f = fields(input, problems);
  const type = f.required("type", isEventType, EVENT_TYPES.join(" | "));
  const t = f.optional("t", isTimestamp, "an ISO timestamp") ?? defaultT;
  if (t === undefined) problems.push("t is required (an ISO timestamp)");
  const event = type === undefined || t === undefined ? undefined : builders[type](t, f);
  if (problems.length > 0 || event === undefined) {
    throw new MdtError("invalid_event", `invalid ${type ?? "event"}: ${problems.join("; ")}`);
  }
  return event;
}

function jobPath(root: IssuesRoot, id: TicketId): string {
  return join(root, ".jobs", `${id}.jsonl`);
}

export async function ensureIgnored(root: IssuesRoot, dir: ".jobs" | ".worktrees"): Promise<void> {
  const path = join(root, ".gitignore");
  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
  }
  const ignores = new Set([dir, `${dir}/`, `/${dir}`, `/${dir}/`]);
  if (text.split(/\r?\n/).some((line) => ignores.has(line.trim()))) return;
  await appendFile(path, `${text === "" || text.endsWith("\n") ? "" : "\n"}${dir}/\n`);
}

export async function appendEvent(root: IssuesRoot, id: TicketId, input: JobEventInput): Promise<JobEvent> {
  const event: JobEvent = { t: input.t ?? new Date().toISOString(), ...input };
  await mkdir(join(root, ".jobs"), { recursive: true });
  await ensureIgnored(root, ".jobs");
  const handle = await open(jobPath(root, id), "a+");
  try {
    const { size } = await handle.stat();
    const last = Buffer.alloc(1);
    if (size > 0) await handle.read(last, 0, 1, size - 1);
    const repairTornLine = size > 0 && last[0] !== 0x0a ? "\n" : "";
    await handle.appendFile(`${repairTornLine}${JSON.stringify(event)}\n`);
  } finally {
    await handle.close();
  }
  return event;
}

export async function readEvents(root: IssuesRoot, id: TicketId): Promise<JobEvent[]> {
  let text: string;
  try {
    text = await readFile(jobPath(root, id), "utf8");
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return [];
    throw error;
  }
  return text.split("\n").flatMap((line) => {
    if (line.trim() === "") return [];
    try {
      return [parseEvent(JSON.parse(line))];
    } catch {
      return [];
    }
  });
}

type Settled = Exclude<RunStatus, "waiting">;
type Phase = { readonly status: Settled } | { readonly status: "waiting"; readonly resume: Settled };

interface Fold {
  readonly phase: Phase;
  readonly round: number;
  readonly session: string | undefined;
  readonly worktree: string | undefined;
  readonly flow: string | undefined;
  readonly model: string | undefined;
  readonly risk: Risk | undefined;
  readonly pr: PullRequest | undefined;
  readonly cost: Cost;
  readonly reviews: ReadonlyMap<number, readonly Review[]>;
  readonly checks: ReadonlyMap<number, Checks>;
}

function settled(phase: Phase): Settled {
  return phase.status === "waiting" ? phase.resume : phase.status;
}

function withReview(reviews: readonly Review[], review: Review): readonly Review[] {
  return reviews.some((r) => r.name === review.name)
    ? reviews.map((r) => (r.name === review.name ? review : r))
    : [...reviews, review];
}

function addUsage(cost: Cost, round: number, usage: EventOf<"usage">): Cost {
  const models = Object.entries(usage.models ?? {});
  const parts = models.length > 0 ? models : [[usage.model ?? "unknown", usage.cost_usd] as const];
  const byModel = new Map(cost.byModel);
  for (const [model, usd] of parts) byModel.set(model, (byModel.get(model) ?? 0) + usd);
  return {
    total: cost.total + usage.cost_usd,
    byRound: new Map(cost.byRound).set(round, (cost.byRound.get(round) ?? 0) + usage.cost_usd),
    byModel,
  };
}

function step(state: Fold, event: JobEvent): Fold {
  switch (event.type) {
    case "run_started":
      return {
        ...state,
        phase: { status: "working" },
        round: settled(state.phase) === "working" ? state.round : state.round + 1,
        session: event.session ?? state.session,
        worktree: event.worktree ?? state.worktree,
        flow: event.flow,
        model: event.model ?? state.model,
      };
    case "run_resumed":
      return { ...state, session: event.session };
    case "usage":
      return { ...state, model: event.model ?? state.model, cost: addUsage(state.cost, state.round, event) };
    case "rated":
      return { ...state, risk: { level: event.risk, ...(event.note === undefined ? {} : { note: event.note }) } };
    case "pr_opened":
      return { ...state, pr: { url: event.url, number: event.number, merged: false } };
    case "merged":
      return { ...state, pr: state.pr === undefined ? undefined : { ...state.pr, merged: true } };
    case "round_started":
      return { ...state, phase: { status: "working" }, round: state.round + 1 };
    case "flagged":
      return { ...state, phase: { status: "waiting", resume: settled(state.phase) } };
    case "unflagged":
      return { ...state, phase: { status: settled(state.phase) } };
    case "run_finished":
      return { ...state, phase: { status: event.status } };
    case "review_set":
      return {
        ...state,
        reviews: new Map(state.reviews).set(
          state.round,
          event.reviews.map((name) => ({ name, status: "pending" })),
        ),
      };
    case "review_result": {
      const review = { name: event.review, status: event.status, ...(event.note === undefined ? {} : { note: event.note }) };
      const current = state.reviews.get(state.round) ?? [];
      return { ...state, reviews: new Map(state.reviews).set(state.round, withReview(current, review)) };
    }
    case "checks": {
      const checks = { status: event.status, ...(event.note === undefined ? {} : { note: event.note }) };
      return { ...state, checks: new Map(state.checks).set(state.round, checks) };
    }
    case "note":
    case "moved":
      return state;
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

const initial: Fold = {
  phase: { status: "idle" },
  round: 0,
  session: undefined,
  worktree: undefined,
  flow: undefined,
  model: undefined,
  risk: undefined,
  pr: undefined,
  cost: { total: 0, byRound: new Map(), byModel: new Map() },
  reviews: new Map(),
  checks: new Map(),
};

export function fold(events: readonly JobEvent[]): JobState {
  const { phase, round, session, worktree, flow, model, risk, pr, cost, reviews, checks } = events.reduce(step, initial);
  return {
    status: phase.status,
    round,
    cost,
    reviewsByRound: reviews,
    checksByRound: checks,
    events,
    ...(session === undefined ? {} : { session }),
    ...(worktree === undefined ? {} : { worktree }),
    ...(flow === undefined ? {} : { flow }),
    ...(model === undefined ? {} : { model }),
    ...(risk === undefined ? {} : { risk }),
    ...(pr === undefined ? {} : { pr }),
  };
}

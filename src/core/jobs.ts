import { appendFile, mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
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
import type { IssuesRoot, JobEvent, JobEventType, JobState, Review, ReviewStatus, RunStatus, TicketId } from "./types.ts";

type EventOf<K extends JobEventType> = Extract<JobEvent, { readonly type: K }>;
type WithOptionalT<E> = E extends unknown ? Omit<E, "t"> & { readonly t?: string } : never;
export type JobEventInput = WithOptionalT<JobEvent>;

const isReviewStatus = oneOf(["pending", "running", "failed", "success"] as const satisfies readonly ReviewStatus[]);
const isFinishStatus = oneOf(["success", "failed"]);

const builders: { readonly [K in JobEventType]: (t: string, f: Fields) => EventOf<K> | undefined } = {
  run_started: (t, f) => {
    const flow = f.required("flow", isNonEmptyString, "the flow or skill that runs");
    const session = f.optional("session", isNonEmptyString, "a session id");
    const worktree = f.optional("worktree", isNonEmptyString, "a path");
    if (flow === undefined) return undefined;
    return {
      type: "run_started",
      t,
      flow,
      ...(session === undefined ? {} : { session }),
      ...(worktree === undefined ? {} : { worktree }),
    };
  },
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

const IGNORES_JOBS = new Set([".jobs", ".jobs/", "/.jobs", "/.jobs/"]);

export async function ensureGitignore(root: IssuesRoot): Promise<void> {
  const path = join(root, ".gitignore");
  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
  }
  if (text.split(/\r?\n/).some((line) => IGNORES_JOBS.has(line.trim()))) return;
  await appendFile(path, `${text === "" || text.endsWith("\n") ? "" : "\n"}.jobs/\n`);
}

export async function appendEvent(root: IssuesRoot, id: TicketId, input: JobEventInput): Promise<JobEvent> {
  const event: JobEvent = { t: input.t ?? new Date().toISOString(), ...input };
  await mkdir(join(root, ".jobs"), { recursive: true });
  await ensureGitignore(root);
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
  readonly reviews: ReadonlyMap<number, readonly Review[]>;
}

function settled(phase: Phase): Settled {
  return phase.status === "waiting" ? phase.resume : phase.status;
}

function withReview(reviews: readonly Review[], review: Review): readonly Review[] {
  return reviews.some((r) => r.name === review.name)
    ? reviews.map((r) => (r.name === review.name ? review : r))
    : [...reviews, review];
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
      };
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
    case "note":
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
  reviews: new Map(),
};

export function fold(events: readonly JobEvent[]): JobState {
  const { phase, round, session, worktree, flow, reviews } = events.reduce(step, initial);
  return {
    status: phase.status,
    round,
    reviewsByRound: reviews,
    events,
    ...(session === undefined ? {} : { session }),
    ...(worktree === undefined ? {} : { worktree }),
    ...(flow === undefined ? {} : { flow }),
  };
}

import type { ErrorCode } from "../core/parse.ts";
import type {
  Board,
  BoardTicket,
  Checks,
  Config,
  Cost,
  InvalidTicket,
  JobEvent,
  JobState,
  MetaPatch,
  PullRequest,
  Review,
  Risk,
  RunStatus,
  TicketId,
  TicketKind,
  TicketMeta,
} from "../core/types.ts";

export const ACTIVITY_LIMIT = 50;

export interface ReviewRoundDto {
  readonly round: number;
  readonly reviews: readonly Review[];
  /** How the project's checks ended in this round, when the runner ran them. */
  readonly checks?: Checks;
}

export interface CostDto {
  readonly total: number;
  readonly byRound: readonly { readonly round: number; readonly cost_usd: number }[];
  readonly byModel: readonly { readonly model: string; readonly cost_usd: number }[];
}

export interface JobDto {
  readonly status: RunStatus;
  readonly round: number;
  readonly session?: string;
  readonly flow?: string;
  readonly model?: string;
  readonly risk?: Risk;
  readonly pr?: PullRequest;
  readonly cost: CostDto;
  readonly statusNote?: string;
  readonly reviews: readonly ReviewRoundDto[];
  readonly activity: readonly JobEvent[];
}

export interface TicketContentDto {
  readonly meta: TicketMeta;
  readonly body: string;
  readonly mtimeMs: number;
}

export interface TicketDto extends TicketContentDto {
  readonly job: JobDto;
  readonly blockedBy: readonly TicketId[];
}

export interface BoardDto {
  readonly config: Config;
  readonly tickets: readonly TicketDto[];
  readonly invalid: readonly InvalidTicket[];
  /** Ticket ids that want a run and are waiting for a slot, in line order. */
  readonly queue: readonly TicketId[];
}

export interface CreateTicketRequest {
  readonly title: string;
  readonly kind?: TicketKind;
  readonly labels?: readonly string[];
}

export interface CreatedTicketDto {
  readonly id: TicketId;
}

export type TicketPatch = Omit<MetaPatch, "phase">;

export interface UpdateTicketRequest {
  readonly meta?: TicketPatch;
  readonly body?: string;
  readonly expectedMtimeMs: number;
}

export interface MoveTicketRequest {
  readonly phase: string;
}

export type ApiErrorCode = ErrorCode | "not_found" | "forbidden" | "unsupported_media_type" | "payload_too_large" | "internal";

export interface ApiErrorBody {
  readonly code: ApiErrorCode;
  readonly message: string;
}

export function statusNote({ status, events }: JobState): string | undefined {
  switch (status) {
    case "waiting":
      return events.findLast((e) => e.type === "flagged")?.note;
    case "failed":
    case "success":
      return events.findLast((e) => e.type === "run_finished")?.note;
    case "idle":
    case "working":
      return undefined;
  }
}

function costDto({ total, byRound, byModel }: Cost): CostDto {
  return {
    total,
    byRound: [...byRound].map(([round, cost_usd]) => ({ round, cost_usd })).sort((a, b) => a.round - b.round),
    byModel: [...byModel].map(([model, cost_usd]) => ({ model, cost_usd })).sort((a, b) => b.cost_usd - a.cost_usd),
  };
}

/** One row per round that has reviews, checks or both, oldest first. */
function reviewRounds({ reviewsByRound, checksByRound }: JobState): ReviewRoundDto[] {
  const rounds = [...new Set([...reviewsByRound.keys(), ...checksByRound.keys()])].sort((a, b) => a - b);
  return rounds.map((round) => {
    const checks = checksByRound.get(round);
    return { round, reviews: reviewsByRound.get(round) ?? [], ...(checks === undefined ? {} : { checks }) };
  });
}

function jobDto(job: JobState): JobDto {
  const note = statusNote(job);
  return {
    status: job.status,
    round: job.round,
    ...(job.session === undefined ? {} : { session: job.session }),
    ...(job.flow === undefined ? {} : { flow: job.flow }),
    ...(job.model === undefined ? {} : { model: job.model }),
    ...(job.risk === undefined ? {} : { risk: job.risk }),
    ...(job.pr === undefined ? {} : { pr: job.pr }),
    cost: costDto(job.cost),
    ...(note === undefined ? {} : { statusNote: note }),
    reviews: reviewRounds(job),
    activity: job.events.slice(-ACTIVITY_LIMIT).toReversed(),
  };
}

function ticketDto({ meta, body, mtimeMs, job, blockedBy }: BoardTicket): TicketDto {
  return { meta, body, mtimeMs, job: jobDto(job), blockedBy };
}

function byRankThenId(a: TicketDto, b: TicketDto): number {
  const rankA = a.meta.rank ?? Infinity;
  const rankB = b.meta.rank ?? Infinity;
  if (rankA !== rankB) return rankA < rankB ? -1 : 1;
  return a.meta.id.localeCompare(b.meta.id, "en", { numeric: true });
}

export function toDto(board: Board, queue: readonly TicketId[] = []): BoardDto {
  return {
    config: board.config,
    tickets: board.tickets.map(ticketDto).sort(byRankThenId),
    invalid: board.invalid,
    queue,
  };
}

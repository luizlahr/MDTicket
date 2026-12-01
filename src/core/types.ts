declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

export type TicketId = Brand<string, "TicketId">;
export type PhaseName = Brand<string, "PhaseName">;
export type IssuesRoot = Brand<string, "IssuesRoot">;

export type Flow =
  | { readonly mode: "single"; readonly command: string }
  | { readonly mode: "per_phase" };

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type PermissionMode = "manual" | "acceptEdits" | "plan" | "bypassPermissions" | "dontAsk" | "auto";

export interface RunSettings {
  readonly model?: string;
  readonly effort?: Effort;
  readonly max_budget_usd?: number;
}

export interface Column extends RunSettings {
  readonly name: PhaseName;
  readonly description: string;
  readonly skill?: string;
  readonly context?: string;
}

export interface ReviewSpec {
  readonly name: string;
  readonly instructions?: string;
}

export interface Config extends RunSettings {
  readonly prefix: string;
  readonly intake: PhaseName;
  readonly flow: Flow;
  readonly columns: readonly [Column, ...Column[]];
  readonly reviews: readonly ReviewSpec[];
  readonly max_rounds: number;
  /** How long `.issues/checks.sh` may run in delivery before the runner kills it and fails the checks. */
  readonly checks_timeout_minutes: number;
  readonly max_parallel: number;
  readonly permission_mode: PermissionMode;
  readonly allowed_tools?: readonly string[];
}

export type TicketKind = "task" | "bug" | "spike" | "sprint";
export type TicketMode = "agent" | "manual";

export interface TicketMeta {
  readonly id: TicketId;
  readonly title: string;
  readonly kind: TicketKind;
  readonly phase: PhaseName;
  readonly mode: TicketMode;
  readonly priority?: string;
  readonly assignee?: string;
  readonly reporter?: string;
  readonly labels: readonly string[];
  readonly parent?: TicketId;
  readonly depends_on: readonly TicketId[];
  readonly rank?: number;
  readonly created: string;
  readonly updated: string;
  readonly closed?: string;
}

export interface Ticket {
  readonly meta: TicketMeta;
  readonly body: string;
}

export type MetaPatch = { readonly [K in Exclude<keyof TicketMeta, "id" | "created" | "updated">]?: TicketMeta[K] | null };

export interface TicketFile extends Ticket {
  readonly path: string;
  readonly mtimeMs: number;
}

export type RunStatus = "idle" | "working" | "waiting" | "failed" | "success";
export type ReviewStatus = "pending" | "running" | "failed" | "success";
export type ChecksStatus = "success" | "failed";
export type RiskLevel = "low" | "medium" | "high" | "extreme";

/** How the project's own `.issues/checks.sh` ended for one round. */
export interface Checks {
  readonly status: ChecksStatus;
  readonly note?: string;
}

export interface Risk {
  readonly level: RiskLevel;
  readonly note?: string;
}

export interface PullRequest {
  readonly url: string;
  readonly number: number;
  readonly merged: boolean;
}

export type JobEvent =
  | {
      readonly type: "run_started";
      readonly t: string;
      readonly flow: string;
      readonly phase?: PhaseName;
      readonly session?: string;
      readonly worktree?: string;
      readonly model?: string;
    }
  | { readonly type: "run_resumed"; readonly t: string; readonly session: string }
  | { readonly type: "moved"; readonly t: string; readonly from: PhaseName; readonly to: PhaseName; readonly by?: string }
  | {
      readonly type: "usage";
      readonly t: string;
      readonly cost_usd: number;
      readonly model?: string;
      readonly input_tokens?: number;
      readonly output_tokens?: number;
      readonly duration_ms?: number;
      readonly models?: Readonly<Record<string, number>>;
    }
  | { readonly type: "rated"; readonly t: string; readonly risk: RiskLevel; readonly note?: string }
  | { readonly type: "pr_opened"; readonly t: string; readonly url: string; readonly number: number }
  | { readonly type: "merged"; readonly t: string }
  | { readonly type: "round_started"; readonly t: string }
  | { readonly type: "review_set"; readonly t: string; readonly reviews: readonly string[] }
  | { readonly type: "review_result"; readonly t: string; readonly review: string; readonly status: ReviewStatus; readonly note?: string }
  | { readonly type: "checks"; readonly t: string; readonly status: ChecksStatus; readonly note?: string }
  | { readonly type: "flagged"; readonly t: string; readonly note: string }
  | { readonly type: "unflagged"; readonly t: string; readonly by: string }
  | { readonly type: "note"; readonly t: string; readonly text: string }
  | { readonly type: "run_finished"; readonly t: string; readonly status: "success" | "failed"; readonly note?: string };

export type JobEventType = JobEvent["type"];

export interface Review {
  readonly name: string;
  readonly status: ReviewStatus;
  readonly note?: string;
}

export interface Cost {
  readonly total: number;
  readonly byRound: ReadonlyMap<number, number>;
  readonly byModel: ReadonlyMap<string, number>;
}

export interface JobState {
  readonly status: RunStatus;
  readonly round: number;
  readonly session?: string;
  readonly worktree?: string;
  readonly flow?: string;
  readonly model?: string;
  readonly risk?: Risk;
  readonly pr?: PullRequest;
  readonly cost: Cost;
  readonly reviewsByRound: ReadonlyMap<number, readonly Review[]>;
  readonly checksByRound: ReadonlyMap<number, Checks>;
  readonly events: readonly JobEvent[];
}

export interface BoardTicket extends TicketFile {
  readonly job: JobState;
  readonly blockedBy: readonly TicketId[];
}

export interface InvalidTicket {
  readonly id: TicketId;
  readonly error: string;
}

export interface Board {
  readonly config: Config;
  readonly tickets: readonly BoardTicket[];
  readonly invalid: readonly InvalidTicket[];
}

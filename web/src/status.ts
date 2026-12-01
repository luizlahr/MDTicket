import type { ReviewStatus, RiskLevel, RunStatus, TicketId, TicketKind, TicketMode } from "./model.ts";

export type Tone = "gray" | "blue" | "red" | "green" | "purple" | "amber" | "orange";

export type DisplayState = RunStatus | "queued";

export interface RunLook {
  readonly label: string;
  readonly tone: Tone;
  readonly blink: boolean;
  readonly ring: boolean;
  readonly outline: boolean;
}

export const RUN_STATUS: Readonly<Record<DisplayState, RunLook>> = {
  idle: { label: "Idle", tone: "gray", blink: false, ring: false, outline: false },
  queued: { label: "Queued", tone: "blue", blink: false, ring: true, outline: false },
  working: { label: "Agent working", tone: "blue", blink: true, ring: false, outline: true },
  waiting: { label: "Waiting on you", tone: "purple", blink: false, ring: false, outline: true },
  failed: { label: "Failed", tone: "red", blink: false, ring: false, outline: false },
  success: { label: "Succeeded", tone: "green", blink: false, ring: false, outline: false },
};

export type CardStatus = { readonly state: RunStatus } | { readonly state: "queued"; readonly place: number };

export function cardStatus(status: RunStatus, queued: number | undefined): CardStatus {
  return status === "idle" && queued !== undefined ? { state: "queued", place: queued } : { state: status };
}

export function queuePositions(queue: readonly TicketId[] | undefined): ReadonlyMap<TicketId, number> {
  return new Map((queue ?? []).map((id, index) => [id, index + 1]));
}

export const REVIEW_STATUS: Readonly<Record<ReviewStatus, { readonly label: string; readonly tone: Tone }>> = {
  pending: { label: "not started", tone: "gray" },
  running: { label: "in progress", tone: "blue" },
  failed: { label: "failed", tone: "red" },
  success: { label: "passed", tone: "green" },
};

export const RISK: Readonly<Record<RiskLevel, { readonly label: string; readonly tone: Tone; readonly meaning: string }>> = {
  low: { label: "low risk", tone: "green", meaning: "Contained change, easy to verify, nothing sensitive" },
  medium: { label: "medium risk", tone: "amber", meaning: "Several files or behaviours, or shared code" },
  high: {
    label: "high risk",
    tone: "orange",
    meaning: "Data, money, auth, permissions, migrations, concurrency, CI or deploy config, new dependencies, on-disk formats, or anything hard to undo",
  },
  extreme: {
    label: "extreme risk",
    tone: "red",
    meaning: "Production data or infrastructure, security boundaries, irreversible or bulk destructive changes",
  },
};

export const NEED_HUMAN = "need-human";
export const NEED_HUMAN_HINT = "Pull requests here wait for a human to merge or close them.";

export function columnLabel(name: string): string {
  return name.replace(/[-_]+/g, " ");
}

export const KIND_LABEL: Readonly<Record<TicketKind, string>> = {
  task: "Task",
  bug: "Bug",
  spike: "Spike",
  sprint: "Sprint",
};

export const MODE_LABEL: Readonly<Record<TicketMode, string>> = {
  agent: "Agent",
  manual: "Manual",
};

export const KINDS = Object.keys(KIND_LABEL) as TicketKind[];
export const MODES = Object.keys(MODE_LABEL) as TicketMode[];

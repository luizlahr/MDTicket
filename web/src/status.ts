import type { ReviewStatus, RunStatus, TicketKind, TicketMode } from "./model.ts";

export type Tone = "gray" | "blue" | "red" | "green" | "purple";

export interface RunLook {
  readonly label: string;
  readonly tone: Tone;
  readonly blink: boolean;
  readonly outline: boolean;
}

export const RUN_STATUS: Readonly<Record<RunStatus, RunLook>> = {
  idle: { label: "Idle", tone: "gray", blink: false, outline: false },
  working: { label: "Agent working", tone: "blue", blink: true, outline: true },
  waiting: { label: "Waiting on you", tone: "purple", blink: false, outline: true },
  failed: { label: "Failed", tone: "red", blink: false, outline: false },
  success: { label: "Succeeded", tone: "green", blink: false, outline: false },
};

export const REVIEW_STATUS: Readonly<Record<ReviewStatus, { readonly label: string; readonly tone: Tone }>> = {
  pending: { label: "not started", tone: "gray" },
  running: { label: "in progress", tone: "blue" },
  failed: { label: "failed", tone: "red" },
  success: { label: "passed", tone: "green" },
};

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

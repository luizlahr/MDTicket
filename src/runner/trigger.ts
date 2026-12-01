import type { BoardTicket, Config, PhaseName } from "../core/types.ts";

export type Want =
  | { readonly kind: "start"; readonly phase: PhaseName; readonly command: string }
  | { readonly kind: "resume"; readonly session: string };

export type TriggerInput = Pick<BoardTicket, "meta" | "job" | "blockedBy">;

export function phaseCommand(config: Config, phase: PhaseName): string | undefined {
  if (config.flow.mode === "single") return phase === config.intake ? config.flow.command : undefined;
  return config.columns.find((column) => column.name === phase)?.skill;
}

function enteredSinceLastRun({ meta, job: { events } }: TriggerInput): boolean {
  const lastRun = events.findLastIndex((event) => event.type === "run_started");
  const lastMove = events.findLastIndex((event) => event.type === "moved");
  const move = events[lastMove];
  if (move === undefined) return lastRun === -1;
  return move.type === "moved" && move.to === meta.phase && lastMove > lastRun;
}

export function wantsRun(config: Config, ticket: TriggerInput): Want | undefined {
  const { meta, job, blockedBy } = ticket;
  if (meta.mode !== "agent") return undefined;
  if (job.status === "working") return job.session === undefined ? undefined : { kind: "resume", session: job.session };
  if (job.status === "waiting" || blockedBy.length > 0) return undefined;
  const command = phaseCommand(config, meta.phase);
  if (command === undefined || !enteredSinceLastRun(ticket)) return undefined;
  return { kind: "start", phase: meta.phase, command };
}

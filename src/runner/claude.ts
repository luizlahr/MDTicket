import type { JobEventInput } from "../core/jobs.ts";
import { isFiniteNumber, isNonEmptyString, isRecord, isString } from "../core/parse.ts";
import type { JobEvent, PermissionMode, RunSettings, TicketId } from "../core/types.ts";

export const CLI_RULE = "Bash(mdticket:*)";
export const GIT_RULES = ["Bash(git add:*)", "Bash(git commit:*)"];
export const MCP_TOOLS = [
  "list_tickets",
  "get_ticket",
  "create_ticket",
  "update_section",
  "add_note",
  "flag",
  "start_round",
  "set_reviews",
  "review_result",
  "finish",
  "move_ticket",
].map((name) => `mcp__plugin_mdticket_mdticket__${name}`);
const NOTE_LIMIT = 200;

export interface StartPrompt {
  readonly command: string;
  readonly id: TicketId;
  readonly ticketFile: string;
  readonly context?: string;
}

export function startPrompt({ command, id, ticketFile, context }: StartPrompt): string {
  return `${command} ${id}

You are running headless for the MDTicket ticket ${id}. Read it at ${ticketFile}; do not edit that file directly.
You work in a git worktree on the ticket's own branch. Commit your changes there with git add and git commit before you finish with success. Do not push.
Prefer the mdticket MCP tools (get_ticket, update_section, add_note, flag, finish and the rest) when you have them.
Otherwise report progress with the mdticket CLI, which is on your PATH:
- mdticket note ${id} "what you did or found"
- mdticket flag ${id} "your question" when you need a human decision, then stop and end your turn
- mdticket event ${id} review_set '{"reviews":["security","api"]}' when reviews start
- mdticket event ${id} review_result '{"review":"api","status":"failed","note":"why"}' for each review result
- mdticket event ${id} round_started when you start a new round after failed reviews
- mdticket finish ${id} success when the work is done, or mdticket finish ${id} failed --note "why" when it cannot be done
${context === undefined ? "" : `\nContext for this column: ${context}\n`}`;
}

function isSegmentStart(event: JobEvent): boolean {
  return event.type === "run_started" || event.type === "run_resumed";
}

export function resumePrompt(id: TicketId, events: readonly JobEvent[]): string {
  const segment = events.findLastIndex(isSegmentStart);
  const flag = events.findLastIndex((event) => event.type === "flagged");
  if (flag < segment) return `The MDTicket runner restarted while you were working on ${id}. Continue where you left off.`;
  const notes = events.slice(flag + 1).flatMap((event) => (event.type === "note" ? [`- ${event.text}`] : []));
  if (notes.length === 0) return `A human unflagged ${id}; continue.`;
  return `A human unflagged ${id} and left these notes:\n${notes.join("\n")}\n\nContinue.`;
}

export interface Invocation {
  readonly prompt: string;
  readonly session: { readonly kind: "start" | "resume"; readonly id: string };
  readonly settings: RunSettings;
  readonly permissionMode: PermissionMode;
  readonly allowedTools: readonly string[];
}

export function claudeArgs({ prompt, session, settings, permissionMode, allowedTools }: Invocation): string[] {
  return [
    "-p",
    prompt,
    session.kind === "start" ? "--session-id" : "--resume",
    session.id,
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    permissionMode,
    ...(settings.model === undefined ? [] : ["--model", settings.model]),
    ...(settings.effort === undefined ? [] : ["--effort", settings.effort]),
    ...(settings.max_budget_usd === undefined ? [] : ["--max-budget-usd", String(settings.max_budget_usd)]),
    "--allowedTools",
    ...new Set([...allowedTools, CLI_RULE, ...GIT_RULES, ...MCP_TOOLS]),
  ];
}

export interface RunResult {
  readonly ok: boolean;
  readonly problem: string;
  readonly cost_usd: number;
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly duration_ms?: number;
  readonly models: Readonly<Record<string, number>>;
}

export interface StreamFacts {
  readonly model?: string;
  readonly result?: RunResult;
}

function oneLine(text: string): string {
  const line = text.split(/\r?\n/).find((l) => l.trim() !== "")?.trim() ?? "";
  return line.length > NOTE_LIMIT ? `${line.slice(0, NOTE_LIMIT - 1)}…` : line;
}

function sum(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  const values = keys.map((key) => record[key]).filter(isFiniteNumber);
  return values.length === 0 ? undefined : values.reduce((a, b) => a + b, 0);
}

function parseResult(message: Record<string, unknown>): RunResult {
  const subtype = isNonEmptyString(message["subtype"]) ? message["subtype"] : "unknown";
  const isError = message["is_error"] === true;
  const text = isString(message["result"]) ? oneLine(message["result"]) : "";
  const usage = isRecord(message["usage"]) ? message["usage"] : {};
  const input_tokens = sum(usage, ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]);
  const output_tokens = sum(usage, ["output_tokens"]);
  const duration_ms = message["duration_ms"];
  const modelUsage = isRecord(message["modelUsage"]) ? message["modelUsage"] : {};
  const models = Object.fromEntries(
    Object.entries(modelUsage).flatMap(([model, entry]) =>
      isRecord(entry) && isFiniteNumber(entry["costUSD"]) ? [[model, entry["costUSD"]]] : [],
    ),
  );
  return {
    ok: subtype === "success" && !isError,
    problem: isError && text !== "" ? text : subtype,
    cost_usd: isFiniteNumber(message["total_cost_usd"]) ? message["total_cost_usd"] : 0,
    models,
    ...(input_tokens === undefined ? {} : { input_tokens }),
    ...(output_tokens === undefined ? {} : { output_tokens }),
    ...(isFiniteNumber(duration_ms) ? { duration_ms } : {}),
  };
}

export function readStreamLine(facts: StreamFacts, line: string): StreamFacts {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return facts;
  }
  if (!isRecord(message)) return facts;
  if (message["type"] === "system" && message["subtype"] === "init" && isNonEmptyString(message["model"])) {
    return { ...facts, model: message["model"] };
  }
  if (message["type"] === "result") return { ...facts, result: parseResult(message) };
  return facts;
}

export interface Outcome {
  readonly facts: StreamFacts;
  readonly failure: string;
  readonly requestedModel?: string;
}

function topModel(models: Readonly<Record<string, number>>): string | undefined {
  return Object.entries(models).sort(([, a], [, b]) => b - a)[0]?.[0];
}

function usageEvent(result: RunResult, model: string | undefined): JobEventInput {
  const { cost_usd, input_tokens, output_tokens, duration_ms, models } = result;
  return {
    type: "usage",
    cost_usd,
    ...(model === undefined ? {} : { model }),
    ...(input_tokens === undefined ? {} : { input_tokens }),
    ...(output_tokens === undefined ? {} : { output_tokens }),
    ...(duration_ms === undefined ? {} : { duration_ms }),
    ...(Object.keys(models).length === 0 ? {} : { models }),
  };
}

export function settleEvents(events: readonly JobEvent[], { facts, failure, requestedModel }: Outcome): JobEventInput[] {
  const { result } = facts;
  const model = facts.model ?? (result === undefined ? undefined : topModel(result.models)) ?? requestedModel;
  const usage = result === undefined ? [] : [usageEvent(result, model)];
  const segment = events.slice(events.findLastIndex(isSegmentStart) + 1);
  if (segment.some((event) => event.type === "flagged" || event.type === "run_finished")) return usage;
  const finished: JobEventInput = result?.ok
    ? { type: "run_finished", status: "success" }
    : { type: "run_finished", status: "failed", note: oneLine(result?.problem ?? failure) || "claude exited" };
  return [...usage, finished];
}

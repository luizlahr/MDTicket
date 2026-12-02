import type { JobEventInput } from "../core/jobs.ts";
import { isFiniteNumber, isNonEmptyString, isRecord, isString } from "../core/parse.ts";
import type { JobEvent, PermissionMode, ReviewSpec, RunSettings, TicketId } from "../core/types.ts";

export const CLI_RULE = "Bash(mdticket:*)";
export const GIT_RULES = ["Bash(git add:*)", "Bash(git commit:*)"];
export const MCP_TOOLS = [
  "list_tickets",
  "get_ticket",
  "create_ticket",
  "update_section",
  "add_note",
  "rate",
  "flag",
  "start_round",
  "set_reviews",
  "review_result",
  "finish",
  "move_ticket",
].map((name) => `mcp__plugin_mdticket_mdticket__${name}`);
const NOTE_LIMIT = 200;

const RISK_RUBRIC = [
  "| Risk | Meaning |",
  "| --- | --- |",
  "| low | Contained change, easy to verify, nothing sensitive |",
  "| medium | Several files or behaviours, or shared code |",
  "| high | Data, money, auth, permissions, migrations, concurrency, CI/deploy config, new dependencies, on-disk formats, or anything hard to undo |",
  "| extreme | Production data or infrastructure, security boundaries, irreversible or bulk destructive changes |",
].join("\n");

export interface StartPrompt {
  readonly command: string;
  readonly id: TicketId;
  readonly ticketFile: string;
  /** The project's own checks script, as a path relative to the worktree root. */
  readonly checksScript: string;
  readonly context?: string;
  /** The first run of a ticket rates its risk before it changes anything. */
  readonly rate: boolean;
  readonly reviews: readonly ReviewSpec[];
  readonly maxRounds: number;
  /** True when a successful run of this column becomes a pull request instead of moving to the next column. */
  readonly delivers: boolean;
}

function rateStep(id: TicketId): string {
  return `Rate the ticket's risk before you change anything, with \`mdticket rate ${id} <low|medium|high|extreme> --note "why"\`.

${RISK_RUBRIC}

Rate honestly: low and medium merge on their own once the reviews pass, high and extreme stop for a human.`;
}

function reviewStep(id: TicketId, reviews: readonly ReviewSpec[], maxRounds: number): string {
  const rounds = maxRounds === 1 ? "1 round" : `${maxRounds} rounds`;
  return `Review the committed work. Run each of these as its own subagent with fresh context, in parallel:
${reviews.map(({ name, instructions }) => `   - ${name}${instructions === undefined ? "" : `: ${instructions}`}`).join("\n")}

   Record the round as it goes:
   - mdticket event ${id} review_set '{"reviews":[${reviews.map((review) => JSON.stringify(review.name)).join(",")}]}' when the reviews start
   - mdticket event ${id} review_result '{"review":${JSON.stringify(reviews[0]?.name ?? "code")},"status":"failed","note":"why"}' for each one, with status success or failed

   When any review fails: mdticket event ${id} round_started, fix what it found, commit again, and rerun every review. Stop after ${rounds} and finish failed.`;
}

export function startPrompt({ command, id, ticketFile, checksScript, context, rate, reviews, maxRounds, delivers }: StartPrompt): string {
  const steps = [
    ...(rate ? [rateStep(id)] : []),
    "Do the work the ticket asks for, then commit it in your worktree with git add and git commit.",
    ...(reviews.length === 0 ? [] : [reviewStep(id, reviews, maxRounds)]),
    `Run \`sh ${checksScript}\` from your worktree root, if that file exists, and fix and commit until it exits 0. The runner runs it again before it opens the pull request: a failure there comes back to you and spends a round.`,
    `Finish with \`mdticket finish ${id} success\`.${
      delivers
        ? " The runner then pushes your branch and opens the pull request; low and medium risk it also squash-merges."
        : " The ticket moves to the next column."
    }`,
  ];
  return `${command} ${id}

You are running headless for the MDTicket ticket ${id}. Read it at ${ticketFile}; do not edit that file directly.
You work in a git worktree on the ticket's own branch. Commit your changes there with git add and git commit. Never push and never open or merge a pull request: the runner does that.
Prefer the mdticket MCP tools (get_ticket, rate, update_section, add_note, flag, set_reviews, review_result, start_round, finish and the rest) when you have them. Otherwise use the mdticket CLI, which is on your PATH.

Work in this order.

${steps.map((step, i) => `${i + 1}. ${step}`).join("\n\n")}

At any point:
- mdticket note ${id} "what you did or found"
- mdticket flag ${id} "your question" when you need a human decision, then stop and end your turn
- mdticket finish ${id} failed --note "why" when the work cannot be done
${context === undefined ? "" : `\nContext for this column: ${context}\n`}`;
}

function isSegmentStart(event: JobEvent): boolean {
  return event.type === "run_started" || event.type === "run_resumed";
}

/** The checks log the runner hands back to the agent after a failed gate. */
export interface ChecksLog {
  readonly path: string;
  readonly tail: string;
}

function checksPrompt(id: TicketId, note: string | undefined, log: ChecksLog | undefined): string {
  return [
    `The checks gate failed for ${id}, so no pull request was opened and your work is not merged.`,
    `The runner merged the base branch into your worktree and ran the project's checks script there${note === undefined ? "" : `: ${note}`}`,
    ...(log === undefined || log.tail === "" ? [] : [`Last lines of ${log.path}:\n\n\`\`\`\n${log.tail}\n\`\`\``]),
    `Fix it in your worktree, commit, and run \`mdticket finish ${id} success\` again. Run the checks script yourself until it exits 0 before you finish; the runner runs it again as the gate.`,
  ].join("\n\n");
}

export function resumePrompt(id: TicketId, events: readonly JobEvent[], log?: ChecksLog): string {
  const segment = events.findLastIndex(isSegmentStart);
  const checks = events.findLastIndex((event) => event.type === "checks" && event.status === "failed");
  if (checks > segment) {
    const event = events[checks];
    return checksPrompt(id, event?.type === "checks" ? event.note : undefined, log);
  }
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

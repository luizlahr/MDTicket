import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface FakeStep {
  readonly note?: string;
  readonly rate?: "low" | "medium" | "high" | "extreme";
  readonly waitFor?: string;
  readonly flag?: string;
  readonly finish?: "success" | "failed";
  readonly result?: "success" | "error" | "none";
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly model?: string;
  readonly cost?: number;
}

export interface FakeCall {
  readonly id: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly pid: number;
  readonly root: string | undefined;
  readonly path: string;
}

const dir = process.env["FAKE_CLAUDE_DIR"] ?? "";
const args = process.argv.slice(2);
const after = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
};
const id = /\b[A-Z][A-Za-z0-9]*-\d+\b/.exec(after("-p") ?? "")?.[0];
if (id === undefined) {
  process.stderr.write("fake claude: the prompt names no ticket\n");
  process.exit(2);
}
const callsFile = join(dir, "calls.jsonl");
const earlier = existsSync(callsFile)
  ? readFileSync(callsFile, "utf8").split("\n").filter((line) => line !== "" && (JSON.parse(line) as FakeCall).id === id).length
  : 0;
const call: FakeCall = { id, args, cwd: process.cwd(), pid: process.pid, root: process.env["MDTICKET_ROOT"], path: process.env["PATH"] ?? "" };
appendFileSync(callsFile, `${JSON.stringify(call)}\n`);

const stepsFile = join(dir, `${id}.json`);
const steps: FakeStep[] = existsSync(stepsFile) ? JSON.parse(readFileSync(stepsFile, "utf8")) : [];
const step = steps[earlier] ?? steps.at(-1) ?? {};
const model = step.model ?? "claude-opus-5-5";
const cost = step.cost ?? 0.5;
const emit = (message: object): void => void process.stdout.write(`${JSON.stringify(message)}\n`);
const mdticket = (...rest: string[]): void => void execFileSync("mdticket", rest, { stdio: ["ignore", "ignore", "inherit"] });

emit({ type: "system", subtype: "init", session_id: after("--session-id") ?? after("--resume"), model });
if (step.rate !== undefined) mdticket("rate", id, step.rate, "--note", "the fake agent rated it");
if (step.note !== undefined) mdticket("note", id, step.note);
if (step.waitFor !== undefined) while (!existsSync(join(dir, step.waitFor))) await sleep(20);
if (step.flag !== undefined) mdticket("flag", id, step.flag);
if (step.finish !== undefined) mdticket("finish", id, step.finish);
if (step.stderr !== undefined) process.stderr.write(`${step.stderr}\n`);
if (step.result !== "none") {
  const failed = step.result === "error";
  emit({
    type: "result",
    subtype: "success",
    is_error: failed,
    result: failed ? "API Error: 529 overloaded" : "done",
    duration_ms: 1500,
    total_cost_usd: cost,
    usage: { input_tokens: 1000, cache_creation_input_tokens: 200, cache_read_input_tokens: 300, output_tokens: 400 },
    modelUsage: { [model]: { inputTokens: 1000, outputTokens: 400, costUSD: cost } },
  });
}
process.exitCode = step.exitCode ?? 0;

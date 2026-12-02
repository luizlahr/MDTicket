import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What the fake gh should refuse, by the first two words of the command, like "pr create". */
export interface FakeGh {
  readonly fail?: readonly string[];
  readonly reason?: string;
}

export interface FakeGhCall {
  readonly args: readonly string[];
  readonly cwd: string;
}

export interface FakeGhPr {
  readonly url: string;
  readonly number: number;
  readonly merged: boolean;
}

const REPO = "https://github.com/acme/app";
const dir = process.env["FAKE_GH_DIR"] ?? "";
const args = process.argv.slice(2);
const command = args.slice(0, 2).join(" ");
const after = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
};
const file = (name: string): string => join(dir, name);
const read = <T>(name: string, fallback: T): T => (existsSync(file(name)) ? (JSON.parse(readFileSync(file(name), "utf8")) as T) : fallback);

appendFileSync(file("gh-calls.jsonl"), `${JSON.stringify({ args, cwd: process.cwd() } satisfies FakeGhCall)}\n`);

const plan = read<FakeGh>("gh.json", {});
if (plan.fail?.includes(command) === true) {
  process.stderr.write(`${plan.reason ?? `fake gh refused ${command}`}\n`);
  process.exit(1);
}

const prs = read<Record<string, FakeGhPr>>("gh-prs.json", {});
const save = (): void => void writeFileSync(file("gh-prs.json"), JSON.stringify(prs));
const out = (text: string): void => void process.stdout.write(`${text}\n`);

if (command === "repo view") {
  out(JSON.stringify({ defaultBranchRef: { name: "main" } }));
} else if (command === "pr view") {
  const pr = prs[args[2] ?? ""];
  if (pr === undefined) {
    process.stderr.write("no pull requests found for branch\n");
    process.exit(1);
  }
  out(JSON.stringify({ url: pr.url }));
} else if (command === "pr create") {
  const branch = after("--head") ?? "";
  const number = Object.keys(prs).length + 7;
  prs[branch] ??= { url: `${REPO}/pull/${number}`, number, merged: false };
  save();
  out(prs[branch].url);
} else if (command === "pr merge") {
  const entry = Object.entries(prs).find(([, pr]) => String(pr.number) === args[2]);
  if (entry === undefined) {
    process.stderr.write(`no pull request numbered ${args[2]}\n`);
    process.exit(1);
  }
  prs[entry[0]] = { ...entry[1], merged: true };
  save();
  out(`Merged pull request #${entry[1].number} (squashed)`);
} else {
  process.stderr.write(`fake gh does not know "${command}"\n`);
  process.exit(2);
}

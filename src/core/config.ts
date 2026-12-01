import { readFile } from "node:fs/promises";
import { join } from "node:path";
import YAML from "yaml";
import {
  MdtError,
  fields,
  isErrnoCode,
  isNonEmptyString,
  isNonEmptyStringArray,
  isRecord,
  isString,
  oneOf,
  type Fields,
} from "./parse.ts";
import type { Column, Config, Effort, Flow, IssuesRoot, PermissionMode, PhaseName, ReviewSpec, RunSettings } from "./types.ts";

const PREFIX = /^[A-Za-z][A-Za-z0-9]*$/;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const satisfies readonly Effort[];
const PERMISSION_MODES = ["manual", "acceptEdits", "plan", "bypassPermissions", "dontAsk", "auto"] as const satisfies readonly PermissionMode[];
const DEFAULT_MAX_PARALLEL = 2;
const DEFAULT_MAX_ROUNDS = 3;
const DEFAULT_CHECKS_TIMEOUT_MINUTES = 15;
const DEFAULT_PERMISSION_MODE: PermissionMode = "acceptEdits";
const DEFAULT_REVIEWS: readonly ReviewSpec[] = [{ name: "code" }];

/** The two columns every board ends with. Users cannot remove or reorder them. */
export const NEED_HUMAN = "need-human" as PhaseName;
export const DONE = "done" as PhaseName;

const TAIL: readonly Column[] = [
  { name: NEED_HUMAN, description: "Waiting for a human decision; its pull request stays open" },
  { name: DONE, description: "Accepted" },
];

const isEffort = oneOf(EFFORTS);
const isPermissionMode = oneOf(PERMISSION_MODES);

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && isPositiveNumber(value);
}

function isPrefix(value: unknown): value is string {
  return typeof value === "string" && PREFIX.test(value);
}

export function isPhaseName(value: unknown): value is PhaseName {
  return isNonEmptyString(value) && value.trim() === value && !value.includes(",");
}

function parseRunSettings(f: Fields): RunSettings {
  const model = f.optional("model", isNonEmptyString, "a model name like opus or claude-opus-5-5");
  const effort = f.optional("effort", isEffort, EFFORTS.join(" | "));
  const max_budget_usd = f.optional("max_budget_usd", isPositiveNumber, "a dollar amount above 0");
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(max_budget_usd === undefined ? {} : { max_budget_usd }),
  };
}

export function runSettings(config: Config, phase: PhaseName): RunSettings {
  const column = config.columns.find((c) => c.name === phase);
  const model = column?.model ?? config.model;
  const effort = column?.effort ?? config.effort;
  const max_budget_usd = column?.max_budget_usd ?? config.max_budget_usd;
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(max_budget_usd === undefined ? {} : { max_budget_usd }),
  };
}

function parseColumns(input: unknown, problems: string[]): Column[] {
  if (!Array.isArray(input) || input.length === 0) {
    problems.push("columns must be a non-empty list");
    return [];
  }
  const columns: Column[] = [];
  input.forEach((raw, i) => {
    if (!isRecord(raw)) {
      problems.push(`columns[${i}] must be a mapping`);
      return;
    }
    const f = fields(raw, problems, `columns[${i}].`);
    const name = f.required("name", isPhaseName, "a name without commas or surrounding spaces");
    const description = f.required("description", isString, "a string");
    const skill = f.optional("skill", isNonEmptyString, "a non-empty string");
    const context = f.optional("context", isString, "a string");
    const settings = parseRunSettings(f);
    if (name === undefined || description === undefined) return;
    if (columns.some((c) => c.name === name)) problems.push(`column "${name}" is listed twice`);
    columns.push({
      name,
      description,
      ...(skill === undefined ? {} : { skill }),
      ...(context === undefined ? {} : { context }),
      ...settings,
    });
  });
  return columns;
}

/** Keeps the user's columns, then the fixed tail, taking each tail column's description from the list when it is there. */
function withTailColumns(columns: readonly Column[], problems: string[]): Column[] {
  const own = columns.filter((column, i) => {
    if (!TAIL.some((tail) => tail.name === column.name)) return true;
    if (i < columns.length - TAIL.length) {
      problems.push(`column "${column.name}" is fixed and belongs last; list it as one of the last two columns or leave it out`);
    }
    return false;
  });
  return [...own, ...TAIL.map((tail) => columns.find((column) => column.name === tail.name) ?? tail)];
}

function parseReviews(input: unknown, problems: string[]): readonly ReviewSpec[] | undefined {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input)) {
    problems.push("reviews must be a list of mappings with a name and optional instructions");
    return undefined;
  }
  const reviews: ReviewSpec[] = [];
  input.forEach((raw, i) => {
    if (!isRecord(raw)) {
      problems.push(`reviews[${i}] must be a mapping`);
      return;
    }
    const f = fields(raw, problems, `reviews[${i}].`);
    const name = f.required("name", isNonEmptyString, "a review name like code or security");
    const instructions = f.optional("instructions", isNonEmptyString, "a string");
    if (name === undefined) return;
    if (reviews.some((review) => review.name === name)) problems.push(`review "${name}" is listed twice`);
    reviews.push({ name, ...(instructions === undefined ? {} : { instructions }) });
  });
  return reviews;
}

/** The column whose successful run the runner delivers as a pull request. */
export function lastAgentColumn(config: Config): PhaseName | undefined {
  if (config.flow.mode === "single") return config.intake;
  return config.columns.findLast((column) => column.skill !== undefined)?.name;
}

function parseFlow(input: unknown, problems: string[]): Flow | undefined {
  if (!isRecord(input)) {
    problems.push("flow must be a mapping with mode single or per_phase");
    return undefined;
  }
  const f = fields(input, problems, "flow.");
  const mode = f.required("mode", oneOf(["single", "per_phase"]), "single or per_phase");
  if (mode === "single") {
    const command = f.required("command", isNonEmptyString, "the command that runs the flow, like /poteto-mode");
    return command === undefined ? undefined : { mode, command };
  }
  if (mode === "per_phase") {
    if (input["command"] !== undefined) problems.push("flow.command is only valid with mode single; per_phase uses each column's skill");
    return { mode };
  }
  return undefined;
}

export function parseConfig(input: unknown): Config {
  if (!isRecord(input)) throw new MdtError("invalid_config", "invalid config: expected a YAML mapping");
  const problems: string[] = [];
  const f = fields(input, problems);
  const prefix = f.required("prefix", isPrefix, "letters and digits starting with a letter, like MDT");
  const columns = withTailColumns(parseColumns(input["columns"], problems), problems);
  const intakeName = f.required("intake", isPhaseName, "a column name");
  const intake = columns.find((c) => c.name === intakeName)?.name;
  if (intakeName !== undefined && columns.length > 0 && intake === undefined) {
    problems.push(`intake "${intakeName}" is not one of the columns`);
  }
  if (intake !== undefined && TAIL.some((tail) => tail.name === intake)) {
    problems.push(`intake "${intake}" is a fixed column; agents start in one of your own columns`);
  }
  const flow = parseFlow(input["flow"], problems);
  const settings = parseRunSettings(f);
  const reviews = parseReviews(input["reviews"], problems) ?? DEFAULT_REVIEWS;
  const max_rounds = f.optional("max_rounds", isPositiveInteger, "a whole number above 0") ?? DEFAULT_MAX_ROUNDS;
  const checks_timeout_minutes =
    f.optional("checks_timeout_minutes", isPositiveNumber, "minutes above 0") ?? DEFAULT_CHECKS_TIMEOUT_MINUTES;
  const max_parallel = f.optional("max_parallel", isPositiveInteger, "a whole number above 0") ?? DEFAULT_MAX_PARALLEL;
  const permission_mode = f.optional("permission_mode", isPermissionMode, PERMISSION_MODES.join(" | ")) ?? DEFAULT_PERMISSION_MODE;
  const allowed_tools = f.optional("allowed_tools", isNonEmptyStringArray, "a list of tool rules like Bash(npm test:*)");
  const [first, ...rest] = columns;
  if (problems.length > 0 || prefix === undefined || intake === undefined || flow === undefined || first === undefined) {
    throw new MdtError("invalid_config", `invalid config: ${problems.join("; ")}`);
  }
  return {
    prefix,
    flow,
    intake,
    columns: [first, ...rest],
    reviews,
    max_rounds,
    checks_timeout_minutes,
    ...settings,
    max_parallel,
    permission_mode,
    ...(allowed_tools === undefined ? {} : { allowed_tools }),
  };
}

export function stringifyConfig(config: Config): string {
  return YAML.stringify(config, { lineWidth: 0 });
}

export async function loadConfig(root: IssuesRoot): Promise<Config> {
  const path = join(root, "config.yaml");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) throw new MdtError("root_not_found", `${path} does not exist; run mdticket init`);
    throw error;
  }
  const doc = YAML.parseDocument(text);
  if (doc.errors.length > 0) {
    throw new MdtError("invalid_config", `invalid config: ${doc.errors.map((e) => e.message.split("\n")[0]).join("; ")}`);
  }
  return parseConfig(doc.toJS());
}

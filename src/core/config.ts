import { readFile } from "node:fs/promises";
import { join } from "node:path";
import YAML from "yaml";
import { MdtError, fields, isErrnoCode, isNonEmptyString, isRecord, isString, oneOf } from "./parse.ts";
import type { Column, Config, Flow, IssuesRoot, PhaseName } from "./types.ts";

const PREFIX = /^[A-Za-z][A-Za-z0-9]*$/;

function isPrefix(value: unknown): value is string {
  return typeof value === "string" && PREFIX.test(value);
}

export function isPhaseName(value: unknown): value is PhaseName {
  return isNonEmptyString(value) && value.trim() === value && !value.includes(",");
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
    if (name === undefined || description === undefined) return;
    if (columns.some((c) => c.name === name)) problems.push(`column "${name}" is listed twice`);
    columns.push({
      name,
      description,
      ...(skill === undefined ? {} : { skill }),
      ...(context === undefined ? {} : { context }),
    });
  });
  return columns;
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
  const columns = parseColumns(input["columns"], problems);
  const intakeName = f.required("intake", isPhaseName, "a column name");
  const intake = columns.find((c) => c.name === intakeName)?.name;
  if (intakeName !== undefined && columns.length > 0 && intake === undefined) {
    problems.push(`intake "${intakeName}" is not one of the columns`);
  }
  const flow = parseFlow(input["flow"], problems);
  const [first, ...rest] = columns;
  if (problems.length > 0 || prefix === undefined || intake === undefined || flow === undefined || first === undefined) {
    throw new MdtError("invalid_config", `invalid config: ${problems.join("; ")}`);
  }
  return { prefix, flow, intake, columns: [first, ...rest] };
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

import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { lastAgentColumn, loadConfig, parseConfig, runSettings, stringifyConfig } from "./config.ts";
import type { IssuesRoot, PhaseName } from "./types.ts";

const valid = {
  prefix: "MDT",
  intake: "todo",
  flow: { mode: "single", command: "/poteto-mode" },
  columns: [
    { name: "backlog", description: "Not ready" },
    { name: "todo", description: "Ready for an agent", skill: "/plan", context: "Plan first" },
    { name: "done", description: "Shipped" },
  ],
};

const NEED_HUMAN_COLUMN = { name: "need-human", description: "Waiting for a human decision; its pull request stays open" };
const defaults = {
  reviews: [{ name: "code" }],
  max_rounds: 3,
  checks_timeout_minutes: 15,
  max_parallel: 2,
  permission_mode: "acceptEdits",
};
const parsed = {
  ...valid,
  columns: [valid.columns[0], valid.columns[1], NEED_HUMAN_COLUMN, valid.columns[2]],
  ...defaults,
};

test("parses a single-flow config and fills the runner defaults", () => {
  assert.deepEqual(parseConfig(valid), parsed);
});

test("every board ends with need-human then done, whether or not the config lists them", () => {
  const names = (columns: unknown[]) => parseConfig({ ...valid, columns }).columns.map((column) => column.name);

  assert.deepEqual(names([{ name: "todo", description: "" }]), ["todo", "need-human", "done"]);
  assert.deepEqual(names([{ name: "todo", description: "" }, { name: "done", description: "Shipped" }]), [
    "todo",
    "need-human",
    "done",
  ]);
  assert.deepEqual(
    names([
      { name: "todo", description: "" },
      { name: "need-human", description: "Mine" },
      { name: "done", description: "" },
    ]),
    ["todo", "need-human", "done"],
  );
});

test("a listed tail column keeps its own description and nothing else moves", () => {
  const config = parseConfig({
    ...valid,
    columns: [
      { name: "todo", description: "Ready" },
      { name: "need-human", description: "Needs me" },
      { name: "done", description: "Merged" },
    ],
  });

  assert.deepEqual(config.columns.map((column) => column.description), ["Ready", "Needs me", "Merged"]);
});

test("a fixed column listed anywhere but last is an error", () => {
  for (const columns of [
    [{ name: "done", description: "" }, { name: "todo", description: "" }, { name: "review", description: "" }],
    [{ name: "need-human", description: "" }, { name: "todo", description: "" }, { name: "done", description: "" }],
  ]) {
    assert.throws(() => parseConfig({ ...valid, intake: "todo", columns }), (error: unknown) => {
      assert.ok(error instanceof Error && "code" in error && error.code === "invalid_config");
      assert.match(error.message, /is fixed and belongs last/);
      return true;
    });
  }
});

test("the intake cannot be one of the fixed columns", () => {
  for (const intake of ["need-human", "done"]) {
    assert.throws(() => parseConfig({ ...valid, intake }), (error: unknown) => {
      assert.match(String(error), /is a fixed column/);
      return true;
    });
  }
});

test("reviews and max_rounds default to one code review over three rounds", () => {
  const config = parseConfig({
    ...valid,
    reviews: [{ name: "security", instructions: "Look for auth holes" }, { name: "api" }],
    max_rounds: 2,
  });

  assert.deepEqual(config.reviews, [{ name: "security", instructions: "Look for auth holes" }, { name: "api" }]);
  assert.equal(config.max_rounds, 2);
  assert.deepEqual(parseConfig(valid).reviews, [{ name: "code" }]);
  assert.equal(parseConfig(valid).max_rounds, 3);
  assert.equal(parseConfig(valid).checks_timeout_minutes, 15);
  assert.equal(parseConfig({ ...valid, checks_timeout_minutes: 0.5 }).checks_timeout_minutes, 0.5);
  assert.deepEqual(parseConfig({ ...valid, reviews: [] }).reviews, []);
});

test("rejects reviews and rounds the runner could not use", () => {
  for (const input of [
    { reviews: "code" },
    { reviews: [{ instructions: "no name" }] },
    { reviews: [{ name: "code" }, { name: "code" }] },
    { max_rounds: 0 },
    { max_rounds: 2.5 },
    { checks_timeout_minutes: 0 },
    { checks_timeout_minutes: "15" },
  ]) {
    assert.throws(() => parseConfig({ ...valid, ...input }), { code: "invalid_config" }, JSON.stringify(input));
  }
});

test("run settings come from the column, then the top level", () => {
  const config = parseConfig({
    ...valid,
    model: "opus",
    effort: "high",
    max_budget_usd: 5,
    max_parallel: 3,
    permission_mode: "bypassPermissions",
    allowed_tools: ["Bash(npm test:*)"],
    columns: [
      { name: "backlog", description: "Not ready" },
      { name: "todo", description: "Ready", model: "sonnet", max_budget_usd: 1.5 },
      { name: "done", description: "Shipped" },
    ],
  });

  assert.equal(config.max_parallel, 3);
  assert.equal(config.permission_mode, "bypassPermissions");
  assert.deepEqual(config.allowed_tools, ["Bash(npm test:*)"]);
  assert.deepEqual(runSettings(config, "todo" as PhaseName), { model: "sonnet", effort: "high", max_budget_usd: 1.5 });
  assert.deepEqual(runSettings(config, "backlog" as PhaseName), { model: "opus", effort: "high", max_budget_usd: 5 });
  assert.deepEqual(runSettings(parseConfig(valid), "todo" as PhaseName), {});
});

test("rejects run settings claude would not accept", () => {
  const bad = [
    { effort: "extreme" },
    { max_budget_usd: 0 },
    { max_parallel: 1.5 },
    { max_parallel: 0 },
    { permission_mode: "yolo" },
    { allowed_tools: "Bash" },
    { columns: [{ name: "todo", description: "", model: "" }] },
  ];
  for (const input of bad) {
    assert.throws(() => parseConfig({ ...valid, ...input }), { code: "invalid_config" }, JSON.stringify(input));
  }
});

test("the last agent column is the intake in single flow and the last column with a skill per phase", () => {
  assert.equal(lastAgentColumn(parseConfig(valid)), "todo");
  const perPhase = parseConfig({
    ...valid,
    flow: { mode: "per_phase" },
    columns: [
      { name: "backlog", description: "" },
      { name: "todo", description: "", skill: "/plan" },
      { name: "build", description: "", skill: "/build" },
      { name: "review", description: "" },
    ],
  });
  assert.equal(lastAgentColumn(perPhase), "build");
  assert.equal(lastAgentColumn(parseConfig({ ...valid, flow: { mode: "per_phase" }, columns: [{ name: "todo", description: "" }] })), undefined);
});

test("per_phase flow needs no command", () => {
  const config = parseConfig({ ...valid, flow: { mode: "per_phase" } });
  assert.deepEqual(config.flow, { mode: "per_phase" });
});

test("per_phase flow rejects a command it would never run", () => {
  assert.throws(() => parseConfig({ ...valid, flow: { mode: "per_phase", command: "/x" } }), {
    name: "MdtError",
    code: "invalid_config",
  });
});

test("lists every problem in one error", () => {
  const input = {
    prefix: "1-bad",
    intake: "doing",
    flow: { mode: "single" },
    columns: [
      { name: "todo", description: "a" },
      { name: "todo", description: "b" },
      { name: "a,b" },
    ],
  };
  assert.throws(() => parseConfig(input), (error: unknown) => {
    assert.ok(error instanceof Error && "code" in error && error.code === "invalid_config");
    for (const fragment of ["prefix", "intake", "flow.command", "listed twice", "columns[2].name", "columns[2].description"]) {
      assert.ok(error.message.includes(fragment), `missing "${fragment}" in: ${error.message}`);
    }
    return true;
  });
});

test("rejects non-mapping input and empty columns", () => {
  assert.throws(() => parseConfig("prefix: MDT"), { code: "invalid_config" });
  assert.throws(() => parseConfig({ ...valid, columns: [] }), { code: "invalid_config" });
});

test("stringified config loads back unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "mdt-config-"));
  const config = parseConfig(valid);
  await writeFile(join(root, "config.yaml"), stringifyConfig(config));
  assert.deepEqual(await loadConfig(root as IssuesRoot), config);
  assert.deepEqual(YAML.parse(stringifyConfig(config)), parsed);
});

test("a YAML syntax error is an invalid_config error", async () => {
  const root = await mkdtemp(join(tmpdir(), "mdt-config-"));
  await writeFile(join(root, "config.yaml"), "prefix: [MDT\n");
  await assert.rejects(loadConfig(root as IssuesRoot), { code: "invalid_config" });
});

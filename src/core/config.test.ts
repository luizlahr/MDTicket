import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { loadConfig, parseConfig, stringifyConfig } from "./config.ts";
import type { IssuesRoot } from "./types.ts";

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

test("parses a single-flow config", () => {
  assert.deepEqual(parseConfig(valid), valid);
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
  assert.deepEqual(YAML.parse(stringifyConfig(config)), valid);
});

test("a YAML syntax error is an invalid_config error", async () => {
  const root = await mkdtemp(join(tmpdir(), "mdt-config-"));
  await writeFile(join(root, "config.yaml"), "prefix: [MDT\n");
  await assert.rejects(loadConfig(root as IssuesRoot), { code: "invalid_config" });
});

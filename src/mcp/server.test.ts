import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MCP_TOOLS } from "../runner/claude.ts";
import { CONFIG, TEMPLATE } from "../test/project.ts";

const MAIN = fileURLToPath(new URL("../cli/main.ts", import.meta.url));
const env = Object.fromEntries(
  Object.entries(process.env).flatMap(([key, value]) =>
    key === "MDTICKET_ROOT" || key === "NODE_TEST_CONTEXT" || value === undefined ? [] : [[key, value]],
  ),
);

interface Reply {
  readonly text: string;
  readonly isError: boolean;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Reply> {
  const result = await client.callTool({ name, arguments: args });
  const [first] = Array.isArray(result["content"]) ? result["content"] : [];
  assert.equal(first?.type, "text", `${name} should reply with text`);
  return { text: first.text, isError: result["isError"] === true };
}

async function ok(client: Client, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const reply = await call(client, name, args);
  assert.equal(reply.isError, false, `${name} failed: ${reply.text}`);
  return JSON.parse(reply.text);
}

interface TicketView {
  readonly meta: { readonly phase: string; readonly kind: string };
  readonly job: { readonly statusNote?: string; readonly reviews?: unknown; readonly risk?: unknown };
  readonly sections: unknown;
}

async function getTicket(client: Client, id: string): Promise<TicketView> {
  const reply = await call(client, "get_ticket", { id });
  assert.equal(reply.isError, false, `get_ticket failed: ${reply.text}`);
  return JSON.parse(reply.text);
}

async function fails(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const reply = await call(client, name, args);
  assert.equal(reply.isError, true, `${name} should fail`);
  assert.doesNotMatch(reply.text, /\n\s+at /, "an error reply carries no stack");
  return reply.text;
}

function body(file: string): string {
  return file.slice(file.indexOf("\n---\n") + "\n---\n".length);
}

test("an agent drives a ticket through the MCP server over stdio", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "mdt-mcp-")));
  const transport = new StdioClientTransport({ command: process.execPath, args: [MAIN, "mcp"], cwd: dir, env, stderr: "pipe" });
  const client = new Client({ name: "mdticket-test", version: "0" });
  await client.connect(transport);
  t.after(() => client.close());

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "add_note",
    "create_ticket",
    "finish",
    "flag",
    "get_ticket",
    "list_tickets",
    "move_ticket",
    "rate",
    "review_result",
    "set_reviews",
    "start_round",
    "update_section",
  ]);
  assert.deepEqual(MCP_TOOLS.map((rule) => rule.replace("mcp__plugin_mdticket_mdticket__", "")).sort(), names);
  assert.match(tools.find((tool) => tool.name === "flag")?.description ?? "", /stop and end your turn/);

  assert.match(await fails(client, "list_tickets", {}), /mdticket init/);
  const issues = join(dir, ".issues");
  await mkdir(join(issues, "tickets"), { recursive: true });
  await writeFile(join(issues, "config.yaml"), CONFIG);
  await writeFile(join(issues, "TEMPLATE.md"), TEMPLATE);

  assert.deepEqual(
    await ok(client, "create_ticket", { title: "Fix login", kind: "bug", sections: { Description: "Users get logged out." } }),
    { id: "MDT-1" },
  );
  const created = await getTicket(client, "MDT-1");
  assert.equal(created.meta.phase, "backlog");
  assert.equal(created.meta.kind, "bug");
  assert.deepEqual(created.job, { status: "idle", round: 0, cost_usd: 0 });
  assert.deepEqual(created.sections, [
    { title: "Description", text: "Users get logged out." },
    { title: "Notes", text: "" },
  ]);

  const path = join(issues, "tickets", "MDT-1.md");
  const before = await readFile(path, "utf8");
  await ok(client, "update_section", { id: "MDT-1", section: "notes", text: "- the cookie expires early\n" });
  const after = await readFile(path, "utf8");
  assert.equal(body(after), body(before).replace(/## Notes\n$/, "## Notes\n\n- the cookie expires early"));
  const withoutUpdated = (file: string) => file.replace(/^updated: .*$/m, "");
  assert.equal(withoutUpdated(after.slice(0, -body(after).length)), withoutUpdated(before.slice(0, -body(before).length)));

  assert.deepEqual(await ok(client, "add_note", { id: "MDT-1", text: "found the cause" }), { id: "MDT-1", status: "idle", round: 0 });
  await ok(client, "rate", { id: "MDT-1", level: "medium", note: "touches the session store" });
  assert.deepEqual((await getTicket(client, "MDT-1")).job.risk, { level: "medium", note: "touches the session store" });
  assert.match(await fails(client, "rate", { id: "MDT-1", level: "spicy" }), /level/);
  assert.deepEqual(await ok(client, "start_round", { id: "MDT-1" }), { id: "MDT-1", status: "working", round: 1 });
  await ok(client, "set_reviews", { id: "MDT-1", reviews: ["api"] });
  await ok(client, "review_result", { id: "MDT-1", review: "api", status: "success" });
  assert.deepEqual(await ok(client, "flag", { id: "MDT-1", question: "Extend the cookie or refresh it?" }), {
    id: "MDT-1",
    status: "waiting",
    round: 1,
  });
  const flagged = await getTicket(client, "MDT-1");
  assert.equal(flagged.job.statusNote, "Extend the cookie or refresh it?");
  assert.deepEqual(flagged.job.reviews, [{ name: "api", status: "success" }]);

  assert.deepEqual(await ok(client, "finish", { id: "MDT-1", status: "success" }), {
    id: "MDT-1",
    status: "success",
    round: 1,
    phase: "todo",
  });
  assert.deepEqual(await ok(client, "list_tickets", { phase: "todo" }), [
    { id: "MDT-1", title: "Fix login", phase: "todo", status: "success", round: 1, blockedBy: [] },
  ]);
  assert.deepEqual(await ok(client, "move_ticket", { id: "MDT-1", phase: "review" }), { id: "MDT-1", phase: "review" });

  assert.match(await fails(client, "get_ticket", { id: "MDT-99" }), /^ticket MDT-99 does not exist$/);
  assert.match(
    await fails(client, "update_section", { id: "MDT-1", section: "Tests", text: "x" }),
    /^no section "Tests" \(sections: Description, Notes\)$/,
  );
  assert.match(await fails(client, "list_tickets", { phase: "nowhere" }), /not a column/);
  assert.match(await fails(client, "finish", { id: "MDT-1", status: "maybe" }), /status/);
  assert.deepEqual(await ok(client, "list_tickets", { status: "success" }), [
    { id: "MDT-1", title: "Fix login", phase: "review", status: "success", round: 1, blockedBy: [] },
  ]);
});

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, cp, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import pkg from "../package.json" with { type: "json" };
import type { BoardDto } from "./server/dto.ts";
import type { FakeStep } from "./test/fake-claude.ts";

const PLUGIN = fileURLToPath(new URL("../plugin/", import.meta.url));
const FAKE = fileURLToPath(new URL("./test/fake-claude.ts", import.meta.url));
const run = promisify(execFile);

async function temp(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

test("a copy of the plugin outside the repo installs, serves the board, runs agents and answers MCP", async (t) => {
  const plugin = join(await temp("mdt-plugin-"), "mdticket");
  await cp(PLUGIN, plugin, { recursive: true });
  const bin = join(plugin, "bin", "mdticket");
  const fake = await temp("mdt-fake-");
  const project = await temp("mdt-project-");
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "MDTICKET_ROOT" && key !== "NODE_TEST_CONTEXT")),
    MDTICKET_CLAUDE_BIN: join(fake, "claude"),
    FAKE_CLAUDE_DIR: fake,
  };
  const mdticket = async (...args: string[]): Promise<string> => (await run(bin, args, { cwd: project, env })).stdout.trim();

  await writeFile(join(fake, "claude"), `#!/bin/sh\nexec '${process.execPath}' '${FAKE}' "$@"\n`, { mode: 0o755 });
  await writeFile(join(fake, "MDT-1.json"), JSON.stringify([{ note: "ran through the bundle", rate: "low", finish: "success" }] satisfies FakeStep[]));
  await writeFile(join(project, "README.md"), "# project\n");
  await run("git", ["init", "-q", "-b", "main"], { cwd: project });
  await run("git", ["add", "README.md"], { cwd: project });
  await run("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "init"], { cwd: project });

  assert.match(await mdticket("init", "--prefix", "MDT", "--columns", "backlog,todo,review,done", "--intake", "todo", "--flow", "/poteto-mode"), /^initialized /);
  assert.equal(await mdticket("new", "Ship the plugin"), "MDT-1");
  assert.match(await mdticket("validate"), /is valid$/);

  const server = spawn(bin, ["serve", "--port", "0"], { cwd: project, env });
  t.after(() => server.kill());
  const url = String((await once(server.stdout, "data"))[0]).trim();
  const html = await (await fetch(url)).text();
  const script = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
  assert.ok(script, "the board HTML links its script");
  assert.equal((await fetch(`${url}${script}`)).status, 200);

  await mdticket("move", "MDT-1", "todo");
  let board: BoardDto | undefined;
  for (let i = 0; i < 100 && board?.tickets[0]?.meta.phase !== "need-human"; i += 1) {
    await sleep(100);
    board = (await (await fetch(`${url}/api/board`)).json()) as BoardDto;
  }
  const delivered = board?.tickets[0];
  assert.equal(delivered?.job.status, "success");
  assert.equal(delivered?.meta.phase, "need-human", "a project with no GitHub remote cannot deliver");
  assert.deepEqual(delivered?.job.risk, { level: "low", note: "the fake agent rated it" });
  assert.deepEqual(board?.queue, []);
  assert.ok(delivered?.job.activity.some((event) => event.type === "note" && event.text === "ran through the bundle"));
  assert.ok(
    delivered?.job.activity.some((event) => event.type === "note" && event.text.startsWith("delivery: git fetch failed")),
    "the board says why the delivery stopped",
  );
  assert.match(await readFile(join(project, ".issues", ".jobs", "bin", "mdticket"), "utf8"), new RegExp(`'${join(plugin, "dist", "mdticket.js")}'`));

  const client = new Client({ name: "plugin-test", version: "0" });
  const { command, args } = JSON.parse(await readFile(join(plugin, ".mcp.json"), "utf8")).mcpServers.mdticket;
  const pluginArgs = (args as string[]).map((arg) => arg.replace("${CLAUDE_PLUGIN_ROOT}", plugin));
  await client.connect(new StdioClientTransport({ command, args: pluginArgs, cwd: project, env: env as Record<string, string> }));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === "get_ticket"));
  assert.ok(tools.some((tool) => tool.name === "rate"));
  const listed = await client.callTool({ name: "list_tickets", arguments: {} });
  assert.match(JSON.stringify(listed.content), /MDT-1/);
});

const SYSTEM_NODES = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

async function shim(home: string, path: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = { HOME: home, PATH: path };
  return run("/bin/sh", [join(PLUGIN, "bin", "mdticket"), "--help"], { env }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error: { code: number; stdout: string; stderr: string }) => error,
  );
}

test("the shim requires the Node.js version package.json declares", async () => {
  const min = /^min=(\d+)$/m.exec(await readFile(join(PLUGIN, "bin", "mdticket"), "utf8"))?.[1];
  assert.equal(`>=${min}`, pkg.engines.node);
});

test("the shim finds nvm's node when PATH has none", async () => {
  const home = await temp("mdt-home-");
  const bin = join(home, ".nvm", "versions", "node", `v${process.versions.node}`, "bin");
  await mkdir(bin, { recursive: true });
  await symlink(process.execPath, join(bin, "node"));
  const { code, stdout } = await shim(home, "/usr/bin:/bin");
  assert.equal(code, 0);
  assert.match(stdout, /^usage:/);
});

test("the shim explains a missing or old node instead of failing obscurely", async (t) => {
  if ((await Promise.all(SYSTEM_NODES.map(exists))).some(Boolean)) return t.skip("a system node is installed");
  const old = await temp("mdt-oldnode-");
  await writeFile(join(old, "node"), "#!/bin/sh\necho v20.11.0\n", { mode: 0o755 });
  const home = await temp("mdt-home-");
  const missing = await shim(home, "/usr/bin:/bin");
  assert.equal(missing.code, 127);
  assert.match(missing.stderr, /needs Node\.js 24 or newer\. No node found/);
  const outdated = await shim(home, `${old}:/usr/bin:/bin`);
  assert.equal(outdated.code, 127);
  assert.match(outdated.stderr, /Found: .*\(v20\.11\.0\)\./);
});

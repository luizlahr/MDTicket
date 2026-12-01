import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendEvent } from "../core/jobs.ts";
import { createTicket, parseTicketId, readTicket } from "../core/ticket.ts";
import type { IssuesRoot } from "../core/types.ts";
import { tempProject } from "../test/project.ts";
import type { BoardDto, TicketDto } from "./dto.ts";
import { startServer } from "./server.ts";

const MDT1 = parseTicketId("MDT-1");
const MDT2 = parseTicketId("MDT-2");

interface Reply {
  readonly status: number;
  readonly body: unknown;
}

async function boot(t: TestContext, staticDir?: string): Promise<{ root: IssuesRoot; call: typeof call; board: () => Promise<BoardDto> }> {
  const { root } = await tempProject();
  const server = await startServer({ root, port: 0, ...(staticDir === undefined ? {} : { staticDir }) });
  t.after(() => server.close());
  const call = async (method: string, path: string, json?: unknown): Promise<Reply> => {
    const response = await fetch(`${server.url}${path}`, {
      method,
      ...(json === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(json) }),
    });
    const text = await response.text();
    return { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
  };
  const board = async () => (await call("GET", "/api/board")).body as BoardDto;
  return { root, call, board };
}

function ticket(board: BoardDto, id: string): TicketDto {
  const found = board.tickets.find((t) => t.meta.id === id);
  assert.ok(found, `${id} is on the board`);
  return found;
}

test("POST /api/tickets creates a ticket in the first column", async (t) => {
  const { call, board } = await boot(t);

  const created = await call("POST", "/api/tickets", { title: "Fix login", kind: "bug", labels: ["auth"] });

  assert.deepEqual(created, { status: 201, body: { id: "MDT-1" } });
  const { meta } = ticket(await board(), "MDT-1");
  assert.equal(meta.title, "Fix login");
  assert.equal(meta.kind, "bug");
  assert.equal(meta.phase, "backlog");
  assert.deepEqual(meta.labels, ["auth"]);
  const untitled = await call("POST", "/api/tickets", { title: "" });
  assert.equal(untitled.status, 400);
  assert.equal((untitled.body as { code: string }).code, "invalid_argument");
});

test("PATCH saves meta and body against the loaded mtime and refuses a stale one with 409", async (t) => {
  const { root, call, board } = await boot(t);
  await createTicket(root, { title: "Original" });
  const loaded = ticket(await board(), "MDT-1");

  const saved = await call("PATCH", "/api/tickets/MDT-1", {
    meta: { title: "Edited", priority: "high", labels: ["ui"] },
    body: "\n## Description\n\nNew body\n",
    expectedMtimeMs: loaded.mtimeMs,
  });

  assert.equal(saved.status, 200);
  const onDisk = await readTicket(root, MDT1);
  assert.deepEqual(saved.body, { meta: onDisk.meta, body: "\n## Description\n\nNew body\n", mtimeMs: onDisk.mtimeMs });
  assert.equal(onDisk.meta.title, "Edited");
  assert.equal(onDisk.meta.priority, "high");

  const stale = await call("PATCH", "/api/tickets/MDT-1", { meta: { title: "Clobber" }, expectedMtimeMs: loaded.mtimeMs });
  assert.equal(stale.status, 409);
  assert.equal((stale.body as { code: string }).code, "stale_write");
  assert.equal((await readTicket(root, MDT1)).meta.title, "Edited");
});

test("PATCH refuses fields the board does not own and edits that would break the ticket", async (t) => {
  const { root, call } = await boot(t);
  const { mtimeMs } = await createTicket(root, { title: "x" });

  for (const meta of [{ phase: "done" }, { id: "MDT-9" }, { estimate: 3 }]) {
    const reply = await call("PATCH", "/api/tickets/MDT-1", { meta, expectedMtimeMs: mtimeMs });
    assert.equal(reply.status, 400, JSON.stringify(meta));
  }
  assert.equal((await call("PATCH", "/api/tickets/MDT-1", { meta: { title: "" }, expectedMtimeMs: mtimeMs })).status, 400);
  assert.equal((await call("PATCH", "/api/tickets/MDT-1", { meta: { title: "y" } })).status, 400);
  assert.equal((await call("PATCH", "/api/tickets/MDT-7", { meta: { title: "y" }, expectedMtimeMs: mtimeMs })).status, 404);
  assert.equal((await readTicket(root, MDT1)).mtimeMs, mtimeMs);
});

test("moving a working ticket is refused with 409; an idle one moves", async (t) => {
  const { root, call, board } = await boot(t);
  await createTicket(root, { title: "Busy" });
  await createTicket(root, { title: "Free" });
  await appendEvent(root, MDT1, { type: "run_started", flow: "/poteto-mode" });

  const refused = await call("POST", "/api/tickets/MDT-1/move", { phase: "review" });
  const moved = await call("POST", "/api/tickets/MDT-2/move", { phase: "review" });

  assert.equal(refused.status, 409);
  assert.equal((refused.body as { code: string }).code, "ticket_working");
  assert.equal(moved.status, 204);
  const after = await board();
  assert.equal(ticket(after, "MDT-1").meta.phase, "backlog");
  assert.equal(ticket(after, "MDT-2").meta.phase, "review");
  assert.equal((await call("POST", "/api/tickets/MDT-2/move", { phase: "doing" })).status, 400);
  assert.equal((await call("POST", "/api/tickets/MDT-9/move", { phase: "done" })).status, 404);
});

test("unflag returns a flagged run to work", async (t) => {
  const { root, call, board } = await boot(t);
  await createTicket(root, { title: "Question" });
  await appendEvent(root, MDT1, { type: "run_started", flow: "/poteto-mode" });
  await appendEvent(root, MDT1, { type: "flagged", note: "Which queue library?" });
  assert.equal(ticket(await board(), "MDT-1").job.status, "waiting");

  assert.equal((await call("POST", "/api/tickets/MDT-1/unflag", {})).status, 204);

  const { job } = ticket(await board(), "MDT-1");
  assert.equal(job.status, "working");
  assert.equal(job.activity[0]?.type, "unflagged");
  assert.equal((await call("POST", "/api/tickets/MDT-9/unflag", {})).status, 404);
});

async function* sseFrames(response: Response): AsyncGenerator<{ event: string; data: string }> {
  assert.ok(response.body);
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
      const lines = buffer.slice(0, end).split("\n");
      buffer = buffer.slice(end + 2);
      const event = lines.find((l) => l.startsWith("event: "))?.slice(7) ?? "message";
      const data = lines.filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
      yield { event, data };
    }
  }
}

test("the stream sends a snapshot on connect and a fresh one after an outside write", async (t) => {
  const { root } = await tempProject();
  await createTicket(root, { title: "Watched" });
  const server = await startServer({ root, port: 0 });
  const abort = new AbortController();
  t.after(async () => {
    abort.abort();
    await server.close();
  });

  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5_000)]);
  const response = await fetch(`${server.url}/api/stream`, { signal });
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const frames = sseFrames(response);
  const first = await frames.next();
  assert.equal(first.done, false);
  assert.equal(ticket(JSON.parse(first.value.data), "MDT-1").job.status, "idle");

  await appendEvent(root, MDT1, { type: "run_started", flow: "/poteto-mode" });
  await createTicket(root, { title: "Arrived" });

  for await (const frame of frames) {
    assert.equal(frame.event, "message");
    const board: BoardDto = JSON.parse(frame.data);
    if (board.tickets.some((x) => x.meta.id === MDT2) && ticket(board, "MDT-1").job.status === "working") return;
  }
  assert.fail("the stream ended before showing the outside writes");
});

interface RawRequest {
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

function rawRequest(url: string, options: RawRequest): Promise<{ status: number; body: string }> {
  const { host, port } = new URL(url);
  const headers = { host, ...options.headers };
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: options.method, path: options.path, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end(options.body);
  });
}

test("requests from other sites are refused: writes need JSON and every request needs the board's own host", async (t) => {
  const { root } = await tempProject();
  const server = await startServer({ root, port: 0 });
  t.after(() => server.close());
  const body = JSON.stringify({ title: "Planted" });

  const formPost = await rawRequest(server.url, { method: "POST", path: "/api/tickets", headers: { "content-type": "text/plain" }, body });
  const rebound = await rawRequest(server.url, { method: "GET", path: "/api/board", headers: { host: "attacker.example:4317" } });

  assert.equal(formPost.status, 415);
  assert.equal(rebound.status, 403);
  assert.equal((await fetch(`${server.url}/api/board`).then((r) => r.json())).tickets.length, 0);
});

test("static files are served from the UI build with an index.html fallback for app routes", async (t) => {
  const dist = await mkdtemp(join(tmpdir(), "mdt-dist-"));
  await mkdir(join(dist, "assets"));
  await writeFile(join(dist, "index.html"), "<!doctype html><title>board</title>");
  await writeFile(join(dist, "assets", "app.js"), "console.log(1)");
  const { root } = await tempProject();
  const server = await startServer({ root, port: 0, staticDir: dist });
  t.after(() => server.close());
  const get = (path: string) => fetch(`${server.url}${path}`);

  const index = await get("/");
  const deepLink = await get("/tickets/MDT-1");
  const script = await get("/assets/app.js");

  assert.equal(await index.text(), "<!doctype html><title>board</title>");
  assert.equal(await deepLink.text(), "<!doctype html><title>board</title>");
  assert.match(script.headers.get("content-type") ?? "", /^text\/javascript/);
  assert.equal(await script.text(), "console.log(1)");
  assert.equal((await get("/assets/missing.js")).status, 404);
  assert.equal((await get("/api/nowhere")).status, 404);
  for (const path of ["/../../../../etc/passwd", "/%2e%2e/%2e%2e/%2e%2e/%2e%2e/etc/passwd"]) {
    assert.deepEqual(await rawRequest(server.url, { method: "GET", path }), { status: 200, body: "<!doctype html><title>board</title>" });
  }
});

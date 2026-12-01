import { watch } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { loadBoard, moveTicket, recordEvent, stopRun } from "../core/board.ts";
import { MdtError, fields, isErrnoCode, isFiniteNumber, isNonEmptyString, isNonEmptyStringArray, isRecord, isString } from "../core/parse.ts";
import { createTicket, isTicketKind, parseTicketId, TICKET_KINDS, updateTicket, type NewTicket, type TicketUpdate } from "../core/ticket.ts";
import type { Board, IssuesRoot, TicketId } from "../core/types.ts";
import { WEB_DIR } from "../location.ts";
import { startRunner, type Runner } from "../runner/runner.ts";
import {
  toDto,
  type ApiErrorBody,
  type ApiErrorCode,
  type CreatedTicketDto,
  type TicketContentDto,
  type TicketPatch,
} from "./dto.ts";

export interface ServerOptions {
  readonly root: IssuesRoot;
  readonly port: number;
  readonly staticDir?: string;
  readonly runner?: boolean;
  /** Where the snapshot's queue comes from when no runner owns one, as the demo board does. */
  readonly queue?: () => readonly TicketId[];
}

export interface RunningServer {
  readonly url: string;
  close(): Promise<void>;
}

const HOST = "127.0.0.1";
const CHANGE_DELAY_MS = 100;
const BODY_LIMIT = 1_000_000;
const NOT_BOARD_STATE = /^(?:\.worktrees(?:\/|$)|\.jobs\/(?:bin(?:\/|$)|board\.json$|[^/]+\.log$))/;

const HTTP_STATUS: Record<ApiErrorCode, number> = {
  invalid_argument: 400,
  invalid_event: 400,
  invalid_ticket: 400,
  unknown_phase: 400,
  forbidden: 403,
  not_found: 404,
  ticket_not_found: 404,
  stale_write: 409,
  ticket_working: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  root_not_found: 500,
  invalid_config: 500,
  template_missing: 500,
  internal: 500,
};

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".map": "application/json",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const PATCHABLE: Record<keyof TicketPatch, true> = {
  title: true,
  kind: true,
  mode: true,
  priority: true,
  assignee: true,
  reporter: true,
  labels: true,
  parent: true,
  depends_on: true,
  rank: true,
  closed: true,
};

class HttpError extends Error {
  readonly code: ApiErrorCode;

  constructor(code: ApiErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

function errorBody(error: unknown): ApiErrorBody {
  if (error instanceof MdtError || error instanceof HttpError) return { code: error.code, message: error.message };
  process.stderr.write(`mdticket serve: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  return { code: "internal", message: "the server hit an unexpected error; see its log" };
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

function sendEmpty(res: ServerResponse): void {
  res.writeHead(204).end();
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > BODY_LIMIT) throw new HttpError("payload_too_large", `request bodies are limited to ${BODY_LIMIT} bytes`);
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new MdtError("invalid_argument", "the request body is not valid JSON");
  }
}

function invalid(problems: readonly string[]): MdtError {
  return new MdtError("invalid_argument", problems.join("; "));
}

function requireRecord(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) throw invalid(["the request body must be a JSON object"]);
  return input;
}

function parseCreate(input: unknown): NewTicket {
  const problems: string[] = [];
  const f = fields(requireRecord(input), problems);
  const title = f.required("title", isNonEmptyString, "a non-empty string");
  const kind = f.optional("kind", isTicketKind, TICKET_KINDS.join(" | "));
  const labels = f.optional("labels", isNonEmptyStringArray, "a list of non-empty strings");
  if (problems.length > 0 || title === undefined) throw invalid(problems);
  return { title, ...(kind === undefined ? {} : { kind }), ...(labels === undefined ? {} : { labels }) };
}

function parseUpdate(input: unknown): { readonly update: TicketUpdate; readonly expectedMtimeMs: number } {
  const problems: string[] = [];
  const f = fields(requireRecord(input), problems);
  const expectedMtimeMs = f.required("expectedMtimeMs", isFiniteNumber, "the mtimeMs the edit started from");
  const body = f.optional("body", isString, "a string");
  const meta = f.optional("meta", isRecord, "an object of ticket fields");
  const refused = Object.keys(meta ?? {}).filter((key) => !Object.hasOwn(PATCHABLE, key));
  if (refused.length > 0) problems.push(`meta cannot set ${refused.join(", ")}; move a ticket with POST /api/tickets/:id/move`);
  if (problems.length > 0 || expectedMtimeMs === undefined) throw invalid(problems);
  const update: TicketUpdate = {
    ...(meta === undefined ? {} : { meta: meta as TicketPatch }),
    ...(body === undefined ? {} : { body }),
  };
  return { update, expectedMtimeMs };
}

function parseMove(input: unknown): string {
  const problems: string[] = [];
  const phase = fields(requireRecord(input), problems).required("phase", isNonEmptyString, "a column name");
  if (phase === undefined) throw invalid(problems);
  return phase;
}

interface Hub {
  subscribe(res: ServerResponse): void;
  /** Sends a fresh snapshot soon, for a change no file write shows, like the run queue moving. */
  poke(): void;
  close(): void;
}

interface HubSources {
  readonly onBoard?: (board: Board) => void;
  readonly queue?: () => readonly TicketId[];
}

function createHub(root: IssuesRoot, { onBoard, queue }: HubSources = {}): Hub {
  const clients = new Set<ServerResponse>();
  let work = Promise.resolve();
  let lastBroadcast = "";
  let timer: NodeJS.Timeout | undefined;

  const frame = async (): Promise<string> => {
    try {
      const board = await loadBoard(root);
      onBoard?.(board);
      return `data: ${JSON.stringify(toDto(board, queue?.() ?? []))}\n\n`;
    } catch (error) {
      return `event: failure\ndata: ${JSON.stringify(errorBody(error))}\n\n`;
    }
  };
  const enqueue = (task: () => Promise<void>): void => {
    work = work.then(task).catch((error: unknown) => void errorBody(error));
  };
  const broadcast = (): void => {
    timer = undefined;
    enqueue(async () => {
      if (clients.size === 0 && onBoard === undefined) return;
      const next = await frame();
      if (clients.size === 0 || next === lastBroadcast) return;
      lastBroadcast = next;
      for (const client of clients) client.write(next);
    });
  };

  const watcher = watch(root, { recursive: true }, (_event, filename) => {
    if (filename !== null && NOT_BOARD_STATE.test(filename)) return;
    timer ??= setTimeout(broadcast, CHANGE_DELAY_MS);
  });
  watcher.on("error", (error) => process.stderr.write(`mdticket serve: watching ${root} failed: ${error.message}\n`));

  return {
    subscribe(res) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.flushHeaders();
      clients.add(res);
      res.on("close", () => clients.delete(res));
      enqueue(async () => {
        const first = await frame();
        if (clients.has(res)) res.write(first);
      });
    },
    poke() {
      timer ??= setTimeout(broadcast, CHANGE_DELAY_MS);
    },
    close() {
      watcher.close();
      clearTimeout(timer);
      for (const client of clients) client.end();
      clients.clear();
    },
  };
}

type Params = Readonly<Record<string, string | undefined>>;

interface Exchange {
  readonly root: IssuesRoot;
  readonly hub: Hub;
  readonly runner: Runner | undefined;
  readonly queue: () => readonly TicketId[];
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly params: Params;
}

interface Route {
  readonly method: "GET" | "POST" | "PATCH";
  readonly pattern: URLPattern;
  readonly handle: (exchange: Exchange) => Promise<void> | void;
}

function route(method: Route["method"], pathname: string, handle: Route["handle"]): Route {
  return { method, pattern: new URLPattern({ pathname }), handle };
}

function idParam(params: Params): TicketId {
  return parseTicketId(params["id"] ?? "");
}

const ROUTES: readonly Route[] = [
  route("GET", "/api/board", async ({ root, queue, res }) => sendJson(res, 200, toDto(await loadBoard(root), queue()))),
  route("GET", "/api/stream", ({ hub, res }) => hub.subscribe(res)),
  route("POST", "/api/tickets", async ({ root, req, res }) => {
    const ticket = await createTicket(root, parseCreate(await readJson(req)));
    sendJson(res, 201, { id: ticket.meta.id } satisfies CreatedTicketDto);
  }),
  route("PATCH", "/api/tickets/:id", async ({ root, req, res, params }) => {
    const { update, expectedMtimeMs } = parseUpdate(await readJson(req));
    const { meta, body, mtimeMs } = await updateTicket(root, idParam(params), update, { expectedMtimeMs });
    sendJson(res, 200, { meta, body, mtimeMs } satisfies TicketContentDto);
  }),
  route("POST", "/api/tickets/:id/move", async ({ root, req, res, params }) => {
    await moveTicket(root, idParam(params), parseMove(await readJson(req)), "human");
    sendEmpty(res);
  }),
  route("POST", "/api/tickets/:id/unflag", async ({ root, res, params }) => {
    await recordEvent(root, idParam(params), { type: "unflagged", by: "human" });
    sendEmpty(res);
  }),
  route("POST", "/api/tickets/:id/stop", async ({ root, runner, res, params }) => {
    const id = idParam(params);
    await (runner === undefined ? stopRun(root, id) : runner.stop(id));
    sendEmpty(res);
  }),
];

function findRoute(method: string, pathname: string): { route: Route; params: Params } | undefined {
  for (const candidate of ROUTES) {
    if (candidate.method !== method) continue;
    const match = candidate.pattern.exec({ pathname });
    if (match !== null) return { route: candidate, params: match.pathname.groups };
  }
  return undefined;
}

function isJsonRequest(req: IncomingMessage): boolean {
  return (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() === "application/json";
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (isErrnoCode(error, "ENOENT") || isErrnoCode(error, "ENOTDIR")) return false;
    throw error;
  }
}

async function serveStatic(res: ServerResponse, dir: string, pathname: string): Promise<void> {
  const requested = resolve(dir, `.${pathname}`);
  const inside = requested.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);
  const file =
    inside && (await isFile(requested)) ? requested : extname(pathname) === "" ? join(dir, "index.html") : undefined;
  if (file === undefined) throw new HttpError("not_found", `${pathname} does not exist`);
  let body: Buffer;
  try {
    body = await readFile(file);
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("The board UI is not built. Run npm run build, then reload.\n");
    return;
  }
  const immutable = pathname.startsWith("/assets/");
  res.writeHead(200, {
    "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
  });
  res.end(body);
}

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const { root } = options;
  const staticDir = resolve(options.staticDir ?? WEB_DIR);
  let runner: Runner | undefined;
  const queue = options.runner === true ? () => runner?.queue() ?? [] : (options.queue ?? (() => []));
  const hub = createHub(root, {
    queue,
    ...(options.runner === true ? { onBoard: (board: Board) => runner?.reconcile(board) } : {}),
  });
  const allowedHosts = new Set<string>();

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      if (!allowedHosts.has(req.headers.host ?? "")) {
        throw new HttpError("forbidden", "the board only answers requests addressed to its own host and port");
      }
      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      const method = req.method ?? "GET";
      if (!pathname.startsWith("/api/")) {
        if (method !== "GET") throw new HttpError("not_found", `no route for ${method} ${pathname}`);
        return await serveStatic(res, staticDir, pathname);
      }
      const found = findRoute(method, pathname);
      if (found === undefined) throw new HttpError("not_found", `no route for ${method} ${pathname}`);
      if (method !== "GET" && !isJsonRequest(req)) {
        throw new HttpError("unsupported_media_type", "send the request with Content-Type: application/json");
      }
      await found.route.handle({ root, hub, runner, queue, req, res, params: found.params });
      if (method !== "GET") runner?.refresh();
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const body = errorBody(error);
      sendJson(res, HTTP_STATUS[body.code], body);
    }
  };

  const server = createServer((req, res) => void handle(req, res));
  try {
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(options.port, HOST, () => {
        server.off("error", fail);
        done();
      });
    });
  } catch (error) {
    hub.close();
    throw error;
  }

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : options.port;
  allowedHosts.add(`${HOST}:${port}`).add(`localhost:${port}`);
  if (options.runner === true) runner = startRunner({ root, onQueue: () => hub.poke() });

  return {
    url: `http://${HOST}:${port}`,
    close: async () => {
      hub.close();
      server.closeAllConnections();
      await Promise.all([runner?.close(), new Promise<void>((done) => server.close(() => done()))]);
    },
  };
}

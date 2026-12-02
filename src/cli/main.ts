#!/usr/bin/env node
import { join, relative } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { findTicket, loadBoard, moveTicket, recordEvent } from "../core/board.ts";
import { parseConfig } from "../core/config.ts";
import { initProject } from "../core/init.ts";
import { EVENT_TYPES, isRiskLevel, parseEvent, RISK_LEVELS, type JobEventInput } from "../core/jobs.ts";
import { MdtError, isRecord } from "../core/parse.ts";
import { resolveRoot } from "../core/root.ts";
import { createTicket, isTicketKind, parseTicketId, TICKET_KINDS } from "../core/ticket.ts";
import type { BoardTicket, IssuesRoot } from "../core/types.ts";
import { validateProject } from "../core/validate.ts";
import { claimBoard, liveBoardUrl, releaseBoard } from "../server/lock.ts";
import { startServer } from "../server/server.ts";

interface Command {
  readonly usage: string;
  readonly run: (args: string[]) => Promise<void>;
}

const DEFAULT_COLUMNS = [
  { name: "backlog", description: "Captured, not ready to work on" },
  { name: "todo", description: "Ready to be worked" },
  { name: "review", description: "Work finished, waiting for a human review" },
  { name: "done", description: "Accepted" },
];

function out(text: string): void {
  process.stdout.write(`${text}\n`);
}

function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (v instanceof Map ? Object.fromEntries(v) : v), 2);
}

function parse<const O extends ParseArgsOptionsConfig>(args: string[], options: O) {
  return parseArgs({ args, options, allowPositionals: true, strict: true });
}

function usageError(usage: string): MdtError {
  return new MdtError("invalid_argument", `usage: mdticket ${usage}`);
}

function root(): Promise<IssuesRoot> {
  return resolveRoot(process.cwd());
}

async function record(id: string, input: JobEventInput): Promise<void> {
  const ticketId = parseTicketId(id);
  const { job, moved } = await recordEvent(await root(), ticketId, input);
  out(`${ticketId} ${job.status} (round ${job.round})${moved === undefined ? "" : `, in ${moved.meta.phase}`}`);
}

function describe(ticket: BoardTicket): string {
  const { meta, job } = ticket;
  const flag = job.status === "waiting" ? job.events.findLast((e) => e.type === "flagged") : undefined;
  const lines = [
    `${meta.id}  ${meta.title}`,
    `phase    ${meta.phase}`,
    `status   ${job.status} (round ${job.round})`,
    `kind     ${meta.kind}, mode ${meta.mode}`,
    ...(meta.labels.length > 0 ? [`labels   ${meta.labels.join(", ")}`] : []),
    ...(ticket.blockedBy.length > 0 ? [`blocked  by ${ticket.blockedBy.join(", ")}`] : []),
    ...(flag?.type === "flagged" ? [`flagged  ${flag.note}`] : []),
    ...(job.risk === undefined ? [] : [`risk     ${job.risk.level}${job.risk.note === undefined ? "" : ` (${job.risk.note})`}`]),
    ...(job.pr === undefined ? [] : [`pr       ${job.pr.url}${job.pr.merged ? " (merged)" : ""}`]),
    ...(job.cost.total > 0 ? [`cost     $${job.cost.total.toFixed(2)}${job.model === undefined ? "" : ` (${job.model})`}`] : []),
    `file     ${ticket.path}`,
  ];
  return `${lines.join("\n")}\n${ticket.body.trimEnd()}`;
}

const commands: Record<string, Command> = {
  init: {
    usage: 'init [--prefix P [--columns a,b,c] [--intake b] [--flow "/poteto-mode" | --per-phase]]',
    async run(args) {
      const { values } = parse(args, {
        prefix: { type: "string" },
        columns: { type: "string" },
        intake: { type: "string" },
        flow: { type: "string" },
        "per-phase": { type: "boolean" },
      });
      if (values.flow !== undefined && values["per-phase"] === true) {
        throw new MdtError("invalid_argument", "pass either --flow or --per-phase, not both");
      }
      const columns =
        values.columns === undefined
          ? DEFAULT_COLUMNS
          : values.columns.split(",").map((name) => ({ name: name.trim(), description: "" }));
      const config =
        values.prefix === undefined
          ? undefined
          : parseConfig({
              prefix: values.prefix,
              columns,
              intake: values.intake ?? (columns[1] ?? columns[0])?.name,
              flow: values.flow === undefined ? { mode: "per_phase" } : { mode: "single", command: values.flow },
            });
      const { root: issues, created } = await initProject(process.cwd(), config);
      const configFile = join(issues, "config.yaml");
      if (created.includes(configFile)) return out(`initialized ${issues}`);
      if (Object.keys(values).length > 0) {
        process.stderr.write(`mdticket: kept the existing ${configFile}; init flags only apply when creating it\n`);
      }
      const names = created.map((path) => relative(issues, path)).join(", ");
      out(`${configFile} is valid; ${names === "" ? "every other file is in place" : `created ${names}`}`);
    },
  },

  validate: {
    usage: "validate",
    async run(args) {
      if (parse(args, {}).positionals.length > 0) throw usageError(this.usage);
      const issues = await root();
      const { problems, notes } = await validateProject(issues);
      for (const note of notes) out(`note: ${note}`);
      if (problems.length === 0) return out(`${issues} is valid`);
      for (const problem of problems) out(problem);
      throw new MdtError("invalid_config", `${issues} has ${problems.length === 1 ? "1 problem" : `${problems.length} problems`}`);
    },
  },

  new: {
    usage: `new <title> [--kind ${TICKET_KINDS.join("|")}] [--label x]...`,
    async run(args) {
      const { values, positionals } = parse(args, {
        kind: { type: "string" },
        label: { type: "string", multiple: true },
      });
      const title = positionals.join(" ").trim();
      if (title === "") throw usageError(this.usage);
      const { kind, label } = values;
      if (kind !== undefined && !isTicketKind(kind)) {
        throw new MdtError("invalid_argument", `--kind must be one of ${TICKET_KINDS.join(", ")}`);
      }
      const ticket = await createTicket(await root(), {
        title,
        ...(kind === undefined ? {} : { kind }),
        ...(label === undefined ? {} : { labels: label }),
      });
      out(ticket.meta.id);
    },
  },

  list: {
    usage: "list [--json]",
    async run(args) {
      const { values } = parse(args, { json: { type: "boolean" } });
      const board = await loadBoard(await root());
      if (values.json === true) return out(toJson(board));
      for (const { id, error } of board.invalid) process.stderr.write(`mdticket: skipped ${id}: ${error}\n`);
      const idWidth = Math.max(0, ...board.tickets.map((t) => t.meta.id.length));
      const phaseWidth = Math.max(0, ...board.tickets.map((t) => t.meta.phase.length));
      for (const { meta, job, blockedBy } of board.tickets) {
        const blocked = blockedBy.length > 0 ? `  (blocked by ${blockedBy.join(", ")})` : "";
        out(`${meta.id.padEnd(idWidth)}  ${meta.phase.padEnd(phaseWidth)}  ${job.status.padEnd(7)}  r${job.round}  ${meta.title}${blocked}`);
      }
    },
  },

  show: {
    usage: "show <id> [--json]",
    async run(args) {
      const { values, positionals } = parse(args, { json: { type: "boolean" } });
      const [id] = positionals;
      if (id === undefined || positionals.length > 1) throw usageError(this.usage);
      const ticket = findTicket(await loadBoard(await root()), parseTicketId(id));
      out(values.json === true ? toJson(ticket) : describe(ticket));
    },
  },

  move: {
    usage: "move <id> <phase>",
    async run(args) {
      const { positionals } = parse(args, {});
      const [id, phase] = positionals;
      if (id === undefined || phase === undefined || positionals.length > 2) throw usageError(this.usage);
      const ticket = await moveTicket(await root(), parseTicketId(id), phase);
      out(`${ticket.meta.id} in ${ticket.meta.phase}`);
    },
  },

  event: {
    usage: `event <id> <${EVENT_TYPES.join("|")}> ['{"json":"fields"}']`,
    async run(args) {
      const { positionals } = parse(args, {});
      const [id, type, json] = positionals;
      if (id === undefined || type === undefined || positionals.length > 3) throw usageError(this.usage);
      let fieldsInput: unknown = {};
      if (json !== undefined) {
        try {
          fieldsInput = JSON.parse(json);
        } catch {
          throw new MdtError("invalid_event", "fields must be a JSON object");
        }
      }
      if (!isRecord(fieldsInput)) throw new MdtError("invalid_event", "fields must be a JSON object");
      await record(id, parseEvent({ ...fieldsInput, type }, new Date().toISOString()));
    },
  },

  flag: {
    usage: "flag <id> <note>",
    async run(args) {
      const { positionals } = parse(args, {});
      const [id, ...note] = positionals;
      if (id === undefined || note.length === 0) throw usageError(this.usage);
      await record(id, { type: "flagged", note: note.join(" ") });
    },
  },

  unflag: {
    usage: "unflag <id> [--by name]",
    async run(args) {
      const { values, positionals } = parse(args, { by: { type: "string", default: "human" } });
      const [id] = positionals;
      if (id === undefined || positionals.length > 1) throw usageError(this.usage);
      await record(id, { type: "unflagged", by: values.by });
    },
  },

  note: {
    usage: "note <id> <text>",
    async run(args) {
      const { positionals } = parse(args, {});
      const [id, ...text] = positionals;
      if (id === undefined || text.length === 0) throw usageError(this.usage);
      await record(id, { type: "note", text: text.join(" ") });
    },
  },

  rate: {
    usage: `rate <id> ${RISK_LEVELS.join("|")} [--note why]`,
    async run(args) {
      const { values, positionals } = parse(args, { note: { type: "string" } });
      const [id, level] = positionals;
      if (id === undefined || !isRiskLevel(level) || positionals.length > 2) throw usageError(this.usage);
      await record(id, { type: "rated", risk: level, ...(values.note === undefined ? {} : { note: values.note }) });
    },
  },

  finish: {
    usage: "finish <id> success|failed [--note text]",
    async run(args) {
      const { values, positionals } = parse(args, { note: { type: "string" } });
      const [id, status] = positionals;
      if (id === undefined || (status !== "success" && status !== "failed") || positionals.length > 2) {
        throw usageError(this.usage);
      }
      await record(id, { type: "run_finished", status, ...(values.note === undefined ? {} : { note: values.note }) });
    },
  },

  mcp: {
    usage: "mcp",
    async run(args) {
      if (parse(args, {}).positionals.length > 0) throw usageError(this.usage);
      const [{ createMcpServer }, { StdioServerTransport }] = await Promise.all([
        import("../mcp/server.ts"),
        import("@modelcontextprotocol/sdk/server/stdio.js"),
      ]);
      await createMcpServer(root).connect(new StdioServerTransport());
    },
  },

  serve: {
    usage: "serve [--port 4317]",
    async run(args) {
      const { values, positionals } = parse(args, { port: { type: "string", default: "4317" } });
      if (positionals.length > 0) throw usageError(this.usage);
      const port = Number(values.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new MdtError("invalid_argument", "--port must be a whole number from 0 to 65535");
      }
      const issues = await root();
      const running = await liveBoardUrl(issues);
      if (running !== undefined) return out(running);
      const server = await startServer({ root: issues, port, runner: true });
      await claimBoard(issues, server.url);
      out(server.url);
      process.once("exit", () => releaseBoard(issues));
      const shutdown = (): void => void server.close().finally(() => process.exit(0));
      process.once("SIGINT", shutdown).once("SIGTERM", shutdown);
    },
  },
};

function usage(): string {
  return ["usage:", ...Object.values(commands).map((c) => `  mdticket ${c.usage}`)].join("\n");
}

async function main(argv: string[]): Promise<number> {
  const [name, ...args] = argv;
  if (name === undefined || name === "help" || name === "--help" || name === "-h") {
    out(usage());
    return 0;
  }
  const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (command === undefined) {
    process.stderr.write(`mdticket: unknown command "${name}"; run mdticket help\n`);
    return 1;
  }
  try {
    await command.run(args);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`mdticket: ${message.replace(/\s*\n\s*/g, " ")}\n`);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));

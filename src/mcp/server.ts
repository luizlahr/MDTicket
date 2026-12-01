import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import pkg from "../../package.json" with { type: "json" };
import { findTicket, loadBoard, moveTicket, recordEvent, unknownPhase } from "../core/board.ts";
import { parseEvent, RISK_LEVELS } from "../core/jobs.ts";
import { MdtError } from "../core/parse.ts";
import { splitSections } from "../core/sections.ts";
import { createTicket, parseTicketId, TICKET_KINDS, updateSections } from "../core/ticket.ts";
import type { IssuesRoot, ReviewStatus, RunStatus } from "../core/types.ts";
import { statusNote } from "../server/dto.ts";

const RUN_STATUSES = ["idle", "working", "waiting", "failed", "success"] as const satisfies readonly RunStatus[];
const REVIEW_STATUSES = ["pending", "running", "failed", "success"] as const satisfies readonly ReviewStatus[];

interface Tool {
  readonly description: string;
  readonly input: z.ZodRawShape;
  readonly run: (root: IssuesRoot, args: unknown) => Promise<unknown>;
}

function tool<S extends z.ZodRawShape>(
  description: string,
  input: S,
  run: (root: IssuesRoot, args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
): Tool {
  const schema = z.object(input);
  return { description, input, run: (root, args) => run(root, schema.parse(args)) };
}

async function record(root: IssuesRoot, id: string, fields: Record<string, unknown>): Promise<unknown> {
  const ticketId = parseTicketId(id);
  const { job, moved } = await recordEvent(root, ticketId, parseEvent(fields, new Date().toISOString()));
  return { id: ticketId, status: job.status, round: job.round, ...(moved === undefined ? {} : { phase: moved.meta.phase }) };
}

const id = z.string().describe("Ticket id, like MDT-12");

const TOOLS = {
  list_tickets: tool(
    "List tickets on the board as compact rows. Call it to find a ticket id or see what is in a column or state.",
    {
      phase: z.string().optional().describe("Only tickets in this column"),
      status: z.enum(RUN_STATUSES).optional().describe("Only tickets whose run is in this state"),
    },
    async (root, { phase, status }) => {
      const board = await loadBoard(root);
      if (phase !== undefined && !board.config.columns.some((c) => c.name === phase)) throw unknownPhase(board.config, phase);
      return board.tickets
        .filter((t) => (phase === undefined || t.meta.phase === phase) && (status === undefined || t.job.status === status))
        .map(({ meta, job, blockedBy }) => ({
          id: meta.id,
          title: meta.title,
          phase: meta.phase,
          status: job.status,
          round: job.round,
          blockedBy,
        }));
    },
  ),

  get_ticket: tool(
    "Read one ticket: its fields, run state and body split into ## sections. Call it before working a ticket and whenever you need its current text.",
    { id },
    async (root, args) => {
      const { meta, body, job, blockedBy } = findTicket(await loadBoard(root), parseTicketId(args.id));
      const { preamble, sections } = splitSections(body);
      const note = statusNote(job);
      const reviews = job.reviewsByRound.get(job.round) ?? [];
      return {
        meta,
        blockedBy,
        job: {
          status: job.status,
          round: job.round,
          ...(job.model === undefined ? {} : { model: job.model }),
          ...(job.risk === undefined ? {} : { risk: job.risk }),
          ...(job.pr === undefined ? {} : { pr: job.pr }),
          cost_usd: job.cost.total,
          ...(note === undefined ? {} : { statusNote: note }),
          ...(reviews.length === 0 ? {} : { reviews }),
        },
        ...(preamble.text === "" ? {} : { preamble: preamble.text }),
        sections: sections.map(({ title, text }) => ({ title, text })),
      };
    },
  ),

  create_ticket: tool(
    "Create a ticket in the first column and return its id. Call it to split off follow-up work; sections fill the template's ## headings by title.",
    {
      title: z.string(),
      kind: z.enum(TICKET_KINDS).optional(),
      labels: z.array(z.string()).optional(),
      depends_on: z.array(z.string()).optional().describe("Ids of tickets that must reach the last column first"),
      sections: z.record(z.string(), z.string()).optional().describe("Section title to Markdown text, e.g. {\"Description\": \"...\"}"),
    },
    async (root, { title, kind, labels, depends_on, sections }) => {
      const ticket = await createTicket(
        root,
        {
          title,
          ...(kind === undefined ? {} : { kind }),
          ...(labels === undefined ? {} : { labels }),
          ...(depends_on === undefined ? {} : { depends_on: depends_on.map(parseTicketId) }),
        },
        sections,
      );
      return { id: ticket.meta.id };
    },
  ),

  update_section: tool(
    "Replace the text under one ## heading of a ticket, leaving every other section as it is. Call it to tick acceptance criteria or write findings into a section like Notes.",
    {
      id,
      section: z.string().describe("The ## heading title, as get_ticket lists it"),
      text: z.string().describe("The full new Markdown for that section, without the heading"),
    },
    async (root, args) => {
      const ticket = await updateSections(root, parseTicketId(args.id), { [args.section]: args.text });
      return { id: ticket.meta.id, section: args.section };
    },
  ),

  add_note: tool(
    "Log a short progress note on the ticket's activity feed. Call it when you finish a step or find something the human should know.",
    { id, text: z.string() },
    (root, args) => record(root, args.id, { type: "note", text: args.text }),
  ),

  rate: tool(
    "Rate how risky this ticket's change is, before you change anything. low: contained change, easy to verify, nothing sensitive. medium: several files or behaviours, or shared code. high: data, money, auth, permissions, migrations, concurrency, CI or deploy config, new dependencies, on-disk formats, or anything hard to undo. extreme: production data or infrastructure, security boundaries, irreversible or bulk destructive changes. low and medium are squash-merged for you once the reviews pass; high and extreme leave the pull request open for a human.",
    { id, level: z.enum(RISK_LEVELS), note: z.string().optional().describe("Why it is rated that way") },
    (root, args) =>
      record(root, args.id, { type: "rated", risk: args.level, ...(args.note === undefined ? {} : { note: args.note }) }),
  ),

  flag: tool(
    "Ask a human to decide something you cannot settle yourself; the ticket shows as waiting. After flagging, stop and end your turn: the human answers with notes and resumes you.",
    { id, question: z.string().describe("What the human needs to decide, with the options you see") },
    (root, args) => record(root, args.id, { type: "flagged", note: args.question }),
  ),

  start_round: tool(
    "Start a new round of work on the ticket. Call it when you go back to fix things after failed reviews.",
    { id },
    (root, args) => record(root, args.id, { type: "round_started" }),
  ),

  set_reviews: tool(
    "Declare the reviews this round will run, each starting as pending. Call it when reviews start.",
    { id, reviews: z.array(z.string()).describe("Review names, e.g. [\"security\", \"api\"]") },
    (root, args) => record(root, args.id, { type: "review_set", reviews: args.reviews }),
  ),

  review_result: tool(
    "Record the state of one review in the current round. Call it as each review starts running and when it passes or fails.",
    { id, review: z.string(), status: z.enum(REVIEW_STATUSES), note: z.string().optional().describe("Why it failed, or what it found") },
    (root, args) =>
      record(root, args.id, {
        type: "review_result",
        review: args.review,
        status: args.status,
        ...(args.note === undefined ? {} : { note: args.note }),
      }),
  ),

  finish: tool(
    "End the run. Call it with success when the work is done (the ticket moves to the next column) or failed with a note when it cannot be done.",
    { id, status: z.enum(["success", "failed"]), note: z.string().optional() },
    (root, args) =>
      record(root, args.id, { type: "run_finished", status: args.status, ...(args.note === undefined ? {} : { note: args.note }) }),
  ),

  move_ticket: tool(
    "Move a ticket to another column. Call it only when your flow tells you to; finish success already advances the ticket.",
    { id, phase: z.string().describe("Column name") },
    async (root, args) => {
      const ticket = await moveTicket(root, parseTicketId(args.id), args.phase);
      return { id: ticket.meta.id, phase: ticket.meta.phase };
    },
  ),
} satisfies Record<string, Tool>;

function text(value: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError } : {}) };
}

export function createMcpServer(root: () => Promise<IssuesRoot>): McpServer {
  const server = new McpServer({ name: "mdticket", version: pkg.version });
  for (const [name, { description, input, run }] of Object.entries(TOOLS)) {
    server.registerTool(name, { description, inputSchema: input }, async (args) => {
      try {
        return text(JSON.stringify(await run(await root(), args), null, 2));
      } catch (error) {
        if (error instanceof MdtError) return text(error.message.replace(/\s*\n\s*/g, " "), true);
        throw error;
      }
    });
  }
  return server;
}

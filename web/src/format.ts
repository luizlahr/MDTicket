import type { JobDto, JobEvent, PullRequest, ReviewStatus, TicketDto } from "./model.ts";
import { REVIEW_STATUS, type CardStatus, type Tone } from "./status.ts";

export function ago(iso: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

function withNote(text: string, note: string | undefined): string {
  return note === undefined ? text : `${text}: ${note}`;
}

/** The tooltip a review or checks badge carries: its name, how it ended, and the note. */
export function badgeTitle(name: string, status: ReviewStatus, note: string | undefined): string {
  return `${name}: ${REVIEW_STATUS[status].label}${note === undefined ? "" : ` · ${note}`}`;
}

export function usd(amount: number): string {
  return amount > 0 && amount < 0.01 ? "<$0.01" : `$${amount.toFixed(2)}`;
}

const SUFFIXES = ["th", "st", "nd", "rd"] as const;

export function ordinal(place: number): string {
  const teen = place % 100;
  const suffix = teen >= 11 && teen <= 13 ? "th" : SUFFIXES[place % 10] ?? "th";
  return `${place}${suffix}`;
}

export function prLabel({ number, merged }: PullRequest): string {
  return `#${number} ${merged ? "merged" : "open"}`;
}

const MODEL_FAMILIES = ["opus", "sonnet", "haiku", "fable"] as const;

export function shortModel(model: string): string {
  const lower = model.toLowerCase();
  return MODEL_FAMILIES.find((family) => lower.includes(family)) ?? model;
}

export function spend({ model, cost }: JobDto): string | undefined {
  if (cost.total <= 0) return undefined;
  return model === undefined ? usd(cost.total) : `${shortModel(model)} · ${usd(cost.total)}`;
}

function count(n: number): string {
  if (n < 1_000) return String(n);
  if (n < 1_000_000) return `${Math.round(n / 1_000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

function duration(ms: number): string {
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function describeUsage(usage: Extract<JobEvent, { readonly type: "usage" }>): string {
  const tokens =
    usage.input_tokens === undefined || usage.output_tokens === undefined
      ? undefined
      : `${count(usage.input_tokens)} in, ${count(usage.output_tokens)} out`;
  const parts = [
    `Used ${usd(usage.cost_usd)}${usage.model === undefined ? "" : ` on ${usage.model}`}`,
    ...(tokens === undefined ? [] : [tokens]),
    ...(usage.duration_ms === undefined ? [] : [duration(usage.duration_ms)]),
  ];
  return parts.join(" · ");
}

export function describeEvent(event: JobEvent): string {
  switch (event.type) {
    case "run_started":
      return `Run started${event.phase === undefined ? "" : ` in ${event.phase}`} with ${event.flow}${event.model === undefined ? "" : ` on ${event.model}`}`;
    case "run_resumed":
      return "Run resumed";
    case "moved":
      return `Moved from ${event.from} to ${event.to}${event.by === undefined ? "" : ` (${event.by})`}`;
    case "usage":
      return describeUsage(event);
    case "rated":
      return withNote(`Rated ${event.risk} risk`, event.note);
    case "pr_opened":
      return `Opened pull request #${event.number}`;
    case "merged":
      return "Pull request merged";
    case "round_started":
      return "New round started";
    case "review_set":
      return `Reviews requested: ${event.reviews.join(", ")}`;
    case "review_result":
      return withNote(`Review ${event.review} ${REVIEW_STATUS[event.status].label}`, event.note);
    case "checks":
      return withNote(`Checks ${REVIEW_STATUS[event.status].label}`, event.note);
    case "flagged":
      return withNote("Flagged for a human", event.note);
    case "unflagged":
      return `Flag cleared by ${event.by}`;
    case "note":
      return event.text;
    case "run_finished":
      return withNote(event.status === "success" ? "Run succeeded" : "Run failed", event.note);
  }
}

function lastActivity(ticket: TicketDto): string {
  return ticket.job.activity[0]?.t ?? ticket.meta.updated;
}

export function footerStatus(ticket: TicketDto, now: number, card: CardStatus): { readonly text: string; readonly tone?: Tone } {
  const { job } = ticket;
  const when = ago(lastActivity(ticket), now);
  switch (card.state) {
    case "queued":
      return { text: `queued · ${ordinal(card.place)} in line`, tone: "blue" };
    case "idle":
      return { text: `updated ${when}` };
    case "working":
      return { text: `${job.flow ?? "agent"} · ${when}` };
    case "waiting":
      return { text: `waiting on you · ${when}`, tone: "purple" };
    case "failed":
      return { text: job.statusNote ?? `failed ${when}`, tone: "red" };
    case "success":
      return { text: job.statusNote ?? `succeeded ${when}`, tone: "green" };
  }
}

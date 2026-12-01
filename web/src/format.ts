import type { JobEvent, TicketDto } from "./model.ts";
import { REVIEW_STATUS, type Tone } from "./status.ts";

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

export function describeEvent(event: JobEvent): string {
  switch (event.type) {
    case "run_started":
      return `Run started with ${event.flow}`;
    case "round_started":
      return "New round started";
    case "review_set":
      return `Reviews requested: ${event.reviews.join(", ")}`;
    case "review_result":
      return withNote(`Review ${event.review} ${REVIEW_STATUS[event.status].label}`, event.note);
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

export function footerStatus(ticket: TicketDto, now: number): { readonly text: string; readonly tone?: Tone } {
  const { job } = ticket;
  const when = ago(lastActivity(ticket), now);
  switch (job.status) {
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

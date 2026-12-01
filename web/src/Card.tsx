import { useDraggable } from "@dnd-kit/core";
import type { KeyboardEvent } from "react";
import { PrLink, RiskBadge } from "./chips.tsx";
import { badgeTitle, footerStatus, spend } from "./format.ts";
import { FlagIcon, LockIcon, PersonIcon } from "./icons.tsx";
import type { ReviewRoundDto, TicketDto, TicketId, TicketMode } from "./model.ts";
import { cardStatus, KIND_LABEL, REVIEW_STATUS, RUN_STATUS, type DisplayState } from "./status.ts";

const LOCKED_REASON = "An agent is working this ticket. It can move once the run finishes.";
/** The badge name for the project's own checks, next to the round's reviews. */
export const CHECKS = "checks";

export interface CardActions {
  readonly onOpen: (id: TicketId) => void;
  readonly onUnflag: (id: TicketId) => void;
  readonly onStop: (id: TicketId) => void;
}

interface CardProps extends CardActions {
  readonly ticket: TicketDto;
  readonly now: number;
  readonly queued: number | undefined;
}

export function StatusMark({ state, mode }: { readonly state: DisplayState; readonly mode: TicketMode }) {
  const look = RUN_STATUS[state];
  if (mode === "manual") {
    return (
      <span className="person" data-tone={look.tone} role="img" aria-label={`Manual ticket, ${look.label.toLowerCase()}`} title={`Manual ticket · ${look.label}`}>
        <PersonIcon />
      </span>
    );
  }
  return (
    <span
      className="dot"
      data-tone={look.tone}
      data-blink={look.blink}
      data-ring={look.ring}
      role="img"
      aria-label={look.label}
      title={look.label}
    />
  );
}

function ReviewRows({ rounds, current }: { readonly rounds: readonly ReviewRoundDto[]; readonly current: number }) {
  return (
    <div className="reviews">
      {rounds.map(({ round, reviews, checks }) => (
        <div key={round} className="review-row" data-current={round === current}>
          <span className="review-round">R{round}</span>
          {reviews.map((review) => (
            <span
              key={review.name}
              className="badge"
              data-tone={REVIEW_STATUS[review.status].tone}
              title={badgeTitle(review.name, review.status, review.note)}
            >
              {review.name}
            </span>
          ))}
          {checks === undefined ? null : (
            <span className="badge" data-tone={REVIEW_STATUS[checks.status].tone} title={badgeTitle(CHECKS, checks.status, checks.note)}>
              {CHECKS}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

function CardButton({ label, onPress }: { readonly label: string; readonly onPress: () => void }) {
  return (
    <button
      type="button"
      className="button small"
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        onPress();
      }}
    >
      {label}
    </button>
  );
}

function CardBody({ ticket, now, queued, onUnflag, onStop }: CardProps) {
  const { meta, job, blockedBy } = ticket;
  const card = cardStatus(job.status, queued);
  const footer = footerStatus(ticket, now, card);
  const facts = [job.round > 0 ? `round ${job.round}` : undefined, spend(job)].filter((fact) => fact !== undefined);
  return (
    <>
      <div className="card-top">
        <StatusMark state={card.state} mode={meta.mode} />
        <span className="card-id">{meta.id}</span>
        <span className="card-kind">{KIND_LABEL[meta.kind].toLowerCase()}</span>
        {job.risk === undefined ? null : <RiskBadge risk={job.risk} />}
        {meta.priority === undefined ? null : <span className="card-priority">{meta.priority}</span>}
      </div>
      <h3 className="card-title">{meta.title}</h3>
      {meta.labels.length === 0 ? null : (
        <ul className="labels">
          {meta.labels.map((label) => (
            <li key={label}>{label}</li>
          ))}
        </ul>
      )}
      {job.status === "waiting" ? (
        <div className="flag-note">
          <FlagIcon />
          <p>{job.statusNote ?? "An agent needs your input."}</p>
          <CardButton label="Unflag" onPress={() => onUnflag(meta.id)} />
        </div>
      ) : null}
      {blockedBy.length === 0 ? null : (
        <p className="blocked">
          <LockIcon />
          blocked by {blockedBy.join(", ")}
        </p>
      )}
      {job.reviews.length === 0 ? null : <ReviewRows rounds={job.reviews} current={job.round} />}
      <div className="card-foot">
        <span className="card-facts">
          {facts.length === 0 ? null : <span>{facts.join(" · ")}</span>}
          {job.pr === undefined ? null : <PrLink pr={job.pr} />}
        </span>
        <span className="card-status" data-tone={footer.tone} title={footer.text}>
          {footer.text}
        </span>
        {job.status === "working" ? <CardButton label="Stop" onPress={() => onStop(meta.id)} /> : null}
      </div>
    </>
  );
}

function cardAttributes(ticket: TicketDto, queued: number | undefined) {
  const look = RUN_STATUS[cardStatus(ticket.job.status, queued).state];
  return {
    "data-tone": look.tone,
    "data-outline": look.outline,
    "data-blocked": ticket.blockedBy.length > 0,
  };
}

export function DraggableCard(props: CardProps) {
  const { ticket, onOpen } = props;
  const locked = ticket.job.status === "working";
  const { setNodeRef, attributes, listeners, isDragging } = useDraggable({ id: ticket.meta.id, disabled: locked });
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Enter") onOpen(ticket.meta.id);
    else listeners?.["onKeyDown"]?.(event);
  };
  return (
    <article
      ref={setNodeRef}
      className="card"
      {...cardAttributes(ticket, props.queued)}
      data-locked={locked}
      data-dragging={isDragging}
      title={locked ? LOCKED_REASON : undefined}
      {...attributes}
      {...listeners}
      onKeyDown={onKeyDown}
      onClick={() => onOpen(ticket.meta.id)}
    >
      <CardBody {...props} />
    </article>
  );
}

export function CardOverlay(props: CardProps) {
  return (
    <article className="card overlay" {...cardAttributes(props.ticket, props.queued)}>
      <CardBody {...props} />
    </article>
  );
}

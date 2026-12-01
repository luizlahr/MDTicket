import { useDroppable } from "@dnd-kit/core";
import { useState, type FormEvent } from "react";
import { api, messageOf } from "./api.ts";
import { DraggableCard, type CardActions } from "./Card.tsx";
import { PlusIcon } from "./icons.tsx";
import type { PhaseName, TicketDto, TicketId } from "./model.ts";
import { columnLabel, NEED_HUMAN, NEED_HUMAN_HINT } from "./status.ts";

export interface ColumnModel {
  readonly name: PhaseName;
  readonly description: string;
  readonly intake: boolean;
  readonly configured: boolean;
}

interface ColumnProps extends CardActions {
  readonly column: ColumnModel;
  readonly tickets: readonly TicketDto[];
  readonly now: number;
  readonly queue: ReadonlyMap<TicketId, number>;
  readonly onCreated?: (id: TicketId) => void;
  readonly onError: (message: string) => void;
}

function NewTicketForm({ onDone, onCreated, onError }: {
  readonly onDone: () => void;
  readonly onCreated: (id: TicketId) => void;
  readonly onError: (message: string) => void;
}) {
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (title.trim() === "" || busy) return;
    setBusy(true);
    try {
      const { id } = await api.create({ title: title.trim() });
      onDone();
      onCreated(id);
    } catch (error) {
      onError(messageOf(error));
      setBusy(false);
    }
  };
  return (
    <form className="new-ticket" onSubmit={submit}>
      <input
        autoFocus
        aria-label="New ticket title"
        placeholder="Ticket title"
        value={title}
        disabled={busy}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") onDone();
        }}
      />
      <div className="new-ticket-actions">
        <button type="submit" className="button primary small" disabled={busy || title.trim() === ""}>
          Create
        </button>
        <button type="button" className="button small" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function Column({ column, tickets, now, queue, onCreated, onError, ...actions }: ColumnProps) {
  const { setNodeRef, isOver } = useDroppable({ id: column.name, disabled: !column.configured });
  const [creating, setCreating] = useState(false);
  const label = columnLabel(column.name);
  const needHuman = column.name === NEED_HUMAN;
  return (
    <section className="column" data-over={isOver} data-human={needHuman} aria-label={`${label} column`}>
      <header className="column-head">
        <div className="column-title">
          <h2>{label}</h2>
          <span className="count">{tickets.length}</span>
          {column.intake ? <span className="tag" title="Tickets moved here start the agent flow">intake</span> : null}
          {onCreated === undefined ? null : (
            <button type="button" className="button ghost small new-button" onClick={() => setCreating(true)}>
              <PlusIcon />
              New ticket
            </button>
          )}
        </div>
        {column.description === "" ? null : <p className="column-desc">{column.description}</p>}
        {needHuman ? <p className="column-hint">{NEED_HUMAN_HINT}</p> : null}
      </header>
      {creating && onCreated !== undefined ? (
        <NewTicketForm onDone={() => setCreating(false)} onCreated={onCreated} onError={onError} />
      ) : null}
      <div ref={setNodeRef} className="column-body">
        {tickets.map((ticket) => (
          <DraggableCard key={ticket.meta.id} ticket={ticket} now={now} queued={queue.get(ticket.meta.id)} {...actions} />
        ))}
      </div>
    </section>
  );
}

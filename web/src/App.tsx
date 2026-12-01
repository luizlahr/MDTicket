import { useCallback, useEffect, useState } from "react";
import { api, messageOf } from "./api.ts";
import { Board } from "./Board.tsx";
import { usd } from "./format.ts";
import { useNow, useSelectedTicket, useToasts, type Toast } from "./hooks.ts";
import { CloseIcon } from "./icons.tsx";
import type { BoardDto, InvalidTicket, PhaseName, TicketId } from "./model.ts";
import { queuePositions } from "./status.ts";
import { TicketPanel } from "./TicketPanel.tsx";
import { useBoard, type Connection } from "./useBoard.ts";

function TopBar({ board, connection }: { readonly board: BoardDto; readonly connection: Connection }) {
  const { config, tickets } = board;
  const working = tickets.filter((t) => t.job.status === "working").length;
  const waiting = tickets.filter((t) => t.job.status === "waiting").length;
  const spent = tickets.reduce((total, t) => total + t.job.cost.total, 0);
  return (
    <header className="topbar">
      <span className="brand">MDTicket</span>
      <span className="topbar-meta">{config.prefix}</span>
      <span className="topbar-meta">{config.flow.mode === "single" ? `Flow ${config.flow.command}` : "Skill per column"}</span>
      <span className="spacer" />
      <span className="topbar-meta">
        {working} working · {waiting} waiting on you
      </span>
      {spent > 0 ? (
        <span className="topbar-meta" title="Claude Code's estimate at API prices for the tickets on this board">
          {usd(spent)} spent
        </span>
      ) : null}
      <span className="connection" data-state={connection}>
        {connection === "live" ? "Live" : "Reconnecting…"}
      </span>
    </header>
  );
}

function InvalidTickets({ invalid }: { readonly invalid: readonly InvalidTicket[] }) {
  return (
    <details className="banner warn">
      <summary>
        {invalid.length === 1 ? "1 ticket file could not be read" : `${invalid.length} ticket files could not be read`}
      </summary>
      <ul>
        {invalid.map(({ id, error }) => (
          <li key={id}>
            <code>{id}</code> {error}
          </li>
        ))}
      </ul>
    </details>
  );
}

function Toasts({ toasts, onDismiss }: { readonly toasts: readonly Toast[]; readonly onDismiss: (id: number) => void }) {
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className="toast">
          <span>{toast.message}</span>
          <button type="button" className="icon-button" aria-label="Dismiss" onClick={() => onDismiss(toast.id)}>
            <CloseIcon />
          </button>
        </div>
      ))}
    </div>
  );
}

export function App() {
  const { board, connection, failure, move } = useBoard();
  const [selected, select] = useSelectedTicket();
  const [opening, setOpening] = useState<TicketId>();
  const { toasts, push, dismiss } = useToasts();
  const now = useNow(30_000);

  useEffect(() => {
    if (opening !== undefined && board?.tickets.some((t) => t.meta.id === opening)) {
      select(opening);
      setOpening(undefined);
    }
  }, [board, opening, select]);

  const onMove = useCallback(
    (id: TicketId, phase: PhaseName) => void move(id, phase).catch((error: unknown) => push(messageOf(error))),
    [move, push],
  );
  const onUnflag = useCallback(
    (id: TicketId) => void api.unflag(id).catch((error: unknown) => push(messageOf(error))),
    [push],
  );
  const onStop = useCallback(
    (id: TicketId) => {
      if (!window.confirm(`Stop the agent working on ${id}? The run will be marked failed.`)) return;
      void api.stop(id).catch((error: unknown) => push(messageOf(error)));
    },
    [push],
  );

  if (board === undefined) {
    const message =
      failure?.message ?? (connection === "reconnecting" ? "The board server is not reachable. Retrying…" : "Loading the board…");
    return <main className="loading">{message}</main>;
  }

  const queue = queuePositions(board.queue);
  return (
    <div className="app">
      <TopBar board={board} connection={connection} />
      {failure === undefined ? null : <div className="banner error">{failure.message}</div>}
      {board.invalid.length === 0 ? null : <InvalidTickets invalid={board.invalid} />}
      <main className="workspace">
        <Board
          board={board}
          now={now}
          queue={queue}
          onOpen={select}
          onUnflag={onUnflag}
          onStop={onStop}
          onMove={onMove}
          onCreated={setOpening}
          onError={push}
        />
        {selected === undefined ? null : (
          <TicketPanel
            id={selected}
            ticket={board.tickets.find((t) => t.meta.id === selected)}
            ticketIds={board.tickets.map((t) => t.meta.id)}
            now={now}
            queued={queue.get(selected)}
            onClose={() => select(undefined)}
            onStop={onStop}
          />
        )}
      </main>
      <Toasts toasts={toasts} onDismiss={dismiss} />
    </div>
  );
}

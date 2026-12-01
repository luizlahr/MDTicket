import { useCallback, useEffect, useMemo, useReducer } from "react";
import { api } from "./api.ts";
import type { ApiErrorBody, BoardDto, PhaseName, TicketId } from "./model.ts";

export type Connection = "connecting" | "live" | "reconnecting";

interface PendingMove {
  readonly phase: PhaseName;
  readonly saved: boolean;
}

interface State {
  readonly board: BoardDto | undefined;
  readonly failure: ApiErrorBody | undefined;
  readonly connection: Connection;
  readonly moves: ReadonlyMap<TicketId, PendingMove>;
}

type Action =
  | { readonly type: "snapshot"; readonly board: BoardDto }
  | { readonly type: "failure"; readonly failure: ApiErrorBody }
  | { readonly type: "connection"; readonly connection: Connection }
  | { readonly type: "move_started"; readonly id: TicketId; readonly phase: PhaseName }
  | { readonly type: "move_saved"; readonly id: TicketId }
  | { readonly type: "move_refused"; readonly id: TicketId };

const initial: State = { board: undefined, failure: undefined, connection: "connecting", moves: new Map() };

function without<K, V>(map: ReadonlyMap<K, V>, key: K): ReadonlyMap<K, V> {
  const next = new Map(map);
  next.delete(key);
  return next;
}

function reduce(state: State, action: Action): State {
  switch (action.type) {
    case "snapshot": {
      const phases = new Map(action.board.tickets.map((t) => [t.meta.id, t.meta.phase]));
      const moves = new Map(
        [...state.moves].filter(([id, move]) => !move.saved && phases.get(id) !== move.phase),
      );
      return { ...state, board: action.board, failure: undefined, moves };
    }
    case "failure":
      return { ...state, failure: action.failure };
    case "connection":
      return { ...state, connection: action.connection };
    case "move_started":
      return { ...state, moves: new Map(state.moves).set(action.id, { phase: action.phase, saved: false }) };
    case "move_saved": {
      const move = state.moves.get(action.id);
      return move === undefined ? state : { ...state, moves: new Map(state.moves).set(action.id, { ...move, saved: true }) };
    }
    case "move_refused":
      return { ...state, moves: without(state.moves, action.id) };
  }
}

function withMoves(board: BoardDto | undefined, moves: ReadonlyMap<TicketId, PendingMove>): BoardDto | undefined {
  if (board === undefined || moves.size === 0) return board;
  const tickets = board.tickets.map((ticket) => {
    const move = moves.get(ticket.meta.id);
    return move === undefined ? ticket : { ...ticket, meta: { ...ticket.meta, phase: move.phase } };
  });
  return { ...board, tickets };
}

function parse<T>(event: Event): T | undefined {
  return event instanceof MessageEvent && typeof event.data === "string" ? (JSON.parse(event.data) as T) : undefined;
}

export function useBoard() {
  const [state, dispatch] = useReducer(reduce, initial);

  useEffect(() => {
    const source = new EventSource("/api/stream");
    source.addEventListener("open", () => dispatch({ type: "connection", connection: "live" }));
    source.addEventListener("error", () => dispatch({ type: "connection", connection: "reconnecting" }));
    source.addEventListener("message", (event) => {
      const board = parse<BoardDto>(event);
      if (board !== undefined) dispatch({ type: "snapshot", board });
    });
    source.addEventListener("failure", (event) => {
      const failure = parse<ApiErrorBody>(event);
      if (failure !== undefined) dispatch({ type: "failure", failure });
    });
    return () => source.close();
  }, []);

  const board = useMemo(() => withMoves(state.board, state.moves), [state.board, state.moves]);

  const move = useCallback(async (id: TicketId, phase: PhaseName) => {
    dispatch({ type: "move_started", id, phase });
    try {
      await api.move(id, phase);
      dispatch({ type: "move_saved", id });
    } catch (error) {
      dispatch({ type: "move_refused", id });
      throw error;
    }
  }, []);

  return { board, connection: state.connection, failure: state.failure, move };
}

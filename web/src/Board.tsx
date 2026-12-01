import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  rectIntersection,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { useMemo, useState } from "react";
import { CardOverlay, type CardActions } from "./Card.tsx";
import { Column, type ColumnModel } from "./Column.tsx";
import type { BoardDto, PhaseName, TicketDto, TicketId } from "./model.ts";

interface BoardProps extends CardActions {
  readonly board: BoardDto;
  readonly now: number;
  readonly queue: ReadonlyMap<TicketId, number>;
  readonly onMove: (id: TicketId, phase: PhaseName) => void;
  readonly onCreated: (id: TicketId) => void;
  readonly onError: (message: string) => void;
}

const collisions: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  return hits.length > 0 ? hits : rectIntersection(args);
};

function layout(board: BoardDto): { columns: ColumnModel[]; byPhase: Map<PhaseName, TicketDto[]> } {
  const byPhase = new Map<PhaseName, TicketDto[]>();
  for (const ticket of board.tickets) {
    const list = byPhase.get(ticket.meta.phase) ?? [];
    list.push(ticket);
    byPhase.set(ticket.meta.phase, list);
  }
  const columns: ColumnModel[] = board.config.columns.map((column) => ({
    name: column.name,
    description: column.description,
    intake: column.name === board.config.intake,
    configured: true,
  }));
  const known = new Set<string>(columns.map((c) => c.name));
  for (const phase of byPhase.keys()) {
    if (!known.has(phase)) {
      columns.push({ name: phase, description: "Not a column in config.yaml", intake: false, configured: false });
    }
  }
  return { columns, byPhase };
}

export function Board({ board, now, queue, onMove, onCreated, onError, ...actions }: BoardProps) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter"] } }),
  );
  const [dragged, setDragged] = useState<TicketId>();
  const { columns, byPhase } = useMemo(() => layout(board), [board]);
  const byId = useMemo(() => new Map<unknown, TicketDto>(board.tickets.map((t) => [t.meta.id, t])), [board]);
  const active = dragged === undefined ? undefined : byId.get(dragged);

  const onDragStart = ({ active: { id } }: DragStartEvent) => setDragged(byId.get(id)?.meta.id);
  const onDragEnd = ({ active: { id }, over }: DragEndEvent) => {
    setDragged(undefined);
    const ticket = byId.get(id);
    const target = columns.find((column) => column.configured && column.name === over?.id);
    if (ticket === undefined || target === undefined || target.name === ticket.meta.phase) return;
    onMove(ticket.meta.id, target.name);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisions}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragCancel={() => setDragged(undefined)}
    >
      <div className="columns">
        {columns.map((column, index) => (
          <Column
            key={column.name}
            column={column}
            tickets={byPhase.get(column.name) ?? []}
            now={now}
            queue={queue}
            onError={onError}
            {...(index === 0 ? { onCreated } : {})}
            {...actions}
          />
        ))}
      </div>
      <DragOverlay dropAnimation={null}>
        {active === undefined ? null : (
          <CardOverlay ticket={active} now={now} queued={queue.get(active.meta.id)} {...actions} />
        )}
      </DragOverlay>
    </DndContext>
  );
}

import { useCallback, useEffect, useState } from "react";
import type { TicketId } from "./model.ts";

const TICKET_ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function idFromHash(): TicketId | undefined {
  const id = decodeURIComponent(window.location.hash.slice(1));
  return TICKET_ID.test(id) ? (id as TicketId) : undefined;
}

export function useSelectedTicket(): readonly [TicketId | undefined, (id: TicketId | undefined) => void] {
  const [selected, setSelected] = useState(idFromHash);
  useEffect(() => {
    const sync = () => setSelected(idFromHash());
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  const select = useCallback((id: TicketId | undefined) => {
    const url = new URL(window.location.href);
    url.hash = id ?? "";
    window.history.replaceState(null, "", url);
    setSelected(id);
  }, []);
  return [selected, select];
}

export interface Toast {
  readonly id: number;
  readonly message: string;
}

let toastCount = 0;

export function useToasts() {
  const [toasts, setToasts] = useState<readonly Toast[]>([]);
  const dismiss = useCallback((id: number) => setToasts((all) => all.filter((t) => t.id !== id)), []);
  const push = useCallback(
    (message: string) => {
      const id = ++toastCount;
      setToasts((all) => [...all, { id, message }]);
      setTimeout(() => dismiss(id), 6_000);
    },
    [dismiss],
  );
  return { toasts, push, dismiss };
}

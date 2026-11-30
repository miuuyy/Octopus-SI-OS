import { useEffect, useRef } from "react";

let requested: string | null = null;
const listeners = new Set<() => void>();

export function requestDriverFocus(name: string): void {
  requested = name;
  for (const listener of listeners) listener();
}

export function useDriverFocus(ready: boolean, open: (name: string) => void): void {
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    if (!ready) return;
    const consume = () => {
      if (requested === null) return;
      const name = requested;
      requested = null;
      openRef.current(name);
    };
    consume();
    listeners.add(consume);
    return () => { listeners.delete(consume); };
  }, [ready]);
}

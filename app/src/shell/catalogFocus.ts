import { useEffect, useRef } from "react";

export type CatalogKind = "application" | "driver";

const requests = new Map<CatalogKind, string>();
const listeners = new Set<() => void>();

export function requestCatalogFocus(kind: CatalogKind, id: string): void {
  requests.set(kind, id);
  for (const listener of listeners) listener();
}

export function useCatalogFocus(kind: CatalogKind, ready: boolean, open: (id: string) => void): void {
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    if (!ready) return;
    const consume = () => {
      const id = requests.get(kind);
      if (id === undefined) return;
      requests.delete(kind);
      openRef.current(id);
    };
    consume();
    listeners.add(consume);
    return () => { listeners.delete(consume); };
  }, [kind, ready]);
}

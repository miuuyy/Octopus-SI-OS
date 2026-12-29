import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { OcMenuSurface } from "../../design-system/components";
import { useTranslate } from "../../i18n/I18nProvider";

const PANEL_WIDTH_PX = 340;
const PANEL_EDGE_PX = 8;

export function TasksPanel({ anchorRef, children, onClose }: {
  anchorRef: RefObject<HTMLElement | null>;
  children: ReactNode;
  onClose: () => void;
}) {
  const t = useTranslate();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const place = () => {
      const anchor = anchorRef.current?.getBoundingClientRect();
      if (!anchor) return;
      setPosition({
        left: Math.max(PANEL_EDGE_PX, Math.min(anchor.left, window.innerWidth - PANEL_WIDTH_PX - PANEL_EDGE_PX)),
        top: Math.max(PANEL_EDGE_PX, anchor.bottom + 6),
      });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchorRef]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      if (target.closest('[role="tooltip"]') || layerAbovePanel(panelRef.current)) return;
      closeRef.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || layerAbovePanel(panelRef.current)) return;
      event.preventDefault();
      closeRef.current();
      anchorRef.current?.focus();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [anchorRef]);

  return createPortal(
    <OcMenuSurface
      aria-label={t("shell.sidebar.tasks")}
      className="tasks-panel"
      role="dialog"
      style={{ left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? undefined : "hidden", width: PANEL_WIDTH_PX }}
      surface="opaque"
      surfaceRef={panelRef}
    >{children}</OcMenuSurface>,
    document.body,
  );
}

function layerAbovePanel(panel: HTMLElement | null): boolean {
  return [...document.querySelectorAll<HTMLElement>('[data-oc-dropdown], [role="menu"], [role="dialog"], [data-sidebar-dragging="true"]')].some((layer) => (
    layer !== panel
    && layer.getAttribute("data-state") !== "closed"
    && !layer.closest('[hidden], [inert], [aria-hidden="true"]')
  ));
}

import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { arrayMove, rectSortingStrategy, SortableContext, sortableKeyboardCoordinates, useSortable } from "@dnd-kit/sortable";
import { CSS as DndCss } from "@dnd-kit/utilities";
import { useId, useLayoutEffect, useRef, useState, type Ref } from "react";
import { useShouldReduceMotion } from "../../appearance";
import { useClientPreferences, useSetClientPreferences, type WorkspaceLauncherShortcuts } from "../../clientPreferences";
import { OcButton, OcIconButton, OcMenuItem } from "../../design-system/components";
import { OcDropdown } from "../../design-system/OcDropdown";
import { Glyph, type GlyphName } from "../IconGlyphs";
import { ShellTooltip } from "./ShellTooltip";
import { useTranslate } from "../../i18n/I18nProvider";
import type { LauncherAddressDraft } from "./useWorkspacePaneState";
import "./workspacePaneLauncher.css";

export type WorkspacePaneAddAction = {
  description?: string;
  glyph: GlyphName;
  group?: { id: string; title: string; glyph: GlyphName };
  id: string;
  moreOnly?: boolean;
  section?: string;
  shortcut?: string;
  title: string;
};

export type WorkspacePaneLauncherAddress = LauncherAddressDraft & {
  onChange: (value: string) => void;
  onSubmit: () => void;
};

export function WorkspacePaneLauncher({ actions, address, addressRef, browserOnly, onAction, onClose }: {
  actions: WorkspacePaneAddAction[];
  address?: WorkspacePaneLauncherAddress;
  addressRef?: Ref<HTMLInputElement>;
  browserOnly?: boolean;
  onAction: (actionId: string) => void;
  onClose: () => void;
}) {
  const t = useTranslate();
  const headingId = useId();
  const errorId = useId();
  const { workspaceLauncherShortcuts } = useClientPreferences();
  const setPreferences = useSetClientPreferences();
  const reduceMotion = useShouldReduceMotion();
  const [draft, setDraft] = useState<WorkspaceLauncherShortcuts | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [customizeError, setCustomizeError] = useState("");
  const [sorting, setSorting] = useState(false);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const customizeButtonRef = useRef<HTMLButtonElement>(null);
  const { value: addressValue = "", pending: navigationPending = false, error: addressError = "" } = address ?? {};
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const config = draft ?? workspaceLauncherShortcuts;
  const configuredOrder = new Set(config?.order ?? []);
  const order = [...configuredOrder, ...actions.filter((action) => !configuredOrder.has(action.id)).map((action) => action.id)];
  const actionsById = new Map(actions.map((action) => [action.id, action]));
  const orderedActions = order.flatMap((id) => actionsById.get(id) ?? []);
  const selected = new Set(config?.visible ?? actions.filter((action) => !action.moreOnly && !action.group).slice(0, 4).map((action) => action.id));
  const visible = orderedActions.filter((action) => selected.has(action.id));

  function toggleShortcut(id: string) {
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    setDraft({ order, visible: [...selected] });
  }

  function endSort({ active, over }: DragEndEvent) {
    setSorting(false);
    if (!over || active.id === over.id) return;
    const from = order.indexOf(String(active.id));
    const to = order.indexOf(String(over.id));
    if (from >= 0 && to >= 0) setDraft({ order: arrayMove(order, from, to), visible: [...selected] });
  }

  function editShortcuts() {
    setCustomizeError("");
    if (!draft) {
      setDraft({ order, visible: [...selected] });
      return;
    }
    try {
      setPreferences({ workspaceLauncherShortcuts: { order, visible: [...selected] } }, { requirePersistence: true });
      setDraft(null);
    } catch (error) {
      setCustomizeError(t("shell.workspacePaneLauncher.saveError", { error: error instanceof Error ? error.message : String(error) }));
    }
  }

  return <div className="workspace-pane-launcher" onKeyDown={(event) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || sorting) return;
    event.preventDefault();
    event.stopPropagation();
    if (draft) {
      setDraft(null);
      setCustomizeError("");
      customizeButtonRef.current?.focus({ preventScroll: true });
    } else onClose();
  }}>
    <div className="workspace-pane-launcher-content">
      {browserOnly ? <div className="flex flex-col items-center gap-3">
        <Glyph name="browser" size={32} />
        <h2 className="text-lg font-medium">{t("shell.workspacePaneLauncher.browser")}</h2>
      </div> : null}
      {addressRef ? <form aria-busy={navigationPending} className="workspace-pane-launcher-address-form" role="search" onSubmit={(event) => {
        event.preventDefault();
        address?.onSubmit();
      }}>
        <div className="workspace-pane-launcher-address">
          <Glyph name="search" size={18} />
          <input
            aria-describedby={addressError ? errorId : undefined}
            aria-invalid={Boolean(addressError) || undefined}
            aria-label={t("shell.workspacePaneLauncher.addressLabel")}
            autoCapitalize="none"
            autoComplete="off"
            disabled={!address}
            onChange={(event) => address?.onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing || !(addressValue || addressError) || navigationPending) return;
              event.preventDefault();
              event.stopPropagation();
              address?.onChange("");
            }}
            placeholder={address ? t("shell.workspacePaneLauncher.addressLabel") : t("shell.workspacePaneLauncher.liveBrowserOnly")}
            readOnly={navigationPending}
            ref={addressRef}
            spellCheck={false}
            value={addressValue}
          />
          <OcIconButton className="workspace-pane-launcher-go" disabled={!address || !addressValue.trim() || navigationPending} glyph="arrowLeft" label={t("shell.workspacePaneLauncher.go")} size="xs" type="submit" variant="ghost" />
        </div>
        {addressError ? <p className="workspace-pane-launcher-error" id={errorId} role="alert">{addressError}</p> : null}
      </form> : null}

      {browserOnly ? null : actions.length === 0 ? <p className="workspace-pane-launcher-empty">{t("shell.workspacePaneLauncher.noTabs")}</p> : <section className="workspace-pane-launcher-section" aria-labelledby={headingId}>
        <header className="workspace-pane-launcher-heading">
          <h2 id={headingId}>{draft ? t("shell.workspacePaneLauncher.customizeShortcuts") : t("shell.workspacePaneLauncher.open")}</h2>
          <div className="workspace-pane-launcher-options">
            {!draft ? <OcIconButton buttonRef={moreButtonRef} glyph="more" label={t("shell.workspacePaneLauncher.moreTools")} onClick={() => setMoreOpen((open) => !open)} size="xs" variant="ghost" /> : null}
            <OcButton buttonRef={customizeButtonRef} className="workspace-pane-launcher-edit-button" disabled={sorting} onClick={editShortcuts} size="xs" variant="ghost">
              {draft ? t("common.done") : t("shell.workspacePaneLauncher.customize")}
            </OcButton>
          </div>
        </header>
        {draft ? <DndContext collisionDetection={closestCenter} onDragCancel={() => setSorting(false)} onDragEnd={endSort} onDragStart={() => setSorting(true)} sensors={sensors}>
          <SortableContext items={orderedActions.map((action) => action.id)} strategy={rectSortingStrategy}>
            <ul className="workspace-pane-shortcut-grid">
              {orderedActions.map((action) => <SortableShortcut
                action={action}
                key={action.id}
                onToggle={() => toggleShortcut(action.id)}
                reduceMotion={reduceMotion}
                selected={selected.has(action.id)}
              />)}
            </ul>
          </SortableContext>
        </DndContext> : visible.length ? <ul className="workspace-pane-shortcut-grid">
          {visible.map((action) => <li key={action.id}>
            <ShellTooltip asChild label={action.title} shortcut={action.shortcut}>
              <button aria-label={action.title} className="workspace-pane-shortcut-card" onClick={() => onAction(action.id)} type="button">
                <Glyph name={action.glyph} size={18} />
                <span>{action.title}</span>
              </button>
            </ShellTooltip>
          </li>)}
        </ul> : <p className="workspace-pane-launcher-empty">{t("shell.workspacePaneLauncher.noShortcuts")}</p>}
        {customizeError ? <p className="workspace-pane-launcher-error" role="alert">{customizeError}</p> : null}
        <OcDropdown anchorRef={moreButtonRef} align="end" aria-label={t("shell.workspacePaneLauncher.moreTools")} contentWidth="panel" onOpenChange={setMoreOpen} open={moreOpen && !draft}>
          <WorkspacePaneActionMenu actions={actions} onAction={(id) => { setMoreOpen(false); onAction(id); }} />
        </OcDropdown>
      </section>}
    </div>
  </div>;
}

function SortableShortcut({ action, onToggle, reduceMotion, selected }: {
  action: WorkspacePaneAddAction;
  onToggle: () => void;
  reduceMotion: boolean;
  selected: boolean;
}) {
  const t = useTranslate();
  const { attributes, isDragging, listeners, setActivatorNodeRef, setNodeRef, transform, transition } = useSortable({
    id: action.id,
    transition: reduceMotion ? null : undefined,
  });
  return <li
    className={`workspace-pane-shortcut-sortable${isDragging ? " is-dragging" : ""}`}
    ref={setNodeRef}
    style={{ transform: DndCss.Translate.toString(transform), transition }}
  >
    <button aria-checked={selected} className="workspace-pane-shortcut-card" onClick={onToggle} role="checkbox" type="button">
      <span aria-hidden="true" className="workspace-pane-shortcut-checkbox">{selected ? <Glyph name="check" size={12} /> : null}</span>
      <span>{action.title}</span>
    </button>
    <OcIconButton
      {...attributes}
      {...listeners}
      buttonRef={setActivatorNodeRef}
      className="workspace-pane-shortcut-handle"
      glyph="drag"
      label={t("shell.workspacePaneLauncher.move", { title: action.title })}
      size="xs"
      variant="ghost"
    />
  </li>;
}

export function WorkspacePaneActionMenu({ actions, onAction }: {
  actions: WorkspacePaneAddAction[];
  onAction: (actionId: string) => void;
}) {
  const t = useTranslate();
  const [groupId, setGroupId] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const previousGroupRef = useRef<string | null>(null);
  const groups = new Map<string, WorkspacePaneAddAction[]>();
  const entries: WorkspacePaneAddAction[] = [];
  for (const action of actions) {
    if (!action.group) { entries.push(action); continue; }
    const existing = groups.get(action.group.id);
    if (existing) existing.push(action);
    else {
      groups.set(action.group.id, [action]);
      entries.push({ ...action.group, id: `group:${action.group.id}`, group: action.group, section: action.section });
    }
  }
  const selected = groupId ? groups.get(groupId) : undefined;
  const group = selected?.[0].group;
  const visible = selected ?? entries;

  useLayoutEffect(() => {
    const current = group?.id ?? null;
    const previous = previousGroupRef.current;
    if (previous === current) return;
    previousGroupRef.current = current;
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
    const target = current ? items[0] : items.find((item) => item.dataset.actionId === `group:${previous}`);
    target?.focus({ preventScroll: true });
  }, [group?.id]);

  return <div ref={menuRef} onKeyDown={(event) => {
    if (!group || !["Escape", "ArrowLeft"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    setGroupId(null);
  }}>
    {group ? <>
      <OcMenuItem aria-label={t("shell.workspacePaneLauncher.backToTools")} label={group.title} leadingIcon="navigateBack" role="menuitem" onClick={(event) => {
        event.preventDefault();
        setGroupId(null);
      }} />
      <div aria-hidden="true" className="workspace-pane-tab-menu-separator" />
    </> : null}
    {visible.map((action, index) => <div key={action.id}>
      {!group && index > 0 && action.section !== visible[index - 1].section ? <div aria-hidden="true" className="workspace-pane-tab-menu-separator" /> : null}
      <OcMenuItem label={action.title} description={group ? action.description : undefined} leadingIcon={action.glyph} role="menuitem"
        data-action-id={action.id} data-text-value={action.title} title={action.description ? `${action.title}\n${action.description}` : action.title}
        onClick={(event) => {
          if (!group && action.group) { event.preventDefault(); setGroupId(action.group.id); }
          else onAction(action.id);
        }}
        trailing={!group && action.group ? <><span>{groups.get(action.group.id)?.length}</span><Glyph className="-rotate-90" name="chevronDown" size={14} /></>
          : action.shortcut ? <kbd className="workspace-pane-shortcut">{action.shortcut}</kbd> : undefined} />
    </div>)}
  </div>;
}

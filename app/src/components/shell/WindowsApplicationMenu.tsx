import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import type { WindowsMenuGroup, WindowsMenuSnapshot } from "../../electron";
import { formatWindowsMenuShortcut } from "../../keyboardShortcuts";
import { appToast } from "../../toasts";
import { WindowsMenuHost } from "./DesktopTitleBar";
import { useTranslate } from "../../i18n/I18nProvider";
import type { MessageKey } from "../../i18n/catalog";

const groups: WindowsMenuGroup[] = ["File", "Edit", "View", "Help"];
const groupLabelKeys: Record<WindowsMenuGroup, MessageKey> = {
  File: "shell.windowsApplicationMenu.file",
  Edit: "shell.windowsApplicationMenu.edit",
  View: "shell.windowsApplicationMenu.view",
  Help: "shell.windowsApplicationMenu.help",
};
type Selection = { group: WindowsMenuGroup; open: boolean; keyboard: boolean; last?: boolean };

function report(error: unknown) {
  appToast.danger(error instanceof Error ? error.message : String(error));
}

export function WindowsApplicationFrame({ children }: { children: ReactNode }) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  return <WindowsMenuHost value={setHost}>
    {children}
    <WindowsApplicationMenu key={host ? "titlebar" : "floating"} host={host} />
  </WindowsMenuHost>;
}

function WindowsApplicationMenu({ host }: { host: HTMLDivElement | null }) {
  const t = useTranslate();
  const id = useId();
  const bar = useRef<HTMLDivElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const chosenMenu = useRef<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [snapshot, setSnapshot] = useState<WindowsMenuSnapshot | null>(null);
  const active = selection !== null;
  const group = selection?.group;
  const items = selection?.open && group ? snapshot?.groups[group] : null;

  function select(next: Selection) {
    const focused = document.activeElement;
    if (!active && focused instanceof HTMLElement) previousFocus.current = focused;
    setSelection(next);
  }

  function close(restore: boolean) {
    const target = previousFocus.current;
    previousFocus.current = null;
    setSelection(null);
    setSnapshot(null);
    if (restore && target?.isConnected && !target.closest("[inert], [hidden]")) target.focus({ preventScroll: true });
  }

  function invoke(command: number) {
    if (!snapshot || !window.octopusTransport?.finishWindowsMenu) {
      close(true);
      report(new Error("The application menu is unavailable."));
      return;
    }
    chosenMenu.current = snapshot.id;
    flushSync(() => close(true));
    void window.octopusTransport.finishWindowsMenu(snapshot.id, command).catch(report);
  }

  const activate = useEffectEvent((menu: WindowsMenuGroup | null) => {
    if (host?.closest("[inert]") || document.querySelector('[role="dialog"][aria-modal="true"]:not([hidden], [inert])')) return;
    if (!menu && active) close(true);
    else select({ group: menu ?? "File", open: menu !== null, keyboard: true });
  });
  useEffect(() => window.octopusTransport?.onWindowsMenuActivate?.(activate), []);

  const fail = useEffectEvent((error: unknown) => { close(true); report(error); });
  useEffect(() => {
    if (!active) return;
    const transport = window.octopusTransport;
    if (!transport?.windowsMenuSnapshot || !transport.finishWindowsMenu) {
      fail(new Error("The application menu is unavailable."));
      return;
    }
    let disposed = false;
    const request = transport.windowsMenuSnapshot();
    const finish = transport.finishWindowsMenu;
    request.then(data => {
      if (!disposed) setSnapshot(data);
    }, error => { if (!disposed) fail(error); });
    return () => {
      disposed = true;
      void request.then(data => {
        if (chosenMenu.current !== data.id) return finish(data.id, null);
      }, () => undefined).catch(report);
    };
  }, [active]);

  const dismiss = useEffectEvent(() => close(false));
  useEffect(() => {
    if (!active) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !bar.current?.contains(event.target) && !popup.current?.contains(event.target)) dismiss();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      window.removeEventListener("blur", dismiss);
    };
  }, [active]);

  useLayoutEffect(() => {
    if (!selection || !bar.current) return;
    const trigger = bar.current.querySelector<HTMLButtonElement>('[aria-label="' + selection.group + '"]');
    if (!trigger) return;
    trigger.scrollIntoView({ block: "nearest", inline: "nearest" });
    const content = popup.current;
    if (!content) { trigger.focus({ preventScroll: true }); return; }
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      content.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - content.offsetWidth - 8)) + "px";
      content.style.top = rect.bottom + "px";
      content.style.maxHeight = Math.max(0, window.innerHeight - rect.bottom - 6) + "px";
    };
    place();
    const commands = content.querySelectorAll<HTMLButtonElement>("button:enabled");
    const first = commands[selection.last ? commands.length - 1 : 0];
    if (selection.keyboard && first) first.focus();
    else { content.scrollTop = 0; content.focus({ preventScroll: true }); }
    const observer = new ResizeObserver(place);
    observer.observe(content);
    observer.observe(bar.current);
    window.addEventListener("resize", place);
    return () => { observer.disconnect(); window.removeEventListener("resize", place); };
  }, [selection, items, host]);

  const keydown = useEffectEvent((event: KeyboardEvent) => {
    if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    const key = event.key;
    const current = group ?? groups.find(name => document.activeElement?.getAttribute("aria-label") === name) ?? "File";
    const mnemonic = groups.find(name => event.code === "Key" + name[0] || name[0].toLowerCase() === key.toLowerCase());
    if (key === "Escape" || key === "Tab") {
      if (!active) return;
      close(true);
    } else if (key === "ArrowLeft" || key === "ArrowRight") {
      const index = (groups.indexOf(current) + (key === "ArrowLeft" ? -1 : 1) + groups.length) % groups.length;
      select({ group: groups[index], open: Boolean(selection?.open), keyboard: true });
    } else if (!selection?.open) {
      if (key === "Home" || key === "End") select({ group: key === "Home" ? "File" : "Help", open: false, keyboard: true });
      else if (mnemonic) select({ group: mnemonic, open: true, keyboard: true });
      else if (["ArrowDown", "ArrowUp", "Enter", " "].includes(key)) select({ group: current, open: true, keyboard: true, last: key === "ArrowUp" });
      else return;
    } else {
      const commands = Array.from(popup.current?.querySelectorAll<HTMLButtonElement>("button:enabled") ?? []);
      const index = commands.findIndex(button => button === document.activeElement);
      if (key === "ArrowDown") commands[(index + 1) % commands.length]?.focus();
      else if (key === "ArrowUp") commands.at(index > 0 ? index - 1 : -1)?.focus();
      else if (key === "Home") commands[0]?.focus();
      else if (key === "End") commands.at(-1)?.focus();
      else if (key.length === 1 && key !== " ") {
        const ordered = [...commands.slice(index + 1), ...commands.slice(0, index + 1)];
        ordered.find(button => button.textContent?.trim().toLowerCase().startsWith(key.toLowerCase()))?.focus();
      } else return;
    }
    event.preventDefault();
    event.stopPropagation();
  });
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.target instanceof Node && (bar.current?.contains(event.target) || popup.current?.contains(event.target))) keydown(event);
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, []);

  if (!host && !active) return null;
  const menu = <div aria-label={t("shell.windowsApplicationMenu.applicationMenu")} className={"windows-menu-bar no-drag" + (host ? "" : " is-floating")} ref={bar} role="menubar">
    {groups.map(name => {
      const expanded = Boolean(selection?.open && group === name);
      const label = t(groupLabelKeys[name]);
      return <button aria-controls={expanded && items ? id : undefined} aria-expanded={expanded} aria-haspopup="menu"
        aria-keyshortcuts={"Alt+" + name[0]} aria-label={name} id={id + "-" + name} key={name} role="menuitem"
        tabIndex={(group ?? "File") === name ? 0 : -1} type="button"
        onPointerDown={event => {
          if (event.button !== 0 || event.ctrlKey) return;
          event.preventDefault();
          if (expanded) close(true);
          else select({ group: name, open: true, keyboard: false });
        }}
        onClick={event => { if (event.detail === 0) select({ group: name, open: true, keyboard: true }); }}
        onPointerMove={() => { if (selection?.open && !expanded) select({ group: name, open: true, keyboard: false }); }}>
        {selection?.keyboard ? <><u>{label[0]}</u>{label.slice(1)}</> : label}
      </button>;
    })}
  </div>;
  return <>
    {host ? createPortal(menu, host) : menu}
    {items && group ? createPortal(<div aria-labelledby={id + "-" + group} className="windows-menu-content no-drag" data-group={group}
      id={id} ref={popup} role="menu" tabIndex={-1}>
      {items.map((item, index) => item.type === "separator" ? <div role="separator" key={"s" + index} /> :
        <button aria-checked={item.checked} disabled={!item.enabled} key={item.command}
          role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"} tabIndex={-1} type="button"
          onPointerMove={event => { if (document.activeElement !== event.currentTarget) event.currentTarget.focus({ preventScroll: true }); }}
          onClick={() => invoke(item.command)}>
          <span>{item.label}</span>
          {item.accelerator ? <kbd>{formatWindowsMenuShortcut(item.accelerator)}</kbd> : null}
        </button>)}
    </div>, document.body) : null}
  </>;
}

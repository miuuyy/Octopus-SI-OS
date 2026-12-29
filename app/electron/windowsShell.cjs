"use strict";

const { randomUUID } = require("node:crypto");
const { mainTranslate } = require("../shared/i18n/messages.ts");

const WINDOWS_APP_ID = "com.octopus.os";
const NEW_WINDOW_ARGUMENT = "--octopus-new-window";
const CAPTION_HEIGHT = 36;
const MENU_KEYS = new Map([["KeyF", "File"], ["KeyE", "Edit"], ["KeyV", "View"], ["KeyH", "Help"]]);

function windowFrame({ release, nativeTheme, systemPreferences, translucent, zoom, overlay }) {
  const [major, , build] = release.split(".").map(Number);
  const supportsMaterial = major > 10 || (major === 10 && build >= 22621);
  const contrast = nativeTheme.inForcedColorsMode || nativeTheme.shouldUseHighContrastColors;
  const dark = nativeTheme.shouldUseDarkColors;
  const solid = contrast ? systemPreferences.getColor("window") : dark ? "#171717" : "#f7f7f7";
  const mica = supportsMaterial && overlay && translucent && !contrast && !nativeTheme.prefersReducedTransparency;
  return {
    backgroundColor: mica ? "#00000000" : solid,
    ...(supportsMaterial ? { backgroundMaterial: mica ? "mica" : "none" } : {}),
    titleBarStyle: overlay ? "hidden" : "default",
    ...(overlay ? { titleBarOverlay: {
      height: Math.round(CAPTION_HEIGHT * zoom),
      color: contrast ? solid : "#00000000",
      symbolColor: contrast ? systemPreferences.getColor("window-text") : dark ? "#f5f5f5" : "#191919",
    } } : {}),
  };
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function intersection(a, b) {
  return Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
}

function validRect(bounds) {
  return bounds && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)
    && bounds.width > 0 && bounds.height > 0;
}

function placeOnDisplay(state, displays, primary, minimum) {
  const prior = state.bounds;
  const previous = state.workArea;
  const display = displays.find((entry) => state.displayId !== undefined && entry.id === state.displayId)
    ?? (validRect(prior) ? displays.reduce((best, entry) =>
      intersection(prior, entry.workArea) > intersection(prior, best.workArea) ? entry : best, primary) : primary);
  const area = display.workArea;
  const minWidth = Math.min(area.width, minimum.width);
  const minHeight = Math.min(area.height, minimum.height);
  const width = clamp(prior.width, minWidth, area.width);
  const height = clamp(prior.height, minHeight, area.height);
  function position(axis, dimension, size) {
    const start = area[axis], travel = area[dimension] - size;
    if (!validRect(prior)) return Math.round(start + travel / 2);
    if (validRect(previous) && (previous[axis] !== start || previous[dimension] !== area[dimension])) {
      const oldTravel = previous[dimension] - prior[dimension];
      const fraction = oldTravel > 0 ? (prior[axis] - previous[axis]) / oldTravel : 0.5;
      return clamp(start + travel * fraction, start, start + travel);
    }
    return clamp(prior[axis], start, start + travel);
  }
  return {
    ...state,
    bounds: { width, height, x: position("x", "width", width), y: position("y", "height", height) },
    minWidth, minHeight,
  };
}

function reconcileDisplays(win, screen, minimum) {
  if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
  const bounds = win.getBounds();
  const displays = screen.getAllDisplays();
  const placed = placeOnDisplay({ bounds }, displays, screen.getPrimaryDisplay(), minimum);
  const [width, height] = win.getMinimumSize();
  if (width !== placed.minWidth || height !== placed.minHeight) win.setMinimumSize(placed.minWidth, placed.minHeight);
  if (win.isMaximized() || win.isSnapped()) return;
  const caption = { ...bounds, height: Math.min(CAPTION_HEIGHT, bounds.height) };
  const accessible = displays.some(({ workArea }) =>
    intersection(caption, workArea) >= 160 * 24 && bounds.width <= workArea.width && bounds.height <= workArea.height);
  if (!accessible) win.setBounds(placed.bounds);
}

const PAGE_COMMANDS = new Set(["new_workspace_tab", "focus_browser_address", "previous_surface", "next_surface", "open_settings", "open_command_menu"]);

function browserShortcuts(shortcuts) {
  const commands = new Map();
  for (const [command, values] of Object.entries(shortcuts)) {
    if (!PAGE_COMMANDS.has(command) || !Array.isArray(values)) continue;
    for (const value of values) if (typeof value === "string") commands.set(value, command);
  }
  return commands;
}

function browserInput(event, input, page) {
  if (input.type !== "keyDown" || input.meta || input.alt && input.control) return;
  const { win, contents, id } = page;
  if (input.alt && !input.shift && ["ArrowLeft", "ArrowRight"].includes(input.code)) {
    event.preventDefault();
    const history = contents.navigationHistory;
    if (input.code === "ArrowLeft" && history.canGoBack()) history.goBack();
    if (input.code === "ArrowRight" && history.canGoForward()) history.goForward();
    return;
  }
  let action;
  if (!input.alt && !input.control && input.code === "F6") action = input.shift ? "focus-previous-pane" : "focus-next-pane";
  else if (input.control && input.code === "Tab") action = input.shift ? "previous-tab" : "next-tab";
  else if (input.control && !input.shift && input.code === "KeyW") action = "close-tab";
  else {
    const shortcut = [input.control && "Mod", input.alt && "Alt", input.shift && "Shift", input.code].filter(Boolean).join("+");
    action = page.command(shortcut);
  }
  if (action) {
    event.preventDefault();
    win.webContents.focus();
    win.webContents.send("octopus:client-browser-shortcut", { id, action });
  } else if (!input.shift && !input.alt && input.code === (input.control ? "KeyR" : "F5")) {
    event.preventDefault();
    contents.reload();
  } else if (input.control) {
    page.zoom(event, input);
  }
}

function bindWindowsInput(win, { menu, newWindow, navigate, page }) {
  const contents = page ? page.contents : win.webContents;
  let altAlone = false;
  const reset = () => { altAlone = false; };
  const mouse = (_event, input) => {
    if (input.type === "mouseDown") reset();
  };
  const keyboard = (event, input) => {
    const altReleased = input.type === "keyUp" && input.code === "AltLeft" && altAlone;
    const plain = !input.shift && !input.control && !input.meta && !input.isComposing && !input.isAutoRepeat;
    altAlone = input.type === "keyDown" && plain && input.code === "AltLeft";
    if (input.isComposing || input.isAutoRepeat) return;
    if (page) {
      if (!input.control && !input.alt && !altReleased && !["F5", "F6", "F10", "F11"].includes(input.code)) return;
      if (!page.active()) return;
    }
    const group = input.alt && input.type === "keyDown" && MENU_KEYS.get(input.code);
    if (plain && (group || altReleased || (!input.alt && input.type === "keyDown" && input.code === "F10"))) {
      event.preventDefault();
      if (page) win.webContents.focus();
      menu(win, group || null, contents);
    } else if (input.type === "keyDown" && !input.alt && !input.meta && input.control && input.shift && input.code === "KeyN") {
      event.preventDefault();
      newWindow(win);
    } else if (input.type === "keyDown" && !input.alt && plain && input.code === "F11") {
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
    } else if (page) {
      browserInput(event, input, page);
    }
  };
  contents.on("before-mouse-event", mouse);
  contents.on("before-input-event", keyboard);
  if (page) {
    contents.on("blur", reset);
    return () => {
      contents.removeListener("blur", reset);
      contents.removeListener("before-mouse-event", mouse);
      contents.removeListener("before-input-event", keyboard);
    };
  }
  win.on("blur", reset);
  win.on("app-command", (event, command) => {
    reset();
    if (command === "browser-backward" || command === "browser-forward") {
      if (navigate(win, command === "browser-backward" ? "back" : "forward")) event.preventDefault();
    }
  });
}

function createApplicationMenu({ template, authenticated, owner }) {
  const snapshots = new WeakMap();
  const editTargets = new WeakMap();

  function clear(win) {
    snapshots.delete(win);
    editTargets.delete(win);
  }
  function activate(win, group, target) {
    if (target === win.webContents) editTargets.delete(win);
    else editTargets.set(win, target);
    win.webContents.send("octopus:windows-menu-activate", group);
  }
  function snapshot(event) {
    const win = owner(event);
    if (!win?.isFocused()) throw new Error("The application menu needs the focused client window.");
    const target = editTargets.get(win) ?? win.webContents;
    clear(win);
    const id = randomUUID();
    const commands = new Map();
    const groups = {};
    for (const { label, submenu } of template(win, target)) {
      groups[label] = submenu.map(item => {
        if (item.type === "separator") return { type: "separator" };
        if (!item.label || typeof item.click !== "function") throw new Error("Missing Windows menu command.");
        const command = commands.size;
        commands.set(command, item);
        return { type: "command", command, label: item.label, enabled: item.enabled !== false,
          checked: item.checked, accelerator: item.accelerator };
      });
    }
    snapshots.set(win, { id, commands, token: authenticated(win), frame: event.senderFrame });
    return { id, groups };
  }
  function finish(event, id, command) {
    const win = owner(event);
    const current = snapshots.get(win);
    if (command === null && current?.id !== id) return;
    if (!current || current.id !== id) throw new Error("The application menu has changed.");
    snapshots.delete(win);
    if (command === null) return;
    const item = current.commands.get(command);
    if (!win.isFocused() || current.frame !== event.senderFrame || current.token !== authenticated(win) || !item || item.enabled === false) {
      throw new Error("This menu command is unavailable.");
    }
    item.click();
  }
  return { activate, clear, snapshot, finish };
}

function unreadIcon(nativeImage, systemPreferences) {
  const color = systemPreferences.getColor("highlight");
  const rgb = [5, 3, 1].map((i) => Number.parseInt(color.slice(i, i + 2), 16));
  const outline = systemPreferences.getColor("highlight-text");
  const border = [5, 3, 1].map((i) => Number.parseInt(outline.slice(i, i + 2), 16));
  const size = 32;
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; ++y) {
    for (let x = 0; x < size; ++x) {
      const distance = Math.hypot(x - 15.5, y - 15.5);
      const opacity = Math.max(0, Math.min(1, 15.5 - distance));
      const i = (y * size + x) * 4;
      const channels = distance <= 11.5 ? rgb : border;
      for (let j = 0; j < 3; ++j) pixels[i + j] = Math.round(channels[j] * opacity);
      pixels[i + 3] = Math.round(255 * opacity);
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: 2 });
}

function createWindowsShell({ app, Tray, Menu, Notification, nativeImage, nativeTheme, systemPreferences, screen, iconPath, executable,
  entries, selected, focus, show, newWindow, authenticated, dispatch, refresh, minimum, report,
  translate = (key, params) => mainTranslate("en", key, params) }) {
  const tray = new Tray(iconPath);
  let owner = null;
  let unread = 0;
  let refreshTimer;
  const notifications = new Set();
  function showNotification(win, token, request) {
    if (!Notification.isSupported()) return Promise.resolve(false);
    if (typeof request?.title !== "string" || !request.title.trim() || typeof request.body !== "string" || typeof request.silent !== "boolean") {
      throw new Error("A desktop notification needs a title, body and sound preference.");
    }
    const toast = new Notification({ title: request.title.slice(0, 256), body: request.body.slice(0, 1024), silent: request.silent });
    return new Promise((resolve, reject) => {
      function finish(activate, error) {
        if (!notifications.delete(item)) return;
        clearTimeout(timer);
        if (error) { reject(error); return; }
        const clicked = activate && authenticated(win) === token;
        if (clicked) focus(win);
        resolve(clicked);
      }
      const item = { win, cancel() { finish(false); toast.close(); } };
      const timer = setTimeout(item.cancel, 15 * 60_000);
      timer.unref();
      if (notifications.size >= 32) notifications.values().next().value.cancel();
      notifications.add(item);
      toast.once("click", () => finish(true));
      toast.once("close", () => finish(false));
      toast.once("failed", (_event, message) => finish(false, new Error(message)));
      try { toast.show(); } catch (error) { finish(false, error); }
    });
  }
  function syncBadge() {
    const label = unread === 1 ? translate("menu.tray.unreadOne") : translate("menu.tray.unreadMany", { count: unread });
    tray.setToolTip(unread ? "Octopus · " + label : "Octopus");
    if (!owner || owner.isDestroyed()) return;
    owner.setOverlayIcon(unread ? unreadIcon(nativeImage, systemPreferences) : null, unread ? label : "");
    owner.setThumbnailToolTip(unread ? "Octopus · " + label : "Octopus");
  }
  function setUnread(win, count) {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid unread count.");
    if (owner === win && count === unread) return;
    owner = win;
    unread = count;
    syncBadge();
  }
  function clear(win) {
    for (const item of notifications) if (item.win === win) item.cancel();
    if (win !== owner) return;
    setUnread(win, 0);
    owner = null;
  }
  function contextMenu() {
    const source = selected();
    const token = authenticated(source);
    const command = (label, id) => ({
      label, enabled: Boolean(token), click() {
        if (token && authenticated(source) === token) {
          focus(source);
          dispatch(source, id);
        }
      },
    });
    tray.popUpContextMenu(Menu.buildFromTemplate([
      { label: translate("menu.tray.show"), click: show },
      { label: translate("menu.tray.newWindow"), enabled: Boolean(token), click: () => newWindow(source) },
      command(translate("menu.tray.newTask"), "new_chat"),
      command(translate("menu.tray.openHome"), "open_voice"),
      { type: "separator" },
      command(translate("menu.tray.settings"), "open_settings"),
      { label: translate("menu.tray.exit"), click: () => app.quit() },
    ]));
  }
  function syncJumpList() {
    if (!app.isPackaged) return;
    if (!app.setUserTasks([{
      program: executable, arguments: NEW_WINDOW_ARGUMENT, iconPath: executable,
      iconIndex: 0, title: translate("menu.tray.jumpListNewWindowTitle"),
      description: translate("menu.tray.jumpListNewWindowDescription"),
    }])) report("Windows did not accept the Octopus Jump List.");
  }
  syncJumpList();
  tray.on("click", show);
  tray.on("right-click", contextMenu);
  syncBadge();
  function themeChanged() {
    for (const { win } of entries()) refresh(win);
    syncBadge();
  }
  function displaysChanged() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      for (const { win } of entries()) {
        reconcileDisplays(win, screen, minimum);
        refresh(win);
      }
    }, 250);
    refreshTimer.unref();
  }
  nativeTheme.on("updated", themeChanged);
  screen.on("display-removed", displaysChanged);
  screen.on("display-metrics-changed", displaysChanged);
  function dispose() {
    clearTimeout(refreshTimer);
    for (const item of notifications) item.cancel();
    nativeTheme.removeListener("updated", themeChanged);
    screen.removeListener("display-removed", displaysChanged);
    screen.removeListener("display-metrics-changed", displaysChanged);
    tray.destroy();
  }
  return {
    setUnread, clear, dispose, showNotification,
    refreshLanguage() {
      syncBadge();
      syncJumpList();
    },
  };
}

module.exports = {
  WINDOWS_APP_ID, NEW_WINDOW_ARGUMENT, windowFrame, placeOnDisplay, reconcileDisplays, browserShortcuts, bindWindowsInput, createApplicationMenu, createWindowsShell,
};

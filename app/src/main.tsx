import React from "react";
import ReactDOM from "react-dom/client";
import { WorkerPoolContextProvider, useWorkerPool } from "@pierre/diffs/react";
import PierreDiffWorker from "@pierre/diffs/worker/worker.js?worker";
import { App } from "./App";
import { WindowsApplicationFrame } from "./components/shell/WindowsApplicationMenu";
import { RendererFailureBoundary } from "./RendererFailureBoundary";
import { applyAppearance, useAppearance } from "./appearance";
import { I18nProvider } from "./i18n/I18nProvider";
import { applyDocumentLanguage } from "./i18n/language";
import { octopusDiffThemeName, registerOctopusDiffThemes } from "./components/settings/octopusDiffThemes";
import "./foundation.css";
import "./owned-utilities.css";
import "./octopus-owned-components.css";
import "katex/dist/katex.min.css";
import "./styles.css";
import "./theme.css";
import "./shell.css";
import "./windows.css";
import type { OctopusWindowState } from "./electron";
import "@xterm/xterm/css/xterm.css";

applyAppearance();
applyDocumentLanguage();

const pierreThemeRegistrationKey = Symbol.for("octopus.diff-themes.registered");
const pierreThemeRegistry = globalThis as typeof globalThis & { [pierreThemeRegistrationKey]?: boolean };
if (!pierreThemeRegistry[pierreThemeRegistrationKey]) {
  registerOctopusDiffThemes();
  pierreThemeRegistry[pierreThemeRegistrationKey] = true;
}

const pierreWorkerPoolOptions = {
  workerFactory: () => new PierreDiffWorker(),
};

const windowTransport = window.octopusTransport;
if (windowTransport) {
  const root = document.documentElement;
  const windows = windowTransport.platform === "win32";
  if (windows) {
    const reflectFocus = () => root.toggleAttribute("data-window-inactive", !document.hasFocus());
    reflectFocus();
    window.addEventListener("focus", reflectFocus);
    window.addEventListener("blur", reflectFocus);
  }
  let receivedState = false;
  const applyWindowState = (state: OctopusWindowState) => {
    receivedState = true;
    root.classList.toggle("electron-opaque", state.opaqueSurface);
    root.classList.toggle("electron-window-resizing", state.resizing);
    if (windows) {
      root.toggleAttribute("data-window-fullscreen", state.fullScreen);
      root.toggleAttribute("data-window-maximized", state.maximized);
    }
  };
  windowTransport.onWindowStateChanged(applyWindowState);
  void windowTransport.windowState().then((state) => {
    if (!receivedState) applyWindowState(state);
  });
} else {
  document.documentElement.classList.add("electron-opaque");
}

const WindowFrame = windowTransport?.windowsTitlebarOverlay ? WindowsApplicationFrame : React.Fragment;

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <RendererFailureBoundary>
      <I18nProvider>
        <PierreDiffWorkerProvider>
          <WindowFrame><App /></WindowFrame>
        </PierreDiffWorkerProvider>
      </I18nProvider>
    </RendererFailureBoundary>
  </React.StrictMode>,
);

function PierreDiffWorkerProvider({ children }: { children: React.ReactNode }) {
  const appearance = useAppearance();
  const theme = React.useMemo(() => ({
    dark: octopusDiffThemeName("dark", appearance.darkCodeTheme),
    light: octopusDiffThemeName("light", appearance.lightCodeTheme),
  }), [appearance.darkCodeTheme, appearance.lightCodeTheme]);
  const highlighterOptions = React.useMemo(() => ({ theme }), [theme]);
  return (
    <WorkerPoolContextProvider highlighterOptions={highlighterOptions} poolOptions={pierreWorkerPoolOptions}>
      <PierreDiffWorkerThemeSync theme={theme} />
      {children}
    </WorkerPoolContextProvider>
  );
}

function PierreDiffWorkerThemeSync({ theme }: { theme: { dark: string; light: string } }) {
  const pool = useWorkerPool();
  const [failure, setFailure] = React.useState<Error | null>(null);
  React.useEffect(() => {
    let active = true;
    setFailure(null);
    if (!pool) {
      setFailure(new Error("Pierre worker pool is unavailable."));
      return () => { active = false; };
    }
    void pool.setRenderOptions({ theme }).catch((error) => {
      if (active) setFailure(error instanceof Error ? error : new Error(String(error)));
    });
    return () => { active = false; };
  }, [pool, theme]);
  if (failure) throw failure;
  return null;
}

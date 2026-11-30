import { appToast } from "./toasts";

export type ClientBrowserState = {
  id: string; url: string; title: string; loading: boolean;
  canGoBack: boolean; canGoForward: boolean; error: string;
};
export type ClientBrowserRequest =
  | { action: "open"; url: string }
  | { action: "navigate"; id: string; url: string }
  | { action: "layout"; id: string; visible: boolean; bounds?: { x: number; y: number; width: number; height: number } }
  | { action: "state" | "close" | "back" | "forward" | "reload" | "stop"; id: string };
export const OPEN_WEB_LINK_EVENT = "octopus:open-web-link";

export function resolveClientBrowserAddress(value: string): string {
  const input = value.trim();
  if (!input) return "";
  if (input.length > 16384 || /[\u0000-\u001f\u007f]/u.test(input)) throw new Error("Invalid web address or search.");
  if (/^(?:[a-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|\/(?!\/))/iu.test(input)) {
    throw new Error("Enter a web address or search. Local files open in Files.");
  }

  const isNetworkPath = input.startsWith("//");
  const address = isNetworkPath ? input.slice(2) : input;
  const authority = address.split(/[/?#]/u, 1)[0];
  const hasPort = /^(?:\[[\da-f:.]+\]|[\p{L}\p{N}.-]+):\d+$/iu.test(authority);
  const scheme = /^[a-z][a-z\d+.-]*:/iu.exec(input)?.[0].toLowerCase();
  if (scheme && (!hasPort || scheme === "http:" || scheme === "https:")) {
    if (scheme !== "http:" && scheme !== "https:") throw new Error("Only HTTP and HTTPS web addresses can open here.");
    if (!/^https?:\/\/[^/\\\s]/iu.test(input)) throw new Error("Invalid web address.");
    return validateClientBrowserAddress(input).href;
  }

  const hasWebHost = /^(?:\[[\da-f:.]+\]|localhost|(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+\.?)$/iu.test(authority);
  if (isNetworkPath || (hasWebHost || hasPort) && !/[\s\\]/u.test(authority)) {
    if (!authority || /[\s\\]/u.test(authority)) throw new Error("Invalid web address.");
    const url = validateClientBrowserAddress(`https://${address}`);
    if (url.hostname === "localhost" || url.hostname.endsWith(".localhost")
      || /^127(?:\.\d+){3}$/u.test(url.hostname) || url.hostname === "0.0.0.0" || url.hostname === "[::1]") {
      url.protocol = "http:";
    }
    return url.href;
  }

  const search = new URL("https://www.google.com/search");
  search.searchParams.set("q", input);
  if (search.href.length > 16384) throw new Error("The search is too long.");
  return search.href;
}

function validateClientBrowserAddress(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Invalid web address.");
  }
  if (url.username || url.password) throw new Error("Web addresses cannot include sign-in credentials.");
  if (url.href.length > 16384) throw new Error("The web address is too long.");
  return url;
}

export function openWebLink(url: string) {
  const event = new CustomEvent(OPEN_WEB_LINK_EVENT, { cancelable: true, detail: { url } });
  if (window.dispatchEvent(event)) appToast.danger("The in-app browser is unavailable in this window.");
}

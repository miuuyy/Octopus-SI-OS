export type HomeWelcomePhase = "covered" | "revealing" | "arriving" | null;

const HOME_WELCOME_KEY = "octopus.home-welcome.v1";

export function requestHomeWelcome(): void {
  window.localStorage.setItem(HOME_WELCOME_KEY, "pending");
}

export function homeWelcomePending(): boolean {
  return new URLSearchParams(window.location.search).get("welcome") === "home"
    || window.localStorage.getItem(HOME_WELCOME_KEY) === "pending";
}

export function finishHomeWelcome(): void {
  window.localStorage.removeItem(HOME_WELCOME_KEY);
}

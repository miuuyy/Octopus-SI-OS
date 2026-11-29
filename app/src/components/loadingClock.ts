const HANDOFF_MS = 600;

let startedAt: number | null = null;
let visible = 0;
let releasedAt = -Infinity;

function startupLoaderStart(): number | null {
  const start = document.querySelector(".startup-loader__overlay")?.getAnimations?.()[0]?.startTime;
  return typeof start === "number" ? start : null;
}

export function loadingElapsedMs(): number {
  const now = performance.now();
  const startup = startupLoaderStart();
  if (startup !== null) {
    startedAt = startup;
    releasedAt = now;
  } else if (startedAt === null || (visible === 0 && now - releasedAt > HANDOFF_MS)) {
    startedAt = now;
    releasedAt = now;
  }
  return now - startedAt;
}

export function holdLoadingClock(): () => void {
  visible += 1;
  return () => {
    visible -= 1;
    releasedAt = performance.now();
  };
}

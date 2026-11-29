type FrameWatcher = (canvas: HTMLCanvasElement) => void;

const watchers = new Set<FrameWatcher>();
const painters = new Set<() => void>();

export function offerSceneFrames(requestFrame: () => void): () => void {
  painters.add(requestFrame);
  return () => { painters.delete(requestFrame); };
}

export function deliverSceneFrame(canvas: HTMLCanvasElement): void {
  for (const watcher of watchers) watcher(canvas);
}

export function watchSceneFrames(watcher: FrameWatcher): () => void {
  watchers.add(watcher);
  for (const requestFrame of painters) requestFrame();
  return () => { watchers.delete(watcher); };
}

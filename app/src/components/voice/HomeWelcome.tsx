import { useEffect, useRef, useState } from "react";
import { shouldReduceMotion } from "../../appearance";
import { readSceneParticlePalette } from "../../design-system/sceneParticlePalette";
import { OctopusLoadingState } from "../OctopusLoadingLogo";
import { watchSceneFrames } from "./sceneFrames";
import { useTranslate } from "../../i18n/I18nProvider";

const TEXT = "Welcome home";
const GLYPHS = [".", ":", "+t", "xsS", "%X&", "8@#"];
const ATLAS_CHARS = "0123456789" + GLYPHS.join("");
const TONES = 8;
const SLICES = 64;
const TRAIL = 28;
const GRAINS = 4;
const LOADER_SIZE = 56;
const LOADER_SECONDS = 1.1;
const READY_LIMIT_SECONDS = 9;
const DIGITS = "0123456789";
const LOADER_GRID = 20;
const DISSOLVE_SECONDS = 0.8;
const RELEASE_AT = 1.15;
const FLOW_SECONDS = 2;
const FLOW_SPREAD = 0.75;
const WRITTEN_AT = RELEASE_AT + FLOW_SECONDS + FLOW_SPREAD + 0.4;
const OPEN_AT = 5.7;
const OPEN_SECONDS = 3.6;
const REVEAL = 0.2;
const ARRIVE = 0.36;

type Props = { ready: boolean; onPhase: (phase: "revealing" | "arriving") => void; onDone: () => void };
type Point = { x: number; y: number };
type Cell = Point & { weight: number; seed: number };
type Body = { index: number; x: number; y: number; distance: number; nx: number; ny: number; lift: number; cover: number; seed: number };
type Drop = { body: Body; x: number; y: number; trail: Float32Array; wake: Float32Array; shores: Float32Array; part: number; leave: number; arrive: number };
type FrameBox = { left: number; top: number; width: number; height: number };
type Sea = { waves: HTMLCanvasElement; box: FrameBox; cover: Float32Array };
type Scene = {
  width: number;
  height: number;
  dpr: number;
  centerX: number;
  centerY: number;
  logo: HTMLCanvasElement;
  cells: Cell[];
  color: string;
  tones: string[];
  bodies: Body[];
  layer: HTMLCanvasElement;
  layerInk: CanvasRenderingContext2D;
  grain: number;
  textReach: number;
  reach: number;
  fontSize: number;
  drops: Drop[];
  cols: number;
  rows: number;
  density: Float32Array;
  spare: Float32Array;
  offing: Float32Array;
  farthest: number;
  sea: Sea | null;
  glint: number[];
  tide: HTMLCanvasElement;
  tideInk: CanvasRenderingContext2D;
  tidePixels: ImageData;
  surface: string;
  atlas: HTMLCanvasElement;
  atlasSize: number;
};

let loaderStart: number | null = null;
let morphStart: number | null = null;

export function HomeWelcome({ ready, onPhase, onDone }: Props) {
  const t = useTranslate();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [loading, setLoading] = useState(() => morphStart === null);
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const onPhaseRef = useRef(onPhase);
  onPhaseRef.current = onPhase;

  useEffect(() => {
    const root = rootRef.current;
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!root || !canvas || !context) {
      onDoneRef.current();
      return;
    }
    const reduceMotion = shouldReduceMotion();
    const image = new Image();
    const frame = sheet(1, 1);
    let frameBox: FrameBox | null = null;
    let reading: { scene: Scene; steps: Generator<undefined, Sea> } | null = null;
    let scene: Scene | null = null;
    let openedAt = Infinity;
    let raf = 0;
    let stopped = false;
    let phase = 0;
    const advance = (next: 1 | 2) => {
      if (phase >= next) return;
      phase = next;
      if (next === 2) root.style.pointerEvents = "none";
      onPhaseRef.current(next === 1 ? "revealing" : "arriving");
    };
    const seconds = () => performance.now() / 1000;
    loaderStart ??= seconds();
    const finish = () => {
      if (stopped) return;
      stopped = true;
      loaderStart = null;
      morphStart = null;
      advance(2);
      onDoneRef.current();
    };

    const render = () => {
      if (stopped || !scene) return;
      const now = seconds();
      if (morphStart === null) {
        const waited = now - (loaderStart ?? now);
        if (waited < LOADER_SECONDS || (!readyRef.current && waited < READY_LIMIT_SECONDS)) return;
        morphStart = now;
        setLoading(false);
      }
      const time = now - morphStart;
      if (openedAt === Infinity && time >= (reduceMotion ? 1.6 : OPEN_AT)) openedAt = time;
      const opening = Math.max(0, time - openedAt) / (reduceMotion ? 0.5 : OPEN_SECONDS);
      if (opening >= 1) {
        finish();
        return;
      }
      if (!reduceMotion && !scene.sea && frameBox && time >= WRITTEN_AT - 0.5) {
        if (reading?.scene !== scene) reading = { scene, steps: readSea(frame.canvas, frameBox, scene) };
        const step = reading.steps.next();
        if (step.done) {
          scene.sea = step.value;
          reading = null;
        }
      }
      if (openedAt !== Infinity && opening >= (reduceMotion ? 0 : REVEAL)) advance(1);
      if (openedAt !== Infinity && opening >= (reduceMotion ? 0 : ARRIVE)) advance(2);
      if (opening > 0) root.style.background = "transparent";
      if (reduceMotion) paintStill(context, scene, opening);
      else paint(context, scene, time, opening);
    };
    const loop = () => {
      render();
      if (!stopped) raf = requestAnimationFrame(loop);
    };
    const build = () => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1 || !image.naturalWidth) return;
      if (scene && Math.abs(scene.width - rect.width) < 0.5 && Math.abs(scene.height - rect.height) < 0.5) return;
      scene = compose(canvas, context, image, rect.width, rect.height);
      render();
    };
    const open = () => {
      if (openedAt === Infinity && morphStart !== null && scene) openedAt = Math.max(WRITTEN_AT, seconds() - morphStart);
    };
    const unwatch = watchSceneFrames((source) => {
      if (stopped || !scene || scene.sea || reading || reduceMotion || openedAt !== Infinity || !root.parentElement?.contains(source)) return;
      if (frame.canvas.width !== source.width || frame.canvas.height !== source.height) {
        frame.canvas.width = source.width;
        frame.canvas.height = source.height;
      }
      frame.ink.globalCompositeOperation = "copy";
      frame.ink.drawImage(source, 0, 0);
      const from = source.getBoundingClientRect();
      const to = canvas.getBoundingClientRect();
      frameBox = { left: from.left - to.left, top: from.top - to.top, width: from.width, height: from.height };
    });
    const resize = new ResizeObserver(build);
    resize.observe(canvas);
    window.addEventListener("keydown", open);
    root.addEventListener("pointerdown", open);
    image.onload = () => {
      if (stopped) return;
      build();
      raf = requestAnimationFrame(loop);
    };
    image.onerror = finish;
    image.src = "./octopus-logo.png";
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      resize.disconnect();
      unwatch();
      window.removeEventListener("keydown", open);
      root.removeEventListener("pointerdown", open);
    };
  }, []);

  return (
    <div aria-label={TEXT} className="home-welcome no-drag" ref={rootRef} role="img">
      {loading ? <OctopusLoadingState className="surface-content-loading-state" label={t("home.opening")} /> : null}
      <canvas aria-hidden="true" ref={canvasRef} />
    </div>
  );
}

function compose(canvas: HTMLCanvasElement, context: CanvasRenderingContext2D, image: HTMLImageElement, width: number, height: number): Scene {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  const style = getComputedStyle(canvas);
  const palette = readSceneParticlePalette();
  const ink = palette.darkSurface ? palette.color : palette.color.map((channel) => channel * 0.62);
  const color = ink.map(Math.round).join(",");
  const tones = Array.from({ length: TONES }, (_, tone) => {
    const mix = tone / (TONES - 1);
    return `rgb(${ink.map((channel) => Math.round(palette.darkSurface ? channel + (255 - channel) * mix : channel * (1.15 - mix * 0.55))).join(",")})`;
  });
  const centerX = width / 2;
  const centerY = height / 2;

  const oversample = 6;
  const span = LOADER_GRID * oversample;
  const mask = sheet(span, span);
  mask.ink.drawImage(image, 0, 0, span, span);
  const logoPixels = mask.ink.getImageData(0, 0, span, span).data;
  const points: Point[] = [];
  for (let at = 0; at < span * span; at += 1) {
    if (logoPixels[at * 4 + 3] > 100) points.push({ x: ((at % span + 0.5) / span - 0.5) * LOADER_SIZE, y: ((Math.floor(at / span) + 0.5) / span - 0.5) * LOADER_SIZE });
  }
  const cells: Cell[] = [];
  for (let row = 0; row < LOADER_GRID; row += 1) {
    for (let col = 0; col < LOADER_GRID; col += 1) {
      let covered = 0;
      for (let at = 0; at < oversample * oversample; at += 1) {
        const x = col * oversample + (at % oversample);
        const y = row * oversample + Math.floor(at / oversample);
        covered += logoPixels[(y * span + x) * 4 + 3];
      }
      const weight = covered / (oversample * oversample * 255);
      if (weight < 0.3) continue;
      cells.push({ x: ((col + 0.5) / LOADER_GRID - 0.5) * LOADER_SIZE, y: ((row + 0.5) / LOADER_GRID - 0.5) * LOADER_SIZE,
        weight, seed: hash(row * LOADER_GRID + col, 7) });
    }
  }
  const logo = sheet(LOADER_SIZE * dpr, LOADER_SIZE * dpr);
  if (!palette.darkSurface) logo.ink.filter = "brightness(0)";
  logo.ink.globalAlpha = palette.darkSurface ? 0.68 : 0.24;
  logo.ink.drawImage(image, 0, 0, logo.canvas.width, logo.canvas.height);

  const fontSize = Math.max(34, Math.min(width * 0.108, height * 0.25, 180));
  const grain = Math.max(2.5, Math.round(fontSize * 0.026 * dpr) / dpr);
  const bodies = embody(fontSize, style.fontFamily, grain, width, height);
  const textReach = bodies.reduce((reach, body) => Math.max(reach, body.distance), 1);
  const atlasSize = Math.ceil(grain * 3 * dpr);
  const atlas = sheet(atlasSize * ATLAS_CHARS.length, atlasSize);
  atlas.ink.font = `600 ${Math.round(atlasSize * 0.98)}px ui-monospace, "SF Mono", Menlo, monospace`;
  atlas.ink.textAlign = "center";
  atlas.ink.textBaseline = "middle";
  atlas.ink.fillStyle = `rgb(${color})`;
  [...ATLAS_CHARS].forEach((glyph, index) => atlas.ink.fillText(glyph, (index + 0.5) * atlasSize, atlasSize * 0.52));
  const layer = sheet(canvas.width, canvas.height);
  const cols = Math.ceil(width / grain);
  const rows = Math.ceil(height / grain);
  const drops = release(bodies, points, centerX, centerY, textReach, fontSize);
  const swell = grain * 3;
  const tideCols = Math.ceil(width / swell);
  const tideRows = Math.ceil(height / swell);
  const offing = new Float32Array(tideCols * tideRows);
  for (let at = 0; at < offing.length; at += 1) {
    const x = ((at % tideCols) + 0.5) * swell;
    const y = (Math.floor(at / tideCols) + 0.5) * swell;
    offing[at] = Math.hypot(Math.max(0, Math.abs(x - centerX) - textReach * 0.8), Math.max(0, Math.abs(y - centerY) - fontSize * 0.2)) + (flow(x / 110, y / 110) - 0.5) * 150;
  }
  const tide = sheet(tideCols, tideRows);

  return {
    width, height, dpr, centerX, centerY, cells, logo: logo.canvas, color, tones, bodies,
    layer: layer.canvas, layerInk: layer.ink, grain, textReach,
    reach: Math.hypot(width, height) / 2,
    fontSize, drops, cols, rows, offing, farthest: offing.reduce((far, value) => Math.max(far, value), 0), sea: null, glint: [...ink],
    density: new Float32Array(cols * rows),
    spare: new Float32Array(cols * rows),
    tide: tide.canvas, tideInk: tide.ink, tidePixels: tide.ink.createImageData(tideCols, tideRows),
    surface: style.color,
    atlas: atlas.canvas, atlasSize,
  };
}

function paint(context: CanvasRenderingContext2D, scene: Scene, time: number, opening: number) {
  const { width, height } = scene;
  context.globalCompositeOperation = "source-over";
  context.globalAlpha = 1;
  context.clearRect(0, 0, width, height);
  if (opening > 0) uncover(context, scene, opening);
  paintLoader(context, scene, time);
  if (time > RELEASE_AT && (time < WRITTEN_AT || opening > 0)) paintInk(context, scene, time, opening);
  if (opening > 0) {
    paintSea(context, scene, opening);
    paintCrossing(context, scene, opening);
  }
  if (time > RELEASE_AT && opening < 0.4) paintWords(context, scene, time, opening);
}

function release(bodies: Body[], cells: Point[], centerX: number, centerY: number, textReach: number, fontSize: number): Drop[] {
  const sources = sliced(cells, (cell) => cell);
  return sliced(bodies, (body) => body).flatMap((column, at) => column.flatMap((body, rank) => {
    const source = sources[at][Math.floor((rank / column.length) * sources[at].length)];
    if (!source) return [];
    const away = Math.abs(body.x - centerX) / textReach;
    const leave = RELEASE_AT + body.seed * 0.06;
    return [{
      body,
      x: centerX + source.x + (hash(body.index, 37) - 0.5) * 1.2,
      y: centerY + source.y + (hash(body.index, 41) - 0.5) * 1.2,
      trail: wander(body, centerX, centerY, fontSize, 40, 1.85),
      wake: wander(body, centerX, centerY, fontSize, 97, 2.5),
      shores: new Float32Array(GRAINS * 3),
      part: flow((body.x - centerX) / (fontSize * 1.1) + 60, (body.y - centerY) / (fontSize * 1.1) + 60) * 0.07 + away * 0.03,
      leave,
      arrive: leave + FLOW_SECONDS + (away * 0.92 + hash(body.index, 43) * 0.08) * FLOW_SPREAD,
    }];
  }));
}

function sliced<T>(items: T[], at: (item: T) => Point): T[][] {
  const across = [...items].sort((left, right) => at(left).x - at(right).x);
  return Array.from({ length: SLICES }, (_, slice) => across
    .slice(Math.floor((slice / SLICES) * across.length), Math.floor(((slice + 1) / SLICES) * across.length))
    .sort((upper, lower) => at(upper).y - at(lower).y));
}

function* readSea(frame: HTMLCanvasElement, box: FrameBox, scene: Scene): Generator<undefined, Sea> {
  const across = Math.round(box.width);
  const down = Math.round(box.height);
  const waves = sheet(across, down);
  waves.ink.imageSmoothingQuality = "high";
  waves.ink.drawImage(frame, 0, 0, across, down);
  const image = waves.ink.getImageData(0, 0, across, down);
  const { data } = image;
  yield;
  const base = [0, 1, 2].map((channel) => {
    const counts = new Uint32Array(256);
    for (let at = channel; at < data.length; at += 52) counts[data[at]] += 1;
    return counts.indexOf(Math.max(...counts));
  });
  const contrast = (at: number) => Math.abs(data[at] - base[0]) + Math.abs(data[at + 1] - base[1]) + Math.abs(data[at + 2] - base[2]);
  const { cols, rows, grain, glint } = scene;
  const cover = new Float32Array(cols * rows);
  const scaleX = box.width / across;
  const scaleY = box.height / down;
  for (let y = 0; y < down; y += 1) {
    if (y % 60 === 59) yield;
    const row = Math.floor((box.top + y * scaleY) / grain);
    for (let x = 0; x < across; x += 1) {
      const at = (y * across + x) * 4;
      const seen = contrast(at);
      const col = Math.floor((box.left + x * scaleX) / grain);
      if (col >= 0 && col < cols && row >= 0 && row < rows) cover[row * cols + col] += seen;
      data[at] = glint[0];
      data[at + 1] = glint[1];
      data[at + 2] = glint[2];
      data[at + 3] = seen < 3 ? 0 : Math.min(190, seen * 4.5);
    }
  }
  waves.ink.putImageData(image, 0, 0);
  diffuse(cover, scene.spare, cols, 1, rows - 1, 1);
  diffuse(cover, scene.spare, cols, 1, rows - 1, 1);
  yield;
  const ordered = Float32Array.from(cover).sort();
  const bright = Math.max(1e-6, ordered[Math.floor(ordered.length * 0.93)]);
  for (let at = 0; at < cover.length; at += 1) cover[at] = Math.min(1.6, cover[at] / bright);
  yield;
  settle(scene, cover);
  return { waves: waves.canvas, box, cover };
}

function settle(scene: Scene, cover: Float32Array) {
  const { drops, cols, rows, grain, farthest, offing, tide } = scene;
  const wanted = drops.length * GRAINS;
  let total = 0;
  for (const value of cover) total += value > 0.12 ? value : 0;
  const landings: { x: number; y: number; away: number }[] = [];
  let owed = 0;
  for (let at = 0; at < cols * rows; at += 1) {
    if (cover[at] <= 0.12) continue;
    owed += (cover[at] / total) * wanted;
    while (owed >= 1) {
      owed -= 1;
      const seed = landings.length;
      const x = ((at % cols) + hash(seed, 61)) * grain;
      const y = (Math.floor(at / cols) + hash(seed, 67)) * grain;
      const swell = Math.min(tide.height - 1, Math.floor(y / (grain * 3))) * tide.width + Math.min(tide.width - 1, Math.floor(x / (grain * 3)));
      landings.push({ x, y, away: Math.max(0, offing[swell]) / farthest });
    }
  }
  const travellers = drops.flatMap((drop) => Array.from({ length: GRAINS }, (_, grainAt) => ({ drop, grainAt, x: drop.body.x + grainAt * 0.01, y: drop.body.y })));
  const shores = sliced(landings, (landing) => landing);
  sliced(travellers, (traveller) => traveller).forEach((column, at) => column.forEach(({ drop, grainAt }, rank) => {
    const landing = shores[at][Math.floor((rank / column.length) * shores[at].length)];
    drop.shores.set(landing ? [landing.x, landing.y, landing.away] : [drop.body.x, drop.body.y, 1], grainAt * 3);
  }));
}

function paintCrossing(context: CanvasRenderingContext2D, scene: Scene, opening: number) {
  const calm = 1 - smooth(0.5, 0.8, opening);
  if (!scene.sea || calm <= 0) return;
  for (let tone = 0; tone < GRAINS; tone += 1) {
    context.fillStyle = scene.tones[Math.max(0, 2 - tone)];
    for (const drop of scene.drops) {
      const away = drop.shores[tone * 3 + 2];
      const start = drop.part * 0.6 + 0.05;
      const span = 0.24 + away * 0.28;
      const gone = Math.max(0, Math.min(1, (opening - start) / span));
      const melted = 1 - smooth(start + span * 0.62, start + span * 1.2, opening);
      const shown = smooth(0.08, 0.4, gone);
      if (shown <= 0) continue;
      const ahead = Math.min(TRAIL - 0.001, gone * 0.75 * TRAIL);
      const step = Math.floor(ahead);
      const blend = ahead - step;
      const wakeX = drop.wake[step * 2] * (1 - blend) + drop.wake[step * 2 + 2] * blend;
      const wakeY = drop.wake[step * 2 + 1] * (1 - blend) + drop.wake[step * 2 + 3] * blend;
      const joined = quintic(gone);
      const scatter = (hash(drop.body.index, 83 + tone) - 0.5) * scene.grain;
      const x = wakeX + scatter + (drop.shores[tone * 3] - wakeX - scatter) * joined;
      const y = wakeY + scatter + (drop.shores[tone * 3 + 1] - wakeY - scatter) * joined;
      const size = 1.9 - 0.7 * joined;
      context.globalAlpha = shown * calm * melted * (0.4 - 0.16 * joined);
      context.fillRect(x - size / 2, y - size / 2, size, size);
    }
  }
  context.globalAlpha = 1;
}

function drift(drop: Drop, scene: Scene, opening: number): { gone: number; x: number; y: number } {
  const gone = Math.max(0, Math.min(1, (opening - drop.part) / (0.8 - drop.part)));
  const ahead = Math.min(TRAIL - 0.001, gone * TRAIL);
  const step = Math.floor(ahead);
  const blend = ahead - step;
  const x = drop.wake[step * 2] * (1 - blend) + drop.wake[step * 2 + 2] * blend;
  const y = drop.wake[step * 2 + 1] * (1 - blend) + drop.wake[step * 2 + 3] * blend;
  return { gone, x: scene.centerX + (x - scene.centerX) * (1 + gone * gone * 0.16), y: scene.centerY + (y - scene.centerY) * (1 + gone * gone * 1.1) };
}

function waveFront(scene: Scene, opening: number): number {
  const t = Math.min(1, opening / 0.6);
  return -90 + (scene.farthest + 420) * (0.35 * t + 0.65 * t * t * (3 - 2 * t));
}

function paintSea(context: CanvasRenderingContext2D, scene: Scene, opening: number) {
  const { sea, offing, tidePixels, layer, layerInk: ink, dpr } = scene;
  if (!sea) return;
  const front = waveFront(scene, opening);
  const calm = 1 - smooth(0.3, 0.8, opening);
  if (calm <= 0) return;
  for (let at = 0; at < offing.length; at += 1) {
    const behind = front - offing[at];
    tidePixels.data[at * 4 + 3] = behind <= 0 ? 0 : smooth(0, 150, behind) * Math.exp(-Math.max(0, behind - 90) / 190) * 255;
  }
  scene.tideInk.putImageData(tidePixels, 0, 0);
  ink.setTransform(1, 0, 0, 1, 0, 0);
  ink.globalAlpha = 1;
  ink.globalCompositeOperation = "source-over";
  ink.clearRect(0, 0, layer.width, layer.height);
  ink.setTransform(dpr, 0, 0, dpr, 0, 0);
  ink.drawImage(sea.waves, sea.box.left, sea.box.top, sea.box.width, sea.box.height);
  ink.globalCompositeOperation = "destination-in";
  ink.drawImage(scene.tide, 0, 0, scene.tide.width * scene.grain * 3, scene.tide.height * scene.grain * 3);
  ink.globalCompositeOperation = "source-over";
  context.globalAlpha = calm;
  context.drawImage(layer, 0, 0, scene.width, scene.height);
  context.globalAlpha = 1;
}

function wander(body: Body, centerX: number, centerY: number, fontSize: number, field: number, length: number): Float32Array {
  const trail = new Float32Array((TRAIL + 1) * 2);
  const scale = 1 / (fontSize * 1.15);
  const step = (fontSize * length) / TRAIL;
  let x = body.x;
  let y = body.y;
  trail[0] = x;
  trail[1] = y;
  for (let at = 1; at <= TRAIL; at += 1) {
    const u = (x - centerX) * scale + field;
    const v = (y - centerY) * scale + field + at * 0.025;
    const here = potential(u, v);
    const strength = smooth(0, 7, at);
    x += ((potential(u, v + 0.06) - here) / 0.06) * step * strength;
    y -= ((potential(u + 0.06, v) - here) / 0.06) * step * strength;
    trail[at * 2] = x;
    trail[at * 2 + 1] = y;
  }
  return trail;
}

function uncover(context: CanvasRenderingContext2D, scene: Scene, opening: number) {
  const { width, height, offing, tidePixels } = scene;
  const data = tidePixels.data;
  const front = waveFront(scene, opening);
  for (let at = 0; at < offing.length; at += 1) data[at * 4 + 3] = smooth(-20, 260, front - offing[at]) * 255;
  scene.tideInk.putImageData(tidePixels, 0, 0);
  context.fillStyle = scene.surface;
  context.fillRect(0, 0, width, height);
  context.globalCompositeOperation = "destination-out";
  context.drawImage(scene.tide, 0, 0, scene.tide.width * scene.grain * 3, scene.tide.height * scene.grain * 3);
  context.globalCompositeOperation = "source-over";
}

function paintInk(context: CanvasRenderingContext2D, scene: Scene, time: number, opening: number) {
  const { density, cols, rows, grain } = scene;
  density.fill(0);
  scene.spare.fill(0);
  let first = rows;
  let last = 0;
  for (const drop of scene.drops) {
    let x: number;
    let y: number;
    let mass: number;
    if (opening > 0) {
      const place = drift(drop, scene, opening);
      if (place.gone <= 0) continue;
      x = place.x;
      y = place.y;
      mass = smooth(0, 0.1, place.gone) * (1 - smooth(0.25, 0.85, place.gone));
      if (mass <= 0) continue;
    } else {
      if (time <= drop.leave - 0.25 || time >= drop.arrive + 0.35) continue;
      const t = Math.max(0, Math.min(1, (time - drop.leave) / (drop.arrive - drop.leave)));
      const back = (1 - smooth(0.05, 1, t)) * TRAIL;
      const step = Math.min(TRAIL - 1, Math.floor(back));
      const blend = back - step;
      const cloudX = drop.trail[step * 2] * (1 - blend) + drop.trail[step * 2 + 2] * blend;
      const cloudY = drop.trail[step * 2 + 1] * (1 - blend) + drop.trail[step * 2 + 3] * blend;
      const burst = Math.min(1, t / 0.62);
      const opened = (quintic(burst) * 0.55 + (1 - (1 - burst) ** 2.2) * 0.45) * smooth(0, 0.16, t);
      x = drop.x + (cloudX - drop.x) * opened;
      y = drop.y + (cloudY - drop.y) * opened;
      mass = smooth(drop.leave - 0.25, drop.leave, time) * (1 - smooth(drop.arrive + 0.05, drop.arrive + 0.35, time));
    }
    const gx = x / grain - 0.5;
    const gy = y / grain - 0.5;
    const col = Math.floor(gx);
    const row = Math.floor(gy);
    if (col < 1 || row < 1 || col >= cols - 2 || row >= rows - 2) continue;
    first = Math.min(first, row);
    last = Math.max(last, row);
    const fx = gx - col;
    const fy = gy - row;
    const at = row * cols + col;
    density[at] += (1 - fx) * (1 - fy) * mass;
    density[at + 1] += fx * (1 - fy) * mass;
    density[at + cols] += (1 - fx) * fy * mass;
    density[at + cols + 1] += fx * fy * mass;
  }
  first = Math.max(1, first - 7);
  last = Math.min(rows - 1, last + 9);
  const haze = opening > 0 ? smooth(0.05, 0.3, opening) : smooth(RELEASE_AT + 0.1, RELEASE_AT + 0.6, time) * (1 - smooth(RELEASE_AT + FLOW_SECONDS * 0.75, WRITTEN_AT - 0.2, time));
  diffuse(density, scene.spare, cols, first, last, 0.35 + haze * 0.65);
  diffuse(density, scene.spare, cols, first, last, haze);
  diffuse(density, scene.spare, cols, first, last, haze * 0.7);
  if (opening > 0.2) {
    diffuse(density, scene.spare, cols, first, last, smooth(0.2, 0.4, opening));
    diffuse(density, scene.spare, cols, first, last, smooth(0.3, 0.5, opening));
    diffuse(density, scene.spare, cols, first, last, smooth(0.35, 0.55, opening));
  }
  const bound = scene.sea ? smooth(0.1, 0.42, opening) : 0;
  const speck = 1 - 0.55 * bound;
  const cover = scene.sea?.cover;
  const tile = grain - Math.max(0.4, grain * 0.12);
  const { layer, layerInk: ink, dpr } = scene;
  ink.setTransform(1, 0, 0, 1, 0, 0);
  ink.globalCompositeOperation = "source-over";
  ink.clearRect(0, 0, layer.width, layer.height);
  ink.setTransform(dpr, 0, 0, dpr, 0, 0);
  for (let row = first; row < last; row += 1) {
    for (let col = 1; col < cols - 1; col += 1) {
      const at = row * cols + col;
      const raw = cover ? density[at] * (1 - bound + bound * Math.min(1, 0.05 + cover[at])) : density[at];
      if (raw < 0.012) continue;
      const body = 1 - Math.exp(-raw * 1.5);
      const slopeX = density[at - 1] - density[at + 1];
      const slopeY = density[at - cols] - density[at + cols];
      const lean = (slopeX * 0.4 + slopeY * 0.8) / (0.35 + Math.hypot(slopeX, slopeY));
      const value = Math.max(0.02, Math.min(1, body * (0.7 + lean * 0.42)));
      const level = Math.min(GLYPHS.length - 1, Math.floor(value * GLYPHS.length * 0.999));
      const x = (col + 0.5 + (hash(at, 71) - 0.5) * bound) * grain;
      const y = (row + 0.5 + (hash(at, 73) - 0.5) * bound) * grain;
      if (level >= 2) {
        ink.globalCompositeOperation = "source-over";
        ink.globalAlpha = level >= 3 ? 0.34 + value * 0.6 : value * 0.5;
        ink.fillStyle = scene.tones[Math.round(smooth(0.3, 0.95, value) * (TONES - 1))];
        ink.fillRect(x - (tile * speck) / 2, y - (tile * speck) / 2, tile * speck, tile * speck);
      }
      const knockout = level >= 3;
      ink.globalCompositeOperation = knockout ? "destination-out" : "source-over";
      const set = GLYPHS[level];
      const glyph = level < 2 ? digit(hash(at, 23), time * 5) : ATLAS_CHARS.indexOf(set[Math.floor(hash(at, Math.floor(time * 5 + hash(at, 3) * 4)) * set.length)]);
      stamp(ink, scene, glyph, x, y, knockout ? 0.65 : Math.min(0.9, body * 1.5) * (1 - bound * 0.35), grain * speck);
    }
  }
  ink.globalCompositeOperation = "source-over";
  context.globalAlpha = smooth(RELEASE_AT - 0.1, RELEASE_AT + 0.25, time) * (1 - 0.35 * smooth(0.1, 0.42, opening)) * (1 - (scene.sea ? smooth(0.14, 0.42, opening) : smooth(0.36, 0.64, opening)));
  context.drawImage(layer, 0, 0, scene.width, scene.height);
}

function diffuse(field: Float32Array, spare: Float32Array, cols: number, first: number, last: number, amount: number) {
  if (amount <= 0.01) return;
  const keep = 1 - amount * 0.5;
  const pass = (from: Float32Array, to: Float32Array, step: number) => {
    for (let at = cols * Math.max(1, first); at < cols * last; at += 1) to[at] = from[at] * keep + (from[at - step] + from[at + step]) * amount * 0.25;
  };
  pass(field, spare, 1);
  pass(spare, field, cols);
}

function potential(u: number, v: number): number {
  return noise(u, v) + noise(u * 2.2 + 5, v * 2.2 + 8) * 0.2;
}

function paintLoader(context: CanvasRenderingContext2D, scene: Scene, time: number) {
  if (time > RELEASE_AT + 0.5) return;
  const { centerX, centerY } = scene;
  const solid = 1 - smooth(0.1, DISSOLVE_SECONDS * 0.8, time);
  if (solid > 0) {
    context.globalAlpha = solid;
    context.drawImage(scene.logo, centerX - LOADER_SIZE / 2, centerY - LOADER_SIZE / 2, LOADER_SIZE, LOADER_SIZE);
  }
  const gone = 1 - smooth(RELEASE_AT, RELEASE_AT + 0.3, time);
  for (const cell of scene.cells) {
    const shown = smooth(cell.seed * 0.5, cell.seed * 0.5 + 0.5, time / DISSOLVE_SECONDS);
    stamp(context, scene, digit(cell.seed, time * 8), centerX + cell.x, centerY + cell.y, shown * (0.55 + cell.weight * 0.45) * gone, (LOADER_SIZE / LOADER_GRID) * 1.25);
  }
}

function embody(fontSize: number, family: string, grain: number, width: number, height: number): Body[] {
  const fine = 4;
  const pixel = grain / fine;
  const cols = Math.ceil(width / grain);
  const rows = Math.ceil(fontSize * 1.3 / grain);
  const top = Math.round((height / 2 - rows * grain / 2) / grain) * grain;
  const across = cols * fine;
  const down = rows * fine;
  const text = sheet(across, down);
  text.ink.scale(1 / pixel, 1 / pixel);
  text.ink.font = `600 ${fontSize}px ${family}`;
  text.ink.letterSpacing = `${-fontSize * 0.008}px`;
  text.ink.textAlign = "center";
  text.ink.textBaseline = "alphabetic";
  text.ink.fillText(TEXT, width / 2, height / 2 - top + fontSize * 0.35);
  const pixels = text.ink.getImageData(0, 0, across, down).data;
  const inside = new Float32Array(across * down);
  for (let at = 0; at < inside.length; at += 1) inside[at] = pixels[at * 4 + 3] > 127 ? 1e6 : 0;
  const relax = (at: number, from: number, step: number) => { if (inside[from] + step < inside[at]) inside[at] = inside[from] + step; };
  for (let y = 1; y < down - 1; y += 1) {
    for (let x = 1; x < across - 1; x += 1) {
      const at = y * across + x;
      relax(at, at - 1, 1);
      relax(at, at - across, 1);
      relax(at, at - across - 1, Math.SQRT2);
      relax(at, at - across + 1, Math.SQRT2);
    }
  }
  for (let y = down - 2; y > 0; y -= 1) {
    for (let x = across - 2; x > 0; x -= 1) {
      const at = y * across + x;
      relax(at, at + 1, 1);
      relax(at, at + across, 1);
      relax(at, at + across + 1, Math.SQRT2);
      relax(at, at + across - 1, Math.SQRT2);
    }
  }
  let deepest = 1;
  for (const value of inside) if (value < 1e5) deepest = Math.max(deepest, value);
  const relief = new Float32Array(inside.length);
  for (let at = 0; at < inside.length; at += 1) {
    const depth = Math.min(1, inside[at] / deepest);
    relief[at] = Math.sqrt(depth * (2 - depth)) * deepest;
  }
  const bodies: Body[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      let covered = 0;
      let lift = 0;
      let slopeX = 0;
      let slopeY = 0;
      for (let dy = 0; dy < fine; dy += 1) {
        for (let dx = 0; dx < fine; dx += 1) {
          const x = Math.min(across - 2, Math.max(1, col * fine + dx));
          const y = Math.min(down - 2, Math.max(1, row * fine + dy));
          const at = y * across + x;
          if (inside[at] === 0) continue;
          covered += 1;
          lift += relief[at];
          slopeX += relief[at - 1] - relief[at + 1];
          slopeY += relief[at - across] - relief[at + across];
        }
      }
      if (covered < fine * fine * 0.3) continue;
      const nx = slopeX / covered / 2;
      const ny = slopeY / covered / 2;
      const length = Math.hypot(nx, ny, 1);
      const index = row * cols + col;
      const x = (col + 0.5) * grain;
      const y = top + (row + 0.5) * grain;
      bodies.push({ index, x, y, nx: nx / length, ny: ny / length, lift: lift / covered / deepest, cover: covered / (fine * fine),
        distance: Math.hypot(x - width / 2, y - height / 2), seed: hash(index, 7) });
    }
  }
  return bodies;
}

function paintWords(context: CanvasRenderingContext2D, scene: Scene, time: number, opening: number) {
  const { width, height, grain, textReach, layerInk: ink, layer } = scene;
  ink.setTransform(1, 0, 0, 1, 0, 0);
  ink.globalCompositeOperation = "source-over";
  ink.globalAlpha = 1;
  ink.clearRect(0, 0, layer.width, layer.height);
  ink.setTransform(scene.dpr, 0, 0, scene.dpr, 0, 0);
  ink.fillStyle = `rgb(${scene.color})`;
  const tile = grain - Math.max(0.4, grain * 0.12);
  const lampX = Math.sin(time * 0.95 - 1.2);
  const lightX = lampX * 0.7;
  const lightY = -0.52;
  const lightZ = Math.sqrt(Math.max(0.1, 1 - lightX * lightX - lightY * lightY));
  const lampAt = width / 2 + lampX * textReach * 1.15;
  const scale = 1 / (grain * 9);
  for (const { body, arrive, part } of scene.drops) {
    const progress = smooth(arrive - 0.1, arrive + 0.3, time);
    if (progress <= 0) continue;
    const parted = opening > 0 ? smooth(part - 0.02, part + 0.14, opening) : 0;
    const passing = 1 - parted;
    if (passing <= 0) continue;
    const front = Math.sqrt(Math.max(0, 1 - body.nx * body.nx - body.ny * body.ny));
    const lambert = Math.max(0, body.nx * lightX + body.ny * lightY + front * lightZ);
    const gloss = Math.max(0, lambert - 0.86) / 0.14;
    const near = Math.exp(-(((body.x - lampAt) / (textReach * 0.5)) ** 2));
    const tide = flow(body.x * scale + time * 0.35, body.y * scale * 1.5 - time * 0.22);
    const vein = 1 - Math.min(1, Math.abs(tide - 0.5) * 7);
    const value = Math.max(0.03, Math.min(1,
      (0.12 + lambert ** 2.2 * 0.78) * (0.66 + near * 0.66) + gloss * near * 0.4 + vein * 0.3 * body.lift + (tide - 0.5) * 0.3));
    const level = Math.min(GLYPHS.length - 1, Math.floor(value * GLYPHS.length * 0.999));
    const fray = body.cover < 0.8 && hash(body.index, Math.floor(time * 2 + body.seed * 4)) > 0.82;
    const loose = fray || body.seed < parted * 1.2;
    const x = body.x;
    const y = body.y + (Math.sin(time * 1.6 + body.x / textReach * 4.2) * grain * 0.55 - near * grain * 0.9) * smooth(WRITTEN_AT - 0.5, WRITTEN_AT + 0.6, time);
    if (opening <= 0 && progress >= 1 && body.lift < 0.62 && body.seed > 0.55) {
      const life = (time * (0.32 + body.seed * 0.22) + hash(body.index, 17) * 5) % 1;
      const away = life * grain * (7 + hash(body.index, 23) * 13);
      const curl = flow(body.x * scale * 2 + time * 0.3, body.y * scale * 2 - life * 2) - 0.5;
      ink.globalCompositeOperation = "source-over";
      stamp(ink, scene, digit(body.seed, time * 5), x + body.nx * away * 0.5 + curl * away * 2.4, y - away * 0.8 + body.ny * away * 0.5,
        smooth(WRITTEN_AT - 0.3, WRITTEN_AT + 0.8, time) * smooth(0, 0.12, life) * (1 - life) ** 1.6 * (0.16 + near * 0.74), grain * (1.1 - life * 0.35));
    }
    const strength = progress * (0.55 + body.cover * 0.45) * passing;
    if (level >= 1 && !loose) {
      const size = tile * Math.sqrt(body.cover);
      ink.globalCompositeOperation = "source-over";
      ink.globalAlpha = strength * (level >= 3 ? 0.42 + value * 0.58 : 0.1 + value * 0.5);
      ink.fillStyle = scene.tones[Math.round(smooth(0.3, 0.95, value) * (TONES - 1))];
      ink.fillRect(x - size / 2, y - size / 2, size, size);
    }
    const knockout = level >= 3 && !loose;
    ink.globalCompositeOperation = knockout ? "destination-out" : "source-over";
    const set = GLYPHS[level];
    const glyph = loose || level < 2
      ? digit(body.seed, time * (fray ? 9 : 3))
      : ATLAS_CHARS.indexOf(set[Math.floor(hash(body.index, Math.floor(time * 4 + body.seed * 5)) * set.length)]);
    stamp(ink, scene, glyph, x, y, knockout ? 0.7 : strength * (loose ? 0.85 : Math.min(1, 0.45 + value * 0.9)), grain);
  }
  ink.globalCompositeOperation = "source-over";
  context.globalAlpha = 1;
  context.drawImage(layer, 0, 0, width, height);
}

function flow(x: number, y: number): number {
  return noise(x, y) * 0.62 + noise(x * 2.1 + 9, y * 2.1 + 4) * 0.38;
}

function noise(x: number, y: number): number {
  const left = Math.floor(x);
  const top = Math.floor(y);
  const u = quintic(x - left);
  const v = quintic(y - top);
  const at = (dx: number, dy: number) => hash((left + dx) * 157 + (top + dy) * 7919, 31);
  return (at(0, 0) * (1 - u) + at(1, 0) * u) * (1 - v) + (at(0, 1) * (1 - u) + at(1, 1) * u) * v;
}

function paintStill(context: CanvasRenderingContext2D, scene: Scene, opening: number) {
  context.globalCompositeOperation = "source-over";
  context.clearRect(0, 0, scene.width, scene.height);
  context.globalAlpha = 1 - opening;
  context.fillStyle = scene.surface;
  context.fillRect(0, 0, scene.width, scene.height);
  paintWords(context, scene, WRITTEN_AT + 0.6, 0);
}

function stamp(context: CanvasRenderingContext2D, scene: Scene, index: number, x: number, y: number, alpha: number, size: number) {
  if (alpha <= 0.01) return;
  context.globalAlpha = Math.min(1, alpha);
  context.drawImage(scene.atlas, index * scene.atlasSize, 0, scene.atlasSize, scene.atlasSize, x - size / 2, y - size / 2, size, size);
}

function digit(seed: number, roll: number): number {
  return Math.floor(hash(Math.floor(seed * 99991), Math.floor(roll + seed * 7)) * DIGITS.length);
}

function sheet(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const ink = canvas.getContext("2d");
  if (!ink) throw new Error("The Home welcome could not prepare its drawing surface.");
  return { canvas, ink };
}

function hash(index: number, salt: number): number {
  let value = Math.imul(index + 1, 374761393) + Math.imul(salt + 1, 668265263);
  value = Math.imul(value ^ (value >>> 13), 1274126177);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967296;
}

function smooth(from: number, to: number, value: number): number {
  const t = Math.max(0, Math.min(1, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

function quintic(value: number): number {
  return value * value * value * (value * (value * 6 - 15) + 10);
}

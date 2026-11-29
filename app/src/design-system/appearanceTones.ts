export type AppearanceTone = Readonly<{
  id: string;
  label: string;
  surface: string;
  side: string;
  panel: string;
  raised: string;
  ink: string;
  contrast: number;
}>;

export const darkAppearanceTones: readonly AppearanceTone[] = [
  { id: "night", label: "Night", surface: "#020202", side: "#000000", panel: "#040404", raised: "#0C0C0C", ink: "#EBEBEB", contrast: 19 },
];

export const lightAppearanceTones: readonly AppearanceTone[] = [];

export function appearanceTone(theme: "light" | "dark", surface: string, ink: string): AppearanceTone | null {
  const tones = theme === "dark" ? darkAppearanceTones : lightAppearanceTones;
  return tones.find((tone) => tone.surface.toLowerCase() === surface.toLowerCase() && tone.ink.toLowerCase() === ink.toLowerCase()) ?? null;
}

const GRAYS: readonly (readonly [string, number, number])[] = [
  ["0", 255, 13], ["25", 252, 16], ["50", 249, 19], ["75", 243, 22], ["100", 237, 24], ["150", 223, 28], ["200", 205, 33],
  ["250", 185, 40], ["300", 175, 48], ["350", 159, 57], ["400", 143, 65], ["450", 118, 79], ["500", 93, 93], ["550", 79, 118],
  ["600", 65, 143], ["650", 57, 159], ["700", 48, 175], ["750", 40, 185], ["800", 33, 205], ["850", 28, 220], ["900", 24, 237],
  ["925", 22, 243], ["950", 19, 243], ["975", 16, 249], ["1000", 13, 255],
];

export function tonedGrays(theme: "light" | "dark", tone: AppearanceTone): Record<string, string> {
  const rgb = (hex: string) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
  const scaled = (hex: string, amount: number) => rgb(hex).map((channel) => channel * amount);
  const stops: readonly (readonly [number, number[]])[] = theme === "dark"
    ? [[0, scaled(tone.side, 0.5)], [16, rgb(tone.side)], [24, rgb(tone.surface)], [33, rgb(tone.panel)], [48, rgb(tone.raised)], [237, rgb(tone.ink)], [255, [255, 255, 255]]]
    : [[0, scaled(tone.ink, 0.5)], [26, rgb(tone.ink)], [237, rgb(tone.side)], [249, rgb(tone.surface)], [255, rgb(tone.raised)]];
  const toned = (value: number) => {
    const at = Math.max(1, stops.findIndex(([stop]) => stop >= value));
    const [from, low] = stops[at - 1];
    const [to, high] = stops[at];
    const mix = (value - from) / (to - from);
    return `#${low.map((channel, index) => Math.round(channel + (high[index] - channel) * mix).toString(16).padStart(2, "0")).join("")}`;
  };
  const variables: Record<string, string> = {};
  for (const [name, light, dark] of GRAYS) {
    variables[`--gray-${name}`] = toned(theme === "dark" ? dark : light);
    variables[`--gray-fixed-${name}`] = toned(light);
  }
  return variables;
}

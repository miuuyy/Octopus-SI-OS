const n = (v: number) => String(Number(v.toPrecision(6))),
  p = (x: number, y: number) => `${n(x)} ${n(y)}`;
function cap(x: number, y: number, r = 0.66504, half = false) {
  const scale = r / 0.66504;
  const upper = `L${p(x + 0.13379 * scale, y - 0.65137 * scale)}C${p(x + 0.43692 * scale, y - 0.58943 * scale)} ${p(x + r, y - 0.32143 * scale)} ${p(x + r, y)}`;
  return half
    ? upper
    : upper +
        `C${p(x + r, y + 0.32143 * scale)} ${p(x + 0.43692 * scale, y + 0.58943 * scale)} ${p(x + 0.13379 * scale, y + 0.65137 * scale)}L${p(x, y + r)}`;
}
export function roundedCrossPath(
  cx: number,
  cy: number,
  a: number,
  r = 0.66504,
  t = 0.36727,
) {
  const l = cx - a,
    rr = cx + a,
    top = cy - a,
    b = cy + a;
  return `M${p(cx - r, b)}V${n(cy + r)}H${n(l)}C${p(l - t, cy + r)} ${p(l - r, cy + t)} ${p(l - r, cy)}C${p(l - r, cy - t)} ${p(l - t, cy - r)} ${p(l, cy - r)}H${n(cx - r)}V${n(top)}C${p(cx - r, top - t)} ${p(cx - t, top - r)} ${p(cx, top - r)}C${p(cx + t, top - r)} ${p(cx + r, top - t)} ${p(cx + r, top)}V${n(cy - r)}H${n(rr)}${cap(rr, cy, r)}H${n(cx + r)}V${n(b)}C${p(cx + r, b + t)} ${p(cx + t, b + r)} ${p(cx, b + r)}C${p(cx - t, b + r)} ${p(cx - r, b + t)} ${p(cx - r, b)}Z`;
}
export function cubicCirclePath(
  cx: number,
  cy: number,
  r: number,
  cxControl: number,
  cyControl = cxControl,
  reverse = false,
) {
  const t = cy - r,
    b = cy + r,
    l = cx - r,
    rr = cx + r,
    c = cxControl,
    v = cyControl;
  return reverse
    ? `M${p(cx, t)}C${p(cx - c, t)} ${p(l, cy - v)} ${p(l, cy)}C${p(l, cy + v)} ${p(cx - c, b)} ${p(cx, b)}C${p(cx + c, b)} ${p(rr, cy + v)} ${p(rr, cy)}C${p(rr, cy - v)} ${p(cx + c, t)} ${p(cx, t)}Z`
    : `M${p(cx, t)}C${p(cx + c, t)} ${p(rr, cy - v)} ${p(rr, cy)}C${p(rr, cy + v)} ${p(cx + c, b)} ${p(cx, b)}C${p(cx - c, b)} ${p(l, cy + v)} ${p(l, cy)}C${p(l, cy - v)} ${p(cx - c, t)} ${p(cx, t)}Z`;
}
export function threeQuarterRingPath(x: number, y: number, outer: number, inner: number): string {
  const k = 4 * (Math.sqrt(2) - 1) / 3;
  return `M${p(x, y - outer)}`
    + `C${p(x + outer * k, y - outer)} ${p(x + outer, y - outer * k)} ${p(x + outer, y)}`
    + `C${p(x + outer, y + outer * k)} ${p(x + outer * k, y + outer)} ${p(x, y + outer)}`
    + `C${p(x - outer * k, y + outer)} ${p(x - outer, y + outer * k)} ${p(x - outer, y)}`
    + `H${n(x - inner)}`
    + `C${p(x - inner, y + inner * k)} ${p(x - inner * k, y + inner)} ${p(x, y + inner)}`
    + `C${p(x + inner * k, y + inner)} ${p(x + inner, y + inner * k)} ${p(x + inner, y)}`
    + `C${p(x + inner, y - inner * k)} ${p(x + inner * k, y - inner)} ${p(x, y - inner)}Z`;
}

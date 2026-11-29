import { LIGHT_SCENE_PARTICLE_COLOR } from "../../design-system/sceneParticlePalette";

export const WAVE_FIELD_GLSL = `
float saturate(float value) {
  return clamp(value, 0.0, 1.0);
}

float interleavedNoise(vec2 pixel) {
  return fract(52.9829189 * fract(dot(pixel, vec2(0.06711056, 0.00583715))));
}

float hash21(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float valueNoise(vec2 p) {
  vec2 cellIndex = floor(p);
  vec2 cellFraction = fract(p);
  vec2 smoothing = cellFraction * cellFraction * (3.0 - 2.0 * cellFraction);
  float a = hash21(cellIndex);
  float b = hash21(cellIndex + vec2(1.0, 0.0));
  float c = hash21(cellIndex + vec2(0.0, 1.0));
  float d = hash21(cellIndex + vec2(1.0, 1.0));
  return mix(mix(a, b, smoothing.x), mix(c, d, smoothing.x), smoothing.y);
}

float fbm(vec2 p) {
  float total = 0.0;
  float amplitude = 0.52;
  for (int octave = 0; octave < 4; octave += 1) {
    total += valueNoise(p) * amplitude;
    p = p * 2.03 + vec2(17.31, 9.17);
    amplitude *= 0.5;
  }
  return total;
}

const vec3 LIGHT_PARTICLE_INK = vec3(${LIGHT_SCENE_PARTICLE_COLOR.join(", ")}) * vec3(0.62, 0.72, 0.94);

float inkAt(vec2 inkBody, float sourceReach, float compression) {
  if (length(vec2(inkBody.x / 1.7, inkBody.y)) >= 2.4) return 0.0;
  float inkSpin = u_time * 0.012;
  vec2 inkPoint = mat2(cos(inkSpin), sin(inkSpin), -sin(inkSpin), cos(inkSpin)) * inkBody * 1.25;
  vec2 inkWarpA = vec2(
    fbm(inkPoint * 0.75 + vec2(0.0, u_time * 0.02)),
    fbm(inkPoint * 0.75 + vec2(5.2, -u_time * 0.017))
  ) - 0.5;
  vec2 inkWarpB = vec2(
    fbm(inkPoint * 1.6 + inkWarpA * 2.0 + vec2(1.7, u_time * 0.03)),
    fbm(inkPoint * 1.6 + inkWarpA * 2.0 + vec2(8.3, -u_time * 0.025))
  ) - 0.5;
  vec2 inkFlow = inkPoint + inkWarpA * 1.6 + inkWarpB * 0.9;
  float inkLobes = fbm(inkFlow * 0.95 + 3.1);
  float inkRidge = 1.0 - saturate(abs(fbm(inkFlow * 2.1 + 7.7) - 0.48) * 9.0);
  float inkTendril = pow(inkRidge, 3.0) * smoothstep(0.3, 0.5, inkLobes);
  float inkEdge = length(vec2(inkBody.x / 1.7, inkBody.y)) + (fbm(inkBody * 1.1 + 11.0) - 0.5) * 0.8;
  float inkEnvelope = 1.0 - smoothstep(1.0, 2.0, inkEdge);
  float inkHollow = mix(0.5, 1.0, smoothstep(0.1, 1.15, sourceReach));
  float inkDensity = inkEnvelope * inkHollow * (smoothstep(0.46, 0.8, inkLobes) * 0.42 + inkTendril * 0.9);
  return saturate(inkDensity * compression * 1.25);
}

vec2 particleJitter(vec2 cell) {
  return (vec2(
    interleavedNoise(cell + vec2(11.0, 37.0)),
    interleavedNoise(cell + vec2(79.0, 19.0))
  ) - 0.5) * 0.39;
}

float particleSeedAt(vec2 cell) {
  return interleavedNoise(cell + vec2(31.0, 53.0));
}
`;

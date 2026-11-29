import { ORB_VOICE_SAMPLES } from "./voiceOrbNumerals";

export type OrbGlassFrame = {
  background: readonly [number, number, number];
  centerX: number;
  centerY: number;
  error: number;
  flow: number;
  gather: number;
  height: number;
  listening: number;
  radius: number;
  speaking: number;
  spin: number;
  thinking: number;
  voice: Float32Array;
  width: number;
};

export type OrbGlass = {
  dispose: () => void;
  draw: (frame: OrbGlassFrame) => void;
};

const REACH = 1.12;
const SILK_RADIUS = 280;

const VERTEX = `#version 300 es
precision highp float;
void main() {
  vec2 position = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(position, 0.0, 1.0);
}
`;

const SILK_FRAGMENT = `#version 300 es
precision highp float;

uniform float u_size;
uniform float u_flow;
uniform float u_speaking;
uniform float u_spin;
uniform float u_thinking;
uniform float u_voice[${ORB_VOICE_SAMPLES}];

out vec4 outputColor;

const int STEPS = 52;

float saturate(float value) {
  return clamp(value, 0.0, 1.0);
}

float interleavedNoise(vec2 pixel) {
  return fract(52.9829189 * fract(dot(pixel, vec2(0.06711056, 0.00583715))));
}

float voiceAt(float share) {
  float place = clamp(share, 0.0, 1.0) * float(${ORB_VOICE_SAMPLES - 1});
  int index = int(floor(place));
  return mix(u_voice[index], u_voice[min(index + 1, ${ORB_VOICE_SAMPLES - 1})], fract(place));
}

vec3 turn(vec3 p) {
  float nod = 0.32;
  p.yz = mat2(cos(nod), sin(nod), -sin(nod), cos(nod)) * p.yz;
  p.xz = mat2(cos(u_spin), -sin(u_spin), sin(u_spin), cos(u_spin)) * p.xz;
  return p;
}

float threads(float along, float across) {
  float coarse = 0.5 + 0.5 * sin(along * 23.0 + sin(across * 3.0 + u_flow * 0.4) * 1.6);
  float fine = 0.5 + 0.5 * sin(along * 52.0 - across * 5.0);
  return 0.16 + 0.75 * coarse * coarse + 0.75 * fine * fine * (0.3 + 0.7 * coarse);
}

vec2 vane(vec3 p, float blade, float stir, float pulse) {
  float twist = p.y * (1.7 + 0.5 * sin(u_flow * 0.21)) + blade * 1.047 + sin(p.y * 2.3 + u_flow * 0.5 + blade) * (0.3 + 0.22 * stir);
  vec2 bladePoint = mat2(cos(twist), -sin(twist), sin(twist), cos(twist)) * p.xz;
  float curl = sin(bladePoint.y * 3.1 + p.y * 1.4 + u_flow * 0.62 + blade * 2.1) * 0.15
    + sin(bladePoint.y * 6.2 - p.y * 3.1 - u_flow * 0.9 + blade) * (0.025 + 0.05 * stir + 0.05 * pulse);
  float off = (bladePoint.x - curl * smoothstep(0.0, 0.35, abs(bladePoint.y))) * 0.86;
  float width = 0.78 * sqrt(max(0.0, 1.0 - p.y * p.y * 1.18)) * (0.86 + 0.1 * sin(p.y * 4.0 + u_flow * 0.7 + blade * 1.7) + pulse * 0.2);
  float hem = 1.0 - smoothstep(width - 0.16, width, abs(bladePoint.y));
  float edge = exp(-pow((abs(bladePoint.y) - width + 0.1) / 0.024, 2.0));
  float sigma = 0.026;
  float sheet = exp(-off * off / (sigma * sigma));
  return vec2(sheet * hem * threads(bladePoint.y, p.y), sheet * edge * smoothstep(0.02, 0.2, width));
}

void main() {
  vec2 uv = gl_FragCoord.xy / u_size * 2.0 - 1.0;
  float r = length(uv);
  if (r > 1.02) {
    outputColor = vec4(1.0);
    return;
  }
  uv /= max(1.0, r);
  float depth = sqrt(max(0.0, 1.0 - r * r));
  vec3 normal = vec3(uv, depth);
  vec3 ray = refract(vec3(0.0, 0.0, -1.0), normal, 1.0 / 1.32);
  float chord = max(0.0, -2.0 * dot(normal, ray));
  float stride = chord / float(STEPS);
  float travelled = stride * interleavedNoise(gl_FragCoord.xy);
  float stir = saturate(max(u_thinking, u_speaking * 0.6));
  float veil = 0.0;
  float crest = 0.0;
  float shade = 0.0;
  float clear = 1.0;
  for (int index = 0; index < STEPS; index += 1) {
    vec3 at = normal + ray * travelled;
    float reach = length(at);
    float pulse = voiceAt(reach) * u_speaking;
    vec3 q = turn(at);
    vec2 first = vane(q, 0.0, stir, pulse);
    vec2 second = vane(q, 1.0, stir, pulse);
    vec2 third = vane(q, 2.0, stir, pulse);
    float hold = 1.0 - smoothstep(0.8, 0.94, reach);
    float sheet = (first.x + second.x * 0.8 + third.x * 0.9) * hold;
    float hem = (first.y + second.y + third.y) * hold;
    float front = saturate(0.5 + 0.55 * at.z);
    float lit = mix(0.14, 1.0, front * front) * (1.5 + pulse * 0.9 + stir * 0.5);
    float density = sheet * stride * 7.3;
    veil += density * lit * clear;
    crest += hem * stride * 7.3 * lit * clear;
    shade += density * clear * (1.0 - front);
    clear *= exp(-density * 0.9);
    travelled += stride;
  }
  outputColor = vec4(sqrt(exp(-vec3(veil, crest, shade))), 1.0);
}
`;

const FRAGMENT = `#version 300 es
precision highp float;

uniform sampler2D u_silk;
uniform vec2 u_center;
uniform float u_radius;
uniform float u_light;
uniform float u_error;
uniform float u_flow;
uniform float u_gather;
uniform float u_listening;
uniform float u_speaking;
uniform float u_loud;

out vec4 outputColor;

float saturate(float value) {
  return clamp(value, 0.0, 1.0);
}

float interleavedNoise(vec2 pixel) {
  return fract(52.9829189 * fract(dot(pixel, vec2(0.06711056, 0.00583715))));
}

void main() {
  vec2 uv = (gl_FragCoord.xy - u_center) / u_radius;
  float loud = u_loud * u_speaking;
  uv /= 1.0 + loud * 0.035 + u_listening * 0.012;
  float angle = atan(uv.y, uv.x);
  float swell = sin(angle * 2.0 + u_flow * 0.9) * 0.6 + sin(angle * 3.0 - u_flow * 1.3 + 1.2) * 0.4;
  uv /= 1.0 + swell * 0.014 * u_speaking * (0.35 + u_loud);
  float r = length(uv);
  float pixel = 1.0 / u_radius;
  float body = 1.0 - smoothstep(1.0 - pixel, 1.0 + pixel, r);
  if (body <= 0.0) {
    outputColor = vec4(0.0);
    return;
  }
  float depth = sqrt(max(0.0, 1.0 - r * r));
  vec3 silk = texture(u_silk, uv * 0.5 + 0.5).rgb;
  silk *= silk;
  float fresnel = pow(1.0 - depth, 3.0);
  vec2 way = uv / max(r, 0.001);
  float key = pow(saturate(0.5 + 0.5 * dot(way, normalize(vec2(-0.5, 0.86)))), 2.6);
  float back = pow(saturate(0.5 + 0.5 * dot(way, normalize(vec2(0.62, -0.78)))), 4.0);
  float rim = exp(-(1.0 - r) / 0.012);
  float bloom = exp(-(1.0 - r) / 0.07);

  vec3 darkDeep = mix(vec3(0.30, 0.36, 0.50), vec3(0.55, 0.14, 0.14), u_error);
  vec3 darkHigh = mix(vec3(0.97, 0.98, 1.0), vec3(1.0, 0.72, 0.68), u_error);
  float glow = 1.0 - pow(silk.r, 0.85);
  vec3 darkColor = mix(darkDeep, darkHigh, smoothstep(0.15, 0.95, glow)) * glow * 0.95;
  darkColor += darkHigh * (1.0 - pow(silk.g, 1.1)) * 0.55;
  darkColor += darkHigh * (rim * (0.08 + key * 0.85 + back * 0.4) + bloom * (key * 0.16 + back * 0.1));
  darkColor *= 1.0 + (loud + u_listening * 0.3) * 0.2;

  vec3 ink = mix(vec3(0.11, 0.42, 0.94), vec3(0.86, 0.2, 0.18), u_error);
  vec3 deep = mix(vec3(0.04, 0.2, 0.72), vec3(0.6, 0.08, 0.08), u_error);
  vec3 pale = mix(vec3(0.93, 0.965, 1.0), vec3(1.0, 0.94, 0.93), u_error);
  float stain = 1.0 - silk.r;
  vec3 hem = mix(ink, deep, 1.0 - silk.g);
  vec3 lightColor = mix(pale, mix(pale, ink, 0.45), fresnel * 0.9);
  lightColor = mix(lightColor, ink, stain * 0.9);
  lightColor = mix(lightColor, vec3(1.0), saturate(-log(max(silk.b, 0.01)) * 0.5) * 0.35 * (1.0 - stain));
  lightColor = mix(lightColor, hem, saturate(1.0 - pow(silk.g, 1.1)) * 0.85);
  lightColor = mix(lightColor, ink, rim * (0.1 + back * 0.5));
  lightColor = mix(lightColor, vec3(1.0), bloom * key * 0.75);

  vec3 color = mix(darkColor, lightColor, u_light);
  float alpha = body * mix(saturate(max(max(darkColor.r, darkColor.g), darkColor.b) * 1.2 + 0.0), 1.0, u_light);
  color = mix(color / max(saturate(max(max(darkColor.r, darkColor.g), darkColor.b) * 1.2), 0.001), color, u_light);
  color += (interleavedNoise(gl_FragCoord.xy + 17.0) - 0.5) / 255.0;
  outputColor = vec4(clamp(color, 0.0, 1.0), alpha * u_gather);
}
`;

export function createOrbGlass(
  gl: WebGL2RenderingContext,
  createProgram: (gl: WebGL2RenderingContext, vertex: string, fragment: string) => WebGLProgram,
): OrbGlass {
  const program = createProgram(gl, VERTEX, FRAGMENT);
  const silkProgram = createProgram(gl, VERTEX, SILK_FRAGMENT);
  const texture = gl.createTexture();
  const framebuffer = gl.createFramebuffer();
  const vertexArray = gl.createVertexArray();
  const dispose = () => {
    gl.deleteProgram(program);
    gl.deleteProgram(silkProgram);
    gl.deleteTexture(texture);
    gl.deleteFramebuffer(framebuffer);
    gl.deleteVertexArray(vertexArray);
  };
  if (!vertexArray || !texture || !framebuffer) {
    dispose();
    throw new Error("The voice orb could not allocate its glass");
  }
  let silkSize = 0;
  const locate = (owner: WebGLProgram) => {
    const locations = new Map<string, WebGLUniformLocation>();
    return (name: string) => {
      const known = locations.get(name);
      if (known) return known;
      const location = gl.getUniformLocation(owner, name);
      if (!location) throw new Error(`The voice orb glass shader is missing ${name}`);
      locations.set(name, location);
      return location;
    };
  };
  const uniform = locate(program);
  const silkUniform = locate(silkProgram);
  const prepareSilk = (size: number) => {
    gl.bindTexture(gl.TEXTURE_2D, texture);
    if (size === silkSize) return;
    silkSize = size;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  };
  return {
    dispose,
    draw(frame) {
      if (frame.gather <= 0) return;
      const luminance = frame.background[0] * 0.2126 + frame.background[1] * 0.7152 + frame.background[2] * 0.0722;
      const span = frame.radius * REACH;
      gl.activeTexture(gl.TEXTURE0);
      prepareSilk(Math.max(2, Math.ceil(Math.min(frame.radius, SILK_RADIUS) * 2)));
      gl.bindVertexArray(vertexArray);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.viewport(0, 0, silkSize, silkSize);
      gl.useProgram(silkProgram);
      gl.uniform1f(silkUniform("u_size"), silkSize);
      gl.uniform1f(silkUniform("u_flow"), frame.flow);
      gl.uniform1f(silkUniform("u_speaking"), frame.speaking);
      gl.uniform1f(silkUniform("u_spin"), frame.spin);
      gl.uniform1f(silkUniform("u_thinking"), frame.thinking);
      gl.uniform1fv(silkUniform("u_voice"), frame.voice);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, frame.width, frame.height);
      gl.useProgram(program);
      gl.uniform1i(uniform("u_silk"), 0);
      gl.uniform2f(uniform("u_center"), frame.centerX, frame.centerY);
      gl.uniform1f(uniform("u_radius"), frame.radius);
      gl.uniform1f(uniform("u_light"), luminance > 0.5 ? 1 : 0);
      gl.uniform1f(uniform("u_error"), frame.error);
      gl.uniform1f(uniform("u_flow"), frame.flow);
      gl.uniform1f(uniform("u_gather"), frame.gather);
      gl.uniform1f(uniform("u_listening"), frame.listening);
      gl.uniform1f(uniform("u_speaking"), frame.speaking);
      gl.uniform1f(uniform("u_loud"), frame.voice[0]);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(Math.floor(frame.centerX - span), Math.floor(frame.centerY - span), Math.ceil(span * 2), Math.ceil(span * 2));
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.disable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);
      gl.bindVertexArray(null);
    },
  };
}

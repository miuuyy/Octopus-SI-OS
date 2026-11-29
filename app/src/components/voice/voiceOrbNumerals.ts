export type OrbNumeralsFrame = {
  background: readonly [number, number, number];
  centerX: number;
  centerY: number;
  error: number;
  height: number;
  listening: number;
  numerals: number;
  radius: number;
  openness: number;
  presence: number;
  seam: number;
  seconds: number;
  settle: number;
  speaking: number;
  speechTime: number;
  voice: Float32Array;
  width: number;
};

export type OrbNumerals = {
  dispose: () => void;
  draw: (frame: OrbNumeralsFrame) => void;
};

export const ORB_VOICE_SAMPLES = 24;

const ROWS = 26;
const COLUMNS = 48;
const ATLAS_CELL = 96;
const FLOATS_PER_MARK = 3;

export const ORB_NUMERALS_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec3 a_mark;

uniform vec2 u_resolution;
uniform vec2 u_center;
uniform float u_radius;
uniform float u_time;
uniform float u_seam;
uniform float u_numerals;
uniform float u_speaking;
uniform float u_speech_time;
uniform float u_voice[${ORB_VOICE_SAMPLES}];
uniform float u_listening;
uniform float u_settle;
uniform float u_openness;
uniform float u_presence;

out vec2 v_offset;
flat out vec2 v_axis;
flat out float v_half_length;
flat out float v_half_width;
flat out float v_numeral_size;
flat out float v_numeral;
flat out float v_numeral_mix;
flat out float v_alpha;

const float PI = 3.141592653589793;
const float TAU = 6.283185307179586;
const float CAMERA = 3.4;

float hash11(float value) {
  return fract(sin(value * 127.1 + 3.7) * 43758.5453123);
}

float voiceAt(float delay) {
  float place = clamp(delay, 0.0, 1.0) * float(${ORB_VOICE_SAMPLES - 1});
  int index = int(floor(place));
  return mix(u_voice[index], u_voice[min(index + 1, ${ORB_VOICE_SAMPLES - 1})], fract(place));
}

vec3 orient(vec3 p) {
  float lean = -0.44 + sin(u_time * 0.19) * 0.07;
  float nod = 0.3 + sin(u_time * 0.14 + 1.1) * 0.08;
  p.yz = mat2(cos(nod), sin(nod), -sin(nod), cos(nod)) * p.yz;
  p.xy = mat2(cos(lean), sin(lean), -sin(lean), cos(lean)) * p.xy;
  return p;
}

vec3 shell(float longitude, float latitude) {
  return vec3(cos(latitude) * sin(longitude), sin(latitude), cos(latitude) * cos(longitude));
}

vec2 project(vec3 p) {
  return p.xy * (CAMERA / (CAMERA - p.z)) * 0.955;
}

void main() {
  vec2 corner = vec2(gl_VertexID == 1 || gl_VertexID == 2 || gl_VertexID == 4 ? 1.0 : -1.0, gl_VertexID == 2 || gl_VertexID == 4 || gl_VertexID == 5 ? 1.0 : -1.0);
  float seed = a_mark.z;
  float quiet = 1.0 - u_speaking;
  float fold = u_numerals * quiet;

  float turns = (u_seam - a_mark.x) / TAU;
  float passage = floor(turns);
  float behind = turns - passage;
  float gathered = mix(behind, behind * behind, 0.5 * fold);
  float latitude = a_mark.y;
  float swept = exp(-behind / 0.16) * fold;

  vec3 normal = orient(shell(u_seam - gathered * TAU + u_time * 0.1, latitude));
  float viewAngle = acos(clamp(normal.z, -1.0, 1.0));
  float bearing = atan(normal.y, normal.x);
  float settled = smoothstep(0.0, 1.0, (u_settle - (1.0 - length(normal.xy)) * 0.4) / 0.6);
  float travel = viewAngle / PI;
  float tongue = 0.5 + 0.5 * sin(bearing * 3.0 + sin(bearing * 2.0 - u_speech_time * 0.6) * 1.6 + u_speech_time * 0.8 - viewAngle * 1.4);
  float flutter = 0.5 + 0.5 * sin(viewAngle * 9.0 - u_speech_time * 6.5 + bearing * 2.0);
  float stretch = u_speaking * smoothstep(0.7, 1.0, settled) * voiceAt(travel * 1.1) * (0.03 + 0.25 * mix(0.2, 1.0, tongue * tongue) * mix(0.5, 1.0, flutter));
  float heard = u_listening * quiet * (0.5 + 0.5 * sin(viewAngle * 8.0 + u_time * 7.0));
  float lift = 1.0 + heard * 0.05;

  float openWave = hash11(seed * 5.0 + 1.0);
  float squeeze = 1.0 - smoothstep(0.0, 1.0, 1.0 - u_openness) * 0.965;
  float rideReach = 1.0 + openWave * 1.7;
  float rideRadius = 1.02 + (rideReach - 1.02) * squeeze;
  float rideBearing = bearing + (1.0 - squeeze) * 1.35 / (0.7 + rideReach);
  vec2 ride = vec2(cos(rideBearing), sin(rideBearing)) * rideRadius;

  vec3 base = normal * lift;
  vec2 from = mix(ride, project(base), settled) * u_radius;
  vec2 to = from + (project(base + normal * stretch) - project(base)) * u_radius;
  vec2 span = (to - from) * 0.5;
  v_half_length = length(span);
  v_axis = v_half_length > 0.001 ? span / v_half_length : vec2(0.0, 1.0);

  float near = smoothstep(-0.9, 1.0, base.z);
  float facing = smoothstep(-0.12, 0.28, normal.z);
  float limb = pow(1.0 - abs(normal.z), 2.0);
  float placed = smoothstep(0.75, 1.0, settled);
  v_numeral_mix = smoothstep(0.0, 1.0, u_numerals * 1.9 - behind * 0.9) * (1.0 - smoothstep(0.0, 0.5, u_speaking * 1.5 - travel)) * placed;
  v_numeral = min(floor(hash11(seed * 13.0 + passage * 3.1) * 10.0), 9.0);
  v_numeral_size = u_radius * mix(0.033, 0.054, near);
  v_half_width = max(u_radius * mix(0.0055, 0.0105, near) * (1.0 + heard * 0.7) * mix(0.7, 1.0, settled), 0.6);

  float restAlpha = mix(0.17, mix(0.7, 1.0, limb), facing);
  float numeralAlpha = mix(0.13 + limb * 0.2, 0.68 + limb * 0.15 + swept * 0.5, facing);
  float speechAlpha = mix(0.18, 0.8 + 0.4 * smoothstep(0.02, 0.1, stretch), facing);
  float resting = clamp(mix(mix(restAlpha, numeralAlpha, v_numeral_mix), speechAlpha, u_speaking), 0.0, 1.0);
  v_alpha = mix(0.42 * (0.4 + 0.6 * openWave), resting, settled) * u_presence;

  v_offset = corner * (max(v_half_length + v_half_width, v_numeral_size * step(0.001, v_numeral_mix)) + 1.5);
  gl_Position = vec4(((u_center + (from + to) * 0.5 + v_offset) / u_resolution) * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const ORB_NUMERALS_FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform sampler2D u_atlas;
uniform vec3 u_ink;

in vec2 v_offset;
flat in vec2 v_axis;
flat in float v_half_length;
flat in float v_half_width;
flat in float v_numeral_size;
flat in float v_numeral;
flat in float v_numeral_mix;
flat in float v_alpha;

out vec4 outputColor;

void main() {
  float spacing = v_half_width * 3.1;
  float fromBase = dot(v_offset, v_axis) + v_half_length;
  float last = floor(v_half_length * 2.0 / spacing);
  float bead = clamp(floor(fromBase / spacing + 0.5), 0.0, last);
  vec2 beadCenter = v_axis * (bead * spacing - v_half_length);
  float growing = bead > 0.5 && bead == last ? smoothstep(0.0, 0.6, v_half_length * 2.0 / spacing - last) : 1.0;
  float stroke = (1.0 - smoothstep(v_half_width - 0.6, v_half_width + 0.6, length(v_offset - beadCenter))) * growing;
  vec2 cell = v_offset / v_numeral_size * 0.5 + 0.5;
  float inside = step(0.0, cell.x) * step(cell.x, 1.0) * step(0.0, cell.y) * step(cell.y, 1.0);
  vec2 place = clamp(cell, 0.01, 0.99);
  float numeral = texture(u_atlas, vec2((v_numeral + place.x) / 10.0, 1.0 - place.y)).r * inside;
  float coverage = max(stroke * (1.0 - smoothstep(0.2, 0.7, v_numeral_mix)), numeral * smoothstep(0.3, 0.8, v_numeral_mix));
  float alpha = coverage * v_alpha;
  if (alpha < 0.004) discard;
  outputColor = vec4(u_ink, alpha);
}
`;

const DARK_INK = [1, 1, 1] as const;
const LIGHT_INK = [0.055, 0.06, 0.075] as const;
const DARK_ERROR_INK = [1, 0.42, 0.4] as const;
const LIGHT_ERROR_INK = [0.72, 0.12, 0.1] as const;

export function createOrbNumerals(
  gl: WebGL2RenderingContext,
  createProgram: (gl: WebGL2RenderingContext, vertex: string, fragment: string) => WebGLProgram,
): OrbNumerals {
  const atlas = drawAtlas();
  const program = createProgram(gl, ORB_NUMERALS_VERTEX_SHADER, ORB_NUMERALS_FRAGMENT_SHADER);
  const texture = gl.createTexture();
  const buffer = gl.createBuffer();
  const vertexArray = gl.createVertexArray();
  const dispose = () => {
    gl.deleteProgram(program);
    gl.deleteTexture(texture);
    gl.deleteBuffer(buffer);
    gl.deleteVertexArray(vertexArray);
  };
  if (!texture || !buffer || !vertexArray) {
    dispose();
    throw new Error("The voice orb could not allocate its numerals");
  }
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, gl.RED, gl.UNSIGNED_BYTE, atlas);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  const marks = layMarks();
  const count = marks.length / FLOATS_PER_MARK;
  gl.bindVertexArray(vertexArray);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, marks, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, FLOATS_PER_MARK, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(0, 1);
  gl.bindVertexArray(null);

  const locations = new Map<string, WebGLUniformLocation>();
  const uniform = (name: string) => {
    const known = locations.get(name);
    if (known) return known;
    const location = gl.getUniformLocation(program, name);
    if (!location) throw new Error(`The voice orb shader is missing ${name}`);
    locations.set(name, location);
    return location;
  };

  return {
    dispose,
    draw(frame) {
      if (frame.presence <= 0) return;
      const luminance = frame.background[0] * 0.2126 + frame.background[1] * 0.7152 + frame.background[2] * 0.0722;
      const light = luminance > 0.5;
      const ink = frame.error > 0 ? (light ? LIGHT_ERROR_INK : DARK_ERROR_INK) : light ? LIGHT_INK : DARK_INK;
      gl.useProgram(program);
      gl.bindVertexArray(vertexArray);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(uniform("u_atlas"), 0);
      gl.uniform3f(uniform("u_ink"), ink[0], ink[1], ink[2]);
      gl.uniform2f(uniform("u_resolution"), frame.width, frame.height);
      gl.uniform2f(uniform("u_center"), frame.centerX, frame.centerY);
      gl.uniform1f(uniform("u_radius"), frame.radius);
      gl.uniform1f(uniform("u_time"), frame.seconds);
      gl.uniform1f(uniform("u_seam"), frame.seam);
      gl.uniform1f(uniform("u_numerals"), frame.numerals);
      gl.uniform1f(uniform("u_speaking"), frame.speaking);
      gl.uniform1f(uniform("u_speech_time"), frame.speechTime);
      gl.uniform1fv(uniform("u_voice"), frame.voice);
      gl.uniform1f(uniform("u_listening"), frame.listening);
      gl.uniform1f(uniform("u_settle"), frame.settle);
      gl.uniform1f(uniform("u_openness"), frame.openness);
      gl.uniform1f(uniform("u_presence"), frame.presence);
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
      gl.disable(gl.BLEND);
      gl.bindVertexArray(null);
    },
  };
}

function drawAtlas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = ATLAS_CELL * 10;
  canvas.height = ATLAS_CELL;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("The voice orb could not draw its numerals");
  context.fillStyle = "#000";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#fff";
  context.font = `500 ${ATLAS_CELL * 0.86}px system-ui, sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "alphabetic";
  for (let digit = 0; digit < 10; digit += 1) {
    const text = String(digit);
    const metrics = context.measureText(text);
    const middle = (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2;
    context.fillText(text, (digit + 0.5) * ATLAS_CELL, ATLAS_CELL / 2 + middle);
  }
  return canvas;
}

function layMarks(): Float32Array {
  const marks: number[] = [];
  let index = 0;
  for (let row = 0; row < ROWS; row += 1) {
    const latitude = ((row + 0.5) / ROWS - 0.5) * Math.PI;
    const columns = Math.max(3, Math.round(COLUMNS * Math.cos(latitude)));
    for (let column = 0; column < columns; column += 1) {
      const seed = (index * 0.6180339887498949) % 1;
      marks.push(((column + (row % 2) * 0.5) / columns) * Math.PI * 2, latitude, seed);
      index += 1;
    }
  }
  return new Float32Array(marks);
}

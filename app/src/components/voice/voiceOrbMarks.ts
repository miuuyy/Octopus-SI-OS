export type OrbMarksFrame = {
  background: readonly [number, number, number];
  centerX: number;
  centerY: number;
  error: number;
  height: number;
  listening: number;
  thinking: number;
  thought: number;
  radius: number;
  seconds: number;
  gather: number;
  speaking: number;
  speechTime: number;
  spin: number;
  voice: Float32Array;
  width: number;
};

export type OrbMarks = {
  dispose: () => void;
  draw: (frame: OrbMarksFrame) => void;
};

export const ORB_VOICE_SAMPLES = 24;

export const ORB_ROWS = 26;
export const ORB_COLUMNS = 48;

export const ORB_POSE_GLSL = `
const float CAMERA = 3.4;

vec3 orient(vec3 p) {
  float lean = -0.44;
  float nod = 0.3;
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
`;

const THOUGHT_GLSL = `
float hash11(float value) {
  return fract(sin(value * 127.1 + 3.7) * 43758.5453123);
}

vec3 hash33(vec3 p) {
  p = vec3(dot(p, vec3(127.1, 311.7, 74.7)), dot(p, vec3(269.5, 183.3, 246.1)), dot(p, vec3(113.5, 271.9, 124.6)));
  return fract(sin(p) * 43758.5453) * 2.0 - 1.0;
}

float noise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  vec3 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(dot(hash33(i), f), dot(hash33(i + vec3(1, 0, 0)), f - vec3(1, 0, 0)), u.x),
        mix(dot(hash33(i + vec3(0, 1, 0)), f - vec3(0, 1, 0)), dot(hash33(i + vec3(1, 1, 0)), f - vec3(1, 1, 0)), u.x), u.y),
    mix(mix(dot(hash33(i + vec3(0, 0, 1)), f - vec3(0, 0, 1)), dot(hash33(i + vec3(1, 0, 1)), f - vec3(1, 0, 1)), u.x),
        mix(dot(hash33(i + vec3(0, 1, 1)), f - vec3(0, 1, 1)), dot(hash33(i + vec3(1, 1, 1)), f - vec3(1, 1, 1)), u.x), u.y),
    u.z);
}

float thoughtWave(vec3 model, float thought) {
  float wave = smoothstep(-0.12, 0.42, noise3(model * 1.5 + vec3(thought * 0.7, -thought * 0.5, thought * 0.4)));
  return wave * wave;
}

vec3 spun(vec3 p, float angle) {
  float c = cos(angle);
  float s = sin(angle);
  return vec3(c * p.x + s * p.z, p.y, -s * p.x + c * p.z);
}
`;

const FLOATS_PER_MARK = 3;
const FLOATS_PER_LINK = 7;
const DOTS_PER_LINK = 28;

export const ORB_MARKS_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec3 a_mark;

uniform vec2 u_resolution;
uniform vec2 u_center;
uniform float u_radius;
uniform float u_time;
uniform float u_spin;
uniform float u_thinking;
uniform float u_thought;
uniform float u_speaking;
uniform float u_speech_time;
uniform float u_voice[${ORB_VOICE_SAMPLES}];
uniform float u_listening;
uniform float u_gather;

out vec2 v_offset;
flat out vec2 v_axis;
flat out float v_half_length;
flat out float v_half_width;
flat out float v_alpha;

const float PI = 3.141592653589793;

${THOUGHT_GLSL}

float voiceAt(float delay) {
  float place = clamp(delay, 0.0, 1.0) * float(${ORB_VOICE_SAMPLES - 1});
  int index = int(floor(place));
  return mix(u_voice[index], u_voice[min(index + 1, ${ORB_VOICE_SAMPLES - 1})], fract(place));
}

${ORB_POSE_GLSL}
void main() {
  vec2 corner = vec2(gl_VertexID == 1 || gl_VertexID == 2 || gl_VertexID == 4 ? 1.0 : -1.0, gl_VertexID == 2 || gl_VertexID == 4 || gl_VertexID == 5 ? 1.0 : -1.0);
  float seed = a_mark.z;
  float quiet = 1.0 - u_speaking;
  float thinking = u_thinking * quiet;

  float latitude = a_mark.y;
  float gathered = smoothstep(hash11(seed * 5.0 + 1.0) * 0.45, hash11(seed * 5.0 + 1.0) * 0.45 + 0.55, u_gather);
  vec3 model = shell(a_mark.x, latitude);
  vec3 normal = orient(shell(a_mark.x + u_spin, latitude));
  float viewAngle = acos(clamp(normal.z, -1.0, 1.0));
  float bearing = atan(normal.y, normal.x);
  float travel = viewAngle / PI;
  float settled = smoothstep(0.75, 1.0, u_gather);
  float tongue = 0.5 + 0.5 * sin(bearing * 3.0 + sin(bearing * 2.0 - u_speech_time * 0.6) * 1.6 + u_speech_time * 0.8 - viewAngle * 1.4);
  float flutter = 0.5 + 0.5 * sin(viewAngle * 9.0 - u_speech_time * 6.5 + bearing * 2.0);
  float stretch = u_speaking * settled * voiceAt(travel * 1.1) * (0.03 + 0.25 * mix(0.2, 1.0, tongue * tongue) * mix(0.5, 1.0, flutter));
  float heard = u_listening * quiet * (0.5 + 0.5 * sin(viewAngle * 8.0 + u_time * 7.0));
  float lift = 1.0 + heard * 0.05;
  float wave = thinking > 0.001 ? thoughtWave(model, u_thought) : 0.0;

  vec3 base = normal * lift;
  vec2 from = project(base) * u_radius;
  vec2 to = from + (project(base + normal * stretch) - project(base)) * u_radius;
  vec2 span = (to - from) * 0.5;
  v_half_length = length(span);
  v_axis = v_half_length > 0.001 ? span / v_half_length : vec2(0.0, 1.0);

  float near = smoothstep(-0.9, 1.0, base.z);
  float facing = smoothstep(-0.12, 0.28, normal.z);
  float limb = pow(1.0 - abs(normal.z), 2.0);
  v_half_width = max(u_radius * mix(0.0055, 0.0105, near) * (1.0 + heard * 0.7) * (1.0 + thinking * wave * 0.5) * mix(0.5, 1.0, gathered), 0.6);

  float restAlpha = mix(0.17, mix(0.7, 1.0, limb), facing) * (1.0 - 0.35 * thinking * (1.0 - wave) * (1.0 - limb));
  float speechAlpha = mix(0.18, 0.8 + 0.4 * smoothstep(0.02, 0.1, stretch), facing);
  v_alpha = clamp(mix(restAlpha, speechAlpha, u_speaking), 0.0, 1.0) * gathered;

  v_offset = corner * (v_half_length + v_half_width + 1.5);
  gl_Position = vec4(((u_center + (from + to) * 0.5 + v_offset) / u_resolution) * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const ORB_MARKS_FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform vec3 u_ink;

in vec2 v_offset;
flat in vec2 v_axis;
flat in float v_half_length;
flat in float v_half_width;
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
  float alpha = stroke * v_alpha;
  if (alpha < 0.004) discard;
  outputColor = vec4(u_ink, alpha);
}
`;

export const ORB_LINKS_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec4 a_ends;
layout(location = 1) in vec3 a_link;

uniform vec2 u_resolution;
uniform vec2 u_center;
uniform float u_radius;
uniform float u_spin;
uniform float u_thinking;
uniform float u_thought;
uniform float u_speaking;
uniform float u_gather;

out vec2 v_offset;
flat out float v_size;
flat out float v_alpha;

${THOUGHT_GLSL}
${ORB_POSE_GLSL}
void main() {
  vec2 corner = vec2(gl_VertexID == 1 || gl_VertexID == 2 || gl_VertexID == 4 ? 1.0 : -1.0, gl_VertexID == 2 || gl_VertexID == 4 || gl_VertexID == 5 ? 1.0 : -1.0);
  float along = a_link.x;
  float seed = a_link.y;
  float slot = a_link.z;
  vec3 model = normalize(mix(shell(a_ends.x, a_ends.y), shell(a_ends.z, a_ends.w), along));
  vec3 normal = orient(spun(model, u_spin));
  float thinking = u_thinking * (1.0 - u_speaking);
  float gathered = smoothstep(hash11(seed * 5.0 + 1.0) * 0.45, hash11(seed * 5.0 + 1.0) * 0.45 + 0.55, u_gather);
  float facing = smoothstep(-0.12, 0.28, normal.z);
  float wave = thoughtWave(model, u_thought);
  float run = fract(hash11(seed * 3.1 + slot) + u_thought * 0.55);
  float pulse = smoothstep(0.22, 0.0, abs(along - run * 1.6 + 0.3));
  v_alpha = facing * thinking * wave * (0.10 + 0.34 * pulse) * gathered;
  if (v_alpha < 0.004) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float near = smoothstep(-0.9, 1.0, normal.z);
  v_size = max(u_radius * 0.0044 * mix(0.8, 1.2, near), 0.55);
  v_offset = corner * (v_size + 1.0);
  gl_Position = vec4(((u_center + project(normal) * u_radius + v_offset) / u_resolution) * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const ORB_LINKS_FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform vec3 u_ink;

in vec2 v_offset;
flat in float v_size;
flat in float v_alpha;

out vec4 outputColor;

void main() {
  float alpha = (1.0 - smoothstep(v_size - 0.5, v_size + 0.5, length(v_offset))) * v_alpha;
  if (alpha < 0.004) discard;
  outputColor = vec4(u_ink, alpha);
}
`;

const DARK_INK = [1, 1, 1] as const;
const LIGHT_INK = [0.11, 0.42, 0.94] as const;
const DARK_ERROR_INK = [1, 0.42, 0.4] as const;
const LIGHT_ERROR_INK = [0.72, 0.12, 0.1] as const;

type ProgramFactory = (gl: WebGL2RenderingContext, vertex: string, fragment: string) => WebGLProgram;

export function createOrbMarks(gl: WebGL2RenderingContext, createProgram: ProgramFactory): OrbMarks {
  const marksProgram = createProgram(gl, ORB_MARKS_VERTEX_SHADER, ORB_MARKS_FRAGMENT_SHADER);
  const linksProgram = createProgram(gl, ORB_LINKS_VERTEX_SHADER, ORB_LINKS_FRAGMENT_SHADER);
  const marksBuffer = gl.createBuffer();
  const linksBuffer = gl.createBuffer();
  const marksArray = gl.createVertexArray();
  const linksArray = gl.createVertexArray();
  const dispose = () => {
    gl.deleteProgram(marksProgram);
    gl.deleteProgram(linksProgram);
    gl.deleteBuffer(marksBuffer);
    gl.deleteBuffer(linksBuffer);
    gl.deleteVertexArray(marksArray);
    gl.deleteVertexArray(linksArray);
  };
  if (!marksBuffer || !linksBuffer || !marksArray || !linksArray) {
    dispose();
    throw new Error("The voice orb could not allocate its marks");
  }

  const rows = layRows();
  const marks = layMarks(rows);
  const markCount = marks.length / FLOATS_PER_MARK;
  gl.bindVertexArray(marksArray);
  gl.bindBuffer(gl.ARRAY_BUFFER, marksBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, marks, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, FLOATS_PER_MARK, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(0, 1);

  const links = layLinks(rows);
  const linkCount = links.length / FLOATS_PER_LINK;
  gl.bindVertexArray(linksArray);
  gl.bindBuffer(gl.ARRAY_BUFFER, linksBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, links, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, FLOATS_PER_LINK * 4, 0);
  gl.vertexAttribDivisor(0, 1);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, FLOATS_PER_LINK * 4, 16);
  gl.vertexAttribDivisor(1, 1);
  gl.bindVertexArray(null);

  const uniformsOf = (program: WebGLProgram) => {
    const locations = new Map<string, WebGLUniformLocation>();
    return (name: string) => {
      const known = locations.get(name);
      if (known) return known;
      const location = gl.getUniformLocation(program, name);
      if (!location) throw new Error(`The voice orb shader is missing ${name}`);
      locations.set(name, location);
      return location;
    };
  };
  const markUniform = uniformsOf(marksProgram);
  const linkUniform = uniformsOf(linksProgram);

  return {
    dispose,
    draw(frame) {
      if (frame.gather <= 0) return;
      const luminance = frame.background[0] * 0.2126 + frame.background[1] * 0.7152 + frame.background[2] * 0.0722;
      const light = luminance > 0.5;
      const ink = frame.error > 0 ? (light ? LIGHT_ERROR_INK : DARK_ERROR_INK) : light ? LIGHT_INK : DARK_INK;
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);

      if (frame.thinking * (1 - frame.speaking) > 0.002) {
        gl.useProgram(linksProgram);
        gl.bindVertexArray(linksArray);
        gl.uniform3f(linkUniform("u_ink"), ink[0], ink[1], ink[2]);
        gl.uniform2f(linkUniform("u_resolution"), frame.width, frame.height);
        gl.uniform2f(linkUniform("u_center"), frame.centerX, frame.centerY);
        gl.uniform1f(linkUniform("u_radius"), frame.radius);
        gl.uniform1f(linkUniform("u_spin"), frame.spin);
        gl.uniform1f(linkUniform("u_thinking"), frame.thinking);
        gl.uniform1f(linkUniform("u_thought"), frame.thought);
        gl.uniform1f(linkUniform("u_speaking"), frame.speaking);
        gl.uniform1f(linkUniform("u_gather"), frame.gather);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, linkCount);
      }

      gl.useProgram(marksProgram);
      gl.bindVertexArray(marksArray);
      gl.uniform3f(markUniform("u_ink"), ink[0], ink[1], ink[2]);
      gl.uniform2f(markUniform("u_resolution"), frame.width, frame.height);
      gl.uniform2f(markUniform("u_center"), frame.centerX, frame.centerY);
      gl.uniform1f(markUniform("u_radius"), frame.radius);
      gl.uniform1f(markUniform("u_time"), frame.seconds);
      gl.uniform1f(markUniform("u_spin"), frame.spin);
      gl.uniform1f(markUniform("u_thinking"), frame.thinking);
      gl.uniform1f(markUniform("u_thought"), frame.thought);
      gl.uniform1f(markUniform("u_speaking"), frame.speaking);
      gl.uniform1f(markUniform("u_speech_time"), frame.speechTime);
      gl.uniform1fv(markUniform("u_voice"), frame.voice);
      gl.uniform1f(markUniform("u_listening"), frame.listening);
      gl.uniform1f(markUniform("u_gather"), frame.gather);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, markCount);
      gl.disable(gl.BLEND);
      gl.bindVertexArray(null);
    },
  };
}

type OrbNode = { longitude: number; latitude: number; seed: number };

function layRows(): OrbNode[][] {
  const rows: OrbNode[][] = [];
  let index = 0;
  for (let row = 0; row < ORB_ROWS; row += 1) {
    const latitude = ((row + 0.5) / ORB_ROWS - 0.5) * Math.PI;
    const columns = Math.max(3, Math.round(ORB_COLUMNS * Math.cos(latitude)));
    const nodes: OrbNode[] = [];
    for (let column = 0; column < columns; column += 1) {
      nodes.push({
        longitude: ((column + (row % 2) * 0.5) / columns) * Math.PI * 2,
        latitude,
        seed: (index * 0.6180339887498949) % 1,
      });
      index += 1;
    }
    rows.push(nodes);
  }
  return rows;
}

function layMarks(rows: readonly OrbNode[][]): Float32Array {
  return new Float32Array(rows.flat().flatMap((node) => [node.longitude, node.latitude, node.seed]));
}

function layLinks(rows: readonly OrbNode[][]): Float32Array {
  const links: number[] = [];
  const point = (node: OrbNode) => [
    Math.cos(node.latitude) * Math.sin(node.longitude),
    Math.sin(node.latitude),
    Math.cos(node.latitude) * Math.cos(node.longitude),
  ];
  rows.forEach((row, rowIndex) => {
    const above = rows[rowIndex + 1];
    row.forEach((node, column) => {
      const here = point(node);
      const neighbours = [row[(column + 1) % row.length] as OrbNode];
      if (above) {
        const closest = [...above].sort((left, right) => {
          const a = point(left);
          const b = point(right);
          return (b[0]! * here[0]! + b[1]! * here[1]! + b[2]! * here[2]!) - (a[0]! * here[0]! + a[1]! * here[1]! + a[2]! * here[2]!);
        });
        neighbours.push(closest[0] as OrbNode, closest[1] as OrbNode);
      }
      neighbours.forEach((neighbour, slot) => {
        for (let dot = 0; dot < DOTS_PER_LINK; dot += 1) {
          const along = ((dot * 0.6180339887498949) % 1) * 0.8 + 0.1;
          links.push(node.longitude, node.latitude, neighbour.longitude, neighbour.latitude, along, node.seed, slot);
        }
      });
    });
  });
  return new Float32Array(links);
}

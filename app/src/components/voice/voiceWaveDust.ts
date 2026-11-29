import { LIGHT_SCENE_PARTICLE_COLOR } from "../../design-system/sceneParticlePalette";
import { ORB_COLUMNS, ORB_POSE_GLSL, ORB_ROWS } from "./voiceOrbNumerals";
import { WAVE_FIELD_GLSL } from "./voiceWaveField";

export type WaveDustFrame = {
  background: readonly [number, number, number];
  centerX: number;
  centerY: number;
  elapsed: number;
  height: number;
  pixelRatio: number;
  quietField: number;
  radius: number;
  seconds: number;
  shortestSide: number;
  spin: number;
  width: number;
};

export type WaveDust = {
  dispose: () => void;
  draw: (frame: WaveDustFrame) => void;
};

const CELL = 2.9;

const VERTEX = `#version 300 es
precision highp float;

uniform vec2 u_resolution;
uniform vec2 u_center;
uniform float u_cell;
uniform float u_columns;
uniform float u_radius;
uniform float u_shortest;
uniform float u_time;
uniform float u_spin;
uniform float u_elapsed;
uniform float u_light;
uniform float u_quiet_field;

flat out float v_alpha;
flat out float v_scale;
flat out float v_travelled;

const float PI = 3.141592653589793;
const float TAU = 6.283185307179586;

${WAVE_FIELD_GLSL}
${ORB_POSE_GLSL}

vec3 unorient(vec3 p) {
  float lean = -0.44;
  float nod = 0.3;
  p.xy = mat2(cos(lean), -sin(lean), sin(lean), cos(lean)) * p.xy;
  p.yz = mat2(cos(nod), -sin(nod), sin(nod), cos(nod)) * p.yz;
  return p;
}

vec3 markNear(vec3 direction, float row) {
  float latitude = ((row + 0.5) / ${ORB_ROWS.toFixed(1)} - 0.5) * PI;
  float columns = max(3.0, floor(${ORB_COLUMNS.toFixed(1)} * cos(latitude) + 0.5));
  float stagger = mod(row, 2.0) * 0.5;
  float longitude = atan(direction.x, direction.z);
  float column = floor(longitude / TAU * columns - stagger + 0.5) + stagger;
  return shell(column / columns * TAU, latitude);
}

void hide() {
  gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
  gl_PointSize = 0.0;
  v_alpha = 0.0;
  v_scale = 1.0;
  v_travelled = 0.0;
}

void main() {
  vec2 cell = vec2(mod(float(gl_VertexID), u_columns), floor(float(gl_VertexID) / u_columns));
  vec2 home = (cell + 0.5 + particleJitter(cell)) * u_cell;
  float seed = particleSeedAt(cell);
  vec2 place = (home - u_center) / u_radius;
  float reach = length(place);
  float sphere = u_radius / u_shortest;
  float coverage = inkAt(place * (sphere / 0.235), reach, 1.0);
  float density = smoothstep(seed - 0.06, seed + 0.06, coverage);
  if (density < 0.02) {
    hide();
    return;
  }
  vec2 edgeDistance = (u_resolution * 0.5 - abs(home - u_resolution * 0.5)) / u_shortest;
  float edgeFade = smoothstep(0.012, 0.09, min(edgeDistance.x, edgeDistance.y));
  float resting = mix(0.23, 0.76, seed) * density * mix(0.45, 0.85, coverage) * edgeFade
    * mix(0.525, 1.75, u_light) * mix(1.0, mix(0.85, 0.4, u_light), u_quiet_field);

  float bearing = atan(place.y, place.x);
  vec2 heading = vec2(cos(bearing), sin(bearing));
  vec2 side = mix(u_center, u_resolution - u_center, step(0.0, heading)) / u_radius;
  float edge = min(side.x / max(abs(heading.x), 0.001), side.y / max(abs(heading.y), 0.001));
  vec2 ellipse = heading / (vec2(4.08, 2.4) * 0.235 / sphere);
  edge = min(edge, 0.9 / length(ellipse));
  float share = clamp(reach / edge, 0.0, 1.0);
  float angle = acos(clamp(1.0 - 2.0 * share * share, -1.0, 1.0));
  vec3 direction = unorient(vec3(cos(bearing) * sin(angle), sin(bearing) * sin(angle), cos(angle)));
  float row = clamp(floor((asin(clamp(direction.y, -1.0, 1.0)) / PI + 0.5) * ${ORB_ROWS.toFixed(1)}), 0.0, ${(ORB_ROWS - 1).toFixed(1)});
  vec3 mark = markNear(direction, row);

  float pull = clamp((u_elapsed - 0.15 * share) / 2.2, 0.0, 1.0);
  float gathered = mix(pull * pull * (3.0 - 2.0 * pull), pull * pull * pull * (pull * (pull * 6.0 - 15.0) + 10.0), 0.35);
  float settling = smoothstep(1.85, 2.85, u_elapsed);
  float bend = max(angle * gathered, 0.0001);
  float span = mix(reach, angle, gathered);
  vec3 bowed = vec3(
    vec2(cos(bearing), sin(bearing)) * sin(bend) / bend * span,
    (cos(bend) - 1.0) / bend * span + gathered
  );
  float bulge = sin(direction.x * 3.1 + 1.0) * sin(direction.y * 2.7 + 2.1) + 0.6 * sin(direction.z * 3.6 + 0.4);
  float loose = smoothstep(0.35, 0.9, gathered) * (1.0 - settling);
  bowed *= 1.0 - loose * (0.17 - 0.07 * bulge);
  vec3 body = mix(unorient(bowed), mark, settling);
  body = mix(body, normalize(body), settling);
  body.xz = mat2(cos(u_spin), -sin(u_spin), sin(u_spin), cos(u_spin)) * body.xz;
  vec3 seen = orient(body);
  vec2 point = seen.xy * (CAMERA / (CAMERA - min(seen.z, 2.2))) * mix(1.0, 0.955, gathered);

  float depth = mix(0.3, 1.0, smoothstep(-0.5, 0.45, seen.z));
  v_alpha = clamp(mix(resting, max(resting, 0.9 * depth), smoothstep(0.1, 0.95, gathered)), 0.0, 1.0) * (1.0 - smoothstep(2.5, 3.05, u_elapsed)) * (1.0 - smoothstep(1.4, 2.2, seen.z));
  v_scale = mix(1.0, 1.3, gathered);
  v_travelled = gathered;
  gl_PointSize = u_cell * 0.6 * v_scale + 1.0;
  gl_Position = vec4(((u_center + point * u_radius) / u_resolution) * 2.0 - 1.0, 0.0, 1.0);
}
`;

const FRAGMENT = `#version 300 es
precision highp float;

uniform float u_cell;
uniform float u_light;
uniform vec3 u_ink;
uniform vec3 u_home_ink;

flat in float v_alpha;
flat in float v_scale;
flat in float v_travelled;

out vec4 outputColor;

void main() {
  float size = u_cell * 0.6 * v_scale + 1.0;
  float distanceOut = length(gl_PointCoord - 0.5) * size / u_cell / v_scale;
  float dot = 1.0 - smoothstep(mix(0.105, 0.17, u_light), mix(0.185, 0.27, u_light), distanceOut);
  outputColor = vec4(mix(u_home_ink, u_ink, smoothstep(0.1, 0.8, v_travelled)), clamp(dot * v_alpha * mix(1.0, 1.3, u_light), 0.0, 1.0));
}
`;

export function createWaveDust(
  gl: WebGL2RenderingContext,
  createProgram: (gl: WebGL2RenderingContext, vertex: string, fragment: string) => WebGLProgram,
): WaveDust {
  const program = createProgram(gl, VERTEX, FRAGMENT);
  const vertexArray = gl.createVertexArray();
  if (!vertexArray) {
    gl.deleteProgram(program);
    throw new Error("The voice scene could not allocate its wave particles");
  }
  const locations = new Map<string, WebGLUniformLocation>();
  const uniform = (name: string) => {
    const known = locations.get(name);
    if (known) return known;
    const location = gl.getUniformLocation(program, name);
    if (!location) throw new Error(`The wave particle shader is missing ${name}`);
    locations.set(name, location);
    return location;
  };
  return {
    dispose() {
      gl.deleteProgram(program);
      gl.deleteVertexArray(vertexArray);
    },
    draw(frame) {
      const luminance = frame.background[0] * 0.2126 + frame.background[1] * 0.7152 + frame.background[2] * 0.0722;
      const light = luminance > 0.7 ? 1 : 0;
      const cell = CELL * Math.max(frame.pixelRatio, 1);
      const columns = Math.ceil(frame.width / cell);
      const rows = Math.ceil(frame.height / cell);
      gl.useProgram(program);
      gl.bindVertexArray(vertexArray);
      gl.uniform2f(uniform("u_resolution"), frame.width, frame.height);
      gl.uniform2f(uniform("u_center"), frame.centerX, frame.centerY);
      gl.uniform1f(uniform("u_cell"), cell);
      gl.uniform1f(uniform("u_columns"), columns);
      gl.uniform1f(uniform("u_radius"), frame.radius);
      gl.uniform1f(uniform("u_shortest"), frame.shortestSide);
      gl.uniform1f(uniform("u_time"), frame.seconds);
      gl.uniform1f(uniform("u_spin"), frame.spin);
      gl.uniform1f(uniform("u_elapsed"), frame.elapsed);
      gl.uniform1f(uniform("u_light"), light);
      gl.uniform1f(uniform("u_quiet_field"), frame.quietField);
      if (light) {
        gl.uniform3f(uniform("u_ink"), 0.11, 0.42, 0.94);
        gl.uniform3f(uniform("u_home_ink"), LIGHT_SCENE_PARTICLE_COLOR[0] * 0.62, LIGHT_SCENE_PARTICLE_COLOR[1] * 0.72, LIGHT_SCENE_PARTICLE_COLOR[2] * 0.94);
      } else {
        gl.uniform3f(uniform("u_ink"), 1, 1, 1);
        gl.uniform3f(uniform("u_home_ink"), 0.91, 0.92, 0.95);
      }
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
      gl.drawArrays(gl.POINTS, 0, columns * rows);
      gl.disable(gl.BLEND);
      gl.bindVertexArray(null);
    },
  };
}

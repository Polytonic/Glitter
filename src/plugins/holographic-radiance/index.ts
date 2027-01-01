import type { Plugin } from '../../plugin/Plugin';
import type { EngineContext, GestureEvent } from '../../engine/types';
import { createProgram } from '../../engine/gl-utils';
import { ParamSlider } from '../../engine/ParamSlider';
import type { ArrowState } from '../../engine/ArrowInput';
import { ArrowCursor } from '../../engine/ArrowCursor';
import quadVert from '../../shaders/fullscreen-quad.vert';
import presetSrc from './preset.glsl';
import brushSrc from './brush.glsl';
import bounceSrc from './bounce.glsl';
import leavesSrc from './leaves.glsl';
import upSrc from './up.glsl';
import downSrc from './down.glsl';
import pixelsSrc from './pixels.glsl';
import displaySrc from './display.glsl';

// Holographic Radiance Cascades (HRC) — Rouli Freeman, Alexander Sannikov, Adrian Margel
//   "Holographic Radiance Cascades for 2D Global Illumination" (arXiv:2505.02041, 2025).
// Reciprocal / adjoint transpose formulation & tent slope-variance equalization:
//   Orion Reed (Reciprocal HRC), extended here with 3-channel RGB Beer-Lambert
//   transmittance and diffuse multi-bounce global illumination in WebGL2.

const CHORD = [0.96043387, 1.3582586] as const;

function joinWeight(length: number, rise: number, bend: number, tent: boolean): number {
  const ar = Math.abs(rise);
  if (ar > length || ((rise - bend) & 1) !== 0) return 0;
  const tented = tent && ar >= 2 && ar <= length - 2;
  const k = Math.abs(bend);
  return k === 0 ? (tented ? 0.75 : 1) : k === 1 ? 0.5 : k === 2 && tented ? 0.125 : 0;
}

const coneCache = new Map<string, Float32Array>();

export function buildConeTable(N: number, tent: boolean, samples = 1 << 17): Float32Array {
  const key = `${N}:${tent ? 1 : 0}`;
  const hit = coneCache.get(key);
  if (hit) return hit;

  const crofton = new Float64Array(2 * N + 1);
  const dTheta = Math.PI / (2 * samples);
  for (let i = 0; i < samples; i++) {
    const slope = Math.tan((i + 0.5) * dTheta - Math.PI / 4);
    const u = N * (slope + 1);
    const k = Math.min(2 * N - 1, Math.max(0, Math.floor(u)));
    const weight = dTheta / (CHORD[0] + (CHORD[1] - CHORD[0]) * Math.abs(slope));
    crofton[k] += weight * (k + 1 - u);
    crofton[k + 1] += weight * (u - k);
  }

  const levels = new Map<number, Float64Array>([[N, crofton]]);
  for (let length = N; length > 1; length >>= 1) {
    const parent = levels.get(length)!;
    const half = length >> 1;
    const child = new Float64Array(2 * half + 1);
    for (let a = -half; a <= half; a++) {
      for (let bend = -2; bend <= 2; bend++) {
        const rise = 2 * a + bend;
        const w = joinWeight(length, rise, bend, tent);
        if (w !== 0) {
          child[a + half] += w * (parent[rise + length] ?? 0);
        }
      }
    }
    levels.set(half, child);
  }

  const table: number[] = [];
  for (let length = 1; length <= N; length <<= 1) {
    const arr = levels.get(length)!;
    for (let i = 0; i < arr.length; i++) {
      table.push(2 * arr[i]);
    }
  }

  const out = new Float32Array(table);
  coneCache.set(key, out);
  return out;
}

function coneLevelOffset(length: number): number {
  return 2 * length - 2 + Math.round(Math.log2(length));
}

type RGB = [number, number, number];

interface PresetSpec {
  id: string;
  index: number;
  label: string;
  bounces: boolean;
  lantern: boolean;
  orbitCenter: [number, number];
  orbitRadii: [number, number];
  swatch: string;
}

const PRESETS: PresetSpec[] = [
  {
    id: 'sanctuary', index: 0, label: 'Stained-glass sanctuary',
    bounces: true, lantern: true, orbitCenter: [0.34, 0.50], orbitRadii: [0.06, 0.17], swatch: 'white',
  },
  {
    id: 'pinhole', index: 1, label: 'Prism pinhole',
    bounces: true, lantern: false, orbitCenter: [0.36, 0.50], orbitRadii: [0.05, 0.14], swatch: 'warm',
  },
  {
    id: 'cornell', index: 2, label: 'Cornell bounce maze',
    bounces: true, lantern: true, orbitCenter: [0.50, 0.50], orbitRadii: [0.16, 0.15], swatch: 'warm',
  },
  {
    id: 'nebula', index: 3, label: 'Luminous nebulae',
    bounces: true, lantern: true, orbitCenter: [0.50, 0.50], orbitRadii: [0.15, 0.12], swatch: 'warm',
  },
  {
    id: 'spokes', index: 4, label: 'Spokes & pin shadows',
    bounces: false, lantern: false, orbitCenter: [0.38, 0.52], orbitRadii: [0.08, 0.08], swatch: 'white',
  },
  {
    id: 'furnace', index: 5, label: 'Radiometric furnace',
    bounces: false, lantern: false, orbitCenter: [0.50, 0.50], orbitRadii: [0.08, 0.08], swatch: 'white',
  },
];

const SWATCHES: Record<string, { label: string; rgb: RGB }> = {
  warm: { label: 'Warm gold', rgb: [1.0, 0.76, 0.44] },
  white: { label: 'Pure daylight', rgb: [0.96, 0.97, 1.0] },
  ruby: { label: 'Ruby crimson', rgb: [1.0, 0.20, 0.24] },
  emerald: { label: 'Viridian emerald', rgb: [0.20, 0.92, 0.56] },
  sapphire: { label: 'Chartres cobalt', rgb: [0.26, 0.50, 1.0] },
  violet: { label: 'Amethyst', rgb: [0.76, 0.36, 1.0] },
};

const TOOL_MODES: Record<string, number> = {
  light: 1,
  glass: 2,
  wall: 3,
  diffuse: 4,
  fog: 5,
  erase: 6,
};

interface UpLevel {
  length: number;
  width: number;
  height: number;
  fbo: WebGLFramebuffer;
  keptRad: WebGLTexture;
  keptTrans: WebGLTexture;
  otherRad: WebGLTexture;
}

interface DownLevel {
  length: number;
  width: number;
  height: number;
  fbo: WebGLFramebuffer;
  adjG: WebGLTexture;
  adjH: WebGLTexture;
}

interface SceneSlot {
  fbo: WebGLFramebuffer;
  emitTex: WebGLTexture;
  matTex: WebGLTexture;
}

interface CascadeBuffers {
  N: number;
  scene: [SceneSlot, SceneSlot];
  bounceFbo: WebGLFramebuffer;
  bounceTex: WebGLTexture;
  leavesFbo: WebGLFramebuffer;
  leavesRad: WebGLTexture;
  leavesTrans: WebGLTexture;
  upLevels: Map<number, UpLevel>;
  downLevels: Map<number, DownLevel>;
  fluenceFbo: [WebGLFramebuffer, WebGLFramebuffer];
  fluenceTex: [WebGLTexture, WebGLTexture];
  conesTex: WebGLTexture;
  cones1: [number, number, number];
  allTextures: WebGLTexture[];
  allFbos: WebGLFramebuffer[];
}

type UniformMap = Record<string, WebGLUniformLocation | null>;

function locate(gl: WebGL2RenderingContext, prog: WebGLProgram, names: string[]): UniformMap {
  const out: UniformMap = {};
  for (const name of names) {
    out[name] = gl.getUniformLocation(prog, name);
  }
  return out;
}

export class HolographicRadiancePlugin implements Plugin {
  readonly name = 'Holographic Radiance';
  private keyboard = new ArrowCursor();
  private sliders!: ParamSlider;
  private motionSelect!: HTMLSelectElement;
  private bounceSelect!: HTMLSelectElement;
  private swatchSelect!: HTMLSelectElement;

  private vao!: WebGLVertexArrayObject;
  private presetProg!: WebGLProgram;
  private brushProg!: WebGLProgram;
  private bounceProg!: WebGLProgram;
  private leavesProg!: WebGLProgram;
  private upProg!: WebGLProgram;
  private downProg!: WebGLProgram;
  private pixelsProg!: WebGLProgram;
  private displayProg!: WebGLProgram;

  private uPreset!: UniformMap;
  private uBrush!: UniformMap;
  private uBounce!: UniformMap;
  private uLeaves!: UniformMap;
  private uUp!: UniformMap;
  private uDown!: UniformMap;
  private uPixels!: UniformMap;
  private uDisplay!: UniformMap;

  private buffers: CascadeBuffers | null = null;
  private sceneIdx = 0;

  private N = 256;
  private tent = true;
  private bounces = true;
  private paused = false;
  private viewMode = 0; // 0 = tone map, 1 = Viridis log10 bands
  private exposureStops = 0.5;

  private preset = PRESETS[0];
  private tool = 'lantern';
  private swatchKey = 'white';
  private brushSizePct = 3.5;
  private brightness = 3.6;

  private phase = 0;
  private lanternActive = true;
  private manualLantern = false;
  private lanternDomainPos: [number, number] = [0.34, 0.50];

  private brushFromScreen: [number, number] = [0.5, 0.5];
  private brushToScreen: [number, number] = [0.5, 0.5];
  private brushPending = false;
  private solveDirty = true;
  private pausedBounceSettled = false;

  init(ctx: EngineContext) {
    const { gl } = ctx;
    if (!gl.getExtension('EXT_color_buffer_float')) {
      throw new Error('Holographic Radiance requires EXT_color_buffer_float');
    }
    gl.getExtension('OES_texture_float_linear');

    this.keyboard.attach(ctx.canvas, 'seed');
    this.vao = gl.createVertexArray()!;

    this.presetProg = createProgram(gl, quadVert, presetSrc);
    this.brushProg = createProgram(gl, quadVert, brushSrc);
    this.bounceProg = createProgram(gl, quadVert, bounceSrc);
    this.leavesProg = createProgram(gl, quadVert, leavesSrc);
    this.upProg = createProgram(gl, quadVert, upSrc);
    this.downProg = createProgram(gl, quadVert, downSrc);
    this.pixelsProg = createProgram(gl, quadVert, pixelsSrc);
    this.displayProg = createProgram(gl, quadVert, displaySrc);

    this.uPreset = locate(gl, this.presetProg, ['u_preset', 'u_N']);
    this.uBrush = locate(gl, this.brushProg, [
      'u_prevEmit', 'u_prevMat', 'u_from', 'u_to', 'u_radius', 'u_mode', 'u_color', 'u_intensity',
    ]);
    this.uBounce = locate(gl, this.bounceProg, ['u_prevFluence', 'u_sceneEmit', 'u_sceneMat', 'u_enabled']);
    this.uLeaves = locate(gl, this.leavesProg, [
      'u_sceneEmit', 'u_sceneMat', 'u_bounceTex', 'u_N', 'u_orientation',
      'u_lanternOn', 'u_lanternPos', 'u_lanternRad', 'u_lanternColor',
    ]);
    this.uUp = locate(gl, this.upProg, [
      'u_leavesRad', 'u_leavesTrans', 'u_keptRadIn', 'u_keptTransIn', 'u_otherRadIn',
      'u_N', 'u_length', 'u_tent',
    ]);
    this.uDown = locate(gl, this.downProg, [
      'u_leavesRad', 'u_leavesTrans', 'u_keptRad', 'u_keptTrans', 'u_adjGIn', 'u_adjHIn',
      'u_conesTex', 'u_N', 'u_length', 'u_tent', 'u_top', 'u_coneOffset',
    ]);
    this.uPixels = locate(gl, this.pixelsProg, [
      'u_sceneEmit', 'u_sceneMat', 'u_bounceTex', 'u_leavesRad', 'u_leavesTrans',
      'u_adjG', 'u_adjH', 'u_prevOrientFluence', 'u_N', 'u_orientation', 'u_cones1',
      'u_lanternOn', 'u_lanternPos', 'u_lanternRad', 'u_lanternColor',
    ]);
    this.uDisplay = locate(gl, this.displayProg, [
      'u_fluenceTex', 'u_sceneEmit', 'u_sceneMat', 'u_bounceTex', 'u_resolution', 'u_N',
      'u_exposure', 'u_viewMode', 'u_lanternOn', 'u_lanternPos', 'u_lanternRad', 'u_lanternColor',
    ]);

    this.allocateCascade(gl, this.N);
    this.loadPreset(gl, this.preset);
    this.buildUI(ctx);
  }

  private screenToDomain(ctx: EngineContext, sx: number, sy: number): [number, number] {
    const w = Math.max(1, ctx.width);
    const h = Math.max(1, ctx.height);
    const maxDim = Math.max(w, h);
    const dx = (sx - 0.5) * (w / maxDim) + 0.5;
    const dy = (sy - 0.5) * (h / maxDim) + 0.5;
    return [Math.min(0.995, Math.max(0.005, dx)), Math.min(0.995, Math.max(0.005, dy))];
  }

  private buildUI(ctx: EngineContext) {
    const s = this.sliders = new ParamSlider();
    s.addSection('Radiance studio');
    s.addNote('Drag to steer the lantern or paint glowing lights, stained glass and bounce walls.');

    s.addSelect({
      label: 'Scene', value: this.preset.id,
      options: PRESETS.map(p => ({ value: p.id, label: p.label })),
      onChange: value => {
        const found = PRESETS.find(p => p.id === value);
        if (!found) return;
        this.preset = found;
        this.bounces = found.bounces;
        this.swatchKey = found.swatch;
        this.bounceSelect.value = this.bounces ? 'on' : 'off';
        this.swatchSelect.value = this.swatchKey;
        this.loadPreset(ctx.gl, found);
      },
    });

    s.addSelect({
      label: 'Tool', value: this.tool,
      options: [
        { value: 'lantern', label: 'Steer lantern' },
        { value: 'light', label: 'Paint light' },
        { value: 'glass', label: 'Paint stained glass' },
        { value: 'wall', label: 'Paint dark wall' },
        { value: 'diffuse', label: 'Paint bounce wall' },
        { value: 'fog', label: 'Paint glowing mist' },
        { value: 'erase', label: 'Erase' },
      ],
      onChange: value => { this.tool = value; },
    });

    this.swatchSelect = s.addSelect({
      label: 'Color', value: this.swatchKey,
      options: Object.entries(SWATCHES).map(([k, v]) => ({ value: k, label: v.label })),
      onChange: value => {
        this.swatchKey = value;
        this.markDirty();
      },
    });

    s.addSlider({
      label: 'Size %', min: 1, max: 12, value: this.brushSizePct, step: 0.5,
      onChange: value => {
        this.brushSizePct = value;
        this.markDirty();
      },
    });

    s.addSlider({
      label: 'Brightness', min: 0.5, max: 8.0, value: this.brightness, step: 0.25,
      onChange: value => {
        this.brightness = value;
        this.markDirty();
      },
    });

    s.addSection('Reciprocal cascade');
    this.motionSelect = s.addSelect({
      label: 'Motion', value: 'live',
      options: [
        { value: 'live', label: 'Drifting lantern' },
        { value: 'paused', label: 'Still' },
      ],
      onChange: value => {
        this.paused = value === 'paused';
        this.markDirty();
      },
    });

    s.addSelect({
      label: 'Tent filter', value: 'on',
      options: [
        { value: 'on', label: 'On · equal slope spread' },
        { value: 'off', label: 'Off · plain HRC' },
      ],
      onChange: value => {
        this.tent = value === 'on';
        this.uploadCones(ctx.gl);
        this.markDirty();
      },
    });

    this.bounceSelect = s.addSelect({
      label: 'Bounces', value: this.bounces ? 'on' : 'off',
      options: [
        { value: 'on', label: 'Multi-bounce diffuse' },
        { value: 'off', label: 'Single-shot direct' },
      ],
      onChange: value => {
        this.bounces = value === 'on';
        this.markDirty();
      },
    });

    s.addSelect({
      label: 'Grid', value: String(this.N),
      options: [
        { value: '128', label: '128 × 128' },
        { value: '256', label: '256 × 256' },
        { value: '512', label: '512 × 512' },
      ],
      onChange: value => {
        const nextN = Number(value);
        if (nextN === this.N) return;
        this.N = nextN;
        this.allocateCascade(ctx.gl, this.N);
        this.loadPreset(ctx.gl, this.preset);
      },
    });

    s.addSelect({
      label: 'View', value: 'tone',
      options: [
        { value: 'tone', label: 'Filmic tone map' },
        { value: 'banded', label: 'Log10 contours (Viridis)' },
      ],
      onChange: value => {
        this.viewMode = value === 'banded' ? 1 : 0;
      },
    });

    s.addSlider({
      label: 'Exposure', min: -2.0, max: 4.0, value: this.exposureStops, step: 0.25,
      onChange: value => { this.exposureStops = value; },
    });

    s.addButtons([
      {
        label: 'Resume drift',
        onClick: () => {
          this.manualLantern = false;
          this.lanternActive = true;
          this.paused = false;
          this.motionSelect.value = 'live';
          this.markDirty();
        },
      },
      {
        label: 'Reset scene',
        onClick: () => this.loadPreset(ctx.gl, this.preset),
      },
      {
        label: 'Clear canvas',
        onClick: () => this.clearScene(ctx.gl),
      },
    ]);
    s.addNote('Merge down is the transpose of merge up, guaranteeing exact p ↔ q light reciprocity.');
  }

  private markDirty() {
    this.solveDirty = true;
    this.pausedBounceSettled = false;
  }

  private allocateCascade(gl: WebGL2RenderingContext, N: number) {
    this.destroyCascade(gl);

    const allTextures: WebGLTexture[] = [];
    const allFbos: WebGLFramebuffer[] = [];

    const makeTex = (w: number, h: number, internalFormat: number, format: number, type: number) => {
      const tex = gl.createTexture()!;
      allTextures.push(tex);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, type, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
    };

    const makeRgba16f = (w: number, h: number) =>
      makeTex(w, h, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT);

    const makeFbo = (attachments: WebGLTexture[]) => {
      const fbo = gl.createFramebuffer()!;
      allFbos.push(fbo);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      const drawBufs: number[] = [];
      attachments.forEach((tex, idx) => {
        const att = gl.COLOR_ATTACHMENT0 + idx;
        gl.framebufferTexture2D(gl.FRAMEBUFFER, att, gl.TEXTURE_2D, tex, 0);
        drawBufs.push(att);
      });
      gl.drawBuffers(drawBufs);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error(`Holographic Radiance FBO incomplete: 0x${status.toString(16)}`);
      }
      return fbo;
    };

    const makeSceneSlot = (): SceneSlot => {
      const emitTex = makeRgba16f(N, N);
      const matTex = makeRgba16f(N, N);
      return { fbo: makeFbo([emitTex, matTex]), emitTex, matTex };
    };

    const scene: [SceneSlot, SceneSlot] = [makeSceneSlot(), makeSceneSlot()];
    const bounceTex = makeRgba16f(N, N);
    const bounceFbo = makeFbo([bounceTex]);

    const leavesRad = makeRgba16f(N, 2 * N);
    const leavesTrans = makeRgba16f(N, 2 * N);
    const leavesFbo = makeFbo([leavesRad, leavesTrans]);

    const rows = N + 1;
    const upLevels = new Map<number, UpLevel>();
    for (let L = 2; L <= (N >> 1); L <<= 1) {
      const width = (N / L) * (2 * L + 1);
      const keptRad = makeRgba16f(width, rows);
      const keptTrans = makeRgba16f(width, rows);
      const otherRad = makeRgba16f(width, rows);
      const fbo = makeFbo([keptRad, keptTrans, otherRad]);
      upLevels.set(L, { length: L, width, height: rows, fbo, keptRad, keptTrans, otherRad });
    }

    const downLevels = new Map<number, DownLevel>();
    for (let L = N >> 1; L >= 1; L >>= 1) {
      const width = (N / L) * (2 * L + 1);
      const adjG = makeRgba16f(width, rows);
      const adjH = makeRgba16f(width, rows);
      const fbo = makeFbo([adjG, adjH]);
      downLevels.set(L, { length: L, width, height: rows, fbo, adjG, adjH });
    }

    const fl0 = makeRgba16f(N, N);
    const fl1 = makeRgba16f(N, N);
    const fluenceFbo: [WebGLFramebuffer, WebGLFramebuffer] = [makeFbo([fl0]), makeFbo([fl1])];

    const conesData = buildConeTable(N, this.tent);
    const conesTex = gl.createTexture()!;
    allTextures.push(conesTex);
    gl.bindTexture(gl.TEXTURE_2D, conesTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, conesData.length, 1, 0, gl.RED, gl.FLOAT, conesData);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    this.buffers = {
      N,
      scene,
      bounceFbo,
      bounceTex,
      leavesFbo,
      leavesRad,
      leavesTrans,
      upLevels,
      downLevels,
      fluenceFbo,
      fluenceTex: [fl0, fl1],
      conesTex,
      cones1: [conesData[0], conesData[1], conesData[2]],
      allTextures,
      allFbos,
    };
  }

  private uploadCones(gl: WebGL2RenderingContext) {
    if (!this.buffers) return;
    const conesData = buildConeTable(this.buffers.N, this.tent);
    gl.bindTexture(gl.TEXTURE_2D, this.buffers.conesTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, conesData.length, 1, 0, gl.RED, gl.FLOAT, conesData);
    this.buffers.cones1 = [conesData[0], conesData[1], conesData[2]];
  }

  private destroyCascade(gl: WebGL2RenderingContext) {
    if (!this.buffers) return;
    for (const fbo of this.buffers.allFbos) gl.deleteFramebuffer(fbo);
    for (const tex of this.buffers.allTextures) gl.deleteTexture(tex);
    this.buffers = null;
  }

  private clearFbos(gl: WebGL2RenderingContext, fbos: WebGLFramebuffer[], w: number, h: number) {
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    for (const fbo of fbos) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
  }

  private loadPreset(gl: WebGL2RenderingContext, preset: PresetSpec) {
    if (!this.buffers) return;
    const { N } = this.buffers;
    this.sceneIdx = 0;
    this.phase = 0;
    this.manualLantern = false;
    this.lanternActive = preset.lantern;
    this.updateOrbitPosition();
    this.brushPending = false;

    gl.bindVertexArray(this.vao);
    gl.useProgram(this.presetProg);
    gl.uniform1i(this.uPreset.u_preset, preset.index);
    gl.uniform1f(this.uPreset.u_N, N);
    gl.viewport(0, 0, N, N);
    for (let i = 0; i < 2; i++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.buffers.scene[i].fbo);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    this.clearFbos(gl, [this.buffers.bounceFbo, ...this.buffers.fluenceFbo], N, N);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.markDirty();
  }

  private clearScene(gl: WebGL2RenderingContext) {
    if (!this.buffers) return;
    const { N } = this.buffers;
    this.sceneIdx = 0;
    this.lanternActive = false;
    this.brushPending = false;

    gl.bindVertexArray(this.vao);
    gl.useProgram(this.brushProg);
    gl.uniform1i(this.uBrush.u_mode, -1);
    gl.viewport(0, 0, N, N);
    for (let i = 0; i < 2; i++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.buffers.scene[i].fbo);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    this.clearFbos(gl, [this.buffers.bounceFbo, ...this.buffers.fluenceFbo], N, N);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.markDirty();
  }

  private updateOrbitPosition() {
    if (this.manualLantern) return;
    const [cx, cy] = this.preset.orbitCenter;
    const [rx, ry] = this.preset.orbitRadii;
    this.lanternDomainPos = [
      cx + rx * Math.cos(this.phase * 0.85),
      cy + ry * Math.sin(this.phase * 1.15),
    ];
  }

  private bindTex(gl: WebGL2RenderingContext, unit: number, tex: WebGLTexture) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  }

  private applyBrushPass(ctx: EngineContext) {
    if (!this.buffers) return;
    const { gl } = ctx;
    const { N, scene } = this.buffers;
    const mode = TOOL_MODES[this.tool];
    if (!mode) return;

    const fromDom = this.screenToDomain(ctx, this.brushFromScreen[0], this.brushFromScreen[1]);
    const toDom = this.screenToDomain(ctx, this.brushToScreen[0], this.brushToScreen[1]);
    const radiusDom = this.brushSizePct / 200;
    const rgb = SWATCHES[this.swatchKey]?.rgb ?? SWATCHES.warm.rgb;

    const src = scene[this.sceneIdx];
    const dst = scene[1 - this.sceneIdx];

    gl.useProgram(this.brushProg);
    this.bindTex(gl, 0, src.emitTex);
    this.bindTex(gl, 1, src.matTex);
    gl.uniform1i(this.uBrush.u_prevEmit, 0);
    gl.uniform1i(this.uBrush.u_prevMat, 1);
    gl.uniform2f(this.uBrush.u_from, fromDom[0], fromDom[1]);
    gl.uniform2f(this.uBrush.u_to, toDom[0], toDom[1]);
    gl.uniform1f(this.uBrush.u_radius, radiusDom);
    gl.uniform1i(this.uBrush.u_mode, mode);
    gl.uniform3f(this.uBrush.u_color, rgb[0], rgb[1], rgb[2]);
    gl.uniform1f(this.uBrush.u_intensity, this.brightness);

    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
    gl.viewport(0, 0, N, N);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.sceneIdx = 1 - this.sceneIdx;
  }

  private solveCascadeOnce(gl: WebGL2RenderingContext) {
    if (!this.buffers) return;
    const B = this.buffers;
    const { N } = B;
    const curScene = B.scene[this.sceneIdx];
    const lanternRad = this.brushSizePct / 200;
    const swatch = SWATCHES[this.swatchKey]?.rgb ?? SWATCHES.white.rgb;
    const lanternCol: RGB = [
      swatch[0] * this.brightness,
      swatch[1] * this.brightness,
      swatch[2] * this.brightness,
    ];
    const lanternOn = this.lanternActive ? 1 : 0;
    const tentInt = this.tent ? 1 : 0;

    // 1. Update diffuse bounce re-emission from previous frame's fluence
    gl.useProgram(this.bounceProg);
    this.bindTex(gl, 0, B.fluenceTex[1]);
    this.bindTex(gl, 1, curScene.emitTex);
    this.bindTex(gl, 2, curScene.matTex);
    gl.uniform1i(this.uBounce.u_prevFluence, 0);
    gl.uniform1i(this.uBounce.u_sceneEmit, 1);
    gl.uniform1i(this.uBounce.u_sceneMat, 2);
    gl.uniform1i(this.uBounce.u_enabled, this.bounces ? 1 : 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, B.bounceFbo);
    gl.viewport(0, 0, N, N);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 2. Solve both Reciprocal HRC orientations (0: columns along +x, 1: columns along +y)
    const halfN = N >> 1;
    for (let orientation = 0; orientation < 2; orientation++) {
      // 2a. Pre-integrate pixel half-chords
      gl.useProgram(this.leavesProg);
      this.bindTex(gl, 0, curScene.emitTex);
      this.bindTex(gl, 1, curScene.matTex);
      this.bindTex(gl, 2, B.bounceTex);
      gl.uniform1i(this.uLeaves.u_sceneEmit, 0);
      gl.uniform1i(this.uLeaves.u_sceneMat, 1);
      gl.uniform1i(this.uLeaves.u_bounceTex, 2);
      gl.uniform1i(this.uLeaves.u_N, N);
      gl.uniform1i(this.uLeaves.u_orientation, orientation);
      gl.uniform1i(this.uLeaves.u_lanternOn, lanternOn);
      gl.uniform2f(this.uLeaves.u_lanternPos, this.lanternDomainPos[0], this.lanternDomainPos[1]);
      gl.uniform1f(this.uLeaves.u_lanternRad, lanternRad);
      gl.uniform3f(this.uLeaves.u_lanternColor, lanternCol[0], lanternCol[1], lanternCol[2]);
      gl.bindFramebuffer(gl.FRAMEBUFFER, B.leavesFbo);
      gl.viewport(0, 0, N, 2 * N);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // 2b. Merge Up (L = 2, 4, ..., N/2)
      gl.useProgram(this.upProg);
      this.bindTex(gl, 0, B.leavesRad);
      this.bindTex(gl, 1, B.leavesTrans);
      gl.uniform1i(this.uUp.u_leavesRad, 0);
      gl.uniform1i(this.uUp.u_leavesTrans, 1);
      gl.uniform1i(this.uUp.u_keptRadIn, 2);
      gl.uniform1i(this.uUp.u_keptTransIn, 3);
      gl.uniform1i(this.uUp.u_otherRadIn, 4);
      gl.uniform1i(this.uUp.u_N, N);
      gl.uniform1i(this.uUp.u_tent, tentInt);

      for (let L = 2; L <= halfN; L <<= 1) {
        const dst = B.upLevels.get(L)!;
        if (L > 2) {
          const prev = B.upLevels.get(L >> 1)!;
          this.bindTex(gl, 2, prev.keptRad);
          this.bindTex(gl, 3, prev.keptTrans);
          this.bindTex(gl, 4, prev.otherRad);
        } else {
          // Bind unused units to leaves so no feedback hazard can occur on unit 2..4
          this.bindTex(gl, 2, B.leavesRad);
          this.bindTex(gl, 3, B.leavesTrans);
          this.bindTex(gl, 4, B.leavesRad);
        }
        gl.uniform1i(this.uUp.u_length, L);
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
        gl.viewport(0, 0, dst.width, dst.height);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }

      // 2c. Transpose Merge Down (L = N/2, ..., 2, 1)
      gl.useProgram(this.downProg);
      this.bindTex(gl, 0, B.leavesRad);
      this.bindTex(gl, 1, B.leavesTrans);
      this.bindTex(gl, 6, B.conesTex);
      gl.uniform1i(this.uDown.u_leavesRad, 0);
      gl.uniform1i(this.uDown.u_leavesTrans, 1);
      gl.uniform1i(this.uDown.u_keptRad, 2);
      gl.uniform1i(this.uDown.u_keptTrans, 3);
      gl.uniform1i(this.uDown.u_adjGIn, 4);
      gl.uniform1i(this.uDown.u_adjHIn, 5);
      gl.uniform1i(this.uDown.u_conesTex, 6);
      gl.uniform1i(this.uDown.u_N, N);
      gl.uniform1i(this.uDown.u_tent, tentInt);

      for (let L = halfN; L >= 1; L >>= 1) {
        const P = L << 1;
        const top = P === N ? 1 : 0;
        const dst = B.downLevels.get(L)!;
        if (L > 1) {
          const kept = B.upLevels.get(L)!;
          this.bindTex(gl, 2, kept.keptRad);
          this.bindTex(gl, 3, kept.keptTrans);
        } else {
          this.bindTex(gl, 2, B.leavesRad);
          this.bindTex(gl, 3, B.leavesTrans);
        }
        if (top === 0) {
          const parentAdj = B.downLevels.get(P)!;
          this.bindTex(gl, 4, parentAdj.adjG);
          this.bindTex(gl, 5, parentAdj.adjH);
        } else {
          this.bindTex(gl, 4, B.leavesRad);
          this.bindTex(gl, 5, B.leavesTrans);
        }
        gl.uniform1i(this.uDown.u_length, L);
        gl.uniform1i(this.uDown.u_top, top);
        gl.uniform1i(this.uDown.u_coneOffset, coneLevelOffset(P));
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
        gl.viewport(0, 0, dst.width, dst.height);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }

      // 2d. Gather pixel fluence = ½ ∂E/∂η
      const adj1 = B.downLevels.get(1)!;
      gl.useProgram(this.pixelsProg);
      this.bindTex(gl, 0, curScene.emitTex);
      this.bindTex(gl, 1, curScene.matTex);
      this.bindTex(gl, 2, B.bounceTex);
      this.bindTex(gl, 3, B.leavesRad);
      this.bindTex(gl, 4, B.leavesTrans);
      this.bindTex(gl, 5, adj1.adjG);
      this.bindTex(gl, 6, adj1.adjH);
      this.bindTex(gl, 7, orientation === 1 ? B.fluenceTex[0] : B.leavesRad);
      gl.uniform1i(this.uPixels.u_sceneEmit, 0);
      gl.uniform1i(this.uPixels.u_sceneMat, 1);
      gl.uniform1i(this.uPixels.u_bounceTex, 2);
      gl.uniform1i(this.uPixels.u_leavesRad, 3);
      gl.uniform1i(this.uPixels.u_leavesTrans, 4);
      gl.uniform1i(this.uPixels.u_adjG, 5);
      gl.uniform1i(this.uPixels.u_adjH, 6);
      gl.uniform1i(this.uPixels.u_prevOrientFluence, 7);
      gl.uniform1i(this.uPixels.u_N, N);
      gl.uniform1i(this.uPixels.u_orientation, orientation);
      gl.uniform3f(this.uPixels.u_cones1, B.cones1[0], B.cones1[1], B.cones1[2]);
      gl.uniform1i(this.uPixels.u_lanternOn, lanternOn);
      gl.uniform2f(this.uPixels.u_lanternPos, this.lanternDomainPos[0], this.lanternDomainPos[1]);
      gl.uniform1f(this.uPixels.u_lanternRad, lanternRad);
      gl.uniform3f(this.uPixels.u_lanternColor, lanternCol[0], lanternCol[1], lanternCol[2]);

      gl.bindFramebuffer(gl.FRAMEBUFFER, B.fluenceFbo[orientation]);
      gl.viewport(0, 0, N, N);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
  }

  resize(_ctx: EngineContext) {
    // Domain textures are fixed at N × N; screen projection adapts via u_resolution.
  }

  render(ctx: EngineContext) {
    if (!this.buffers) return;
    const { gl } = ctx;
    gl.bindVertexArray(this.vao);

    if (!this.paused && !this.manualLantern && this.lanternActive) {
      this.phase += ctx.dt;
      this.updateOrbitPosition();
      this.solveDirty = true;
    }

    if (this.brushPending) {
      this.applyBrushPass(ctx);
      this.brushFromScreen = [...this.brushToScreen];
      this.brushPending = false;
      this.markDirty();
    }

    if (this.paused) {
      if (this.solveDirty || !this.pausedBounceSettled) {
        const cycles = this.bounces ? 4 : 1;
        for (let c = 0; c < cycles; c++) {
          this.solveCascadeOnce(gl);
        }
        this.solveDirty = false;
        this.pausedBounceSettled = true;
      }
    } else if (this.solveDirty || this.bounces) {
      this.solveCascadeOnce(gl);
      this.solveDirty = false;
    }

    // Final full-bleed display pass
    const B = this.buffers;
    const curScene = B.scene[this.sceneIdx];
    const swatch = SWATCHES[this.swatchKey]?.rgb ?? SWATCHES.white.rgb;
    const exposure = Math.pow(2, this.exposureStops);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, Math.max(1, ctx.width), Math.max(1, ctx.height));
    gl.useProgram(this.displayProg);
    this.bindTex(gl, 0, B.fluenceTex[1]);
    this.bindTex(gl, 1, curScene.emitTex);
    this.bindTex(gl, 2, curScene.matTex);
    this.bindTex(gl, 3, B.bounceTex);
    gl.uniform1i(this.uDisplay.u_fluenceTex, 0);
    gl.uniform1i(this.uDisplay.u_sceneEmit, 1);
    gl.uniform1i(this.uDisplay.u_sceneMat, 2);
    gl.uniform1i(this.uDisplay.u_bounceTex, 3);
    gl.uniform2f(this.uDisplay.u_resolution, Math.max(1, ctx.width), Math.max(1, ctx.height));
    gl.uniform1i(this.uDisplay.u_N, B.N);
    gl.uniform1f(this.uDisplay.u_exposure, exposure);
    gl.uniform1i(this.uDisplay.u_viewMode, this.viewMode);
    gl.uniform1i(this.uDisplay.u_lanternOn, this.lanternActive ? 1 : 0);
    gl.uniform2f(this.uDisplay.u_lanternPos, this.lanternDomainPos[0], this.lanternDomainPos[1]);
    gl.uniform1f(this.uDisplay.u_lanternRad, this.brushSizePct / 200);
    gl.uniform3f(
      this.uDisplay.u_lanternColor,
      swatch[0] * this.brightness,
      swatch[1] * this.brightness,
      swatch[2] * this.brightness,
    );
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  onKeyboard(ctx: EngineContext, keys: ArrowState) {
    if (!keys.active) {
      this.keyboard.vx = 0;
      this.keyboard.vy = 0;
      return;
    }
    if (this.tool === 'lantern') {
      this.keyboard.move(ctx, keys, 0.38, 14);
      this.lanternDomainPos = this.screenToDomain(ctx, this.keyboard.x, 1 - this.keyboard.y);
      this.lanternActive = true;
      this.manualLantern = true;
      this.markDirty();
    } else {
      this.brushFromScreen = [this.keyboard.x, 1 - this.keyboard.y];
      this.keyboard.move(ctx, keys, 0.32, 16);
      this.brushToScreen = [this.keyboard.x, 1 - this.keyboard.y];
      this.brushPending = true;
      this.markDirty();
    }
  }

  onGesture(ctx: EngineContext, event: GestureEvent) {
    this.keyboard.place(event.pos.x, event.pos.y);
    const screenPt: [number, number] = [event.pos.x, 1 - event.pos.y];
    if (this.tool === 'lantern') {
      this.lanternDomainPos = this.screenToDomain(ctx, screenPt[0], screenPt[1]);
      this.lanternActive = true;
      this.manualLantern = true;
      this.markDirty();
    } else {
      if (event.type === 'tap' || event.type === 'drag-start') {
        this.brushFromScreen = screenPt;
      }
      this.brushToScreen = screenPt;
      if (event.type !== 'drag-end') {
        this.brushPending = true;
        this.markDirty();
      }
    }
  }

  destroy(ctx: EngineContext) {
    this.keyboard.destroy();
    const { gl } = ctx;
    this.destroyCascade(gl);
    gl.deleteProgram(this.presetProg);
    gl.deleteProgram(this.brushProg);
    gl.deleteProgram(this.bounceProg);
    gl.deleteProgram(this.leavesProg);
    gl.deleteProgram(this.upProg);
    gl.deleteProgram(this.downProg);
    gl.deleteProgram(this.pixelsProg);
    gl.deleteProgram(this.displayProg);
    gl.deleteVertexArray(this.vao);
    this.sliders.destroy();
  }
}

import { getBaseUrl } from '@frameleaf/sdk';

/**
 * FL-1029: 2.5D depth parallax engine and GPU budget helpers for web frame mode.
 *
 * Displaces a photo by its grayscale depth map along a slow elliptical camera path
 * (max 2% UV offset) with edge clamping and subtle overscan to prevent edge tearing.
 * Targets 60 fps and automatically steps down to 30 fps on devices whose frame timing
 * indicates GPU pressure. Falls back cleanly to CSS Ken Burns when WebGL2 or the depth
 * map is unavailable.
 */

/** Maximum camera UV displacement (2% of image dimension). */
export const PARALLAX_MAX_OFFSET = 0.02;
/** Vertical radius relative to horizontal radius for a gentle horizontal-leaning ellipse. */
export const PARALLAX_ELLIPSE_Y_RATIO = 0.6;
/** Duration of one full elliptical camera orbit in milliseconds. */
export const PARALLAX_PERIOD_MS = 22_000;
/** Subtle zoom factor (4.5%) so +/-2% displacement never exposes clamped seams at edges. */
export const PARALLAX_OVERSCAN = 1.045;
/** Frame time threshold (ms) above which the renderer drops from 60 fps to 30 fps. */
export const LOW_END_FRAME_MS = 24;
/** Ignore frame deltas larger than this (e.g. tab switch or OS sleep) when measuring device speed. */
const MAX_MEASURED_DELTA_MS = 250;
const BUDGET_WINDOW_SIZE = 12;

export const TARGET_FPS_HIGH = 60;
export const TARGET_FPS_LOW = 30;
const LOW_FPS_INTERVAL_MS = 1000 / TARGET_FPS_LOW;

/**
 * Slow elliptical camera path offset in normalized UV space.
 * Magnitude never exceeds PARALLAX_MAX_OFFSET (0.02 = 2%).
 */
export const ellipticalOffset = (elapsedMs: number): { x: number; y: number } => {
  const angle = ((elapsedMs % PARALLAX_PERIOD_MS) / PARALLAX_PERIOD_MS) * Math.PI * 2;
  return {
    x: Math.cos(angle) * PARALLAX_MAX_OFFSET,
    y: Math.sin(angle) * PARALLAX_MAX_OFFSET * PARALLAX_ELLIPSE_Y_RATIO,
  };
};

/**
 * Computes UV scale factors to replicate CSS `object-fit: cover` inside a WebGL quad.
 * Values <= 1 crop the overflowing axis around the center (0.5, 0.5).
 */
export const computeCoverScale = (
  imageWidth: number,
  imageHeight: number,
  viewWidth: number,
  viewHeight: number,
): { scaleX: number; scaleY: number } => {
  if (imageWidth <= 0 || imageHeight <= 0 || viewWidth <= 0 || viewHeight <= 0) {
    return { scaleX: 1, scaleY: 1 };
  }
  const imageAspect = imageWidth / imageHeight;
  const viewAspect = viewWidth / viewHeight;
  if (viewAspect > imageAspect) {
    // Viewport is wider than image: crop vertically
    return { scaleX: 1, scaleY: imageAspect / viewAspect };
  }
  // Viewport is taller than image: crop horizontally
  return { scaleX: viewAspect / imageAspect, scaleY: 1 };
};

/**
 * Tracks frame timing and drops from 60 fps to 30 fps on low-end devices.
 * Calling `reset()` on visibility resume prevents long pauses from triggering a false downgrade.
 */
export class FrameBudget {
  #targetFps: 60 | 30 = TARGET_FPS_HIGH;
  #lastTick: number | undefined;
  #lastDraw: number | undefined;
  #deltas: number[] = [];

  get targetFps(): 60 | 30 {
    return this.#targetFps;
  }

  /** Resets timing accumulators (e.g. after returning from a hidden tab or pause). */
  reset(): void {
    this.#lastTick = undefined;
    this.#lastDraw = undefined;
    this.#deltas = [];
  }

  /**
   * Call once per requestAnimationFrame with the frame timestamp (ms).
   * Returns true if this frame should be rendered, false to skip (30 fps throttling).
   */
  shouldDraw(now: number): boolean {
    if (this.#lastTick !== undefined) {
      const delta = now - this.#lastTick;
      if (delta > 0 && delta <= MAX_MEASURED_DELTA_MS && this.#targetFps === TARGET_FPS_HIGH) {
        this.#deltas.push(delta);
        if (this.#deltas.length > BUDGET_WINDOW_SIZE) {
          this.#deltas.shift();
        }
        if (this.#deltas.length === BUDGET_WINDOW_SIZE) {
          const avg = this.#deltas.reduce((sum, value) => sum + value, 0) / this.#deltas.length;
          if (avg > LOW_END_FRAME_MS) {
            this.#targetFps = TARGET_FPS_LOW;
          }
        }
      }
    }
    this.#lastTick = now;

    if (
      this.#targetFps === TARGET_FPS_LOW &&
      this.#lastDraw !== undefined &&
      now - this.#lastDraw < LOW_FPS_INTERVAL_MS - 1
    ) {
      return false;
    }
    this.#lastDraw = now;
    return true;
  }
}

/** Endpoint for a photo's grayscale depth map (FL-1021 / E6-08). */
export const depthMapUrl = (assetId: string, paired: boolean): string =>
  paired ? `${getBaseUrl()}/frames/v1/assets/${assetId}/depth` : `${getBaseUrl()}/frames/assets/${assetId}/depth`;

/**
 * Fetches and decodes a depth map image. Returns null when unavailable (404, offline, aborted,
 * or invalid image) so callers can cleanly fall back to Ken Burns pan.
 */
export const loadDepthImage = async (
  url: string,
  options: { headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<HTMLImageElement | null> => {
  try {
    const response = await fetch(url, { headers: options.headers, signal: options.signal });
    if (!response.ok) {
      return null;
    }
    const blob = await response.blob();
    if (options.signal?.aborted || blob.size === 0) {
      return null;
    }
    const objectUrl = URL.createObjectURL(blob);
    try {
      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.decoding = 'async';
        img.addEventListener('load', () => resolve(img));
        img.addEventListener('error', () => reject(new Error('Depth map decode failed')));
        img.src = objectUrl;
      });
      if (options.signal?.aborted) {
        return null;
      }
      return image;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } catch {
    return null;
  }
};

const VERTEX_SHADER_SOURCE = `#version 300 es
precision highp float;

const vec2 POSITIONS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);

out vec2 vUv;

void main() {
  vec2 pos = POSITIONS[gl_VertexID];
  vUv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;

uniform sampler2D uImage;
uniform sampler2D uDepth;
uniform vec2 uOffset;
uniform vec2 uCoverScale;
uniform float uOverscan;

in vec2 vUv;
out vec4 outColor;

void main() {
  // Replicate object-fit: cover centered at (0.5, 0.5) with subtle overscan margin
  vec2 baseUv = (vUv - 0.5) * (uCoverScale / uOverscan) + 0.5;

  // Sample depth (1.0 = foreground, 0.0 = background) and displace around median plane (0.5)
  float depth = texture(uDepth, clamp(baseUv, vec2(0.001), vec2(0.999))).r;
  vec2 displaced = baseUv + uOffset * (depth - 0.5);

  // Clamp edges cleanly to avoid tearing or seam artifacts
  vec2 safeUv = clamp(displaced, vec2(0.001), vec2(0.999));
  outColor = texture(uImage, safeUv);
}
`;

const compileShader = (gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null => {
  const shader = gl.createShader(type);
  if (!shader) {
    return null;
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
};

const createTexture = (gl: WebGL2RenderingContext): WebGLTexture | null => {
  const texture = gl.createTexture();
  if (!texture) {
    return null;
  }
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return texture;
};

/**
 * Lightweight WebGL2 renderer for 2.5D depth parallax displacement.
 * Returns null from `create()` whenever WebGL2 or shader compilation is unavailable.
 */
export class WebGL2ParallaxRenderer {
  #gl: WebGL2RenderingContext;
  #program: WebGLProgram;
  #vao: WebGLVertexArrayObject | null;
  #imageTexture: WebGLTexture;
  #depthTexture: WebGLTexture;
  #uOffset: WebGLUniformLocation | null;
  #uCoverScale: WebGLUniformLocation | null;
  #uOverscan: WebGLUniformLocation | null;
  #destroyed = false;

  private constructor(
    gl: WebGL2RenderingContext,
    program: WebGLProgram,
    vao: WebGLVertexArrayObject | null,
    imageTexture: WebGLTexture,
    depthTexture: WebGLTexture,
  ) {
    this.#gl = gl;
    this.#program = program;
    this.#vao = vao;
    this.#imageTexture = imageTexture;
    this.#depthTexture = depthTexture;

    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, 'uImage'), 0);
    gl.uniform1i(gl.getUniformLocation(program, 'uDepth'), 1);
    this.#uOffset = gl.getUniformLocation(program, 'uOffset');
    this.#uCoverScale = gl.getUniformLocation(program, 'uCoverScale');
    this.#uOverscan = gl.getUniformLocation(program, 'uOverscan');
    gl.uniform1f(this.#uOverscan, PARALLAX_OVERSCAN);
  }

  static create(canvas: HTMLCanvasElement): WebGL2ParallaxRenderer | null {
    let gl: WebGL2RenderingContext | null;
    try {
      gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: true,
        depth: false,
        stencil: false,
        powerPreference: 'low-power',
        preserveDrawingBuffer: false,
      });
    } catch {
      return null;
    }
    if (!gl) {
      return null;
    }

    const vertexShader = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SOURCE);
    const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SOURCE);
    if (!vertexShader || !fragmentShader) {
      if (vertexShader) {
        gl.deleteShader(vertexShader);
      }
      if (fragmentShader) {
        gl.deleteShader(fragmentShader);
      }
      return null;
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vertexShader);
      gl.deleteShader(fragmentShader);
      return null;
    }
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program);
    gl.deleteShader(vertexShader);
    gl.deleteShader(fragmentShader);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return null;
    }

    const imageTexture = createTexture(gl);
    const depthTexture = createTexture(gl);
    if (!imageTexture || !depthTexture) {
      if (imageTexture) {
        gl.deleteTexture(imageTexture);
      }
      if (depthTexture) {
        gl.deleteTexture(depthTexture);
      }
      gl.deleteProgram(program);
      return null;
    }

    const vao = gl.createVertexArray();
    return new WebGL2ParallaxRenderer(gl, program, vao, imageTexture, depthTexture);
  }

  setTextures(image: TexImageSource, depth: TexImageSource): void {
    if (this.#destroyed) {
      return;
    }
    const gl = this.#gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.#imageTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.#depthTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, depth);
  }

  resize(width: number, height: number, dpr = 1): void {
    if (this.#destroyed || width <= 0 || height <= 0) {
      return;
    }
    const cappedDpr = Math.min(Math.max(dpr, 1), 2);
    const targetWidth = Math.max(1, Math.round(width * cappedDpr));
    const targetHeight = Math.max(1, Math.round(height * cappedDpr));
    const canvas = this.#gl.canvas as HTMLCanvasElement;
    if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
      canvas.width = targetWidth;
      canvas.height = targetHeight;
    }
    this.#gl.viewport(0, 0, targetWidth, targetHeight);
  }

  render(offsetX: number, offsetY: number, imageWidth: number, imageHeight: number): void {
    if (this.#destroyed || this.#gl.isContextLost()) {
      return;
    }
    const gl = this.#gl;
    const { scaleX, scaleY } = computeCoverScale(
      imageWidth,
      imageHeight,
      gl.drawingBufferWidth,
      gl.drawingBufferHeight,
    );
    gl.useProgram(this.#program);
    gl.bindVertexArray(this.#vao);
    gl.uniform2f(this.#uOffset, offsetX, offsetY);
    gl.uniform2f(this.#uCoverScale, scaleX, scaleY);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  destroy(): void {
    if (this.#destroyed) {
      return;
    }
    this.#destroyed = true;
    const gl = this.#gl;
    gl.deleteTexture(this.#imageTexture);
    gl.deleteTexture(this.#depthTexture);
    if (this.#vao) {
      gl.deleteVertexArray(this.#vao);
    }
    gl.deleteProgram(this.#program);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

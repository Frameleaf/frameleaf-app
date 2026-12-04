import type { Translations } from 'svelte-i18n';

/**
 * FL-945: the Generate tools of the photo editor (Generative Develop, epic FL-748), as the approved mock has them
 * (frameleaf-prototype `src/generative-develop.mjs`, `src/GenerateTool.jsx`, approved 2026-12-03 in FL-787). Pure
 * rules: no Svelte, no SDK calls; every sentence is an i18n key.
 *
 * Five tools share one panel. Redact is not AI and runs on the server's own renderer (FL-828); the other four make a
 * generative edit on this server's NVIDIA card when it has 16 GB or more, otherwise on Frameleaf Cloud, which always
 * asks first (FL-775, FL-906). Every result is a new version beside the untouched original.
 */

export const GEN_MODES = ['describe', 'extend', 'redact', 'light', 'move'] as const;
export type GenMode = (typeof GEN_MODES)[number];

export const DESCRIBE_MAX_CHARS = 300;
/** How many tries a tool keeps before the person saves one or discards them. */
export const MAX_TRIES = 4;

export const DESCRIBE_EXAMPLES = [
  'frameleaf_generate_example_warmer',
  'frameleaf_generate_example_people',
  'frameleaf_generate_example_water',
  'frameleaf_generate_example_mist',
] as const;

/** Light & sky looks: each is a relight or a new sky with the words the model gets. */
export const LIGHT_PRESETS = [
  { id: 'golden', kind: 'light', mode: 'relight', prompt: 'warm golden hour light' },
  { id: 'overcast', kind: 'light', mode: 'relight', prompt: 'soft overcast daylight' },
  { id: 'studio', kind: 'light', mode: 'relight', prompt: 'even studio lighting' },
  { id: 'sunset', kind: 'sky', mode: 'sky', prompt: 'a warm sunset sky' },
  { id: 'clear', kind: 'sky', mode: 'sky', prompt: 'a clear blue sky' },
] as const;
export type LightPreset = (typeof LIGHT_PRESETS)[number];

export const EXTEND_ASPECTS = [
  { id: '4:5', w: 4, h: 5 },
  { id: '1:1', w: 1, h: 1 },
  { id: '16:9', w: 16, h: 9 },
  { id: '9:16', w: 9, h: 16 },
  { id: 'custom', w: 0, h: 0 },
] as const;
export type ExtendAspectId = (typeof EXTEND_ASPECTS)[number]['id'];

/** Edits are made at up to 4 megapixels (FL-775) and sized back up. */
export const GENERATION_CAP_MP = 4;

/** "3:2", "3 x 2" or "3×2", up to four times wider than tall or taller than wide; null otherwise. */
export const parseCustomAspect = (text: string): { w: number; h: number } | null => {
  const match = /^(\d+(?:\.\d+)?)\s*[:x×]\s*(\d+(?:\.\d+)?)$/i.exec(text.trim());
  if (!match) {
    return null;
  }
  const w = Number(match[1]);
  const h = Number(match[2]);
  // a side too long for a number is Infinity, and Infinity / Infinity passes every ratio check
  if (!Number.isFinite(w) || !Number.isFinite(h) || !(w > 0) || !(h > 0) || w / h > 4 || h / w > 4) {
    return null;
  }
  return { w, h };
};

export type ExtendBox = { x: number; y: number; w: number; h: number; grows: 'none' | 'sides' | 'ends' };

/**
 * Where the photo sits in the extended canvas, as canvas fractions. `offset` (−1…1) slides the photo along the axis
 * that gains space: −1 puts all the new picture after it, 1 all before it, 0 half on each side.
 */
export const extendBox = (photoAspect: number, targetAspect: number, offset = 0): ExtendBox => {
  const shift = Math.max(-1, Math.min(1, Number(offset) || 0));
  if (!(photoAspect > 0) || !(targetAspect > 0) || Math.abs(photoAspect - targetAspect) < 1e-3) {
    return { x: 0, y: 0, w: 1, h: 1, grows: 'none' };
  }
  if (targetAspect > photoAspect) {
    const w = photoAspect / targetAspect;
    return { x: ((1 - w) / 2) * (1 + shift), y: 0, w, h: 1, grows: 'sides' };
  }
  const h = targetAspect / photoAspect;
  return { x: 0, y: ((1 - h) / 2) * (1 + shift), w: 1, h, grows: 'ends' };
};

/** The share of the extended picture that is made new, as a whole percentage. */
export const generatedShare = (box: ExtendBox) => Math.round((1 - box.w * box.h) * 100);

/** The extended picture's size in pixels; never smaller than the photo. */
export const extendedSize = (width: number, height: number, targetAspect: number) => {
  if (!(width > 0) || !(height > 0) || !(targetAspect > 0)) {
    return { width, height };
  }
  return targetAspect > width / height
    ? { width: Math.round(height * targetAspect), height }
    : { width, height: Math.round(width / targetAspect) };
};

/**
 * The server's `extend` request for a box: more picture on named sides, as fractions of the photo's own width or
 * height. Null when one side would need more than the photo again (the server's limit).
 */
export const extendSides = (box: ExtendBox) => {
  if (box.grows === 'none') {
    return null;
  }
  const round = (value: number) => Math.round(value * 10_000) / 10_000;
  const sides =
    box.grows === 'sides'
      ? { left: round(box.x / box.w), right: round((1 - box.x - box.w) / box.w) }
      : { top: round(box.y / box.h), bottom: round((1 - box.y - box.h) / box.h) };
  return Object.values(sides).every((value) => value <= 1) ? sides : null;
};

/** Where a placed subject goes, as photo fractions, kept inside the photo and at least 5 % a side. */
export type Placement = { x: number; y: number; w: number; h: number };
export const MIN_PLACEMENT = 0.05;
export const clampPlacement = (place: Placement): Placement => {
  const w = Math.max(MIN_PLACEMENT, Math.min(1, place.w));
  const h = Math.max(MIN_PLACEMENT, Math.min(1, place.h));
  return { x: Math.max(0, Math.min(1 - w, place.x)), y: Math.max(0, Math.min(1 - h, place.y)), w, h };
};

/** Where this photo's generative edits can run (the server's `generativeDestinations`). */
export type GenDestination = {
  destination: string;
  destinationId: string | null;
  available: boolean;
  reason: string | null;
};

export type RunLine = {
  tone: 'good' | 'cloud' | 'warn' | 'neutral';
  runsOn: 'local' | 'cloud' | 'browser' | null;
  title: Translations;
  text: Translations;
  action?: 'settings' | 'credit';
  destinationId?: string;
};

/**
 * The line above the button: where the edit runs and what it costs, or why it can't run (mock `runLine`). This
 * server's card first, then Frameleaf Cloud; Desktops are not used for generative edits (FL-775).
 */
export const runLine = (mode: GenMode, destinations: readonly GenDestination[]): RunLine => {
  if (mode === 'redact') {
    return {
      tone: 'neutral',
      runsOn: 'browser',
      title: 'frameleaf_editor_redact_runs_title',
      text: 'frameleaf_editor_redact_runs_text',
    };
  }
  const local = destinations.find((item) => item.destination === 'local');
  if (local?.available) {
    return {
      tone: 'good',
      runsOn: 'local',
      title: 'frameleaf_generate_runs_local',
      text: 'frameleaf_generate_runs_local_text',
    };
  }
  const cloud = destinations.find((item) => item.destination === 'cloud');
  if (cloud?.available && cloud.destinationId) {
    return {
      tone: 'cloud',
      runsOn: 'cloud',
      title: 'frameleaf_generate_runs_cloud',
      text: 'frameleaf_generate_runs_cloud_text',
      destinationId: cloud.destinationId,
    };
  }
  switch (cloud?.reason) {
    case 'wallet-insufficient': {
      return {
        tone: 'warn',
        runsOn: null,
        title: 'frameleaf_generate_no_credit',
        text: 'frameleaf_generate_no_credit_text',
        action: 'credit',
      };
    }
    case 'budget-exceeded': {
      return {
        tone: 'warn',
        runsOn: null,
        title: 'frameleaf_generate_cap_reached',
        text: 'frameleaf_generate_cap_reached_text',
        action: 'settings',
      };
    }
    case 'not-set-up':
    case 'turned-off':
    case 'kept-on-this-server':
    case undefined:
    case null: {
      return {
        tone: 'warn',
        runsOn: null,
        title: 'frameleaf_generate_cant_here',
        text: 'frameleaf_generate_cant_here_text',
        action: 'settings',
      };
    }
    default: {
      return {
        tone: 'warn',
        runsOn: null,
        title: 'frameleaf_generate_cloud_refused',
        text: 'frameleaf_generate_cloud_refused_text',
        action: 'settings',
      };
    }
  }
};

/** The button's words for a tool, and whether it says it goes to Frameleaf Cloud. */
export const actionKey = (mode: GenMode, cloud: boolean) =>
  `frameleaf_generate_action_${mode}${cloud && mode !== 'redact' ? '_cloud' : ''}` as Translations;

type Point = { x: number; y: number };

/**
 * Where a point on screen lies on a picture, in its own fractions (0 to 1 across and down), from where its four corners
 * are on screen: top left, top right, bottom right, bottom left. Exact for every CSS transform on the way up, turns,
 * mirrors, Straighten and the keystone's perspective included; null while the corners give no picture to map.
 */
export const screenToPicture = (corners: [Point, Point, Point, Point]): ((point: Point) => Point) | null => {
  const [p0, p1, p2, p3] = corners;
  const dx1 = p1.x - p2.x;
  const dx2 = p3.x - p2.x;
  const dx3 = p0.x - p1.x + p2.x - p3.x;
  const dy1 = p1.y - p2.y;
  const dy2 = p3.y - p2.y;
  const dy3 = p0.y - p1.y + p2.y - p3.y;
  const det = dx1 * dy2 - dx2 * dy1;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-9) {
    return null;
  }
  // the unit square to the quad (Heckbert): x = (a u + b v + c) / (g u + h v + 1), y likewise with d, e, f
  const g = (dx3 * dy2 - dx2 * dy3) / det;
  const h = (dx1 * dy3 - dx3 * dy1) / det;
  const [a, b, c] = [p1.x - p0.x + g * p1.x, p3.x - p0.x + h * p3.x, p0.x];
  const [d, e, f] = [p1.y - p0.y + g * p1.y, p3.y - p0.y + h * p3.y, p0.y];
  // its inverse, by the adjugate; the scale drops out in the division below
  const [A, B, C] = [e - f * h, c * h - b, b * f - c * e];
  const [D, E, F] = [f * g - d, a - c * g, c * d - a * f];
  const [G, H, I] = [d * h - e * g, b * g - a * h, a * e - b * d];
  if (Math.abs(a * A + b * D + c * G) < 1e-12) {
    return null;
  }
  return ({ x, y }) => {
    const w = G * x + H * y + I;
    return { x: (A * x + B * y + C) / w, y: (D * x + E * y + F) / w };
  };
};

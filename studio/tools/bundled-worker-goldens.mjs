// FL-1557: goldens for the bundled Studio worker's real render of a project with a title, a
// composition and a Lottie clip. Engine-free: the project, the Lottie file, the expected frames and
// the comparison rule are defined here from the render spec (spec/text.md X8 to X10, spec/layers.md
// L5, L6 and L14) alone. bundled-worker-render.test.mjs renders the project on the bundled worker
// (recipe, executor and the engine's headless render core in Chromium), decodes the H.264 file it
// uploads and compares every frame with these goldens.
//
// Every expected frame is closed-form: solid rectangles on whole pixels over the black background,
// and every rectangle edge sits on an even pixel, so H.264's 2 x 2 chroma blocks never mix two
// colours. The title is made of no-break spaces (no glyph ink, so no font's outlines enter the
// frame) set in one overlong line, so its background box is the item box's full width (X10:
// w_b = min(B_w, w_max + 2P)) whatever the face measures. A second title of real words proves the
// worker draws glyphs with the granted face; its band is checked for ink only.
import assert from 'node:assert/strict';

export const WIDTH = 96;
export const HEIGHT = 64;
export const FPS = 30;
/** Frames per segment: the title, then the composition, then the Lottie clip. */
export const SEGMENT = 10;
export const FRAMES = SEGMENT * 3;

export const TITLE_COLOUR = '#3366cc';
export const COMPOSITION_COLOUR = '#cc6633';
export const LOTTIE_COLOUR = '#33cc66';
export const COMPOSITION_ID = 'fl1557-nest';
export const LOTTIE_MEDIA_ID = '55555555-5555-4555-8555-555555555555';

const NBSP_LINE = ' '.repeat(40);

/**
 * The band (whole rows) where the glyph title draws (its box is rows 50 to 63), with two rows of margin
 * for the encoder's ringing above the glyphs; compared for ink, not pixel by pixel.
 */
export const GLYPH_BAND = { top: 48, bottom: 64 };

/**
 * A 96 x 64 Lottie with one solid layer (ty 1) of 32 x 48 at (56, 8), still for its 10 frames.
 * Lottie colours are written as `#rrggbb` on solid layers (`sc`).
 */
export function lottieAnimation() {
  const still = (value) => ({ a: 0, k: value });
  return {
    v: '5.7.0',
    fr: FPS,
    ip: 0,
    op: SEGMENT,
    w: WIDTH,
    h: HEIGHT,
    nm: 'fl1557-solid',
    ddd: 0,
    assets: [],
    layers: [
      {
        ddd: 0,
        ind: 1,
        ty: 1,
        nm: 'solid',
        sr: 1,
        ks: {
          o: still(100),
          r: still(0),
          p: still([56, 8, 0]),
          a: still([0, 0, 0]),
          s: still([100, 100, 100]),
        },
        ao: 0,
        sw: 32,
        sh: 48,
        sc: LOTTIE_COLOUR,
        ip: 0,
        op: SEGMENT,
        st: 0,
        bm: 0,
      },
    ],
  };
}

export const lottieBytes = () => Buffer.from(JSON.stringify(lottieAnimation()));

const track = (id, order) => ({ id, name: id, kind: 'video', order, visible: true, muted: false, locked: false, items: [] });

/** A title of no-break spaces whose background box fills its whole item box (X9, X10). */
const blockTitle = ({ id, trackId, from, colour, box, fontSize, lineHeight, padding }) => ({
  id,
  trackId,
  type: 'text',
  from,
  durationInFrames: SEGMENT,
  text: NBSP_LINE,
  fontFamily: 'Inter',
  fontSize,
  lineHeight,
  textPadding: padding,
  textAlign: 'center',
  verticalAlign: 'top',
  color: '#ffffff',
  backgroundColor: colour,
  transform: { ...box, rotation: 0, opacity: 1 },
});

/**
 * The project: frames 0-9 a title, 10-19 a composition (a compound clip of a title, stretched to a
 * box of another shape), 20-29 a Lottie clip. Nothing overlaps in time, so each frame has one golden.
 */
export function goldenProject() {
  return {
    metadata: {
      width: WIDTH,
      height: HEIGHT,
      fps: FPS,
      frameRate: { num: FPS, den: 1 },
      backgroundColor: '#000000',
    },
    duration: FRAMES / FPS,
    timeline: {
      tracks: [track('v1', 0), track('v2', 1)],
      items: [
        // 48 x 32 box centred: 24..72 x 16..48. 16 px at 1.25 is a 20 px line, plus 6 px padding each side.
        blockTitle({
          id: 'title',
          trackId: 'v1',
          from: 0,
          colour: TITLE_COLOUR,
          box: { x: 0, y: 0, width: 48, height: 32 },
          fontSize: 16,
          lineHeight: 1.25,
          padding: 6,
        }),
        // Real words in the band below: glyphs drawn with the claim's Inter face.
        {
          id: 'words',
          trackId: 'v2',
          type: 'text',
          from: 0,
          durationInFrames: SEGMENT,
          text: 'Frameleaf',
          fontFamily: 'Inter',
          fontSize: 10,
          lineHeight: 1.2,
          textPadding: 0,
          textAlign: 'center',
          verticalAlign: 'top',
          color: '#ffffff',
          transform: { x: 0, y: 25, width: 96, height: 14, rotation: 0, opacity: 1 },
        },
        // L14: the 48 x 32 composition stretched (not contained) to a 96 x 32 box: 0..96 x 16..48.
        {
          id: 'compound',
          trackId: 'v1',
          type: 'composition',
          compositionId: COMPOSITION_ID,
          compositionWidth: 48,
          compositionHeight: 32,
          from: SEGMENT,
          durationInFrames: SEGMENT,
          sourceStart: 0,
          sourceEnd: SEGMENT,
          sourceDuration: SEGMENT,
          sourceFps: FPS,
          transform: { x: 0, y: 0, width: 96, height: 32, rotation: 0, opacity: 1 },
        },
        // L5: a 96 x 64 source contained in the 96 x 64 frame draws at its own size.
        {
          id: 'lottie',
          trackId: 'v1',
          type: 'lottie',
          mediaId: LOTTIE_MEDIA_ID,
          from: SEGMENT * 2,
          durationInFrames: SEGMENT,
          sourceWidth: WIDTH,
          sourceHeight: HEIGHT,
          frameRate: FPS,
          totalFrames: SEGMENT,
        },
      ],
      transitions: [],
      compositions: [
        {
          id: COMPOSITION_ID,
          name: 'Nest',
          editorKind: 'sequence',
          fps: FPS,
          width: 48,
          height: 32,
          durationInFrames: SEGMENT,
          // L14: a composition's own background is never drawn.
          backgroundColor: '#ffffff',
          tracks: [track('n1', 0)],
          // A 48 x 16 box at the composition's top (offset -8 from its centre): its top half. The
          // bottom half is empty, so it is transparent in the composition's picture.
          items: [
            blockTitle({
              id: 'nested-title',
              trackId: 'n1',
              from: 0,
              colour: COMPOSITION_COLOUR,
              box: { x: 0, y: -8, width: 48, height: 16 },
              fontSize: 8,
              lineHeight: 1,
              padding: 4,
            }),
          ],
        },
      ],
    },
  };
}

const rgb = (hex) => [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16));

/** One segment's golden: the rectangles drawn over black, in frame pixels [left, right) x [top, bottom). */
export const SEGMENTS = Object.freeze([
  { name: 'title', rects: [{ left: 24, right: 72, top: 16, bottom: 48, colour: TITLE_COLOUR }], glyphs: true },
  { name: 'composition', rects: [{ left: 0, right: 96, top: 16, bottom: 32, colour: COMPOSITION_COLOUR }], glyphs: false },
  { name: 'lottie', rects: [{ left: 56, right: 88, top: 8, bottom: 56, colour: LOTTIE_COLOUR }], glyphs: false },
]);

export const segmentOf = (frame) => SEGMENTS[Math.floor(frame / SEGMENT)];

/** The golden frame for a timeline frame: rgb24, `WIDTH * HEIGHT * 3` bytes. */
export function goldenFrame(frame) {
  assert.ok(Number.isInteger(frame) && frame >= 0 && frame < FRAMES, `frame ${frame} is outside the project`);
  const pixels = Buffer.alloc(WIDTH * HEIGHT * 3);
  for (const rect of segmentOf(frame).rects) {
    const colour = rgb(rect.colour);
    for (let y = rect.top; y < rect.bottom; y++) {
      for (let x = rect.left; x < rect.right; x++) pixels.set(colour, (y * WIDTH + x) * 3);
    }
  }
  return pixels;
}

/**
 * How far a decoded H.264 frame may be from its golden, in 8-bit codes per channel. The picture is
 * 4:2:0 YUV, so a flat colour comes back within a few codes of its RGB, and the encoder's transform
 * blocks ring at a hard edge: measured on CI (Google Chrome's WebCodecs, software renderer) the ring
 * reaches two pixels on either side and 43 codes at a corner. `edge` holds for pixels within
 * `EDGE_BAND` - 1 pixels outside and `EDGE_BAND` pixels inside a golden edge, `interior` for the
 * rest, `mean` over every compared pixel. A rectangle one pixel out of place puts a whole row or
 * column of pixels a full colour off (over 100 codes), which no tolerance here admits.
 */
export const TOLERANCE = Object.freeze({ interior: 8, edge: 56, mean: 2.5 });
export const EDGE_BAND = 3;

const nearEdge = (rects, x, y) =>
  rects.some(
    (rect) =>
      ((Math.abs(x - rect.left) < EDGE_BAND || Math.abs(x + 1 - rect.right) < EDGE_BAND) &&
        y > rect.top - EDGE_BAND - 1 &&
        y < rect.bottom + EDGE_BAND) ||
      ((Math.abs(y - rect.top) < EDGE_BAND || Math.abs(y + 1 - rect.bottom) < EDGE_BAND) &&
        x > rect.left - EDGE_BAND - 1 &&
        x < rect.right + EDGE_BAND),
  );

/**
 * Compare one decoded rgb24 frame with its golden. The glyph band of the title segment is left out
 * of the pixel comparison and must instead hold ink (a bright pixel) and nothing but grey (text is
 * white on black). Returns `{ pass, worstInterior, worstEdge, mean, ink, reasons }`.
 */
export function compareFrame(frame, decoded) {
  const segment = segmentOf(frame);
  const golden = goldenFrame(frame);
  assert.equal(decoded.length, golden.length, 'decoded frame size');
  let worstInterior = 0;
  let worstEdge = 0;
  let sum = 0;
  let count = 0;
  let ink = 0;
  let tinted = 0;
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const offset = (y * WIDTH + x) * 3;
      if (segment.glyphs && y >= GLYPH_BAND.top && y < GLYPH_BAND.bottom) {
        const [r, g, b] = decoded.subarray(offset, offset + 3);
        if (Math.min(r, g, b) >= 128) ink++;
        if (Math.max(r, g, b) - Math.min(r, g, b) > 48) tinted++;
        continue;
      }
      const edge = nearEdge(segment.rects, x, y);
      for (let channel = 0; channel < 3; channel++) {
        const difference = Math.abs(decoded[offset + channel] - golden[offset + channel]);
        sum += difference;
        count++;
        if (edge) worstEdge = Math.max(worstEdge, difference);
        else worstInterior = Math.max(worstInterior, difference);
      }
    }
  }
  const mean = sum / count;
  const reasons = [];
  if (worstInterior > TOLERANCE.interior) reasons.push(`interior differs by ${worstInterior} codes`);
  if (worstEdge > TOLERANCE.edge) reasons.push(`an edge differs by ${worstEdge} codes`);
  if (mean > TOLERANCE.mean) reasons.push(`mean difference ${mean.toFixed(3)} codes`);
  if (segment.glyphs && ink === 0) reasons.push('the title drew no glyph ink');
  if (segment.glyphs && tinted > 0) reasons.push(`${tinted} glyph pixels are coloured`);
  return { pass: reasons.length === 0, worstInterior, worstEdge, mean, ink, reasons };
}

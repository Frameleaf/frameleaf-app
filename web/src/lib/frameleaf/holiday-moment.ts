/**
 * FL-2415: the holiday message (prototype FL-2415). Plain DOM and canvas; HolidayMessage.svelte
 * loads it only when there is a message to play.
 *
 * playHoliday() covers the library with falling snow. The viewer's own holiday photos, as stamps, ride a gold ribbon
 * slowly round the window and into the middle, and become the card; the camera in the picture flashes, the
 * sparkle runs up the ribbon to the star, and the star lights the tree. Closing it sends the card down to Santa, who flies it off over the hills.
 *
 * All positions inside the picture are in the picture's own pixels (864 x 1080).
 */
import { prefersReducedMotion } from '$lib/frameleaf/motion';

const ART = { width: 864, height: 1080 };
const LIGHTS: Point[] = [
  [455, 245],
  [435, 252],
  [414, 256],
  [399, 261],
  [464, 267],
  [420, 271],
  [446, 278],
  [418, 284],
  [388, 292],
  [466, 312],
  [450, 312],
  [483, 317],
  [400, 324],
  [420, 346],
  [459, 349],
  [487, 350],
  [475, 356],
  [386, 363],
  [370, 370],
  [358, 379],
  [415, 383],
  [489, 396],
  [381, 398],
  [504, 402],
  [494, 424],
  [379, 431],
  [498, 436],
  [366, 443],
  [399, 447],
  [352, 452],
  [431, 454],
  [481, 456],
  [327, 486],
  [497, 488],
  [420, 495],
  [459, 495],
  [385, 504],
  [326, 522],
  [470, 529],
  [507, 532],
  [545, 557],
  [362, 566],
  [527, 569],
  [423, 571],
  [344, 583],
  [309, 585],
  [435, 585],
  [561, 598],
];
const RIBBON: Point[] = [
  [265, 570],
  [318, 505],
  [298, 445],
  [236, 415],
  [204, 375],
  [222, 325],
  [300, 278],
  [400, 250],
  [520, 236],
  [640, 240],
  [745, 215],
  [800, 150],
  [778, 70],
  [700, 30],
  [560, 90],
  [428, 190],
];
/** Window panes, where it snows: x, y, width, height. */
const PANES: [number, number, number, number][] = [
  [0, 208, 84, 134],
  [106, 212, 98, 132],
  [0, 358, 84, 116],
  [106, 358, 98, 66],
  [522, 262, 62, 86],
  [522, 366, 62, 92],
];

/** Times in the opening, in seconds. */
const RIDE = 5.8; // one photo, from the edge of the window round to the middle
const GAP = 0.74; // between one photo and the next
// From here on, counted as if the photos took 2.5 seconds; `swirl` moves them all later.
const LAND = 3.5; // the card has landed
const FLASH = 3.8; // the camera in the picture goes off
const STAR = 5.5; // the sparkle reaches the star
const LIT = 6.9; // the whole tree is lit
const FLIGHT = 6.8; // from closing the card to the library being back
const ACTIONS = 3.7; // the buttons come up; the CSS has the same number

type Point = [number, number];
type Place = { x: number; y: number; angle: number };
type Curve = { at: (part: number) => Place; length: number };
type Context = CanvasRenderingContext2D;
type Picture = { src: string; label?: string; crop?: [number, number, number, number] };
type Particle = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  fall: number;
  life: number;
  age: number;
  size: number;
  sprite: HTMLCanvasElement;
  star: boolean;
};

export type HolidayOptions = {
  parent?: HTMLElement;
  art: string;
  labels: HolidayLabels;
  photos?: Picture[];
  again?: boolean;
  onSeen: (again: boolean) => void;
};

export type HolidayLabels = {
  /** The dialog's name. */
  title: string;
  /** What the picture shows. */
  picture: string;
  skip: string;
  replay: string;
  close: string;
  again: string;
};

const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));
const ramp = (time: number, from: number, to: number) => clamp((time - from) / (to - from));
const smooth = (value: number) => value * value * (3 - 2 * value);
const mix = (from: number, to: number, amount: number) => from + (to - from) * amount;
/** The context of a canvas made here; a browser without 2D canvas does not run the app at all. */
const pen = (canvas: HTMLCanvasElement) => canvas.getContext('2d')!;
const random = (low: number, high: number) => low + Math.random() * (high - low);

/** A smooth curve through points, as evenly spaced samples: at(0..1) gives { x, y, angle }. */
function curve(points: Point[]): Curve {
  const raw: Point[] = [];
  for (let index = 0; index < points.length - 1; index++) {
    const [a, b, c, d] = [-1, 0, 1, 2].map((step) => points[clamp(index + step, 0, points.length - 1)]);
    for (let step = 0; step < 24; step++) {
      const t = step / 24;
      raw.push(
        ([0, 1] as const).map(
          (axis) =>
            0.5 *
            (2 * b[axis] +
              (c[axis] - a[axis]) * t +
              (2 * a[axis] - 5 * b[axis] + 4 * c[axis] - d[axis]) * t * t +
              (3 * b[axis] - a[axis] - 3 * c[axis] + d[axis]) * t * t * t),
        ) as Point,
      );
    }
  }
  raw.push(points.at(-1)!);
  const lengths = [0];
  for (let index = 1; index < raw.length; index++)
    lengths.push(lengths[index - 1] + Math.hypot(raw[index][0] - raw[index - 1][0], raw[index][1] - raw[index - 1][1]));
  const length = lengths.at(-1)!;
  const at = (part: number) => {
    const want = clamp(part) * length;
    let low = 1;
    let high = raw.length - 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (lengths[middle] < want) low = middle + 1;
      else high = middle;
    }
    const [from, to] = [raw[low - 1], raw[low]];
    const rest = (want - lengths[low - 1]) / (lengths[low] - lengths[low - 1] || 1);
    return {
      x: mix(from[0], to[0], rest),
      y: mix(from[1], to[1], rest),
      angle: Math.atan2(to[1] - from[1], to[0] - from[0]),
    };
  };
  return { at, length };
}

/** A soft round light, drawn once and stamped many times. */
function glow(color: string) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const context = pen(canvas);
  const fill = context.createRadialGradient(32, 32, 0, 32, 32, 32);
  fill.addColorStop(0, `rgba(${color},1)`);
  fill.addColorStop(0.25, `rgba(${color},.55)`);
  fill.addColorStop(1, `rgba(${color},0)`);
  context.fillStyle = fill;
  context.fillRect(0, 0, 64, 64);
  return canvas;
}
function stampLight(context: Context, sprite: HTMLCanvasElement, x: number, y: number, radius: number, alpha: number) {
  if (alpha <= 0.01) return;
  context.globalAlpha = clamp(alpha);
  context.drawImage(sprite, x - radius, y - radius, radius * 2, radius * 2);
}
/** A four-pointed sparkle, like the ones in the picture. */
function sparkle(context: Context, x: number, y: number, size: number, alpha: number, color = '#fff3c4') {
  if (alpha <= 0.01) return;
  context.globalAlpha = clamp(alpha);
  context.fillStyle = color;
  context.beginPath();
  context.moveTo(x, y - size);
  context.quadraticCurveTo(x, y, x + size, y);
  context.quadraticCurveTo(x, y, x, y + size);
  context.quadraticCurveTo(x, y, x - size, y);
  context.quadraticCurveTo(x, y, x, y - size);
  context.fill();
}

/* ---------- Santa and the reindeer. Each faces right, about 100 units long, feet near y = 40. ---------- */
const NIGHT = '#071022';
const shape = (path: string) => new Path2D(path);
const DEER = shape(
  'M-41-5C-37-17-20-17-5-14C7-12 16-14 22-24C27-33 31-42 37-49C41-54 47-54 51-51L64-42C68-39 67-34 62-34C56-34 51-35 47-33C44-24 42-12 37-1C34 8 25 13 14 11C1 9-13 5-23 8C-33 12-44 6-41-5Z' +
    'M37-49C30-50 26-54 24-58C31-59 37-56 41-51Z M-39-9C-45-12-48-18-46-22C-41-20-37-16-35-11Z',
);
const ANTLERS = shape(
  'M42-52C34-60 28-70 30-84M33-66C27-68 22-74 21-81M36-59C29-60 23-62 18-68M43-52C42-62 44-72 52-80M43-63C48-65 54-66 59-71',
);
const SLEIGH = shape(
  'M-72-22C-82-36-76-52-62-50C-52-48-50-34-46-24C-42-14-28-10-10-9C8-8 22-10 32-18C42-26 46-42 60-42C70-42 74-31 66-26C62-24 58-27 58-31C52-24 54-8 46 6C40 16 30 20 16 20L-38 20C-58 20-66-2-72-22Z',
);
const RUNNERS = shape('M-74 36L48 36C70 36 82 20 74 6C70-1 60 2 62 10M-42 36L-36 18M22 36L17 18');
const SACK = shape(
  'M-64-14C-84-40-72-66-50-68C-55-74-51-81-45-78C-41-83-34-80-36-74C-31-76-28-71-33-67C-16-58-12-34-14-6Z',
);
/** Santa in parts, each filled on its own: coat, head, beard, hat, brim, the hat's bobble. */
const SANTA = [
  'M-16-6C-22-34-12-52 6-53C24-52 34-32 32-6Z',
  'M-2-64A13 13 0 1 0 24-64A13 13 0 1 0-2-64Z',
  'M10-66L27-65C31-62 30-59 27-58C31-50 27-40 17-35C8-40 4-52 10-66Z',
  'M-3-69C-3-84 6-94 14-92C2-92-8-87-15-73L-21-76C-14-97 4-103 15-98C23-93 26-82 25-70Z',
  'M-5-71C-6-76 0-77 11-77C22-77 28-76 27-71C28-66 22-66 11-66C0-66-6-66-5-71Z',
  'M-25-72A6 6 0 1 0-13-72A6 6 0 1 0-25-72Z',
].map(shape);
/** One leg: thigh and shin as tapered strokes. `swing` and `bend` are radians. */
function leg(context: Context, x: number, y: number, swing: number, bend: number) {
  const kneeX = x + Math.sin(swing) * 19;
  const kneeY = y + Math.cos(swing) * 19;
  const footX = kneeX + Math.sin(swing + bend) * 21;
  const footY = kneeY + Math.cos(swing + bend) * 21;
  context.lineWidth = 7.5;
  context.beginPath();
  context.moveTo(x, y);
  context.lineTo(kneeX, kneeY);
  context.stroke();
  context.lineWidth = 3.6;
  context.beginPath();
  context.moveTo(kneeX, kneeY);
  context.lineTo(footX, footY);
  context.lineTo(footX + 3, footY + 2);
  context.stroke();
}
function drawDeer(context: Context, phase: number) {
  const beat = (offset: number) => Math.sin(phase + offset);
  context.lineCap = context.lineJoin = 'round';
  for (const [x, y, offset, hind] of [
    [-31, 3, 2.6, 1],
    [-27, 4, 3.2, 1],
    [25, 6, 0, 0],
    [29, 5, 0.7, 0],
  ]) {
    const swing = beat(offset) * 0.95 + (hind ? -0.1 : 0.25);
    const fold = clamp(0.5 + 0.5 * Math.sin(phase + offset + 1.7));
    leg(context, x, y, swing, hind ? mix(-0.1, -1.1, fold) : mix(0, -1.5, fold));
  }
  context.fill(DEER);
  context.lineWidth = 2.8;
  context.stroke(ANTLERS);
}
function drawSleigh(context: Context, time: number) {
  context.lineCap = context.lineJoin = 'round';
  context.fill(SACK);
  for (const part of SANTA) context.fill(part);
  // The arm that waves.
  const wave = -0.8 + Math.sin(time * 9) * 0.24;
  context.save();
  context.translate(22, -36);
  context.rotate(wave);
  context.lineWidth = 9;
  context.beginPath();
  context.moveTo(0, 0);
  context.lineTo(32, 0);
  context.stroke();
  context.beginPath();
  context.arc(38, -1, 6.5, 0, 7);
  context.fill();
  context.restore();
  context.fill(SLEIGH);
  context.lineWidth = 4;
  context.stroke(RUNNERS);
}

/** Hills, pines and the cabin from the picture, along the bottom of the sky. Drawn once per size. */
function landscape(width: number, height: number, ratio: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  const context = pen(canvas);
  context.scale(ratio, ratio);
  const unit = Math.min(width, height * 1.3) / 1000;
  const hill = (base: number, swing: number, length: number, shift: number) => (x: number) =>
    height * base -
    Math.sin(x / (length * width) + shift) * swing * height -
    Math.sin(x / (length * width * 0.37) + shift * 2) * swing * height * 0.25;
  const ground = (line: (x: number) => number, top: string, bottom: string) => {
    const fill = context.createLinearGradient(0, height * 0.72, 0, height);
    fill.addColorStop(0, top);
    fill.addColorStop(1, bottom);
    context.fillStyle = fill;
    context.beginPath();
    context.moveTo(0, height);
    for (let x = 0; x <= width + 8; x += 8) context.lineTo(x, line(x));
    context.lineTo(width + 8, height);
    context.fill();
  };
  const pine = (x: number, y: number, size: number, color: string, snow: string) => {
    context.fillStyle = color;
    context.beginPath();
    context.moveTo(x, y - size);
    for (let step = 1; step <= 5; step++) {
      const reach = size * 0.07 * step + size * 0.03;
      const down = y - size + (size * 0.94 * step) / 5;
      context.lineTo(x + reach, down);
      context.lineTo(x + reach * 0.45, down - size * 0.02);
    }
    context.lineTo(x + size * 0.04, y + size * 0.05);
    context.lineTo(x - size * 0.04, y + size * 0.05);
    for (let step = 5; step >= 1; step--) {
      const reach = size * 0.07 * step + size * 0.03;
      const down = y - size + (size * 0.94 * step) / 5;
      context.lineTo(x - reach * 0.45, down - size * 0.02);
      context.lineTo(x - reach, down);
    }
    context.fill();
    // Snow on the tip of each branch, brighter on the side the moon is on.
    context.lineCap = 'round';
    context.strokeStyle = snow;
    context.lineWidth = size * 0.022;
    const side = x < width * 0.6 ? 1 : -1;
    for (let step = 1; step <= 5; step++) {
      const reach = size * (0.07 * step + 0.03);
      const down = y - size + (size * 0.94 * step) / 5;
      const inner = step === 1 ? 0 : size * (0.07 * step - 0.04) * 0.45;
      const above = down - (size * 0.94) / 5 - (step === 1 ? 0 : size * 0.02);
      for (const [turn, strength] of [
        [side, 0.75],
        [-side, 0.25],
      ]) {
        context.globalAlpha = strength;
        context.beginPath();
        context.moveTo(x + turn * reach * 0.97, down - size * 0.006);
        context.lineTo(x + turn * mix(reach, inner, 0.55), mix(down, above, 0.55));
        context.stroke();
      }
    }
    context.globalAlpha = 1;
  };
  // A fixed sequence, so the forest does not change shape when the window does.
  let seed = 7;
  const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const far = hill(0.86, 0.03, 0.17, 0.6);
  for (let index = 0; index < 46; index++) {
    const x = next() * width;
    pine(x, far(x) + 4, (44 + next() * 56) * unit, '#2d5478', '#8fb2d2');
  }
  ground(far, '#7ea3c4', '#3c648c');
  const near = hill(0.93, 0.035, 0.24, 2.4);
  for (let index = 0; index < 20; index++) {
    const x = (next() < 0.5 ? next() * 0.36 : 0.8 + next() * 0.24) * width;
    pine(x, near(x) + 6, (90 + next() * 110) * unit, '#0d2340', '#9dbbd8');
  }
  // The cabin, with its fire lit.
  const cabinX = width * 0.6;
  const cabinY = near(cabinX) + 10 * unit;
  context.save();
  context.translate(cabinX, cabinY);
  context.scale(unit * 1.15, unit * 1.15);
  context.fillStyle = '#14233c';
  context.fillRect(-46, -46, 92, 52);
  context.fillRect(20, -98, 14, 40);
  context.fillStyle = '#dbe8f5';
  context.beginPath();
  context.moveTo(-62, -42);
  context.quadraticCurveTo(-30, -66, 0, -90);
  context.quadraticCurveTo(30, -66, 62, -42);
  context.quadraticCurveTo(58, -36, 50, -40);
  context.lineTo(0, -76);
  context.lineTo(-50, -40);
  context.quadraticCurveTo(-58, -36, -62, -42);
  context.fill();
  context.fillRect(17, -102, 20, 6);
  context.beginPath();
  context.moveTo(-46, -42);
  context.lineTo(0, -76);
  context.lineTo(46, -42);
  context.fillStyle = '#14233c';
  context.fill();
  context.shadowColor = '#ffb545';
  context.shadowBlur = 26 * unit * ratio;
  context.fillStyle = '#ffcf73';
  for (const [x, y, w, h] of [
    [-34, -34, 20, 20],
    [14, -34, 20, 20],
    [-7, -60, 14, 12],
  ])
    context.fillRect(x, y, w, h);
  context.restore();
  ground(near, '#dce9f6', '#7f9fc0');
  return canvas;
}

/**
 * Plays the message. Returns { dismiss, remove }.
 *
 * @param parent      where the dialog is put
 * @param art         address of the picture
 * @param labels      the words on it, already translated
 * @param photos      the stamps, with what is written under each; without them, crops of the picture
 * @param again       whether "Play this again" starts ticked
 * @param onSeen      called with whether to play it again: when the card is closed, and when the box changes
 */
export function playHoliday(options: HolidayOptions) {
  const dialog = document.createElement('dialog');
  try {
    return play(dialog, options);
  } catch (error) {
    // A message that cannot play must not stay in front of the library.
    dialog.remove();
    throw error;
  }
}

function play(
  dialog: HTMLDialogElement,
  { parent = document.body, art, labels, photos = [], again = false, onSeen }: HolidayOptions,
) {
  const still = prefersReducedMotion();
  dialog.className = 'xmas';
  dialog.setAttribute('aria-label', labels.title);
  dialog.innerHTML = `
    <div class="xmas-dim"></div>
    <canvas class="xmas-layer" aria-hidden="true"></canvas>
    <div class="xmas-stage">
      <div class="xmas-drop"><div class="xmas-tilt">
        <div class="xmas-card">
          <img width="864" height="1080" draggable="false">
          <canvas aria-hidden="true"></canvas>
        </div>
        <div class="xmas-back" aria-hidden="true"></div>
      </div></div>
      <div class="xmas-actions">
        <div class="xmas-buttons">
          <button type="button" class="xmas-again"></button>
          <button type="button" class="xmas-close"></button>
        </div>
        <label><input type="checkbox"> <span></span></label>
      </div>
    </div>
    <canvas class="xmas-layer" aria-hidden="true"></canvas>
    <button type="button" class="xmas-skip"></button>`;
  const find = <T extends HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!;
  const image = find<HTMLImageElement>('img');
  const [behind, scene, front] = dialog.querySelectorAll('canvas');
  const card = find('.xmas-card');
  const drop = find('.xmas-drop');
  const tilt = find('.xmas-tilt');
  const closeButton = find<HTMLButtonElement>('.xmas-close');
  const actions = find('.xmas-actions');
  const skip = find<HTMLButtonElement>('.xmas-skip');
  const replayButton = find<HTMLButtonElement>('.xmas-again');
  const replay = find<HTMLInputElement>('input');
  closeButton.textContent = labels.close;
  skip.textContent = labels.skip;
  replayButton.textContent = labels.replay;
  find('label span').textContent = labels.again;
  image.alt = labels.picture;
  image.src = art;
  replay.checked = again;
  replay.addEventListener('change', () => onSeen(replay.checked));
  parent.append(dialog);
  dialog.showModal();
  // Focus the message, not its button, so the button does not open with a focus ring round it.
  dialog.tabIndex = -1;
  dialog.focus();
  dialog.classList.toggle('still', still);
  // Out of reach until they can be seen.
  actions.inert = !still;

  const back = pen(behind);
  const inside = pen(scene);
  const fore = pen(front);
  const gold = glow('255,205,105');
  const warm = glow('255,140,50');
  const teal = glow('70,240,180');
  const white = glow('255,255,255');
  const shade = glow('190,160,105');
  const red = glow('255,60,50');

  let width = 0;
  let height = 0;
  let ratio = 1;
  let hills: HTMLCanvasElement | null = null;
  let flakes: { x: number; y: number; depth: number; sway: number; speed: number }[] = [];
  let stars: [number, number, number, number][] = [];
  let swoop!: Curve;
  let flight!: Curve;
  const resize = () => {
    width = dialog.clientWidth;
    height = dialog.clientHeight;
    // Snow is soft: more than 2x is work nobody sees.
    ratio = Math.min(devicePixelRatio || 1, 2);
    for (const canvas of [behind, front]) {
      canvas.width = width * ratio;
      canvas.height = height * ratio;
    }
    scene.width = Math.min(ART.width * 1.5, card.clientWidth * ratio);
    scene.height = (scene.width * ART.height) / ART.width;
    hills = null;
    const count = clamp((width * height) / 5200, 90, 280);
    flakes = Array.from({ length: Math.round(count) }, () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      depth: Math.random() ** 1.8,
      sway: random(0, 7),
      speed: random(0.8, 1.2),
    }));
    stars = Array.from({ length: 110 }, () => [
      Math.random() * width,
      Math.random() ** 1.4 * height * 0.7,
      random(0.5, 1.6),
      random(0, 7),
    ]);
    swoop = curve(
      (width > height
        ? [
            [-0.25, 0.86],
            [0.13, 0.62],
            [0.22, 0.32],
            [0.5, 0.2],
            [0.79, 0.28],
            [0.85, 0.56],
            [0.6, 0.72],
            [0.36, 0.64],
            [0.5, 0.45],
          ]
        : [
            [-0.5, 0.8],
            [0.24, 0.6],
            [0.24, 0.32],
            [0.5, 0.14],
            [0.76, 0.32],
            [0.76, 0.6],
            [0.5, 0.78],
            [0.3, 0.62],
            [0.5, 0.45],
          ]
      ).map(([x, y]): Point => [x * width, y * height]),
    );
    // Up from behind the hills at the lower left, across the moon, and away at the upper right.
    flight = curve(
      (width > height
        ? [
            [-0.3, 1.16],
            [-0.05, 0.98],
            [0.22, 0.72],
            [0.5, 0.5],
            [0.76, 0.28],
            [0.95, 0.14],
            [1.12, 0.05],
          ]
        : [
            [-0.6, 0.98],
            [-0.2, 0.86],
            [0.15, 0.68],
            [0.5, 0.52],
            [0.8, 0.38],
            [1.02, 0.27],
            [1.25, 0.18],
          ]
      ).map(([x, y]): Point => [x * width, y * height]),
    );
  };
  const ribbon = curve(RIBBON);

  const crops: Picture['crop'][] = [
    [300, 590, 210, 260],
    [108, 425, 190, 235],
    [640, 430, 170, 210],
    [350, 160, 160, 200],
    [655, 590, 120, 148],
    [575, 385, 150, 186],
  ];
  // Each stamp is drawn once, at full size, and only moved after that.
  const pictures: Picture[] = photos.length > 0 ? photos : crops.map((crop) => ({ src: art, crop }));
  // With reduced motion there is only the card, so no photo is fetched.
  const stamps = (still ? [] : pictures).map((picture, index) => {
    const stamp = {
      delay: index * GAP,
      tilt: (index % 2 ? 1 : -1) * random(0.03, 0.09),
      rock: random(0, 7),
      print: null as HTMLCanvasElement | null,
      loading: Promise.resolve(),
    };
    const photo = new Image();
    photo.src = picture.src;
    // decode() keeps a large photo from stalling the snow. One that will not load is left out.
    stamp.loading = photo.decode().then(
      () => void (stamp.print = printStamp(photo, picture)),
      () => {},
    );
    return stamp;
  });
  let ready = false;
  void Promise.all(stamps.map((stamp) => stamp.loading)).then(() => (ready = true));
  /** The card's own times (LAND, FLASH...) start this much later, once every photo has been round. */
  const swirl = 0.15 + RIDE + (stamps.length - 1) * GAP - 2.5;
  dialog.style.setProperty('--swirl', `${swirl}s`);

  /* Gold dust in the window, and embers and sparkles in the picture, share one kind of particle. */
  let dust: Particle[] = [];
  let motes: Particle[] = [];
  const shed = (list: Particle[], x: number, y: number, options: Partial<Particle> = {}) => {
    if (list.length < 900)
      list.push({
        x,
        y,
        vx: random(-14, 14),
        vy: random(-14, 14),
        fall: 26,
        life: random(0.7, 1.7),
        age: 0,
        size: random(1.5, 4.5),
        sprite: gold,
        star: Math.random() < 0.14,
        ...options,
      });
  };
  const drift = (list: Particle[], context: Context, step: number) =>
    list.filter((bit) => {
      bit.age += step;
      if (bit.age >= bit.life) return false;
      bit.vy += bit.fall * step;
      bit.x += bit.vx * step;
      bit.y += bit.vy * step;
      const alpha =
        Math.sin(Math.PI * Math.min(1, bit.age / bit.life + 0.15)) * (0.65 + 0.35 * Math.sin(bit.age * 22 + bit.x));
      if (bit.star) sparkle(context, bit.x, bit.y, bit.size * 2, alpha);
      else stampLight(context, bit.sprite, bit.x, bit.y, bit.size * 1.7, alpha);
      return true;
    });

  const opened = performance.now();
  let started = opened;
  let last = opened;
  let waiting = true; // for the photos, for three seconds at most; it is only snowing until then
  let frame = 0;
  let leaving = 0; // the clock time the card was closed, or 0
  let finished = false;
  let skipped = false;
  let burstDone = false;

  const drawSnow = (context: Context, near: boolean, step: number, time: number, strength: number, wind: number) => {
    context.globalCompositeOperation = 'source-over';
    for (const flake of flakes) {
      if (flake.depth > 0.55 !== near) continue;
      flake.y += (24 + flake.depth * 105) * flake.speed * step;
      flake.x += (Math.sin(time * 0.9 + flake.sway) * (8 + flake.depth * 18) + wind * (40 + flake.depth * 160)) * step;
      if (flake.y > height + 12) Object.assign(flake, { y: -12, x: Math.random() * width });
      if (flake.x > width + 14) flake.x = -12;
      if (flake.x < -14) flake.x = width + 12;
      const radius = 1.2 + flake.depth * 4.2;
      stampLight(context, white, flake.x, flake.y, radius * 1.7, strength * (0.5 + flake.depth * 0.45));
    }
    context.globalAlpha = 1;
  };

  const drawStamps = (time: number) => {
    // Long side of a stamp: large enough to know the faces in it.
    const size = clamp(Math.min(width * 0.41, height * 0.32), 120, 330);
    // The ribbon the stamps ride on runs ahead of the first one and stays until the last has passed.
    back.globalCompositeOperation = 'lighter';
    const total = swirl + 2.5;
    const shine = 1 - ramp(time, total - 0.3, total + 0.3);
    if (shine > 0) {
      const head = smooth(ramp(time, 0.1, 2.6));
      const tail = smooth(ramp(time, total - 2.6, total));
      for (let part = tail; part < head; part += 0.006) {
        const point = swoop.at(part);
        stampLight(back, gold, point.x, point.y, 7 + 4 * Math.sin(part * 90 - time * 5), 0.2 * shine);
      }
      const point = swoop.at(head < 1 ? head : (time * 0.28) % 1);
      stampLight(back, gold, point.x, point.y, 26, 0.7 * shine);
      for (let index = 0; index < 2; index++) shed(dust, point.x, point.y);
    }
    back.globalCompositeOperation = 'source-over';
    for (const stamp of stamps) {
      const along = ramp(time, 0.15 + stamp.delay, 0.15 + stamp.delay + RIDE);
      if (along <= 0 || along >= 1 || !stamp.print) continue;
      // Quicker on the way in and out, slowest in the middle, where the photo is looked at.
      const part = along + (0.32 * Math.sin(2 * Math.PI * along)) / (2 * Math.PI);
      const point = swoop.at(part);
      const grow = mix(0.6, 1, smooth(ramp(part, 0.02, 0.2))) * mix(1, 0.2, smooth(ramp(part, 0.88, 1)));
      const scale = (size * grow) / Math.max(stamp.print.width, stamp.print.height);
      back.save();
      back.globalAlpha = 1 - ramp(part, 0.97, 1);
      back.translate(point.x, point.y + Math.sin(time * 1.6 + stamp.rock) * 6);
      back.rotate(stamp.tilt + Math.sin(time * 1.1 + stamp.rock) * 0.05 + smooth(ramp(part, 0.88, 1)) * 2.5);
      back.scale(scale, scale);
      back.shadowColor = 'rgba(0,0,0,.45)';
      back.shadowBlur = 22 * ratio;
      back.shadowOffsetY = 8 * ratio;
      back.drawImage(stamp.print, -stamp.print.width / 2, -stamp.print.height / 2);
      back.restore();
    }
    time -= swirl;
    // They meet, and the card bursts out.
    const burst = ramp(time, 2.35, 3.1);
    if (burst > 0 && burst < 1) {
      back.globalCompositeOperation = 'lighter';
      const middle = swoop.at(1);
      stampLight(back, gold, middle.x, middle.y, Math.min(width, height) * (0.15 + burst * 0.75), (1 - burst) * 0.95);
      stampLight(back, white, middle.x, middle.y, Math.min(width, height) * 0.3 * (1 - burst), 1 - burst);
      if (!burstDone) {
        burstDone = true;
        for (let index = 0; index < 150; index++) {
          const angle = Math.random() * 7;
          const speed = random(80, 560);
          shed(dust, middle.x, middle.y, {
            vx: Math.cos(angle) * speed,
            vy: Math.sin(angle) * speed,
            fall: 130,
            life: random(0.8, 2),
            size: random(2, 6),
          });
        }
      }
    }
    back.globalAlpha = 1;
  };

  /** Everything that moves inside the picture. */
  const drawScene = (time: number, step: number) => {
    const scale = scene.width / ART.width;
    inside.setTransform(scale, 0, 0, scale, 0, 0);
    inside.clearRect(0, 0, ART.width, ART.height);
    // Until the star lights, the room is dark; the light then spreads out from the star.
    const lit = smooth(ramp(time, STAR, LIT));
    if (lit < 1) {
      const reach = lit * 1150;
      const dark = inside.createRadialGradient(428, 192, reach * 0.7, 428, 192, reach + 60);
      dark.addColorStop(0, 'rgba(6,12,32,0)');
      dark.addColorStop(1, 'rgba(6,12,32,.66)');
      inside.globalAlpha = 1;
      inside.fillStyle = dark;
      inside.fillRect(0, 0, ART.width, 925);
    }
    // Snow outside the cabin windows.
    for (const [index, [x, y, w, h]] of PANES.entries()) {
      inside.save();
      inside.beginPath();
      inside.rect(x, y, w, h);
      inside.clip();
      for (let flake = 0; flake < 13; flake++) {
        const key = index * 31 + flake * 17.3;
        const fall = (time * (16 + (flake % 5) * 6) + key * 9) % (h + 10);
        stampLight(
          inside,
          white,
          x + ((key * 13) % w) + Math.sin(time + key) * 5,
          y + fall - 5,
          2.6 + (flake % 3),
          0.85,
        );
      }
      inside.restore();
    }
    inside.globalCompositeOperation = 'lighter';
    // The fire, and its light on the room.
    const flicker = 0.62 + 0.2 * Math.sin(time * 9) + 0.12 * Math.sin(time * 23.7) + 0.08 * Math.sin(time * 5.1);
    stampLight(inside, warm, 806, 612, 95 + flicker * 26, flicker * 0.62);
    stampLight(inside, warm, 750, 700, 250, flicker * 0.16);
    if (Math.random() < step * 9)
      shed(motes, random(780, 835), 612, {
        vx: random(-10, 6),
        vy: random(-60, -30),
        fall: -12,
        life: random(0.6, 1.4),
        size: random(1.2, 2.4),
        sprite: warm,
        star: false,
      });
    // The camera flash that starts it all.
    const flash = 1 - ramp(time, FLASH, FLASH + 0.55);
    if (time > FLASH && flash > 0) {
      stampLight(inside, white, 262, 570, 90 + 420 * (1 - flash), flash);
      sparkle(inside, 262, 570, 170 * flash, flash, '#ffffff');
    }
    // The sparkle that runs up the ribbon to the star: once in the opening, then every nine seconds.
    const lap = time < STAR + 6 ? ramp(time, FLASH + 0.1, STAR) : ramp((time - STAR - 6) % 9, 0, 2.2);
    if (lap > 0 && lap < 1) {
      const part = smooth(lap);
      for (let index = 0; index < 26; index++) {
        const point = ribbon.at(part - index * 0.008);
        stampLight(inside, gold, point.x, point.y, 24 * (1 - index / 28), 0.75 * (1 - index / 26));
      }
      const point = ribbon.at(part);
      sparkle(inside, point.x, point.y, 26, 1, '#fffbe6');
      for (let index = 0; index < 3; index++)
        shed(motes, point.x + random(-8, 8), point.y + random(-8, 8), { life: random(0.5, 1.3), size: random(1.5, 4) });
    }
    // The star, then the lights from the top of the tree down.
    const star = ramp(time, STAR - 0.1, STAR + 0.25);
    if (star > 0) {
      const flare = 1 - ramp(time, STAR, STAR + 1.1);
      stampLight(inside, gold, 428, 192, 58 + 8 * Math.sin(time * 2.2) + flare * 230, star * (0.55 + flare * 0.45));
      sparkle(inside, 428, 192, 34 + 7 * Math.sin(time * 1.7) + flare * 170, star * (0.35 + flare * 0.6));
    }
    for (const [index, [x, y]] of LIGHTS.entries()) {
      const on = ramp(time, STAR + 0.15 + (y - 240) / 330, STAR + 0.35 + (y - 240) / 330);
      const twinkle = 0.5 + 0.5 * Math.sin(time * (1.4 + (index % 5) * 0.45) + index * 2.1);
      const pop = on < 1 ? on * 1.6 : 1;
      stampLight(inside, gold, x, y, (13 + twinkle * 12) * pop, on * (0.22 + twinkle * 0.72));
      if (twinkle > 0.96) sparkle(inside, x, y, 13, on * (twinkle - 0.96) * 22);
    }
    // The chest and the present breathe.
    stampLight(inside, teal, 738, 298, 105 + 12 * Math.sin(time * 1.6), 0.3 + 0.18 * Math.sin(time * 1.6));
    if (time > STAR && Math.random() < step * 5)
      shed(motes, random(680, 790), 300, {
        vx: random(-6, 6),
        vy: random(-34, -14),
        fall: 0,
        sprite: teal,
        life: random(1, 2),
        size: random(1.5, 3),
        star: false,
      });
    stampLight(inside, gold, 420, 775, 105, 0.24 + 0.12 * Math.sin(time * 2.3));
    if (time > LAND && Math.random() < step * 5)
      shed(motes, random(360, 480), 770, { vy: random(-46, -18), fall: 0, size: random(1.5, 3) });
    motes = drift(motes, inside, step);
    inside.globalCompositeOperation = 'source-over';
    inside.globalAlpha = 1;
  };

  /** Santa. `time` is seconds since the card was closed. */
  const drawFlight = (time: number, step: number) => {
    const night = smooth(ramp(time, 0.15, 1.1)) * (1 - smooth(ramp(time, FLIGHT - 1.4, FLIGHT)));
    const small = Math.min(width, height);
    if (night > 0) {
      hills ??= landscape(width, height, ratio);
      const rise = (1 - smooth(ramp(time, 0.15, 1.5))) * height * 0.3;
      back.globalAlpha = night;
      const sky = back.createLinearGradient(0, 0, 0, height);
      sky.addColorStop(0, '#0a1a3c');
      sky.addColorStop(0.45, '#1f4878');
      sky.addColorStop(0.85, '#7fa8cf');
      back.fillStyle = sky;
      back.fillRect(0, 0, width, height);
      for (const [x, y, size, phase] of stars)
        stampLight(back, white, x, y, size * 2.4, night * (0.45 + 0.4 * Math.sin(time * 2 + phase)));
      const moonX = width * 0.6;
      const moonY = height * 0.4 + rise * 1.4;
      const radius = small * (width < 600 ? 0.33 : 0.29);
      stampLight(back, white, moonX, moonY, radius * 2.5, night * 0.42);
      back.globalAlpha = night;
      const face = back.createRadialGradient(
        moonX - radius * 0.3,
        moonY - radius * 0.3,
        radius * 0.1,
        moonX,
        moonY,
        radius,
      );
      face.addColorStop(0, '#fffdf2');
      face.addColorStop(1, '#f3e6bf');
      back.fillStyle = face;
      back.beginPath();
      back.arc(moonX, moonY, radius, 0, 7);
      back.fill();
      for (const [x, y, size] of [
        [-0.35, -0.3, 0.17],
        [0.28, -0.45, 0.1],
        [0.42, 0.12, 0.2],
        [-0.15, 0.38, 0.13],
        [-0.55, 0.16, 0.08],
        [0.08, -0.08, 0.07],
      ]) {
        stampLight(back, shade, moonX + x * radius, moonY + y * radius, size * radius * 2.3, night * 0.4);
        stampLight(
          back,
          shade,
          moonX + (x * 1.3 + 0.1) * radius * 0.7,
          moonY + (y * 1.2 - 0.06) * radius * 0.7,
          size * radius * 1.2,
          night * 0.3,
        );
      }
      back.globalAlpha = 1;
      fore.globalAlpha = night;
    }
    // The team: Rudolph, four pairs, the sleigh. Each sits on the path behind the one in front, smaller with distance.
    const unit = clamp(Math.min(width / 1050, height / 720), 0.56, 1.5);
    const sizeAt = (part: number) => unit * mix(1.18, 0.4, smooth(clamp(part)));
    const head = mix(0.1, 1.24, ramp(time, 0.5, FLIGHT - 0.6));
    const seats: (Place & { part: number; scale: number; shown: boolean })[] = [];
    let part = head;
    for (const gap of [0, 104, 96, 96, 96, 142]) {
      part -= (gap * sizeAt(part)) / flight.length;
      const point = flight.at(part);
      seats.push({ ...point, part, scale: sizeAt(part), shown: part > 0 && part < 1 });
    }
    const sleigh = seats.at(-1)!;
    if (sleigh.shown && sleigh.y < height * 0.8) {
      for (let index = 0; index < 4; index++)
        shed(dust, sleigh.x + random(-70, 10) * sleigh.scale, sleigh.y + random(10, 44) * sleigh.scale, {
          vx: random(-60, -8),
          vy: random(-6, 34),
          fall: 22,
          life: random(1.1, 2.6),
          size: random(1.4, 4.6) * sleigh.scale + 0.8,
        });
    }
    fore.strokeStyle = fore.fillStyle = NIGHT;
    // Reins, from Rudolph's chest back to Santa's hands.
    fore.lineWidth = 1.8 * sleigh.scale;
    for (let index = 0; index < seats.length - 1; index++) {
      const [lead, next] = [seats[index], seats[index + 1]];
      if (!lead.shown || !next.shown) continue;
      const hold: Point = index === seats.length - 2 ? [26, -32] : [30, -8];
      const place = (seat: (typeof seats)[number], [x, y]: Point): Point => [
        seat.x + (Math.cos(seat.angle) * x - Math.sin(seat.angle) * y) * seat.scale,
        seat.y + (Math.sin(seat.angle) * x + Math.cos(seat.angle) * y) * seat.scale,
      ];
      fore.beginPath();
      fore.moveTo(...place(lead, [28, -8]));
      fore.lineTo(...place(next, hold));
      fore.stroke();
    }
    for (const [index, seat] of seats.entries()) {
      if (!seat.shown) continue;
      const pair = index > 0 && index < seats.length - 1;
      for (const far of pair ? [true, false] : [false]) {
        fore.save();
        fore.translate(seat.x, seat.y);
        fore.rotate(seat.angle * 0.92);
        fore.scale(seat.scale, seat.scale);
        fore.translate(far ? 15 : 0, (far ? -13 : 0) + Math.sin(time * 7 + index * 1.1 + (far ? 0.8 : 0)) * 4);
        if (index === seats.length - 1) drawSleigh(fore, time);
        else drawDeer(fore, -time * 11 + index * 1.35 + (far ? 0.9 : 0));
        if (index === 0) {
          fore.globalCompositeOperation = 'lighter';
          stampLight(fore, red, 65, -38, 26 + 6 * Math.sin(time * 8), 1);
          fore.globalCompositeOperation = 'source-over';
          fore.globalAlpha = night;
          fore.fillStyle = '#ff4136';
          fore.beginPath();
          fore.arc(65, -38, 4.6, 0, 7);
          fore.fill();
        }
        fore.restore();
      }
    }
    // The hills go in front, so the team climbs out from behind them.
    if (hills && night > 0) {
      fore.globalAlpha = night;
      fore.drawImage(hills, 0, (1 - smooth(ramp(time, 0.15, 1.3))) * height * 0.3, width, height);
    }
    fore.globalAlpha = 1;
  };

  const draw = (now: number) => {
    try {
      paint(now);
    } catch {
      remove();
    }
  };
  const paint = (now: number) => {
    const step = Math.min(0.05, (now - last) / 1000);
    last = now;
    if (waiting) {
      waiting = !ready && now - opened < 3000;
      if (!waiting) seek(0);
    }
    const time = waiting ? 0 : Math.max(0, now - started) / 1000;
    const local = time - swirl;
    skip.hidden = leaving > 0 || local > 2.2;
    actions.inert = !leaving && local < ACTIONS;
    if (skipped && !actions.inert) {
      skipped = false;
      closeButton.focus();
    }
    const left = leaving ? (now - leaving) / 1000 : 0;
    for (const context of [back, fore]) {
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.globalAlpha = 1;
      context.globalCompositeOperation = 'source-over';
      context.clearRect(0, 0, width, height);
    }
    const snow = Math.min(1, (now - opened) / 1200) * (1 - (leaving ? ramp(left, FLIGHT - 0.9, FLIGHT) : 0));
    // Santa's wake pulls the snow along with it.
    const wind = leaving ? Math.sin(Math.PI * ramp(left, 0.6, FLIGHT - 0.4)) : 0;
    if (leaving) drawFlight(left, step);
    else drawStamps(time);
    drawSnow(back, false, step, time, snow, wind);
    if (local > 2.2 && (!leaving || left < 0.9)) drawScene(local, step);
    fore.globalCompositeOperation = 'lighter';
    dust = drift(dust, fore, step);
    drawSnow(fore, true, step, time, snow, wind);
    if (leaving && left >= FLIGHT) return remove();
    frame = requestAnimationFrame(draw);
  };

  /** Takes everything away. Only a closed card reports back: being unmounted is not "seen". */
  const remove = () => {
    if (finished) return;
    finished = true;
    cancelAnimationFrame(frame);
    removeEventListener('resize', resize);
    dialog.close();
    dialog.remove();
  };
  const dismiss = () => {
    if (finished) return;
    if (leaving) return remove(); // a second press skips Santa
    leaving = performance.now();
    onSeen(replay.checked);
    dialog.classList.add('leaving');
    if (still) setTimeout(remove, 250);
  };

  /** Goes to a time in the opening, in seconds; the card and its buttons are CSS animations on the same clock. */
  const seek = (time: number) => {
    started = performance.now() - time * 1000;
    for (const animation of dialog.getAnimations({ subtree: true }))
      if (animation instanceof CSSAnimation && ['xmas-arrive', 'xmas-rise'].includes(animation.animationName)) {
        animation.currentTime = time * 1000;
        animation.play();
      }
  };
  /** From the first photo again, without letting the library show through. */
  const restart = () => {
    if (leaving) return;
    actions.inert = true;
    burstDone = false;
    dust = [];
    motes = [];
    tilt.style.transform = '';
    dialog.focus();
    seek(0);
  };

  closeButton.addEventListener('click', dismiss);
  skip.addEventListener('click', () => {
    waiting = false;
    skipped = true;
    dialog.focus();
    seek(swirl + 2.35);
  });
  replayButton.addEventListener('click', restart);
  // A browser may close it by itself, for Escape before anything was clicked.
  dialog.addEventListener('close', remove);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    dismiss();
  });
  dialog.addEventListener('click', (event) => {
    if (leaving && event.target !== closeButton) dismiss();
  });
  if (!still) {
    // The card leans toward the pointer once it has landed.
    dialog.addEventListener('pointermove', (event) => {
      if (event.pointerType === 'touch') return;
      const box = drop.getBoundingClientRect();
      const x = clamp((event.clientX - box.left - box.width / 2) / width, -0.5, 0.5);
      const y = clamp((event.clientY - box.top - box.height / 2) / height, -0.5, 0.5);
      tilt.style.transform = `rotateX(${-y * 13}deg) rotateY(${x * 15}deg)`;
    });
    resize();
    addEventListener('resize', resize);
    frame = requestAnimationFrame(draw);
  }
  return { dismiss, remove };
}

/** One finished stamp: the photo in its own shape, and under it when it was taken. */
function printStamp(photo: HTMLImageElement, { crop, label }: Picture) {
  const [x, y, w, h] = crop ?? [0, 0, photo.naturalWidth, photo.naturalHeight];
  // Very wide or tall photos are trimmed, a little above the middle.
  const shape = clamp(w / h, 0.78, 1.34);
  const from = { w: Math.min(w, h * shape), h: Math.min(h, w / shape) };
  const left = x + clamp(w * 0.5 - from.w / 2, 0, w - from.w);
  const top = y + clamp(h * 0.4 - from.h / 2, 0, h - from.h);
  const width = shape > 1 ? 640 : Math.round(640 * shape);
  const height = Math.round(width / shape);
  const edge = 34;
  const foot = label ? 66 : edge;
  const canvas = document.createElement('canvas');
  canvas.width = width + edge * 2;
  canvas.height = height + edge + foot;
  const context = pen(canvas);
  context.save();
  context.translate(canvas.width / 2, canvas.height / 2);
  paper(context, canvas.width, canvas.height);
  context.restore();
  context.imageSmoothingQuality = 'high';
  context.drawImage(photo, left, top, from.w, from.h, edge, edge, width, height);
  if (label) {
    context.fillStyle = '#14532d';
    context.font = '600 34px Inter, system-ui, sans-serif';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(label, canvas.width / 2, height + edge + foot / 2 - 3, width);
  }
  return canvas;
}

/** A blank stamp with its perforated edge, centred on 0, 0. */
function paper(context: Context, width: number, height: number) {
  const bite = Math.min(width, height) * 0.02;
  context.fillStyle = '#fbf3df';
  context.beginPath();
  const edge = (x1: number, y1: number, x2: number, y2: number) => {
    const count = Math.round(Math.hypot(x2 - x1, y2 - y1) / (bite * 3.2));
    const angle = Math.atan2(y2 - y1, x2 - x1);
    for (let index = 0; index < count; index++) {
      const part = (index + 0.5) / count;
      context.arc(mix(x1, x2, part), mix(y1, y2, part), bite, angle + Math.PI, angle, true);
    }
  };
  const [w, h] = [width / 2, height / 2];
  context.moveTo(-w, -h);
  edge(-w, -h, w, -h);
  context.lineTo(w, -h);
  edge(w, -h, w, h);
  context.lineTo(w, h);
  edge(w, h, -w, h);
  context.lineTo(-w, h);
  edge(-w, h, -w, -h);
  context.closePath();
  context.fill();
}

/* eslint-disable unicorn/prefer-path2d -- the shapes move every frame, or are drawn once: no path to reuse */
/**
 * FL-2415: the picture of the holiday message, with everything that moves inside it, and the drawing it shares with
 * the story around it (holiday-story.ts).
 *
 * All positions inside the picture are in the picture's own pixels (864 x 1080).
 */
export const ART = { width: 864, height: 1080 };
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

/** Times on the card's own clock, in seconds. */
const FLASH = 3.8; // the camera in the picture goes off
export const STAR = 5.5; // the sparkle reaches the star
const LIT = 6.9; // the whole tree is lit

export type Point = [number, number];
export type Place = { x: number; y: number; angle: number };
export type Curve = { at: (part: number) => Place; length: number };
export type Context = CanvasRenderingContext2D;
export type Box = [number, number, number, number];
/** A photo, or a piece of one, and the point in it (0 to 1) to keep in view. */
export type Picture = { src: string; crop?: Box; focus?: { x: number; y: number } };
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

export const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));
export const ramp = (time: number, from: number, to: number) => clamp((time - from) / (to - from));
export const smooth = (value: number) => value * value * (3 - 2 * value);
export const mix = (from: number, to: number, amount: number) => from + (to - from) * amount;
/** The context of a canvas made here; a browser without 2D canvas does not run the app at all. */
export const pen = (canvas: HTMLCanvasElement) => canvas.getContext('2d')!;
export const random = (low: number, high: number) => low + Math.random() * (high - low);

/** A smooth curve through points, as evenly spaced samples: at(0..1) gives { x, y, angle }. */
export function curve(points: Point[]): Curve {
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
  for (let index = 1; index < raw.length; index++) {
    lengths.push(lengths[index - 1] + Math.hypot(raw[index][0] - raw[index - 1][0], raw[index][1] - raw[index - 1][1]));
  }
  const length = lengths.at(-1)!;
  const at = (part: number) => {
    const want = clamp(part) * length;
    let low = 1;
    let high = raw.length - 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (lengths[middle] < want) {
        low = middle + 1;
      } else {
        high = middle;
      }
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
export function glow(color: string) {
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
export function stampLight(
  context: Context,
  sprite: HTMLCanvasElement,
  x: number,
  y: number,
  radius: number,
  alpha: number,
) {
  if (alpha <= 0.01) {
    return;
  }
  context.globalAlpha = clamp(alpha);
  context.drawImage(sprite, x - radius, y - radius, radius * 2, radius * 2);
}
/** A four-pointed sparkle, like the ones in the picture. */
export function sparkle(context: Context, x: number, y: number, size: number, alpha: number, color = '#fff3c4') {
  if (alpha <= 0.01) {
    return;
  }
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
export const NIGHT = '#071022';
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
].map((path) => shape(path));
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
export function drawDeer(context: Context, phase: number) {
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
export function drawSleigh(context: Context, time: number) {
  context.lineCap = context.lineJoin = 'round';
  context.fill(SACK);
  for (const part of SANTA) {
    context.fill(part);
  }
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
export function landscape(width: number, height: number, ratio: number) {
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
    for (let x = 0; x <= width + 8; x += 8) {
      context.lineTo(x, line(x));
    }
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
  const next = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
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
  ]) {
    context.fillRect(x, y, w, h);
  }
  context.restore();
  ground(near, '#dce9f6', '#7f9fc0');
  return canvas;
}
/** Gold dust, embers and sparkles: short-lived lights that drift and fade. */
export function particles(gold: HTMLCanvasElement) {
  let list: Particle[] = [];
  return {
    shed(x: number, y: number, options: Partial<Particle> = {}) {
      if (list.length < 900) {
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
      }
    },
    draw(context: Context, step: number) {
      list = list.filter((bit) => {
        bit.age += step;
        if (bit.age >= bit.life) {
          return false;
        }
        bit.vy += bit.fall * step;
        bit.x += bit.vx * step;
        bit.y += bit.vy * step;
        const alpha =
          Math.sin(Math.PI * Math.min(1, bit.age / bit.life + 0.15)) * (0.65 + 0.35 * Math.sin(bit.age * 22 + bit.x));
        if (bit.star) {
          sparkle(context, bit.x, bit.y, bit.size * 2, alpha);
        } else {
          stampLight(context, bit.sprite, bit.x, bit.y, bit.size * 1.7, alpha);
        }
        return true;
      });
    },
    clear() {
      list = [];
    },
  };
}

/** Everything that moves inside the picture, on a canvas laid over it. draw(time) counts as the constants above do. */
export function cardScene(scene: HTMLCanvasElement) {
  const inside = pen(scene);
  const gold = glow('255,205,105');
  const warm = glow('255,140,50');
  const teal = glow('70,240,180');
  const white = glow('255,255,255');
  const ribbon = curve(RIBBON);
  const motes = particles(gold);
  const draw = (time: number, step: number) => {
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
    if (Math.random() < step * 9) {
      motes.shed(random(780, 835), 612, {
        vx: random(-10, 6),
        vy: random(-60, -30),
        fall: -12,
        life: random(0.6, 1.4),
        size: random(1.2, 2.4),
        sprite: warm,
        star: false,
      });
    }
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
      for (let index = 0; index < 3; index++) {
        motes.shed(point.x + random(-8, 8), point.y + random(-8, 8), { life: random(0.5, 1.3), size: random(1.5, 4) });
      }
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
      if (twinkle > 0.96) {
        sparkle(inside, x, y, 13, on * (twinkle - 0.96) * 22);
      }
    }
    // The chest and the present breathe.
    stampLight(inside, teal, 738, 298, 105 + 12 * Math.sin(time * 1.6), 0.3 + 0.18 * Math.sin(time * 1.6));
    if (time > STAR && Math.random() < step * 5) {
      motes.shed(random(680, 790), 300, {
        vx: random(-6, 6),
        vy: random(-34, -14),
        fall: 0,
        sprite: teal,
        life: random(1, 2),
        size: random(1.5, 3),
        star: false,
      });
    }
    stampLight(inside, gold, 420, 775, 105, 0.24 + 0.12 * Math.sin(time * 2.3));
    if (time > FLASH && Math.random() < step * 5) {
      motes.shed(random(360, 480), 770, { vy: random(-46, -18), fall: 0, size: random(1.5, 3) });
    }
    motes.draw(inside, step);
    inside.globalCompositeOperation = 'source-over';
    inside.globalAlpha = 1;
  };
  return { draw, clear: motes.clear };
}

/** One finished stamp: the photo in its own shape, its longer side `size` pixels. */
export function printStamp(photo: HTMLImageElement, { crop, focus = { x: 0.5, y: 0.4 } }: Picture, size = 640) {
  const [x, y, w, h] = crop ?? [0, 0, photo.naturalWidth, photo.naturalHeight];
  // Very wide or tall photos are trimmed round their subject.
  const shape = clamp(w / h, 0.78, 1.34);
  const from = { w: Math.min(w, h * shape), h: Math.min(h, w / shape) };
  const left = x + clamp(w * focus.x - from.w / 2, 0, w - from.w);
  const top = y + clamp(h * focus.y - from.h / 2, 0, h - from.h);
  const width = shape > 1 ? size : Math.round(size * shape);
  const height = Math.round(width / shape);
  const edge = Math.round(size * 0.053);
  const canvas = document.createElement('canvas');
  canvas.width = width + edge * 2;
  canvas.height = height + edge * 2;
  const context = pen(canvas);
  context.save();
  context.translate(canvas.width / 2, canvas.height / 2);
  paper(context, canvas.width, canvas.height);
  context.restore();
  // eslint-disable-next-line tscompat/tscompat -- browsers without it ignore it
  context.imageSmoothingQuality = 'high';
  context.drawImage(photo, left, top, from.w, from.h, edge, edge, width, height);
  return canvas;
}

/** A blank stamp with its perforated edge, centred on 0, 0. */
export function paper(context: Context, width: number, height: number, bite = Math.min(width, height) * 0.02) {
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

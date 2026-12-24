/* eslint-disable unicorn/prefer-path2d -- the shapes move every frame, or are drawn once: no path to reuse */
/**
 * FL-2415: the holiday message. Santa reads a poem for 1:11 while the camera drifts from the snow into the cabin, along its
 * wall, and out again with the viewer's own photos. Plain DOM and canvas; HolidayMessage.svelte loads it only when there
 * is a message to play.
 *
 * Every frame is drawn from the recording's own clock, so picture and voice cannot drift apart, and any moment can
 * be jumped to. Falling snow and gold dust are the only things that do not depend on it.
 *
 * Rooms are laid out in units; `view` turns them into pixels so that at least 640 x 560 of them always fit.
 */
import {
  ART,
  NIGHT,
  STAR,
  cardScene,
  clamp,
  curve,
  drawDeer,
  drawSleigh,
  glow,
  landscape,
  mix,
  particles,
  pen,
  paper,
  printStamp,
  ramp,
  random,
  smooth,
  sparkle,
  stampLight,
  type Box,
  type Context,
  type Curve,
  type Picture,
  type Place,
  type Point,
} from '$lib/frameleaf/holiday-card';
import { canEncode, canMakeVideo, handOver, isShared, makeVideo } from '$lib/frameleaf/holiday-video';
import { prefersReducedMotion } from '$lib/frameleaf/motion';

export const STORY_LENGTH = 71;
/** Where "Skip to the card" goes: "Ho, ho, ho!" */
const HO = 61.3;
/** What to add to the card's own clock, so its star lights on the "Frame" of "Frameleaf". */
const CARD = 65.4 - STAR;
const DONE = 67; // the final chord

/** When Santa says each word of each line, in seconds. A line stays up until the next one starts. */
const WORDS = [
  [2.4, 2.6, 2.8, 3.1, 3.4],
  [4.4, 5, 5.4, 5.7, 5.8],
  [6.9, 7.2, 7.4, 7.7, 7.9, 8.8, 9.1, 9.4, 9.5],
  [10.5, 10.6, 11, 11.2, 11.4, 12.4, 12.6, 13, 13.2, 13.3],
  [14.1, 14.2, 14.4, 14.8, 15.1, 15.5, 15.8, 16, 16.6, 16.9],
  [17.9, 18, 18.3, 18.6, 19.4, 19.6, 20, 20.2, 20.4],
  [21.3, 21.5, 21.9, 22.9, 23, 23.3, 23.5],
  [24.5, 24.6, 24.8, 25.4, 25.8, 26.2, 26.6, 26.8, 27.3, 27.6],
  [28.3, 28.5, 28.7, 28.9, 29.2, 29.7, 30, 30.3, 30.6],
  [31.2, 31.5, 32.2, 32.8, 33.7, 34.1, 34.5, 35],
  [36.1, 36.2, 36.4, 36.7, 37, 37.7, 37.8, 37.9, 38.2, 38.4, 38.6],
  [39.5, 39.7, 39.9, 40.2, 40.5, 40.7, 41.4, 41.5, 41.9, 42.2],
  [42.9, 43, 43.2, 43.5, 43.9, 44.4, 44.8, 45.1, 45.6, 46],
  [47, 47.1, 47.3, 47.5, 48.4, 48.6, 48.7, 49, 49.3],
  [50.3, 50.5, 50.7, 51, 51.3, 51.5, 51.8, 52.2, 52.4, 52.7, 53],
  [53.6, 54.1, 54.3, 54.7, 54.9, 55.1, 55.3, 55.6, 55.8, 56.3],
  [57.4, 57.6, 58.2, 58.4, 59.1, 59.2, 59.4, 59.8, 60.2, 60.4],
  [61.3, 61.6, 62.1, 63.3, 63.8, 64.5, 65.3],
];
/** What is written in the snow; the caption repeats it only in another language. */
const TITLE = '’Twas the night before Christmas';

/**
 * A line's words, each with the second it lights up. Words that do not match Santa's one for one, as in most
 * translations, are spread evenly over the time he takes.
 */
export function timeWords(text: string, times: number[]) {
  let words = text.split(' ');
  if (words.length < 3 && text.length > 8) {
    // Written without spaces.
    words = Array.from(new Intl.Segmenter('und', { granularity: 'word' }).segment(text), ({ segment }) => segment);
  }
  const [first, last] = [times[0], times.at(-1)!];
  const spaced = text.includes(' ') && words.length === text.split(' ').length;
  return words.map((word, index) => ({
    text: spaced ? `${word} ` : word,
    at: words.length === times.length ? times[index] : mix(first, last, index / Math.max(1, words.length - 1)),
  }));
}

/* Where things stand along the cabin's wall, in units. */
const SHELF = 130; // height of every shelf's top
const PHONES = [905, 968, 1032, 1095];
const SERVER = 1900;
const WINDOW = 2130;
const PEGS = [2790, 3060, 3330, 3600];
const FRAMES = [4350, 4900, 5450];
/** The camera: time, x, y, zoom. It eases between these. */
const PATH = [
  [6, 0, 40, 1.7],
  [7.4, 0, 30, 1.12],
  [9.9, 30, 30, 1.12],
  [11.4, 1000, 40, 1.1],
  [14.4, 1000, 10, 1.1],
  [18.2, 2015, 10, 1.1],
  [23.9, 2015, 10, 1.16],
  [25.1, 2790, 10, 1.15],
  [25.6, 2790, 10, 1.15],
  [26.3, 3060, 10, 1.15],
  [26.7, 3060, 10, 1.15],
  [27.4, 3330, 10, 1.15],
  [28.2, 3330, 10, 1.15],
  [29.2, 3600, 10, 1.2],
  [30.8, 3610, 10, 1.24],
  [32, 4350, 0, 1.12],
  [33.5, 4350, 0, 1.2],
  [34.5, 4900, 0, 1.12],
  [35.7, 4900, 0, 1.2],
  [36.9, 5450, 0, 1.12],
  [39.3, 5450, 0, 1.22],
  [40.4, 5450, 0, 1.6],
];
/** Pieces of the card's picture: x, y, width, height. */
const CROPS: Box[] = [
  [300, 590, 210, 260],
  [108, 425, 190, 235],
  [640, 430, 170, 210],
  [350, 160, 160, 200],
  [655, 590, 120, 148],
  [575, 385, 150, 186],
];
const TREE = { top: -262, foot: 214, reach: 178 };

const TAU = Math.PI * 2;
/** Quick start, soft landing with a little overshoot. */
const spring = (value: number) => (value >= 1 ? 1 : 1 - Math.exp(-6 * value) * Math.cos(value * 9));
/** In and out again: 0 before `from`, 1 between, 0 after `to`. */
const during = (time: number, from: number, to: number, ease = 0.5) =>
  smooth(ramp(time, from, from + ease)) * (1 - smooth(ramp(time, to - ease, to)));
/** The same "random" number for the same seed, so a jump back shows the same picture. */
const fixed = (seed: number) => {
  const value = Math.sin(seed * 127.1 + 11.7) * 43_758.5453;
  return value - Math.floor(value);
};

function rounded(context: Context, x: number, y: number, w: number, h: number, r: number) {
  context.beginPath();
  context.roundRect(x, y, w, h, r);
}
function ellipse(context: Context, x: number, y: number, rx: number, ry: number, turn = 0) {
  context.beginPath();
  context.ellipse(x, y, Math.max(0, rx), Math.max(0, ry), turn, 0, TAU);
}
function line(context: Context, points: Point[], width: number, color: string) {
  context.lineCap = context.lineJoin = 'round';
  context.lineWidth = width;
  context.strokeStyle = color;
  context.beginPath();
  for (const [index, [x, y]] of points.entries()) {
    context[index ? 'lineTo' : 'moveTo'](x, y);
  }
  context.stroke();
}

/* ---------- The cabin ---------- */

function drawWall(context: Context, left: number, right: number, top: number, bottom: number, middle: number) {
  context.fillStyle = '#4a2a18';
  context.fillRect(left, top, right - left, bottom - top);
  const plank = 84;
  for (let row = Math.floor(top / plank); row <= bottom / plank; row++) {
    const y = row * plank;
    context.fillStyle = `rgba(${fixed(row) > 0.5 ? '120,72,38' : '20,8,4'},${0.1 + fixed(row + 40) * 0.16})`;
    context.fillRect(left, y, right - left, plank);
    context.fillStyle = 'rgba(18,7,3,.6)';
    context.fillRect(left, y, right - left, 4);
    context.fillStyle = 'rgba(255,190,120,.07)';
    context.fillRect(left, y + 4, right - left, 2);
    // Board ends and knots.
    const shift = fixed(row + 9) * 620;
    for (let x = Math.floor((left - shift) / 620) * 620 + shift; x < right; x += 620) {
      context.fillStyle = 'rgba(18,7,3,.5)';
      context.fillRect(x, y, 3, plank);
      context.strokeStyle = 'rgba(24,10,4,.32)';
      context.lineWidth = 2;
      for (const size of [6, 11, 17]) {
        ellipse(context, x + 190 + fixed(row + x) * 210, y + 42, size * 1.7, size);
        context.stroke();
      }
    }
  }
  // Firelight in the middle of the view, dusk at its edges.
  const reach = Math.max(right - left, (bottom - top) * 0.8) * 0.62;
  const light = context.createRadialGradient(middle, 0, 60, middle, 0, reach);
  light.addColorStop(0, 'rgba(255,176,88,.34)');
  light.addColorStop(0.45, 'rgba(60,24,12,.12)');
  light.addColorStop(1, 'rgba(10,5,14,.8)');
  context.fillStyle = light;
  context.fillRect(left, top, right - left, bottom - top);
}

function drawShelf(context: Context, x: number, half: number) {
  context.fillStyle = 'rgba(10,4,2,.4)';
  context.fillRect(x - half + 8, SHELF + 22, half * 2 - 16, 16);
  for (const side of [-1, 1]) {
    context.fillStyle = '#3a1e0f';
    context.beginPath();
    context.moveTo(x + side * half * 0.72, SHELF + 18);
    context.quadraticCurveTo(x + side * half * 0.72, SHELF + 66, x + side * half * 0.72 - side * 34, SHELF + 74);
    context.lineTo(x + side * half * 0.72 - side * 34, SHELF + 18);
    context.fill();
  }
  const wood = context.createLinearGradient(0, SHELF, 0, SHELF + 24);
  wood.addColorStop(0, '#a4683a');
  wood.addColorStop(1, '#5f341a');
  context.fillStyle = wood;
  rounded(context, x - half, SHELF, half * 2, 24, 5);
  context.fill();
}
/** A pine garland with berries, drooping between two points. */
function drawGarland(
  context: Context,
  from: number,
  to: number,
  y: number,
  droop: number,
  time: number,
  lights: Light[],
) {
  const count = Math.round((to - from) / 9);
  for (let index = 0; index <= count; index++) {
    const part = index / count;
    const x = mix(from, to, part);
    const down = y + Math.sin(((part * 2) % 1) * Math.PI) * droop;
    for (const turn of [-0.9, 0.1, 1]) {
      const angle = 1.57 + turn + (fixed(index * 3 + turn) - 0.5) * 0.7;
      const long = 15 + fixed(index + turn * 7) * 9;
      line(
        context,
        [
          [x, down],
          [x + Math.cos(angle) * long, down + Math.sin(angle) * long],
        ],
        3.4,
        fixed(index + turn) > 0.5 ? '#2f7a46' : '#1c5432',
      );
    }
    if (index % 9 === 4) {
      context.fillStyle = '#d42c36';
      for (const [dx, dy] of [
        [-4, 6],
        [4, 8],
        [0, 1],
      ]) {
        ellipse(context, x + dx, down + dy, 4.6, 4.6);
        context.fill();
      }
    } else if (index % 6 === 1) {
      lights.push([x, down + 10, 0.55 + 0.45 * Math.sin(time * 2 + index)]);
    }
  }
}
function drawCandle(context: Context, x: number, height: number, time: number, lights: Light[]) {
  context.fillStyle = '#f2e4c4';
  rounded(context, x - 13, SHELF - height, 26, height, 4);
  context.fill();
  context.fillStyle = '#c8434a';
  context.fillRect(x - 13, SHELF - 22, 26, 9);
  const lean = Math.sin(time * 7 + x) * 2;
  context.fillStyle = '#ffd98a';
  context.beginPath();
  context.moveTo(x - 6, SHELF - height - 4);
  context.quadraticCurveTo(x - 7, SHELF - height - 16, x + lean, SHELF - height - 29);
  context.quadraticCurveTo(x + 7, SHELF - height - 16, x + 6, SHELF - height - 4);
  context.fill();
  lights.push([x, SHELF - height - 16, 2.6 + Math.sin(time * 11 + x) * 0.3]);
}
function sleepingZ(context: Context, x: number, y: number, time: number) {
  context.fillStyle = '#ffeccb';
  context.textAlign = 'center';
  for (let index = 0; index < 3; index++) {
    const part = (time * 0.42 + index / 3) % 1;
    context.globalAlpha = Math.sin(part * Math.PI) * 0.85;
    context.font = `italic 600 ${16 + part * 20}px "Story Serif", Georgia, serif`;
    context.fillText('z', x + part * 34 + Math.sin(part * 7) * 6, y - part * 72);
  }
  context.globalAlpha = 1;
}
function closedEye(context: Context, x: number, y: number, size: number, color = '#3a1f14') {
  context.strokeStyle = color;
  context.lineWidth = size * 0.26;
  context.lineCap = 'round';
  context.beginPath();
  context.arc(x, y - size * 0.35, size, 0.35, Math.PI - 0.35);
  context.stroke();
}
/** A red cap with a white band, for whoever needs one: its band is centred on 0, 0. */
function drawCap(context: Context, wide: number, flop: number) {
  context.fillStyle = '#c4242f';
  context.beginPath();
  context.moveTo(-wide * 0.46, 0);
  context.quadraticCurveTo(-wide * 0.3, -wide * 0.72, wide * 0.16, -wide * 0.66);
  context.quadraticCurveTo(wide * 0.62, -wide * 0.58, wide * (0.72 + flop), -wide * 0.04);
  context.quadraticCurveTo(wide * 0.5, -wide * 0.34, wide * 0.46, 0);
  context.fill();
  context.fillStyle = 'rgba(90,8,18,.35)';
  context.beginPath();
  context.moveTo(wide * 0.16, -wide * 0.62);
  context.quadraticCurveTo(wide * 0.4, -wide * 0.44, wide * 0.4, 0);
  context.lineTo(wide * 0.46, 0);
  context.quadraticCurveTo(wide * 0.5, -wide * 0.34, wide * (0.72 + flop), -wide * 0.04);
  context.quadraticCurveTo(wide * 0.6, -wide * 0.55, wide * 0.16, -wide * 0.62);
  context.fill();
  context.fillStyle = '#fff8ec';
  ellipse(context, wide * (0.72 + flop), 0, wide * 0.13, wide * 0.13);
  context.fill();
  rounded(context, -wide * 0.54, -wide * 0.09, wide * 1.08, wide * 0.21, wide * 0.1);
  context.fill();
}

/** The camera on its shelf. Its lens is an eye: it droops, and shuts on "clicking". */
function drawSleepyCamera(context: Context, time: number) {
  const breath = 1 + Math.sin(time * 2) * 0.008;
  context.save();
  context.translate(0, SHELF);
  context.scale(1 / breath, breath);
  context.fillStyle = '#b9bfc4';
  rounded(context, -62, -186, 104, 40, 10);
  context.fill();
  rounded(context, 68, -172, 38, 20, 6);
  context.fill();
  context.fillStyle = '#e8ecee';
  rounded(context, -132, -158, 264, 158, 24);
  context.fill();
  context.fillStyle = '#1f5a3c';
  context.fillRect(-132, -124, 264, 92);
  context.fillStyle = 'rgba(255,255,255,.05)';
  for (let index = 0; index < 44; index++) {
    context.fillRect(-128 + fixed(index) * 254, -122 + fixed(index + 60) * 86, 7, 3);
  }
  context.fillStyle = '#17242b';
  rounded(context, -34, -178, 46, 24, 5);
  context.fill();
  context.fillStyle = '#ffe9a8';
  ellipse(context, 98, -139, 9, 9);
  context.fill();
  // The lens.
  context.fillStyle = '#cfd5d9';
  ellipse(context, 0, -78, 72, 72);
  context.fill();
  context.fillStyle = '#11191e';
  ellipse(context, 0, -78, 60, 60);
  context.fill();
  const lid = Math.max(
    0.42 * smooth(ramp(time, 6.6, 7)) * (1 - ramp(time, 7, 7.25) * 0.5),
    smooth(ramp(time, 7.5, 8.1)),
  );
  context.save();
  ellipse(context, 0, -78, 52, 52);
  context.clip();
  const glass = context.createRadialGradient(-10, -92, 4, 0, -78, 54);
  glass.addColorStop(0, '#8fd6e8');
  glass.addColorStop(0.45, '#2d6f94');
  glass.addColorStop(1, '#0d2536');
  context.fillStyle = glass;
  context.fillRect(-60, -140, 120, 120);
  context.fillStyle = '#081016';
  ellipse(context, 0, -76, 21, 21);
  context.fill();
  context.fillStyle = '#fff';
  ellipse(context, -11, -90, 8, 8);
  context.fill();
  context.fillStyle = '#2d7a53';
  context.beginPath();
  context.moveTo(-60, -140);
  context.lineTo(60, -140);
  context.lineTo(60, mix(-134, -40, lid));
  context.quadraticCurveTo(0, mix(-134, 0, lid), -60, mix(-134, -40, lid));
  context.fill();
  context.restore();
  if (lid > 0.95) {
    context.strokeStyle = '#0c2a1b';
    context.lineWidth = 5;
    context.beginPath();
    context.moveTo(-50, -66);
    context.quadraticCurveTo(0, -30, 50, -66);
    context.stroke();
    for (const [x, y, dx] of [
      [-34, -53, -7],
      [-12, -47, -3],
      [12, -47, 3],
      [34, -53, 7],
    ]) {
      line(
        context,
        [
          [x, y],
          [x + dx, y + 12],
        ],
        4,
        '#0c2a1b',
      );
    }
  }
  context.restore();
  if (time > 8.2) {
    sleepingZ(context, 96, SHELF - 176, time);
  }
}

/** A mouse in a Santa hat, on tiptoe. It stops, looks at you, and hurries on. */
function drawMouse(context: Context, time: number) {
  const stop = 9.35;
  const go = 9.95;
  const x = time < stop ? mix(-430, 190, ramp(time, 8, stop)) : mix(190, 640, ramp(time, go, 10.9) ** 1.6);
  const moving = time < stop || time > go;
  const pace = time * (time > go ? 34 : 21);
  const hop = moving ? Math.abs(Math.sin(pace / 2)) * 9 : 0;
  context.save();
  context.translate(x, SHELF - hop);
  context.fillStyle = 'rgba(20,8,4,.3)';
  ellipse(context, 0, hop + 2, 40, 5);
  context.fill();
  context.strokeStyle = '#c98f8c';
  context.lineWidth = 5;
  context.lineCap = 'round';
  context.beginPath();
  context.moveTo(-34, -18);
  context.bezierCurveTo(-66, -8, -70, -44, -94, -34 + Math.sin(time * 9) * 7);
  context.stroke();
  for (const [foot, offset] of [
    [-16, 0],
    [14, Math.PI],
  ]) {
    const swing = moving ? Math.sin(pace + offset) * 11 : 0;
    line(
      context,
      [
        [foot, -14],
        [foot + swing, 0],
        [foot + swing + 8, 0],
      ],
      6,
      '#c98f8c',
    );
  }
  context.fillStyle = '#8f8a92';
  ellipse(context, -6, -32, 37, 26, -0.25);
  context.fill();
  context.fillStyle = '#d9d3d6';
  ellipse(context, 6, -24, 22, 15, -0.2);
  context.fill();
  // The head turns to face you when it stops.
  const facing = smooth(ramp(time, stop, stop + 0.18)) * (1 - smooth(ramp(time, go - 0.12, go)));
  context.translate(34, -58);
  for (const side of [-1, 1]) {
    context.fillStyle = '#8f8a92';
    ellipse(context, mix(-14, side * 23, side < 0 ? 1 : facing), -20, 17, 17);
    context.fill();
    context.fillStyle = '#e2a9a6';
    ellipse(context, mix(-14, side * 23, side < 0 ? 1 : facing), -20, 10, 10);
    context.fill();
  }
  context.fillStyle = '#9d98a0';
  context.beginPath();
  context.moveTo(-26, 0);
  context.bezierCurveTo(-26, -30, 24, -30, mix(38, 26, facing), 4);
  context.bezierCurveTo(24, 24, -26, 24, -26, 0);
  context.fill();
  const blink = Math.abs(time - 9.65) < 0.06 ? 0.15 : 1;
  context.fillStyle = '#1a1416';
  ellipse(context, mix(12, 11, facing), -5, 4.6, 5.6 * blink);
  context.fill();
  if (facing > 0.4) {
    ellipse(context, -11, -5, 4.6, 5.6 * blink);
    context.fill();
  }
  context.fillStyle = '#e58b91';
  ellipse(context, mix(39, 0, facing), mix(4, 5, facing), 5, 4.4);
  context.fill();
  for (const side of [-1, 1]) {
    line(
      context,
      [
        [mix(30, side * 7, facing), 7],
        [mix(16, side * 30, facing), 8 + side * 5],
      ],
      1.4,
      'rgba(255,255,255,.6)',
    );
  }
  context.translate(-2, -21);
  context.rotate(-0.12);
  drawCap(context, 40, Math.sin(time * 8) * 0.06);
  context.restore();
}

/** Four phones asleep in one bed, each charging. */
function drawPhones(context: Context, time: number, lights: Light[]) {
  const floor = SHELF + 70;
  context.fillStyle = '#6b3b1e';
  rounded(context, 838, -110, 324, 330, 34);
  context.fill();
  context.fillStyle = '#83492560';
  rounded(context, 858, -90, 284, 200, 22);
  context.fill();
  context.fillStyle = '#f5ead6';
  rounded(context, 852, -42, 296, 120, 34);
  context.fill();
  for (const [index, x] of PHONES.entries()) {
    const breath = Math.sin(time * 2.1 + index * 0.7) * 3;
    const tall = [150, 134, 144, 124][index];
    const sends = 14.1 + index * 0.62;
    const send = during(time, sends - 0.35, sends + 1, 0.3);
    context.save();
    context.translate(x, 106 + breath);
    context.rotate((index - 1.5) * 0.035);
    context.fillStyle = ['#1c2226', '#e9e4da', '#2f5fa8', '#c43a48'][index];
    rounded(context, -29, -tall, 58, tall + 40, 12);
    context.fill();
    const screen = context.createLinearGradient(0, -tall, 0, 0);
    screen.addColorStop(0, '#173a63');
    screen.addColorStop(1, '#2f6d8c');
    context.fillStyle = screen;
    rounded(context, -25, -tall + 5, 50, tall + 30, 8);
    context.fill();
    context.globalAlpha = send * 0.85;
    context.fillStyle = '#ffe3a1';
    context.fill();
    context.globalAlpha = 1;
    closedEye(context, -10, -tall + 58, 6, send > 0.5 ? '#7a4b18' : '#cfe9f7');
    closedEye(context, 10, -tall + 58, 6, send > 0.5 ? '#7a4b18' : '#cfe9f7');
    context.strokeStyle = send > 0.5 ? '#7a4b18' : '#cfe9f7';
    context.lineWidth = 2;
    context.beginPath();
    context.arc(0, -tall + 66, 4, 0.2, Math.PI - 0.2);
    context.stroke();
    // The battery fills as it sleeps.
    context.strokeStyle = '#e7f6ef';
    context.lineWidth = 1.6;
    rounded(context, -10, -tall + 18, 18, 10, 3);
    context.stroke();
    context.fillStyle = '#4ade80';
    context.fillRect(-8, -tall + 20, 14 * ((time * 0.35 + index * 0.3) % 1), 6);
    context.restore();
    lights.push([x, 106 - tall / 2, 1.8 + send * 6]);
  }
  // The chargers: a lead from each phone, out from under the quilt to the socket.
  context.fillStyle = '#efe3cc';
  rounded(context, 1204, 20, 46, 84, 8);
  context.fill();
  for (let index = 0; index < 4; index++) {
    const y = 34 + index * 18;
    const hue = ['#f5f0e6', '#5a656b', '#7cc7ff', '#ff9a8f'][index];
    context.strokeStyle = hue;
    context.lineWidth = 4;
    context.beginPath();
    context.moveTo(1130, 108 + index * 8);
    context.bezierCurveTo(1190, 150 + index * 12, 1176 + index * 6, y + 6, 1214, y);
    context.stroke();
    context.fillStyle = hue;
    rounded(context, 1208, y - 6, 18, 12, 3);
    context.fill();
    // Power runs along it.
    const flow = (time * 0.7 + index * 0.27) % 1;
    lights.push([mix(1214, 1160, flow), mix(y, 128 + index * 8, flow), 0.7 * Math.sin(flow * Math.PI)]);
  }
  // The quilt.
  context.save();
  context.beginPath();
  context.moveTo(832, 76 + Math.sin(time * 2.1) * 2);
  for (let index = 0; index < 4; index++) {
    context.quadraticCurveTo(872 + index * 83, 48 + Math.sin(time * 2.1 + index * 0.7) * 4, 915 + index * 83, 76);
  }
  context.lineTo(1172, floor + 30);
  context.lineTo(826, floor + 30);
  context.fill();
  context.clip();
  const plaid = ['#a92533', '#24613f'];
  for (let row = 0; row < 5; row++) {
    for (let column = 0; column < 9; column++) {
      context.fillStyle = plaid[(row + column) % 2];
      context.fillRect(822 + column * 40, 40 + row * 40, 40, 40);
      context.strokeStyle = 'rgba(255,238,205,.45)';
      context.lineWidth = 1.6;
      context.setLineDash([5, 5]);
      context.strokeRect(827 + column * 40, 45 + row * 40, 30, 30);
    }
  }
  context.setLineDash([]);
  context.restore();
  context.fillStyle = '#7d4523';
  rounded(context, 822, floor + 8, 356, 34, 10);
  context.fill();
  for (const x of [838, 1138]) {
    context.fillRect(x, floor + 34, 24, 34);
  }
  for (const x of [846, 1154]) {
    context.fillStyle = '#9a5a31';
    ellipse(context, x, -112, 16, 16);
    context.fill();
  }
  if (time < 14.4) {
    sleepingZ(context, 1140, -70, time);
  }
}

/** The server in its nightcap, humming on its shelf; it swells a little with each photo it takes in. */
function drawServer(context: Context, time: number, full: number, lights: Light[]) {
  const breath = 1 + Math.sin(time * 2.4) * 0.012 + full * 0.05;
  context.save();
  context.translate(SERVER, SHELF);
  context.scale(breath, breath);
  context.fillStyle = '#cdd6db';
  rounded(context, -92, -196, 184, 196, 20);
  context.fill();
  const face = context.createLinearGradient(0, -190, 0, 0);
  face.addColorStop(0, '#2b363c');
  face.addColorStop(1, '#161d21');
  context.fillStyle = face;
  rounded(context, -82, -186, 164, 176, 14);
  context.fill();
  context.fillStyle = '#38464d';
  for (const x of [-66, 4]) {
    rounded(context, x, -94, 62, 68, 6);
    context.fill();
  }
  context.fillStyle = '#1c2529';
  for (const x of [-66, 4]) {
    for (let row = 0; row < 4; row++) {
      context.fillRect(x + 10, -82 + row * 11, 42, 4);
    }
  }
  closedEye(context, -30, -140, 13, '#dff3e8');
  closedEye(context, 30, -140, 13, '#dff3e8');
  context.strokeStyle = '#dff3e8';
  context.lineWidth = 3.4;
  context.beginPath();
  context.arc(0, -128, 11, 0.25, Math.PI - 0.25);
  context.stroke();
  context.fillStyle = 'rgba(255,130,120,.35)';
  for (const x of [-50, 50]) {
    ellipse(context, x, -126, 10, 6);
    context.fill();
  }
  // Its lights blink like a string on a tree.
  for (const [index, color] of ['#4ade80', '#ffcf6b', '#ff6b6b', '#7cc7ff', '#4ade80'].entries()) {
    const on = 0.5 + 0.5 * Math.sin(time * 5 - index * 1.25);
    context.globalAlpha = 0.35 + on * 0.65;
    context.fillStyle = color;
    ellipse(context, -48 + index * 24, -18, 4.6, 4.6);
    context.fill();
    lights.push([SERVER - 48 + index * 24, SHELF - 18, on * 0.8]);
  }
  context.globalAlpha = 1;
  context.translate(-4, -194);
  context.rotate(-0.05 + Math.sin(time * 2.4) * 0.015);
  drawCap(context, 164, Math.sin(time * 2.4) * 0.02);
  context.restore();
  if (time < 21) {
    sleepingZ(context, SERVER - 118, SHELF - 210, time);
  }
}

/** The window by the server. Santa comes up behind the glass, and winks on "I checked it myself". */
function drawWindow(context: Context, time: number, white: HTMLCanvasElement) {
  const [w, h] = [218, 268];
  context.save();
  context.translate(WINDOW + 4, -62);
  context.fillStyle = '#6d3d20';
  rounded(context, -w / 2 - 16, -h / 2 - 16, w + 32, h + 32, 8);
  context.fill();
  context.beginPath();
  context.rect(-w / 2, -h / 2, w, h);
  context.clip();
  const sky = context.createLinearGradient(0, -h / 2, 0, h / 2);
  sky.addColorStop(0, '#0c1f45');
  sky.addColorStop(1, '#3f6f9f');
  context.fillStyle = sky;
  context.fillRect(-w / 2, -h / 2, w, h);
  context.fillStyle = '#16355a';
  for (const [x, size] of [
    [-86, 90],
    [-40, 66],
    [70, 96],
    [104, 70],
  ]) {
    context.beginPath();
    context.moveTo(x, h / 2 - size);
    context.lineTo(x + size * 0.32, h / 2);
    context.lineTo(x - size * 0.32, h / 2);
    context.fill();
  }
  const rise = spring(ramp(time, 21.2, 22.2)) * (1 - smooth(ramp(time, 24, 24.5)));
  if (rise > 0) {
    context.save();
    context.translate(4 + Math.sin(time * 1.7) * 3, mix(260, 34, rise));
    context.rotate(Math.sin(time * 2.2) * 0.03);
    drawSantaFace(context, time);
    context.restore();
  }
  for (let index = 0; index < 34; index++) {
    stampLight(
      context,
      white,
      -w / 2 + ((fixed(index) * w + Math.sin(time + index) * 9 + w) % w),
      -h / 2 + ((fixed(index + 50) * h + time * (22 + (index % 5) * 9)) % h),
      3 + (index % 4),
      0.8,
    );
  }
  context.globalAlpha = 1;
  // Frost in the corners, then the bars.
  for (const [x, y] of [
    [-w / 2, h / 2],
    [w / 2, h / 2],
    [-w / 2, -h / 2],
    [w / 2, -h / 2],
  ]) {
    stampLight(context, white, x, y, 58, 0.75);
  }
  context.globalAlpha = 1;
  context.restore();
  context.save();
  context.translate(WINDOW + 4, -62);
  context.fillStyle = '#7f4926';
  // The upper bar sits high enough to leave his face clear.
  context.fillRect(-w / 2, -h / 2 + 52, w, 9);
  context.fillStyle = '#8a5330';
  rounded(context, -w / 2 - 26, h / 2 + 8, w + 52, 20, 5);
  context.fill();
  context.fillStyle = '#f7fbff';
  rounded(context, -w / 2, h / 2 - 9, w, 16, 8);
  context.fill();
  context.restore();
}
function drawSantaFace(context: Context, time: number) {
  context.fillStyle = '#b51f2b';
  ellipse(context, 0, 128, 104, 76);
  context.fill();
  context.fillStyle = '#f3c3a2';
  ellipse(context, 0, 0, 58, 60);
  context.fill();
  // Beard, in curls.
  context.fillStyle = '#fffaf0';
  for (const [x, y, size] of [
    [-52, 20, 20],
    [52, 20, 20],
    [-50, 48, 26],
    [50, 48, 26],
    [-30, 72, 30],
    [30, 72, 30],
    [0, 84, 32],
    [0, 52, 36],
  ]) {
    ellipse(context, x, y, size, size);
    context.fill();
  }
  context.fillStyle = '#e98a80';
  context.globalAlpha = 0.75;
  for (const x of [-34, 34]) {
    ellipse(context, x, 14, 13, 9);
    context.fill();
  }
  context.globalAlpha = 1;
  context.fillStyle = '#8d2f2c';
  const smile = smooth(ramp(time, 22.8, 23.2));
  ellipse(context, 0, 45, 14 + smile * 3, 5 + smile * 5);
  context.fill();
  context.fillStyle = '#fff';
  ellipse(context, -17, 32, 23, 10, 0.22);
  context.fill();
  ellipse(context, 17, 32, 23, 10, -0.22);
  context.fill();
  context.fillStyle = '#e79a80';
  ellipse(context, 0, 17, 11, 9);
  context.fill();
  const wink = during(time, 23, 23.75, 0.12);
  // He looks across at the server first.
  const glance = -5 * (1 - smooth(ramp(time, 22.6, 22.9)));
  context.fillStyle = '#2a1712';
  ellipse(context, -21 + glance, -4, 6.4, 8);
  context.fill();
  context.fillStyle = '#fff';
  ellipse(context, -23 + glance, -7, 2.2, 2.4);
  context.fill();
  if (wink > 0.5) {
    context.strokeStyle = '#2a1712';
    context.lineWidth = 4.4;
    context.lineCap = 'round';
    context.beginPath();
    context.arc(21, 4, 10, Math.PI + 0.35, TAU - 0.35);
    context.stroke();
  } else {
    context.fillStyle = '#2a1712';
    ellipse(context, 21 + glance, -4, 6.4, 8 * (1 - wink));
    context.fill();
    context.fillStyle = '#fff';
    ellipse(context, 19 + glance, -7, 2.2, 2.4);
    context.fill();
  }
  // Half-moon glasses and brows.
  context.strokeStyle = '#d9a441';
  context.lineWidth = 2.6;
  for (const x of [-21, 21]) {
    ellipse(context, x, 1, 16, 14);
    context.stroke();
  }
  line(
    context,
    [
      [-6, 0],
      [6, 0],
    ],
    2.6,
    '#d9a441',
  );
  const brow = wink * 5;
  line(
    context,
    [
      [-34, -24 - brow],
      [-21, -29 - brow],
      [-9, -24 - brow],
    ],
    7,
    '#fffaf0',
  );
  line(
    context,
    [
      [9, -24 + brow],
      [21, -28 + brow],
      [34, -24 + brow],
    ],
    7,
    '#fffaf0',
  );
  context.save();
  context.translate(0, -40);
  drawCap(context, 116, Math.sin(time * 2.2) * 0.04);
  context.restore();
}

/* ---------- The tree ---------- */

/** The tree without its lights, drawn once. Its middle is at 0, 0 of a 460 x 560 box. */
function paintTree() {
  const canvas = document.createElement('canvas');
  canvas.width = 920;
  canvas.height = 1120;
  const context = pen(canvas);
  context.translate(460, 560);
  context.scale(2, 2);
  context.fillStyle = '#5b3319';
  context.fillRect(-15, 190, 30, 56);
  context.lineCap = 'round';
  for (let index = 0; index < 5200; index++) {
    // Boughs from the bottom up, so each tier lies over the one below.
    const part = 1 - index / 5200;
    const tier = (part * 9) % 1;
    const y = mix(TREE.top + 14, TREE.foot, part);
    const wide = TREE.reach * part * (0.72 + tier * 0.4) + 7;
    const x = (fixed(index) * 2 - 1) * wide;
    const side = x / wide;
    const long = 15 + fixed(index + 3) * 15;
    const angle = Math.PI / 2 - side * 1.05 + (fixed(index + 7) - 0.5) * 0.7;
    const light = 18 + tier * 20 + fixed(index + 5) * 10 - Math.abs(side) * 6;
    context.strokeStyle = `hsl(${146 + fixed(index + 2) * 14} 48% ${light * 0.72}%)`;
    context.lineWidth = 2.4;
    context.beginPath();
    context.moveTo(x, y);
    context.lineTo(x + Math.cos(angle) * long, y + Math.sin(angle) * long * 0.8);
    context.stroke();
  }
  return canvas;
}
/** Where the ornaments hang: rows from the top down, wider as they go. */
function hooks(count: number) {
  const places = [];
  let row = 0;
  while (places.length < count) {
    const part = 0.27 + row * 0.165;
    const seats = Math.min(row + 2, count - places.length);
    for (let index = 0; index < seats; index++) {
      places.push([
        (seats === 1 ? 0 : (index / (seats - 1)) * 2 - 1) * TREE.reach * part * 0.86,
        mix(TREE.top, TREE.foot, part) + (index % 2) * 13,
      ]);
    }
    row++;
  }
  return places;
}

/**
 * The swirl: where each of `count` photos is at a time, in the order to draw them.
 *
 * Photos must never change places while one covers part of the other, or one seems to snap through the other. So they
 * circle in three lanes further apart than a photo is tall, spread out along each lane, all at one speed. Each leaves
 * its lane as it comes round the side of the tree, the only place where it is in front of nothing and behind nothing,
 * and swings inward before it drops, to stay clear of the next. holiday-story.spec.ts checks every frame.
 */
export function swirlPaths(count: number) {
  const lanes = [-206, -6, 194];
  const spin = (time: number) => (time - 39.4) * 0.75 + ramp(time, 39.4, 46) ** 2 * 5;
  const placed = Array.from({ length: count }, (_, index) => {
    const lane = index % 3;
    const mates = Math.ceil((count - lane) / 3);
    const start = ((Math.floor(index / 3) + lane / 3) / mates) * TAU;
    let leaves = 42.9;
    const turns = Math.floor((start + spin(leaves)) / TAU);
    while (Math.floor((start + spin(leaves)) / TAU) === turns) {
      leaves += 0.004;
    }
    return { index, lane, start, leaves };
  });
  // The first to leave hangs at the top.
  const seats = hooks(count);
  const paths = [...placed]
    .sort((a, b) => a.leaves - b.leaves)
    .map((path, rank) => ({ ...path, rank, seat: seats[rank] }));
  return (time: number) =>
    paths
      .map(({ index, lane, start, leaves, rank, seat }) => {
        const angle = start + spin(time);
        const land = smooth(ramp(time, leaves, leaves + 1.25));
        const reach = mix(760, 308, smooth(ramp(time, 39.4, 42.8)));
        const height = lanes[lane] + mix(560, 0, smooth(ramp(time, 39.4 + lane * 0.3, 41.4 + lane * 0.3)));
        const near = Math.sin(angle);
        const behind = time < leaves && near < 0;
        return {
          index,
          land,
          behind,
          depth: mix(near, 1, land),
          // Behind the tree, then the photos on their way to it, then those still circling in front.
          order: behind ? near - 10 : time >= leaves ? rank / count : near + 10,
          x: mix(Math.cos(angle) * reach, seat[0], land),
          y: mix(height + near * 30 - Math.cos(angle) * 60, seat[1], smooth(ramp(time, leaves + 0.3, leaves + 1.25))),
          size: mix(mix(104, 174, (near + 1) / 2), 66, land),
          turn: Math.sin(time * 1.3 + index) * 0.07 * (1 - land * 0.4),
        };
      })
      .sort((a, b) => a.order - b.order);
}

export type HolidayLabels = {
  /** The dialog's name, and the envelope's. */
  heading: string;
  length: string;
  open: string;
  notNow: string;
  pause: string;
  resume: string;
  mute: string;
  unmute: string;
  skip: string;
  /** What the card shows. */
  picture: string;
  replay: string;
  close: string;
  again: string;
  change: string;
  save: string;
  saving: string;
  saved: string;
  unsaved: string;
  cancel: string;
  /** The video's file name. */
  file: string;
  /** Santa's words, one for each of WORDS. */
  lines: string[];
};
export type HolidayPictures = {
  /** Twenty or so, best first. The first is the "best gift". */
  photos?: Picture[];
  /** Photos chosen for a line: four on the lights, three in frames; any left out are filled from `photos`. */
  lights?: (Picture | undefined)[];
  frames?: (Picture | undefined)[];
};
export type HolidayStory = HolidayPictures & {
  parent?: HTMLElement;
  /** Address of the card's picture. */
  art: string;
  /** Address of the recording, and of the same recording as the video needs it. */
  audio: string;
  sound: string;
  /** Whether "Play this again" starts ticked. */
  again?: boolean;
  labels: HolidayLabels;
  /** An opened story was closed, or "Play this again" was changed. Without it, "Play this again" is not offered. */
  onSeen?: (again: boolean) => void;
  /** "Change photos" was pressed on the finished card. Without it, it is not offered. */
  onChange?: () => void;
};
/** Which of `count` photos fills a line without one of its own: the four on the lights, then the three in frames. */
export const standIn = (line: number, count: number) => ((9 + line) % Math.max(14, count)) % Math.max(1, count);

/** A light added over the finished picture: x, y, strength. */
type Light = [number, number, number];
/** The part of the scene in view, in units. */
type View = { left: number; right: number; top: number; bottom: number };
/** A photo's print and its round ornament, once it has loaded. */
type Entry = { print: HTMLCanvasElement | null; ball: HTMLCanvasElement | null; loading?: Promise<void> };

/** Plays the story over everything else, until it is closed. */
export function playStory({
  parent = document.body,
  art,
  audio,
  sound,
  photos,
  lights: onLights,
  frames: inFrames,
  again = false,
  labels,
  onSeen,
  onChange,
}: HolidayStory) {
  const LINES = labels.lines.map((text, index) => (index || text !== TITLE ? timeWords(text, WORDS[index]) : []));
  const still = prefersReducedMotion();
  const dialog = document.createElement('dialog');
  dialog.className = 'xmas story';
  dialog.tabIndex = -1;
  dialog.setAttribute('aria-label', labels.heading);
  dialog.innerHTML = `
    <div class="xmas-dim"></div>
    <canvas class="xmas-layer" aria-hidden="true"></canvas>
    <div class="story-envelope">
      <div class="story-paper" aria-hidden="true"><i></i><b></b><span><svg viewBox="0 0 40 40" width="40" height="40"><path d="M30 8C16 8 9 15 9 25c0 3 1 5 2 6 1-8 6-13 13-16-6 4-10 9-11 17 12 2 19-6 17-24Z" fill="#ffd9d2"/></svg></span></div>
      <h2></h2>
      <p></p>
      <div class="xmas-buttons">
        <button type="button" class="xmas-again story-later"></button>
        <button type="button" class="xmas-close story-open"></button>
      </div>
    </div>
    <div class="xmas-stage" hidden>
      <div class="xmas-drop"><div class="xmas-tilt">
        <div class="xmas-card">
          <img alt="" width="864" height="1080" draggable="false">
          <canvas aria-hidden="true"></canvas>
        </div>
        <div class="xmas-back" aria-hidden="true"></div>
      </div></div>
      <div class="xmas-actions" inert>
        <div class="xmas-buttons">
          <button type="button" class="xmas-again story-replay"></button>
          <button type="button" class="xmas-again story-change"></button>
          <button type="button" class="xmas-again story-save"></button>
          <button type="button" class="xmas-close story-close"></button>
        </div>
        <label><input type="checkbox"> <span></span></label>
      </div>
    </div>
    <canvas class="xmas-layer" aria-hidden="true"></canvas>
    <p class="story-words" aria-hidden="true"></p>
    <div class="story-tools" hidden>
      <button type="button" class="xmas-skip story-pause"></button>
      <button type="button" class="xmas-skip story-sound" aria-pressed="false"></button>
      <button type="button" class="xmas-skip story-skip"></button>
    </div>
    <div class="story-film" hidden>
      <canvas aria-hidden="true"></canvas>
      <p role="status"></p>
      <progress max="1"></progress>
      <div class="xmas-buttons">
        <button type="button" class="xmas-again story-cancel"></button>
        <button type="button" class="xmas-close story-share"></button>
      </div>
    </div>`;
  const find = <T extends HTMLElement = HTMLElement>(name: string) => dialog.querySelector<T>(name)!;
  const [behind, inner, front, film] = dialog.querySelectorAll('canvas');
  const [stage, drop, tilt, actions, words, tools] = [
    '.xmas-stage',
    '.xmas-drop',
    '.xmas-tilt',
    '.xmas-actions',
    '.story-words',
    '.story-tools',
  ].map((name) => find(name));
  for (const [name, label] of [
    ['h2', labels.heading],
    ['.story-envelope p', labels.length],
    ['.story-open', labels.open],
    ['.story-later', labels.notNow],
    ['.story-pause', labels.pause],
    ['.story-sound', labels.mute],
    ['.story-skip', labels.skip],
    ['.story-replay', labels.replay],
    ['.story-close', labels.close],
    ['.story-change', labels.change],
    ['.story-save', labels.save],
    ['.story-share', labels.save],
    ['.story-cancel', labels.cancel],
    ['.xmas-actions label span', labels.again],
  ]) {
    find(name).textContent = label;
  }
  const tick = find<HTMLInputElement>('.xmas-actions input');
  const picture = find<HTMLImageElement>('img');
  picture.alt = labels.picture;
  picture.src = art;
  tick.checked = again;
  tick.closest('label')!.hidden = !onSeen;
  // Reduced motion shows only the card, which has none of the photos.
  find('.story-change').hidden = still || !onChange;
  find('.story-save').hidden = still || !canMakeVideo();
  tick.addEventListener('change', () => onSeen?.(tick.checked));
  const voice = new Audio(audio);
  voice.preload = 'auto';
  // The whole recording is fetched while the envelope waits: jumping about in a half-loaded one can stall it.
  let whole: string | null = null;
  fetch(audio)
    .then((reply) => (reply.ok ? reply.blob() : null))
    .then((blob) => {
      if (!blob || finished) {
        return;
      }
      whole = URL.createObjectURL(blob);
      if (!opened) {
        voice.src = whole;
      }
    })
    .catch(() => {});
  parent.append(dialog);
  dialog.showModal();
  dialog.focus();
  dialog.classList.toggle('still', still);

  const back = pen(behind);
  const fore = pen(front);
  const gold = glow('255,205,105');
  const warm = glow('255,150,60');
  const white = glow('255,255,255');
  const red = glow('255,60,50');
  const shade = glow('190,160,105');
  const dust = particles(gold);
  const scene = cardScene(inner);
  const tree = paintTree();

  /* ---- Photos ---- */
  let prints: Entry[] = [];
  let home: Entry[] = [];
  let pegged: Entry[] = [];
  let framed: Entry[] = [];
  let swirl = swirlPaths(14);
  const usePictures = ({ photos = [], lights = [], frames = [] }: HolidayPictures) => {
    // Without photos, pieces of the card's picture stand in; with only a few, they come round again.
    const wanted: Picture[] = photos.length > 0 ? photos.slice(0, 20) : CROPS.map((crop) => ({ src: art, crop }));
    // Large enough for the screen and for the video; the best one is shown largest.
    const loaded = wanted.map((picture, index) => load(picture, index === 0 ? 1440 : 960));
    prints = Array.from({ length: Math.max(14, loaded.length) }, (_, index) => loaded[index % loaded.length]);
    home = [4, 5, 6, 7, 8, 9].map((index) => prints[index % prints.length]);
    const chosen = (list: (Picture | undefined)[], count: number, from: number) =>
      Array.from({ length: count }, (_, index) => {
        const picture = list.at(index);
        return picture ? load(picture, 1280) : loaded[standIn(from + index, loaded.length)];
      });
    pegged = chosen(lights, 4, 0);
    framed = chosen(frames, 3, 4);
    swirl = swirlPaths(prints.length);
  };
  /** The print, its round ornament, and a guess at its shape until it has loaded. */
  function load(picture: Picture, size: number) {
    const entry: Entry = { print: null, ball: null };
    const photo = new Image();
    photo.src = picture.src;
    entry.loading = photo
      .decode()
      .then(() => {
        entry.print = printStamp(photo, picture, size);
        entry.ball = ornament(photo, picture);
      })
      .catch(() => {});
    return entry;
  }
  function ornament(photo: HTMLImageElement, { crop, focus = { x: 0.5, y: 0.4 } }: Picture) {
    const [x, y, w, h] = crop ?? [0, 0, photo.naturalWidth, photo.naturalHeight];
    const size = Math.min(w, h);
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 232;
    const context = pen(canvas);
    context.fillStyle = '#c79a3c';
    context.fillRect(86, 4, 28, 30);
    context.strokeStyle = '#c79a3c';
    context.lineWidth = 5;
    context.strokeStyle = '#f0cf7a';
    ellipse(context, 100, 132, 94, 94);
    context.fillStyle = '#e6b85a';
    context.fill();
    context.save();
    ellipse(context, 100, 132, 84, 84);
    context.clip();
    context.drawImage(
      photo,
      x + clamp(w * focus.x - size / 2, 0, w - size),
      y + clamp(h * focus.y - size / 2, 0, h - size),
      size,
      size,
      16,
      48,
      168,
      168,
    );
    const shine = context.createRadialGradient(70, 90, 4, 100, 132, 92);
    shine.addColorStop(0, 'rgba(255,255,255,.5)');
    shine.addColorStop(0.3, 'rgba(255,255,255,0)');
    shine.addColorStop(0.75, 'rgba(20,5,0,0)');
    shine.addColorStop(1, 'rgba(20,5,0,.45)');
    context.fillStyle = shine;
    context.fillRect(0, 30, 200, 202);
    context.restore();
    return canvas;
  }
  usePictures({ photos, lights: onLights, frames: inFrames });

  /** Draws a print so that its longer side is `size` units. */
  const put = (
    context: Context,
    entry: Entry,
    x: number,
    y: number,
    size: number,
    turn = 0,
    alpha = 1,
    name: 'print' | 'ball' = 'print',
  ) => {
    const picture = entry?.[name];
    if (!picture || alpha <= 0.01) {
      return;
    }
    const scale = size / Math.max(picture.width, picture.height);
    context.save();
    context.globalAlpha *= alpha;
    context.translate(x, y);
    context.rotate(turn);
    context.scale(scale, scale);
    context.shadowColor = 'rgba(0,0,0,.5)';
    context.shadowBlur = 16 * ratio;
    context.shadowOffsetY = 6 * ratio;
    context.drawImage(picture, -picture.width / 2, -picture.height / 2);
    context.restore();
  };

  /* ---- Size ---- */
  let width = 0;
  let height = 0;
  let ratio = 1;
  let unit = 1; // pixels in one unit
  let card = 0; // the card's width
  let hills: HTMLCanvasElement | null = null;
  let title: ReturnType<typeof paintTitle> | null = null;
  let flakes: { x: number; y: number; depth: number; sway: number; speed: number }[] = [];
  let flight: Curve = { at: () => ({ x: 0, y: 0, angle: 0 }), length: 1 };
  let stars: [number, number, number, number][] = [];
  let saving: AbortController | undefined;
  const resize = () => {
    if (!saving) {
      setSize(dialog.clientWidth, dialog.clientHeight, Math.min(devicePixelRatio || 1, 2));
    }
  };
  const setSize = (...size: [number, number, number]) => {
    [width, height, ratio] = size;
    unit = Math.min(height / 640, width / 560);
    for (const canvas of [behind, front]) {
      canvas.width = width * ratio;
      canvas.height = height * ratio;
    }
    // A video has no buttons to leave room for, only Santa's last words.
    const drawn = saving ? Math.min(width * 0.88, height * 0.8 * 0.8) : Math.min(560, width - 40, (height - 172) * 0.8);
    card = drawn;
    inner.width = Math.max(1, Math.min(ART.width * 1.5, drawn * ratio));
    inner.height = (inner.width * ART.height) / ART.width;
    hills = title = null;
    flakes = Array.from({ length: Math.round(clamp((width * height) / 5200, 90, 260)) }, () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      depth: Math.random() ** 1.8,
      sway: random(0, 7),
      speed: random(0.8, 1.2),
    }));
    stars = Array.from({ length: 120 }, (_, index) => [
      fixed(index),
      fixed(index + 200) ** 1.3,
      0.5 + fixed(index + 400) * 1.2,
      index,
    ]);
    flight = curve(
      (width > height
        ? [
            [-0.3, 1.02],
            [-0.05, 0.86],
            [0.2, 0.64],
            [0.46, 0.44],
            [0.62, 0.36],
            [0.82, 0.24],
            [1.12, 0.04],
          ]
        : [
            [-0.7, 0.86],
            [-0.25, 0.74],
            [0.15, 0.58],
            [0.48, 0.43],
            [0.72, 0.36],
            [1.02, 0.26],
            [1.35, 0.14],
          ]
      ).map(([x, y]) => [x * width, y * height]),
    );
  };

  /** The title in its own canvas: one line when there is room, three on a phone. */
  const paintTitle = () => {
    const rows =
      width > height * 0.95 ? ['’Twas the night before Christmas'] : ['’Twas the night', 'before', 'Christmas'];
    const canvas = document.createElement('canvas');
    const context = pen(canvas);
    const face = (size: number) => `700 ${size}px "Story Title", cursive`;
    context.font = face(100);
    const widest = Math.max(...rows.map((row) => context.measureText(row).width));
    const size = Math.min(((width * 0.86) / widest) * 100, height * (rows.length > 1 ? 0.13 : 0.2));
    const high = size * 1.28;
    canvas.width = width * ratio;
    canvas.height = (high * rows.length + size * 0.5) * ratio;
    context.scale(ratio, ratio);
    context.font = face(size);
    context.textAlign = 'center';
    context.textBaseline = 'alphabetic';
    const spans = rows.map((row, index) => {
      const y = high * (index + 0.9);
      const ink = context.createLinearGradient(0, y - size * 0.8, 0, y + size * 0.25);
      ink.addColorStop(0, '#fffdf3');
      ink.addColorStop(0.5, '#ffe6a6');
      ink.addColorStop(1, '#e3a944');
      context.shadowColor = 'rgba(5,12,34,.85)';
      context.shadowBlur = 14 * ratio;
      context.shadowOffsetY = 3 * ratio;
      context.fillStyle = ink;
      context.fillText(row, width / 2, y);
      const wide = context.measureText(row).width;
      return {
        left: (width - wide) / 2 - size * 0.12,
        right: (width + wide) / 2 + size * 0.12,
        top: y - high * 0.86,
        high: high * 1.02,
        y: y - size * 0.25,
      };
    });
    // Where the letters are, so that they can break into snow.
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const grains = [];
    for (let tries = 0; tries < 26_000 && grains.length < 1300; tries++) {
      const x = Math.floor(fixed(tries) * canvas.width);
      const y = Math.floor(fixed(tries + 0.5) * canvas.height);
      if (pixels[(y * canvas.width + x) * 4 + 3] > 200 && pixels[(y * canvas.width + x) * 4] > 180) {
        grains.push([x / ratio, y / ratio, fixed(tries + 0.2), fixed(tries + 0.7)]);
      }
    }
    const total = spans.reduce((sum, span) => sum + span.right - span.left, 0);
    return {
      canvas,
      spans,
      grains,
      size,
      total,
      top: height * (rows.length > 1 ? 0.12 : 0.17),
      tall: canvas.height / ratio,
    };
  };

  /* ---- Scenes. Each draws on `back` for time t. ---- */

  /** `fall` is how far down the hills are, as a part of the window's height. */
  const drawNight = (time: number, fall: number, moon: [number, number, number]) => {
    const ground = (hills ??= landscape(width, height, ratio));
    const sky = back.createLinearGradient(0, 0, 0, height);
    sky.addColorStop(0, '#081634');
    sky.addColorStop(0.5, '#1c4374');
    sky.addColorStop(0.9, '#7fa8cf');
    back.fillStyle = sky;
    back.fillRect(0, 0, width, height);
    for (const [x, y, size, phase] of stars) {
      stampLight(back, white, x * width, y * height * 0.75, size * 2.4, 0.45 + 0.4 * Math.sin(time * 2 + phase));
    }
    const [x, y, part] = moon;
    const radius = Math.min(width, height) * part;
    const [left, top] = [x * width, y * height];
    stampLight(back, white, left, top, radius * 2.6, 0.42);
    back.globalAlpha = 1;
    const face = back.createRadialGradient(left - radius * 0.3, top - radius * 0.3, radius * 0.1, left, top, radius);
    face.addColorStop(0, '#fffdf2');
    face.addColorStop(1, '#f3e6bf');
    back.fillStyle = face;
    ellipse(back, left, top, radius, radius);
    back.fill();
    for (const [dx, dy, size] of [
      [-0.35, -0.3, 0.17],
      [0.28, -0.45, 0.1],
      [0.42, 0.12, 0.2],
      [-0.15, 0.38, 0.13],
      [-0.55, 0.16, 0.08],
    ]) {
      stampLight(back, shade, left + dx * radius, top + dy * radius, size * radius * 2.3, 0.4);
    }
    back.globalAlpha = 1;
    const place = (context: Context) => {
      context.drawImage(ground, 0, fall * height, width, height);
      if (fall >= 0) {
        return;
      }
      const snow = context.createLinearGradient(0, height * (1 + fall), 0, height);
      snow.addColorStop(0, '#7f9fc0');
      snow.addColorStop(1, '#54779c');
      context.fillStyle = snow;
      context.fillRect(0, height * (1 + fall) - 1, width, -fall * height + 2);
    };
    return place;
  };

  const drawOpening = (time: number) => {
    // Into the cabin's window, slowly and then all at once.
    const zoom = 1 + smooth(ramp(time, 0, 5)) * 0.1 + ramp(time, 4.2, 6.6) ** 2.6 * 11;
    const small = Math.min(width, height * 1.3) / 1000;
    const near = 0.93 - Math.sin(2.5 + 2.4) * 0.035 - Math.sin(0.6 / 0.0888 + 4.8) * 0.00875;
    const target = [width * 0.6 + 4 * small, height * (near - 0.14) - 17 * small];
    back.save();
    const pull = smooth(ramp(time, 4.2, 6.2));
    back.translate(mix(target[0], width / 2, pull), mix(target[1], height * 0.46, pull));
    back.scale(zoom, zoom);
    back.translate(-target[0], -target[1]);
    drawNight(time, -0.14, [0.8, 0.52, 0.1])(back);
    back.restore();
    back.globalAlpha = 1;

    title ??= paintTitle();
    // A sparkle writes the title, one line after another.
    const written = smooth(ramp(time, 0.9, 3.5)) * title.total;
    const melt = smooth(ramp(time, 4.3, 5.2));
    if (melt < 1) {
      let before = 0;
      for (const span of title.spans) {
        const wide = span.right - span.left;
        const part = clamp((written - before) / wide);
        before += wide;
        if (part <= 0) {
          continue;
        }
        fore.save();
        fore.beginPath();
        fore.rect(span.left - 40, title.top + span.top - 20, wide * part + 40, span.high + 40);
        fore.clip();
        fore.globalAlpha = 1 - melt;
        fore.drawImage(title.canvas, 0, title.top, width, title.tall);
        fore.restore();
        if (part < 1) {
          const x = span.left + wide * part;
          const y = title.top + span.y + Math.sin(part * wide * 0.045) * title.size * 0.3;
          fore.globalCompositeOperation = 'lighter';
          stampLight(fore, gold, x, y, title.size * 0.6, 0.9);
          sparkle(fore, x, y, title.size * 0.42, 1, '#fffbe6');
          fore.globalCompositeOperation = 'source-over';
          for (let index = 0; index < 5; index++) {
            dust.shed(x + random(-5, 5), y + random(-title.size * 0.2, title.size * 0.2), {
              size: random(1.2, 4),
              fall: 60,
            });
          }
        }
      }
    }
    const fall = ramp(time, 4.3, 6.6);
    if (fall > 0 && fall < 1) {
      for (const [x, y, a, b] of title.grains) {
        const part = clamp(fall * 1.5 - a * 0.5);
        stampLight(
          fore,
          a > 0.5 ? white : gold,
          x + Math.sin(part * 5 + b * 7) * 46 * part + (b - 0.5) * 120 * part,
          title.top + y + part * part * height * (0.5 + b * 0.5),
          2 + a * 3.4,
          (part ? 1 : melt) * (1 - part ** 3),
        );
      }
    }
    fore.globalAlpha = 1;
  };

  const camera = (time: number) => {
    const index = PATH.findIndex(([at]) => at > time);
    if (index === -1) {
      return PATH.at(-1)!.slice(1);
    }
    if (!index) {
      return PATH[0].slice(1);
    }
    const [from, to] = [PATH[index - 1], PATH[index]];
    const part = smooth(ramp(time, from[0], to[0]));
    return [1, 2, 3].map((key) => mix(from[key], to[key], part));
  };
  /** Runs `draw` with the canvas in units, looking at x, y. */
  const view = (context: Context, x: number, y: number, zoom: number, draw: (seen: View) => void) => {
    context.save();
    context.translate(width / 2, height * 0.45);
    context.scale(unit * zoom, unit * zoom);
    context.translate(-x, -y);
    draw({
      left: x - width / 2 / unit / zoom,
      right: x + width / 2 / unit / zoom,
      top: y - (height * 0.45) / unit / zoom,
      bottom: y + (height * 0.55) / unit / zoom,
    });
    context.restore();
  };

  const drawCabin = (time: number) => {
    const [x, y, zoom] = camera(time);
    view(back, x, y + Math.sin(time * 0.9) * 3, zoom, ({ left, right, top, bottom }) => {
      const sees = (from: number, to: number) => right > from && left < to;
      const lights: Light[] = []; // x, y, strength: added at the end, over everything
      drawWall(back, left, right, top, bottom, x);
      if (sees(-420, 420)) {
        drawGarland(back, -330, 330, -196, 46, time, lights);
        drawShelf(back, 0, 330);
        for (const [at, w, h, color] of [
          [-292, 30, 130, '#8d2f35'],
          [-258, 24, 112, '#2a5f47'],
          [-230, 34, 138, '#b98a3e'],
        ] as const) {
          back.fillStyle = color;
          rounded(back, at, SHELF - h, w, h, 4);
          back.fill();
          back.fillStyle = 'rgba(255,240,200,.5)';
          back.fillRect(at, SHELF - h + 18, w, 5);
        }
        drawCandle(back, 262, 62, time, lights);
        drawSleepyCamera(back, time);
      }
      if (sees(-560, 760) && time > 7.9 && time < 11) {
        drawMouse(back, time);
      }
      if (sees(700, 1300)) {
        drawGarland(back, 790, 1210, -236, 36, time, lights);
        drawPhones(back, time, lights);
      }
      if (sees(1600, 2320)) {
        drawWindow(back, time, white);
        drawShelf(back, 2015, 290);
        const taken = Math.max(
          0,
          ...home.map((_, index) => during(time, 16.6 + index * 0.55, 17.4 + index * 0.55, 0.2)),
        );
        drawServer(back, time, taken, lights);
      }
      if (sees(2500, 3900)) {
        drawPegs(time, lights);
      }
      if (sees(3950, 5850)) {
        drawFrames(time, lights);
      }
      // Photos leave the phones and glide home into the server.
      for (const [index, entry] of home.entries()) {
        const from = 14.1 + index * 0.55;
        const part = ramp(time, from, from + 3.1);
        if (part <= 0 || part >= 1) {
          continue;
        }
        const eased = mix(part, smooth(part), 0.6);
        const start = PHONES[index % 4];
        const px = mix(start, SERVER, eased ** 1.35);
        const py =
          mix(20, SHELF - 110, eased) - Math.sin(Math.min(1, eased * 1.15) * Math.PI) * (190 + (index % 3) * 34);
        const size = mix(24, 172, smooth(ramp(part, 0, 0.28))) * mix(1, 0.14, smooth(ramp(part, 0.8, 1)));
        lights.push([px, py, size / 26]);
        put(back, entry, px, py, size, Math.sin(time * 1.6 + index * 2) * 0.09, smooth(ramp(part, 0, 0.08)));
      }
      back.globalCompositeOperation = 'lighter';
      for (const [lx, ly, strength] of lights) {
        stampLight(back, warm, lx, ly, 30 * Math.sqrt(strength + 0.2), 0.34 + Math.min(0.3, strength * 0.12));
      }
      for (const [lx, ly, strength] of lights) {
        if (strength < 1.2) {
          stampLight(back, gold, lx, ly, 9, strength);
        }
      }
      back.globalCompositeOperation = 'source-over';
      back.globalAlpha = 1;
    });
  };

  /** Four photos drop onto a string of lights, each on its word. */
  const drawPegs = (time: number, lights: Light[]) => {
    const cord = (x: number) => -138 + Math.sin((((x - 2655) % 270) / 270) * Math.PI) * 26;
    const points: Point[] = [];
    for (let x = 2385; x <= 4005; x += 15) {
      points.push([x, cord(x + 2700)]);
    }
    line(back, points, 3.4, '#173a26');
    for (let x = 2400; x < 4000; x += 45) {
      const index = Math.round(x / 45);
      const color = ['#ff6b5e', '#ffd166', '#5ee08f', '#6cc4ff'][index % 4];
      const on = 0.55 + 0.45 * Math.sin(time * 3 + index * 1.9);
      back.globalAlpha = 0.5 + on * 0.5;
      back.fillStyle = color;
      ellipse(back, x, cord(x + 2700) + 12, 6, 9);
      back.fill();
      back.globalAlpha = 1;
      lights.push([x, cord(x + 2700) + 12, on * 0.7]);
    }
    for (const [index, entry] of pegged.entries()) {
      const at = [24.7, 25.7, 26.7, 28.6][index];
      const landed = spring(ramp(time, at, at + 1.1));
      if (time < at) {
        continue;
      }
      const swing =
        Math.sin((time - at) * 4.4) * 0.16 * Math.exp(-(time - at) * 0.8) + Math.sin(time * 1.2 + index) * 0.018;
      const picture = entry.print;
      if (!picture) {
        continue;
      }
      const size = 262;
      const scale = size / Math.max(picture.width, picture.height);
      back.save();
      back.translate(PEGS[index], mix(-560, -128, landed));
      back.rotate(swing);
      put(back, entry, 0, (picture.height * scale) / 2 - 4, size);
      back.fillStyle = '#c99a5e';
      rounded(back, -7, -20, 14, 40, 3);
      back.fill();
      back.fillStyle = '#8b6236';
      back.fillRect(-7, -4, 14, 4);
      back.restore();
    }
  };

  /** Grandma, Dad, and one more: three large frames, one at a time. */
  const drawFrames = (time: number, lights: Light[]) => {
    drawGarland(back, 4020, 5780, -292, 44, time, lights);
    for (const [index, entry] of framed.entries()) {
      const picture = entry.print;
      if (!picture) {
        continue;
      }
      const seen = smooth(ramp(time, [30.9, 33.6, 35.8][index], [32.2, 34.7, 37][index]));
      const scale = 338 / Math.max(picture.width, picture.height);
      const [w, h] = [picture.width * scale, picture.height * scale];
      // The frame is bumped as Grandma laughs, and settles as Dad snores.
      const shake =
        index === 0
          ? Math.sin(time * 26) * 0.012 * during(time, 32.7, 33.7, 0.25)
          : index === 1
            ? Math.sin(time * 2.2) * 0.014
            : 0;
      back.save();
      back.translate(FRAMES[index], -18);
      back.rotate(shake + (index - 1) * 0.012);
      line(
        back,
        [
          [-w * 0.3, -h / 2],
          [0, -h / 2 - 54],
          [w * 0.3, -h / 2],
        ],
        3,
        '#2a140a',
      );
      back.shadowColor = 'rgba(0,0,0,.55)';
      back.shadowBlur = 26 * ratio;
      back.shadowOffsetY = 12 * ratio;
      back.fillStyle = index === 1 ? '#2d6a48' : index === 2 ? '#b88a3a' : '#8f2b31';
      rounded(back, -w / 2 - 22, -h / 2 - 22, w + 44, h + 44, 10);
      back.fill();
      back.shadowColor = 'transparent';
      back.strokeStyle = 'rgba(255,225,160,.55)';
      back.lineWidth = 3;
      rounded(back, -w / 2 - 13, -h / 2 - 13, w + 26, h + 26, 6);
      back.stroke();
      back.drawImage(picture, -w / 2, -h / 2, w, h);
      back.fillStyle = `rgba(20,8,4,${0.5 * (1 - seen)})`;
      back.fillRect(-w / 2, -h / 2, w, h);
      back.restore();
      if (index === 1 && time > 34.6) {
        sleepingZ(back, FRAMES[1] + w / 2 - 6, -h / 2 + 14, time);
      }
    }
  };

  /** The swirl, the tree it becomes, and the present under it. */
  const drawMagic = (time: number) => {
    const sky = back.createRadialGradient(
      width / 2,
      height * 0.45,
      0,
      width / 2,
      height * 0.45,
      Math.hypot(width, height) * 0.6,
    );
    sky.addColorStop(0, '#1d4a4a');
    sky.addColorStop(0.5, '#0f2740');
    sky.addColorStop(1, '#060d20');
    back.fillStyle = sky;
    back.fillRect(0, 0, width, height);
    for (const [x, y, size, phase] of stars) {
      stampLight(back, white, x * width, y * height, size * 2.2, 0.3 + 0.35 * Math.sin(time * 2.4 + phase));
    }
    back.globalAlpha = 1;
    // Close on the ornaments, a slow look down the tree, then to the present.
    const close = smooth(ramp(time, 46.6, 48.2)) * (1 - smooth(ramp(time, 49.5, 50.6)));
    const zoom = 0.8 + close * 1.06;
    const y = mix(-24, mix(-120, 60, smooth(ramp(time, 47, 50.2))), close);
    const grown = smooth(ramp(time, 41.4, 44.6));
    const lit = smooth(ramp(time, 45.2, 49));
    view(back, 0, y, zoom, () => {
      const seen = swirl(time);
      const show = ({ index, x, y, size, turn, land, depth }: ReturnType<typeof swirl>[number]) => {
        const shown = smooth(ramp(time, 39.4, 40.2)) * mix(0.55, 1, clamp(depth + 0.6));
        put(back, prints[index], x, y, size, turn, shown * (1 - ramp(land, 0.72, 0.95)));
        put(back, prints[index], x, y, size, turn, ramp(land, 0.6, 0.85), 'ball');
      };
      for (const item of seen) {
        if (item.behind) {
          show(item);
        }
      }
      if (grown > 0) {
        // It grows from the ground up, out of light.
        const edge = mix(270, -290, grown);
        back.save();
        back.beginPath();
        back.rect(-260, edge, 520, 600);
        back.clip();
        back.drawImage(tree, -230, -280, 460, 560);
        back.restore();
        if (grown < 1) {
          back.globalCompositeOperation = 'lighter';
          const wide = TREE.reach * clamp((edge - TREE.top) / (TREE.foot - TREE.top));
          for (let index = 0; index < 16; index++) {
            stampLight(
              back,
              gold,
              Math.sin(index * 2.4 + time * 6) * wide,
              edge + Math.cos(index * 1.7 + time * 5) * 14,
              26,
              0.75,
            );
          }
          back.globalCompositeOperation = 'source-over';
          back.globalAlpha = 1;
        }
      }
      back.globalCompositeOperation = 'lighter';
      stampLight(back, warm, 0, 40, 360, lit * 0.34);
      for (let index = 0; index < 110; index++) {
        // Strings of lights that wind down the tree, lit from the top.
        const part = (index + 1) / 111;
        const wide = TREE.reach * part * 0.95;
        const turn = part * 44;
        if (Math.cos(turn) < -0.1) {
          continue;
        }
        const on = ramp(lit, part * 0.7, part * 0.7 + 0.12);
        stampLight(
          back,
          gold,
          Math.sin(turn) * wide,
          mix(TREE.top + 12, TREE.foot, part) + Math.cos(turn) * 12,
          11 + 3 * Math.sin(time * 3 + index * 2),
          on * (0.6 + 0.4 * Math.sin(time * 2.6 + index * 1.7)),
        );
      }
      back.globalCompositeOperation = 'source-over';
      back.globalAlpha = 1;
      for (const item of seen) {
        if (!item.behind) {
          show(item);
        }
      }
      // The star comes on at the top of the music.
      const star = smooth(ramp(time, 45.4, 46.3));
      if (star > 0) {
        const flare = during(time, 46, 50, 0.6) * 0.5 + (1 - ramp(time, 46.1, 47.4)) * star;
        back.save();
        back.translate(0, TREE.top - 8);
        back.scale(star, star);
        back.fillStyle = '#ffd766';
        back.beginPath();
        for (let index = 0; index < 10; index++) {
          back.lineTo(
            Math.sin((index * Math.PI) / 5) * (index % 2 ? 12 : 29),
            -Math.cos((index * Math.PI) / 5) * (index % 2 ? 12 : 29),
          );
        }
        back.fill();
        back.restore();
        back.globalCompositeOperation = 'lighter';
        stampLight(back, gold, 0, TREE.top - 8, 84 + flare * 190, star * 0.85);
        sparkle(back, 0, TREE.top - 8, 52 + flare * 130, star * 0.7);
        back.globalCompositeOperation = 'source-over';
      }
      back.globalAlpha = 1;
      drawGift(time);
    });
    // Sparks thrown off by the swirl.
    if (time < 46.4) {
      for (let index = 0; index < 4; index++) {
        const angle = time * 5 + index * 1.6;
        const reach = mix(480, 200, smooth(ramp(time, 39.4, 44))) * unit;
        dust.shed(width / 2 + Math.cos(angle) * reach, height * 0.45 + Math.sin(angle * 0.7) * 190 * unit, {
          size: random(1.5, 5),
        });
      }
    }
  };

  const drawGift = (time: number) => {
    const shown = spring(ramp(time, 48.6, 49.6));
    if (shown <= 0) {
      return;
    }
    const open = spring(ramp(time, 50.6, 51.3));
    const rise = smooth(ramp(time, 50.9, 51.9));
    const away = smooth(ramp(time, 53.1, 54.1));
    const wobble = Math.sin(time * 34) * 0.035 * during(time, 49.9, 50.7, 0.2);
    back.save();
    back.translate(0, 256);
    back.scale(shown, shown);
    back.rotate(wobble);
    back.globalCompositeOperation = 'lighter';
    stampLight(back, gold, 0, -70, 130 * open, open * 0.7 * (1 - away));
    back.globalCompositeOperation = 'source-over';
    back.globalAlpha = 1;
    back.fillStyle = '#a81f2d';
    rounded(back, -66, -78, 132, 80, 6);
    back.fill();
    back.fillStyle = '#f3cf74';
    back.fillRect(-13, -78, 26, 80);
    back.save();
    back.translate(74 * open, -78 - 96 * open + 150 * open ** 3);
    back.rotate(open * 1.5);
    back.fillStyle = '#c32a39';
    rounded(back, -74, -24, 148, 28, 5);
    back.fill();
    back.fillStyle = '#f3cf74';
    back.fillRect(-13, -24, 26, 28);
    for (const side of [-1, 1]) {
      ellipse(back, side * 22, -36, 23, 12, side * 0.45);
      back.fill();
    }
    back.fillStyle = '#d9a93f';
    ellipse(back, 0, -28, 9, 8);
    back.fill();
    back.restore();
    back.restore();
    // Star magic: two ribbons of gold wind up out of the box, behind the photo and in front of it.
    const top = smooth(ramp(time, 50.6, 52));
    const strand = (part: number, turn: number) => {
      const angle = part * 10 - time * 2.4 + turn;
      return {
        x: Math.sin(angle) * (18 + 292 * part ** 0.55),
        y: 184 - part * 455 + Math.cos(angle) * 34,
        near: Math.cos(angle),
      };
    };
    const ribbons = (infront: boolean) => {
      if (top <= 0 || away >= 1) {
        return;
      }
      back.globalCompositeOperation = 'lighter';
      for (const turn of [0, Math.PI]) {
        for (let step = 0; step / 400 < top; step++) {
          const part = step / 400;
          const { x, y, near } = strand(part, turn);
          if (near > 0 !== infront) {
            continue;
          }
          // Where it passes in front of the photo it thins to a glint, to leave the faces clear.
          const faces = infront ? rise * (1 - ramp(Math.abs(x), 150, 230)) * (1 - ramp(y, 70, 130)) : 0;
          const shine = (1 - away) * (1 - ramp(part, 0.86, 1) * 0.8) * (1 - faces * 0.9);
          stampLight(back, warm, x, y, 19 + 6 * Math.sin(part * 70 - time * 6), shine * 0.3);
          stampLight(back, gold, x, y, 6, shine * 0.6);
          if (step % 7 === 0) {
            const wide = 30 + part * 46;
            sparkle(
              back,
              x + (fixed(step) - 0.5) * wide,
              y + (fixed(step + 5) - 0.5) * wide,
              5 + fixed(step + 9) ** 2 * 17,
              shine * (0.45 + 0.55 * Math.sin(time * 7 + step * 1.7)),
            );
          }
        }
        if (top < 1) {
          const { x, y } = strand(top, turn);
          stampLight(back, gold, x, y, 62, 0.95);
          sparkle(back, x, y, 44, 1, '#fffbe6');
        }
      }
      back.globalCompositeOperation = 'source-over';
      back.globalAlpha = 1;
    };
    ribbons(false);
    if (rise > 0) {
      put(
        back,
        prints[0],
        Math.sin(time * 0.9) * 5 + away * 260,
        mix(180, -28, rise) - away * 420,
        mix(40, 400, rise) * (1 - away * 0.92),
        Math.sin(time * 1.1) * 0.025 + away * 0.6,
        1 - ramp(away, 0.75, 1),
      );
    }
    ribbons(true);
    // Star dust pours out of the box: a burst as the lid goes, then a steady fountain.
    if (time > 50.6 && time < 53.4) {
      const scale = unit * 0.8;
      for (let index = 0; index < (time < 50.95 ? 22 : 5); index++) {
        const lean = random(-1, 1);
        dust.shed(width / 2 + lean * 50 * scale, height * 0.45 + 204 * scale, {
          vx: lean * random(150, 520) * scale,
          vy: random(-620, -240) * scale,
          fall: 330 * scale,
          life: random(1, 2.2),
          size: random(1.8, 6),
          star: Math.random() < 0.4,
        });
      }
    }
  };

  /** Santa crosses the moon, and waves as he calls. */
  const drawFlight = (time: number) => {
    const ground = drawNight(time, mix(0.2, 0, smooth(ramp(time, 53.4, 55.4))), [
      0.56,
      width > height ? 0.36 : 0.37,
      width > height ? 0.27 : 0.36,
    ]);
    const size = clamp(Math.min(width / 1050, height / 720), 0.5, 1.5);
    const sizeAt = (part: number) => size * mix(1.3, 0.72, smooth(clamp(part)));
    // Swift at first, slow past the moon while he waves, then away.
    const steps = [
      [53.7, 0.08],
      [55.4, 0.56],
      [57.3, 0.79],
      [60.2, 0.94],
      [61.8, 1.5],
    ];
    const next = clamp(
      steps.findIndex(([at]) => at > time),
      1,
      steps.length - 1,
    );
    const [from, to] = [steps[next - 1], steps[next]];
    const head = time > 61.8 ? 1.6 : mix(from[1], to[1], ramp(time, from[0], to[0]));
    const team: (Place & { part: number; scale: number; shown: boolean })[] = [];
    let part = head;
    for (const gap of [0, 104, 96, 96, 96, 142]) {
      part -= (gap * sizeAt(part)) / flight.length;
      team.push({ ...flight.at(part), part, scale: sizeAt(part), shown: part > 0 && part < 1 });
    }
    const sleigh = team.at(-1)!;
    if (sleigh.shown) {
      for (let index = 0; index < 4; index++) {
        dust.shed(sleigh.x + random(-70, 10) * sleigh.scale, sleigh.y + random(10, 44) * sleigh.scale, {
          vx: random(-60, -8),
          vy: random(-6, 34),
          fall: 22,
          life: random(1.1, 2.6),
          size: random(1.4, 4.6) * sleigh.scale + 0.8,
        });
      }
    }
    back.strokeStyle = back.fillStyle = NIGHT;
    back.lineWidth = 1.8 * sleigh.scale;
    const at = (seat: (typeof team)[number], [x, y]: Point): Point => [
      seat.x + (Math.cos(seat.angle) * x - Math.sin(seat.angle) * y) * seat.scale,
      seat.y + (Math.sin(seat.angle) * x + Math.cos(seat.angle) * y) * seat.scale,
    ];
    for (let index = 0; index < team.length - 1; index++) {
      if (!team[index].shown || !team[index + 1].shown) {
        continue;
      }
      back.beginPath();
      back.moveTo(...at(team[index], [28, -8]));
      back.lineTo(...at(team[index + 1], index === team.length - 2 ? [26, -32] : [30, -8]));
      back.stroke();
    }
    for (const [index, seat] of team.entries()) {
      if (!seat.shown) {
        continue;
      }
      const pair = index > 0 && index < team.length - 1;
      for (const far of pair ? [true, false] : [false]) {
        back.save();
        back.translate(seat.x, seat.y);
        back.rotate(seat.angle * 0.92);
        back.scale(seat.scale, seat.scale);
        back.translate(far ? 15 : 0, (far ? -13 : 0) + Math.sin(time * 7 + index * 1.1 + (far ? 0.8 : 0)) * 4);
        if (index === team.length - 1) {
          drawSleigh(back, time);
        } else {
          drawDeer(back, -time * 11 + index * 1.35 + (far ? 0.9 : 0));
        }
        if (index === 0) {
          back.globalCompositeOperation = 'lighter';
          stampLight(back, red, 65, -38, 26 + 6 * Math.sin(time * 8), 1);
          back.globalCompositeOperation = 'source-over';
          back.globalAlpha = 1;
          back.fillStyle = '#ff4136';
          ellipse(back, 65, -38, 4.6, 4.6);
          back.fill();
        }
        back.restore();
      }
    }
    ground(back);
  };

  /** The card tumbles out of the sleigh and grows into the middle. Its place there, or none before it falls. */
  const tumble = (time: number) => {
    const part = ramp(time, HO + 0.1, HO + 2.3);
    const eased = 1 - (1 - part) ** 3;
    const swing = Math.sin(part * Math.PI * 3) * (1 - part);
    return {
      part,
      x: mix(0.42, 0, eased) * width + swing * 90,
      y: mix(-0.62, 0, eased) * height,
      size: mix(0.04, 1, eased ** 1.4),
      flip: (1 - eased) * -720,
      turn: swing * 26,
    };
  };
  const placeCard = (time: number) => {
    const { part, x, y, size, flip, turn } = tumble(time);
    stage.hidden = still ? !opened : part <= 0;
    if (stage.hidden) {
      return;
    }
    drop.style.transform =
      still || part >= 1
        ? 'none'
        : `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) scale(${size.toFixed(3)}) rotateY(${flip.toFixed(1)}deg) rotateZ(${turn.toFixed(1)}deg)`;
    const ready = still || time >= DONE;
    if (actions.inert === ready) {
      actions.inert = !ready;
      actions.classList.toggle('ready', ready);
    }
  };

  const drawSnow = (context: Context, near: boolean, step: number, time: number, strength: number) => {
    if (strength <= 0) {
      return;
    }
    for (const flake of flakes) {
      if (flake.depth > 0.55 !== near) {
        continue;
      }
      flake.y += (24 + flake.depth * 105) * flake.speed * step;
      flake.x += Math.sin(time * 0.9 + flake.sway) * (8 + flake.depth * 18) * step;
      if (flake.y > height + 12) {
        Object.assign(flake, { y: -12, x: Math.random() * width });
      }
      const radius = 1.2 + flake.depth * 4.2;
      stampLight(context, white, flake.x, flake.y, radius * 1.7, strength * (0.5 + flake.depth * 0.45));
    }
    context.globalAlpha = 1;
  };

  /* ---- Words ---- */
  let shownLine = -2;
  const drawWords = (time: number) => {
    const now = time > DONE ? -1 : WORDS.findLastIndex((times) => time >= times[0] - 0.12);
    if (now !== shownLine) {
      shownLine = now;
      words.replaceChildren(
        ...(LINES[now] ?? []).map(({ text }) => {
          const word = document.createElement('span');
          word.textContent = text;
          return word;
        }),
      );
    }
    for (const [index, { at }] of (LINES[now] ?? []).entries()) {
      words.children[index].classList.toggle('said', time >= at - 0.06);
    }
  };

  /* ---- Clock ---- */
  let clock = 0; // seconds into the story
  let playing = false;
  let opened = false;
  let heard = false; // the recording is really playing
  let last = performance.now();
  let frame = 0;
  let finished = false;
  let leaving = 0;

  const draw = (now: number) => {
    // A frame can be stamped just before the click that started the story, so time is never let run backward.
    const passed = Math.max(0, now - last) / 1000;
    const step = Math.min(0.05, passed);
    if (playing) {
      clock += passed;
      if (heard && !voice.paused && !voice.ended && !voice.seeking) {
        // currentTime moves in jumps in some browsers: follow it gently, and jump only when far off.
        const off = voice.currentTime - clock;
        clock = Math.max(0, clock + (Math.abs(off) > 0.25 ? off : off * 0.08));
      }
    }
    last = now;
    render(step, now);
    frame = requestAnimationFrame(draw);
  };

  const render = (step: number, now: number) => {
    const time = clock;
    for (const context of [back, fore]) {
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.globalAlpha = 1;
      context.globalCompositeOperation = 'source-over';
      context.clearRect(0, 0, width, height);
    }
    if (still) {
      if (opened) {
        drawWords(playing ? time : 99);
      }
      placeCard(time);
      return;
    }
    if (!opened) {
      drawSnow(back, false, step, now / 1000, 0.9);
      warmUp();
    } else {
      if (time < 6.6) {
        drawOpening(time);
      }
      const inside = ramp(time, 5.9, 6.6);
      if (inside > 0 && time < 40.4) {
        back.globalAlpha = 1;
        if (inside < 1) {
          // Through the lit window: a flash of firelight, then the room.
          back.fillStyle = `rgba(255,196,104,${clamp(inside * 2)})`;
          back.fillRect(0, 0, width, height);
        }
        if (inside > 0.5) {
          drawCabin(time);
          if (inside < 1) {
            back.fillStyle = `rgba(255,196,104,${2 - inside * 2})`;
            back.fillRect(0, 0, width, height);
          }
        }
      }
      if (time >= 39.4 && time < 54.3) {
        if (time < 40.4) {
          flashOver(ramp(time, 39.4, 39.9), 1 - ramp(time, 39.9, 40.5), () => time >= 39.9 && drawMagic(time));
        } else {
          drawMagic(time);
        }
      }
      if (time >= 53.7) {
        if (time < 54.3) {
          flashOver(
            ramp(time, 53.7, 54),
            1 - ramp(time, 54, 54.4),
            () => time >= 54 && drawFlight(time),
            '220,236,255',
          );
        } else {
          drawFlight(time);
        }
      }
      const outside = Math.max(1 - ramp(time, 5.6, 6.3), ramp(time, 54, 54.6), during(time, 40, 53.8, 0.4) * 0.35);
      drawSnow(back, false, step, time, outside);
      fore.globalCompositeOperation = 'lighter';
      dust.draw(fore, step);
      fore.globalCompositeOperation = 'source-over';
      drawSnow(fore, true, step, time, outside * 0.8);
      if (time > HO + 0.4) {
        scene.draw(time - CARD, step);
      }
    }
    if (saving) {
      return;
    }
    if (opened) {
      drawWords(time);
    }
    placeCard(opened ? time : -1);
    if (time >= DONE && !tools.hidden) {
      finishTools();
    }
  };
  /** While the envelope waits, draws one large picture a frame, unseen, so none of them stalls the story later. */
  let warmed = 0;
  const warmUp = () => {
    hills ??= landscape(width, height, ratio);
    title ??= paintTitle();
    const all = [
      hills,
      title.canvas,
      tree,
      ...[...prints, ...pegged, ...framed].flatMap((entry) => [entry.print, entry.ball]),
    ];
    const picture = all[warmed++ % all.length];
    if (!picture) {
      return;
    }
    back.globalAlpha = 0.01;
    back.drawImage(picture, 0, 0, 2, 2);
    back.globalAlpha = 1;
  };
  /** One scene gives way to the next through a wash of light. */
  const flashOver = (into: number, out: number, next: () => void, color = '255,222,150') => {
    next();
    back.setTransform(ratio, 0, 0, ratio, 0, 0);
    back.globalAlpha = 1;
    back.fillStyle = `rgba(${color},${smooth(Math.min(into, out)) * 0.95})`;
    back.fillRect(0, 0, width, height);
  };

  /* ---- The video: the same layers as the dialog's, on one canvas ---- */
  /** The card's paper and picture, and its striped back. */
  const paintCard = () => {
    const sides = [document.createElement('canvas'), document.createElement('canvas')];
    for (const [index, side] of sides.entries()) {
      side.width = card * ratio;
      side.height = card * 1.25 * ratio;
      const context = pen(side);
      context.scale(ratio, ratio);
      context.translate(card / 2, card * 0.625);
      paper(context, card, card * 1.25, card * 0.0092);
      if (index === 0) {
        const edge = (card / 36) * 0.95;
        context.drawImage(picture, edge - card / 2, edge - card * 0.625, card - edge * 2, card * 1.25 - edge * 2);
        continue;
      }
      context.globalCompositeOperation = 'source-atop';
      context.rotate(Math.PI / 4);
      for (let x = -card * 1.2; x < card * 1.2; x += 64) {
        context.fillStyle = '#b3202a';
        context.fillRect(x, -card * 1.2, 22, card * 2.4);
        context.fillStyle = '#14683c';
        context.fillRect(x + 32, -card * 1.2, 22, card * 2.4);
      }
    }
    return sides;
  };
  const filmCard = (context: Context, time: number, [face, reverse]: HTMLCanvasElement[]) => {
    const { part, x, y, size, flip, turn } = tumble(time);
    if (part <= 0) {
      return;
    }
    const facing = Math.cos((flip * Math.PI) / 180);
    const edge = (card / 36) * 0.95;
    context.save();
    // Above the middle, clear of Santa's words.
    context.translate(width / 2 + x, height * 0.45 + y);
    context.scale(size * facing, size);
    context.rotate((turn * Math.PI) / 180);
    context.drawImage(facing > 0 ? face : reverse, -card / 2, -card * 0.625, card, card * 1.25);
    if (facing > 0) {
      context.drawImage(inner, edge - card / 2, edge - card * 0.625, card - edge * 2, card * 1.25 - edge * 2);
    }
    context.restore();
  };
  /** Santa's words as the dialog shows them: in as few lines as fit, of about the same length. */
  const filmWords = (context: Context, time: number) => {
    const now = time > DONE ? -1 : WORDS.findLastIndex((times) => time >= times[0] - 0.12);
    const said = LINES[now] ?? [];
    if (said.length === 0) {
      return;
    }
    const size = clamp(width * 0.025, 21, 32);
    const rightToLeft = getComputedStyle(dialog).direction === 'rtl';
    context.font = `italic 500 ${size}px "Story Serif", Georgia, serif`;
    context.textBaseline = 'alphabetic';
    context.textAlign = rightToLeft ? 'right' : 'left';
    context.direction = rightToLeft ? 'rtl' : 'ltr';
    const wide = said.map(({ text }) => context.measureText(text).width);
    const total = wide.reduce((sum, each) => sum + each, 0);
    const count = Math.ceil(total / Math.min(916, width - 44));
    const rows: number[][] = [[]];
    let filled = 0;
    for (const index of said.keys()) {
      if (rows.length < count && filled + wide[index] / 2 > (total / count) * rows.length) {
        rows.push([]);
      }
      rows.at(-1)!.push(index);
      filled += wide[index];
    }
    context.fillStyle = '#fffaf0';
    context.shadowColor = 'rgba(0,0,0,.85)';
    context.shadowBlur = 16 * ratio;
    for (const [row, indexes] of rows.entries()) {
      const length = indexes.reduce((sum, index) => sum + wide[index], 0);
      let x = rightToLeft ? (width + length) / 2 : (width - length) / 2;
      for (const index of indexes) {
        context.globalAlpha = ramp(time, said[index].at - 0.06, said[index].at + 0.2);
        context.fillText(said[index].text, x, height - 40 - (rows.length - 1 - row) * size * 1.35);
        x += rightToLeft ? -wide[index] : wide[index];
      }
    }
  };
  const showFilm = (state: 'making' | 'ready' | 'failed') => {
    find('.story-film p').textContent = { making: labels.saving, ready: labels.saved, failed: labels.unsaved }[state];
    film.hidden = find('.story-film progress').hidden = state !== 'making';
    find('.story-film').hidden = false;
    find('.story-share').hidden = state !== 'ready';
    find(state === 'ready' ? '.story-share' : '.story-cancel').focus({ preventScroll: true });
  };
  const hideFilm = () => {
    find('.story-film').hidden = true;
    find('.story-close').focus({ preventScroll: true });
  };
  let video: Blob | undefined;
  const save = async () => {
    if (saving || leaving) {
      return;
    }
    if (video) {
      await deliver(video);
      return;
    }
    const task = (saving = new AbortController());
    const ears = canEncode() ? undefined : new AudioContext();
    void ears?.resume();
    const bar = find<HTMLProgressElement>('.story-film progress');
    bar.value = 0;
    stop();
    cancelAnimationFrame(frame);
    showFilm('making');
    try {
      await Promise.all([
        picture.decode(),
        document.fonts.load('italic 500 40px "Story Serif"'),
        ...[...prints, ...pegged, ...framed].map(({ loading }) => loading),
      ]);
      // As on the screen: a tall video from a phone held upright. Recorded as it plays, it has to stay light.
      const scale = canEncode() ? 1 : 2 / 3;
      if (dialog.clientHeight > dialog.clientWidth) {
        setSize(540, 960, 2 * scale);
      } else {
        setSize(1280, 720, 1.5 * scale);
      }
      film.width = width * ratio;
      film.height = height * ratio;
      dust.clear();
      scene.clear();
      const context = pen(film);
      const sides = paintCard();
      const night = context.createRadialGradient(width / 2, height * 0.45, 0, width / 2, height * 0.45, width * 0.8);
      night.addColorStop(0, '#14305c');
      night.addColorStop(0.78, NIGHT);
      video = await makeVideo({
        canvas: film,
        length: STORY_LENGTH,
        sound,
        signal: task.signal,
        audio: ears,
        onProgress: (part) => (bar.value = part),
        draw: (time, step) => {
          clock = time;
          render(step, time * 1000);
          context.setTransform(ratio, 0, 0, ratio, 0, 0);
          context.fillStyle = night;
          context.fillRect(0, 0, width, height);
          context.drawImage(behind, 0, 0, width, height);
          filmCard(context, time, sides);
          context.drawImage(front, 0, 0, width, height);
          context.save();
          filmWords(context, time);
          context.restore();
          const end = ramp(time, STORY_LENGTH - 1, STORY_LENGTH - 0.1);
          if (end > 0) {
            context.fillStyle = `rgba(0,0,0,${end})`;
            context.fillRect(0, 0, width, height);
          }
        },
      });
    } catch (error) {
      if (!task.signal.aborted) {
        console.error(error);
      }
    }
    void ears?.close();
    saving = undefined;
    if (finished) {
      return;
    }
    // Back to the finished card.
    resize();
    dust.clear();
    scene.clear();
    clock = STORY_LENGTH + 1;
    draw((last = performance.now()));
    if (task.signal.aborted) {
      hideFilm();
    } else if (!video) {
      showFilm('failed');
    } else {
      await deliver(video);
    }
  };
  /** Downloads the video at once; the share sheet needs one more tap. */
  const deliver = async (video: Blob) => {
    if (isShared(video)) {
      showFilm('ready');
    } else {
      hideFilm();
      await handOver(video, labels.file);
    }
  };

  const pause = find('.story-pause');
  const start = () => {
    playing = true;
    last = performance.now();
    pause.textContent = labels.pause;
    // Without sound (blocked, or not loaded) the story still plays, on its own clock with its words.
    voice
      .play()
      .then(() => (heard = true))
      .catch(() => (heard = false));
  };
  // A jump can land where the browser misreads the file, which stops the sound for good: load it again, once.
  let mended = false;
  voice.addEventListener('error', () => {
    if (mended || finished || !opened) {
      return;
    }
    mended = true;
    voice.load();
    voice.currentTime = Math.min(clock + 0.1, STORY_LENGTH - 0.05);
    if (playing) {
      start();
    }
  });
  const stop = () => {
    playing = false;
    voice.pause();
    pause.textContent = labels.resume;
  };
  const seek = (time: number) => {
    mended = false;
    clock = clamp(time, 0, STORY_LENGTH + 1);
    if (whole && voice.src !== whole) {
      voice.src = whole;
      if (playing) {
        start();
      }
    }
    voice.currentTime = Math.min(clock, STORY_LENGTH - 0.05);
    dust.clear();
    scene.clear();
    shownLine = -2;
    if (clock < DONE) {
      tools.hidden = false;
    }
  };
  const finishTools = () => {
    tools.hidden = true;
    find('.story-close').focus({ preventScroll: true });
  };
  const open = () => {
    if (opened) {
      return;
    }
    opened = true;
    dialog.classList.add('opened');
    tools.hidden = still;
    dialog.focus();
    if (still) {
      stage.hidden = false;
    }
    seek(0);
    start();
    if (still) {
      tools.hidden = true;
    }
  };
  const remove = () => {
    if (finished) {
      return;
    }
    finished = true;
    saving?.abort();
    cancelAnimationFrame(frame);
    removeEventListener('resize', resize);
    document.removeEventListener('visibilitychange', hide);
    voice.pause();
    voice.removeAttribute('src');
    if (whole) {
      URL.revokeObjectURL(whole);
    }
    dialog.close();
    dialog.remove();
  };
  /** Fades the sound and the picture out together, then gives the library back. */
  const leave = (done?: () => void) => {
    if (leaving) {
      return;
    }
    leaving = 1;
    dialog.classList.add('leaving');
    const loud = voice.volume;
    const began = performance.now();
    const fade = () => {
      const part = ramp(performance.now() - began, 0, still ? 200 : 900);
      voice.volume = loud * (1 - part);
      if (part < 1) {
        return requestAnimationFrame(fade);
      }
      remove();
      done?.();
    };
    fade();
  };
  // A story nobody can see waits for them.
  let waiting = false;
  const hide = () => {
    if (document.hidden && playing && clock < STORY_LENGTH) {
      waiting = true;
      stop();
    } else if (!document.hidden && waiting) {
      waiting = false;
      start();
    }
  };

  find('.story-open').addEventListener('click', open);
  find('.story-later').addEventListener('click', () => leave());
  find('.story-close').addEventListener('click', () => leave(() => onSeen?.(tick.checked)));
  const replay = () => {
    seek(0);
    dialog.focus();
    start();
  };
  find('.story-replay').addEventListener('click', replay);
  find('.story-change').addEventListener('click', () => onChange?.());
  const closeFilm = () => {
    if (saving) {
      saving.abort();
    } else {
      hideFilm();
    }
  };
  find('.story-save').addEventListener('click', () => void save());
  find('.story-cancel').addEventListener('click', closeFilm);
  find('.story-share').addEventListener('click', () => {
    if (video) {
      hideFilm();
      void handOver(video, labels.file);
    }
  });
  find('.story-skip').addEventListener('click', () => {
    seek(HO);
    if (!playing) {
      start();
    }
  });
  pause.addEventListener('click', () => (playing ? stop() : start()));
  find('.story-sound').addEventListener('click', () => {
    voice.muted = !voice.muted;
    const sound = find('.story-sound');
    sound.setAttribute('aria-pressed', String(voice.muted));
    sound.textContent = voice.muted ? labels.unmute : labels.mute;
  });
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (!find('.story-film').hidden) {
      closeFilm();
      return;
    }
    // Escape leaves the envelope for another day, and closes an opened story for good.
    leave(opened ? () => onSeen?.(tick.checked) : undefined);
  });
  document.addEventListener('visibilitychange', hide);
  dialog.addEventListener('pointermove', (event) => {
    if (still || event.pointerType === 'touch' || clock < HO + 2.4) {
      return;
    }
    const box = drop.getBoundingClientRect();
    const x = clamp((event.clientX - box.left - box.width / 2) / width, -0.5, 0.5);
    const y = clamp((event.clientY - box.top - box.height / 2) / height, -0.5, 0.5);
    tilt.style.transform = `rotateX(${-y * 13}deg) rotateY(${x * 15}deg)`;
  });
  // eslint-disable-next-line unicorn/prefer-observer-apis -- the dialog is always the size of the window
  addEventListener('resize', resize);
  resize();
  // The title is drawn once, so its lettering has to be here first.
  document.fonts
    ?.load('700 40px "Story Title"')
    .then(() => (title = null))
    .catch(() => {});
  frame = requestAnimationFrame(draw);
  return {
    remove,
    replay,
    /** Shows other photos from now on, in the story and in its video. */
    change: (pictures: HolidayPictures) => {
      video = undefined;
      usePictures(pictures);
    },
  };
}

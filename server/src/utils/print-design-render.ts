/**
 * FL-2551: draws a design. The proof a customer approves and the file the lab prints come from the same `drawPage`,
 * at different sizes. Originals are only ever read.
 */
import sharp, { type OutputInfo, type Sharp } from 'sharp';
import {
  type DesignImage,
  type DesignSide,
  type DesignText,
  type PrintDesign,
  type StoreArea,
  type StoreProductFacts,
  bleedBox,
  bookLabPages,
  designAreas,
  fitPhoto,
  textOutline,
} from 'src/utils/print-design.js';
import { MONTHS, holidaysFor, monthGrid } from 'src/utils/print-layout.js';
import {
  PRINT_MAX_INPUT_PIXELS,
  type PrintPicture,
  orientedSize,
  writeAtomic,
  writePdf,
} from 'src/utils/print-render.js';

const MM_PER_INCH = 25.4;
const FILE_PPI = 300;
/** ponytail: about 1 GB while it is drawn, one file at a time. A 70 × 100 cm poster gets some 190 pixels per inch. */
const MAX_FILE_PIXELS = 40_000_000;
const PROOF_PIXELS = 900;
/** Cloud lays a book out again and takes 150 MB at most. */
const MAX_PDF_BYTES = 140 * 1024 * 1024;
const INK = '#142026';
const HOLIDAY_INK = '#b3261e';

type Photos = Map<string, PrintPicture>;
type Picture = { data: Buffer; info: Pick<OutputInfo, 'width' | 'height' | 'channels'> };
type Box = { left: number; top: number; width: number; height: number };

const svg = (body: string, { left, top, width, height }: Box) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${left} ${top} ${width} ${height}">${body}</svg>`,
  );

/** The heart of the approved design, inside a box. */
function heart(w: number, h: number) {
  const at = (...points: number[]) => points.map((value, index) => (value * (index % 2 ? h : w)).toFixed(2)).join(' ');
  return (
    `M${at(0.5, 0.14)}C${at(0.42, -0.02, 0.27, -0.03, 0.16, 0.03)}C${at(-0.02, 0.12, -0.03, 0.36, 0.08, 0.52)}` +
    `C${at(0.17, 0.67, 0.38, 0.82, 0.5, 1)}C${at(0.62, 0.82, 0.83, 0.67, 0.92, 0.52)}` +
    `C${at(1.03, 0.36, 1.02, 0.12, 0.84, 0.03)}C${at(0.73, -0.03, 0.58, -0.02, 0.5, 0.14)}Z`
  );
}

function shapeMask(shape: DesignImage['shape'], width: number, height: number) {
  const body = {
    rect: '',
    round: `<rect width="${width}" height="${height}" rx="${Math.min(width, height) * 0.12}"/>`,
    circle: `<ellipse cx="${width / 2}" cy="${height / 2}" rx="${width / 2}" ry="${height / 2}"/>`,
    heart: `<path d="${heart(width, height)}"/>`,
  }[shape];
  return body && svg(body, { left: 0, top: 0, width, height });
}

/** The part of a photo its box shows, at the box's pixels. */
async function drawPhoto(element: DesignImage, exact: Box, width: number, height: number, source: string | Buffer) {
  const photo = await orientedSize(source);
  if (!photo.width || !photo.height) throw new Error('The photo could not be read');
  const sideways = element.turn % 180 !== 0;
  const shown = fitPhoto(element, exact, sideways ? { width: photo.height, height: photo.width } : photo);
  // The same part before the photo is turned, so that only what is printed is ever decoded to pixels and turned.
  const [W, H] = [photo.width, photo.height];
  const part = {
    0: shown,
    90: { left: shown.top, top: H - shown.left - shown.width, width: shown.height, height: shown.width },
    180: { ...shown, left: W - shown.left - shown.width, top: H - shown.top - shown.height },
    270: { left: W - shown.top - shown.height, top: shown.left, width: shown.height, height: shown.width },
  }[element.turn];
  // Whole pixels around the part, then the exact cut once they have been resized.
  const left = Math.max(0, Math.floor(part.left));
  const top = Math.max(0, Math.floor(part.top));
  const right = Math.min(W, Math.ceil(part.left + part.width));
  const bottom = Math.min(H, Math.ceil(part.top + part.height));
  const [outWidth, outHeight] = sideways ? [height, width] : [width, height];
  const cutLeft = Math.max(0, Math.round((part.left - left) * shown.scale));
  const cutTop = Math.max(0, Math.round((part.top - top) * shown.scale));
  let picture: Picture = await sharp(source, { failOn: 'none', limitInputPixels: PRINT_MAX_INPUT_PIXELS })
    .rotate()
    .extract({ left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) })
    .resize(
      Math.max(cutLeft + outWidth, Math.round((right - left) * shown.scale)),
      Math.max(cutTop + outHeight, Math.round((bottom - top) * shown.scale)),
      { fit: 'fill' },
    )
    .extract({ left: cutLeft, top: cutTop, width: outWidth, height: outHeight })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (element.turn) {
    picture = await sharp(picture.data, { raw: picture.info })
      .rotate(element.turn)
      .raw()
      .toBuffer({ resolveWithObject: true });
  }
  const mask = shapeMask(element.shape, width, height);
  return mask
    ? await sharp(picture.data, { raw: picture.info })
        .composite([{ input: mask, blend: 'dest-in' }])
        .raw()
        .toBuffer({ resolveWithObject: true })
    : picture;
}

/** Words as a picture of only the part of them that is on the sheet. */
function drawWords(element: DesignText, x: number, y: number, size: number, sheet: { width: number; height: number }) {
  const words = textOutline(element, size);
  if (!words.path) return;
  // Letters may reach past their own width and line, a script's most of all.
  const left = Math.max(0, Math.floor(x - words.width / 2 - size));
  const top = Math.max(0, Math.floor(y - words.height / 2 - size));
  const width = Math.min(sheet.width, Math.ceil(x + words.width / 2 + size)) - left;
  const height = Math.min(sheet.height, Math.ceil(y + words.height / 2 + size)) - top;
  if (width <= 0 || height <= 0) return;
  const body = `<path transform="translate(${x} ${y})" fill="${element.color}" d="${words.path}"/>`;
  return { input: svg(body, { left, top, width, height }), left, top };
}

/** Lays a picture over the sheet; both are four bytes a pixel. */
function lay(sheet: Buffer, sheetWidth: number, { data, info }: Picture, left: number, top: number) {
  for (let y = 0; y < info.height; y++) {
    let from = y * info.width * 4;
    let to = ((top + y) * sheetWidth + left) * 4;
    for (const end = from + info.width * 4; from < end; from += 4, to += 4) {
      const alpha = data[from + 3];
      if (alpha === 0) continue;
      const below = (sheet[to + 3] * (255 - alpha)) / 255;
      const total = alpha + below;
      for (let channel = 0; channel < 3; channel++) {
        sheet[to + channel] = Math.round((data[from + channel] * alpha + sheet[to + channel] * below) / total);
      }
      sheet[to + 3] = Math.round(total);
    }
  }
}

/** One side with its bleed, as pixels; clear where nothing is drawn when `transparent`, else white. `under` goes below. */
async function drawSide(
  side: DesignSide,
  area: StoreArea,
  photos: Photos,
  ppi: number,
  transparent: boolean,
  under?: (sheet: { width: number; height: number }) => string,
): Promise<Picture> {
  const scale = ppi / MM_PER_INCH;
  const bleed = area.bleedMm * scale;
  const trim = { width: area.widthMm * scale, height: area.heightMm * scale };
  const sheet = { width: Math.round(trim.width + 2 * bleed), height: Math.round(trim.height + 2 * bleed) };
  // One layer at a time, straight onto the sheet: photos that cover each other never all wait in memory.
  const data = Buffer.alloc(sheet.width * sheet.height * 4);
  const background = side.background ?? (transparent ? null : '#ffffff');
  if (background) data.fill(Buffer.from(`${background.slice(1)}ff`, 'hex'));
  const info = { ...sheet, channels: 4 as const };
  const words = async (layer: { input: Buffer; left: number; top: number }) => {
    const drawn = await sharp(layer.input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    lay(data, sheet.width, drawn, layer.left, layer.top);
  };
  if (under) await words({ input: svg(under(sheet), { left: 0, top: 0, ...sheet }), left: 0, top: 0 });
  for (const element of side.elements) {
    if (element.t === 'text') {
      const drawn = drawWords(
        element,
        bleed + element.x * trim.width,
        bleed + element.y * trim.height,
        element.size * trim.height,
        sheet,
      );
      if (drawn) await words(drawn);
      continue;
    }
    const photo = element.assetId ? photos.get(element.assetId) : undefined;
    if (!photo) continue;
    const exact = bleedBox(element.box, trim, bleed);
    const left = Math.max(0, Math.round(exact.left + bleed));
    const top = Math.max(0, Math.round(exact.top + bleed));
    const width = Math.min(sheet.width, Math.round(exact.left + bleed + exact.width)) - left;
    const height = Math.min(sheet.height, Math.round(exact.top + bleed + exact.height)) - top;
    if (width <= 0 || height <= 0) continue;
    lay(data, sheet.width, await photo((file) => drawPhoto(element, exact, width, height, file)), left, top);
  }
  return { data, info };
}

/** The picture without its bleed. */
function cutAtTrim({ data, info }: Picture, { widthMm, heightMm, bleedMm }: StoreArea, ppi: number) {
  const scale = ppi / MM_PER_INCH;
  const bleed = Math.round(bleedMm * scale);
  return sharp(data, { raw: info, limitInputPixels: PRINT_MAX_INPUT_PIXELS }).extract({
    left: bleed,
    top: bleed,
    width: Math.min(info.width - bleed, Math.round(widthMm * scale)),
    height: Math.min(info.height - bleed, Math.round(heightMm * scale)),
  });
}

const encode = (image: Sharp, format: 'jpeg' | 'png' | 'webp', transparent: boolean) => {
  const flat = transparent ? image : image.removeAlpha();
  const srgb = flat.toColourspace('srgb').withIccProfile('srgb');
  if (format === 'png') return srgb.png({ compressionLevel: 6 }).toBuffer();
  return format === 'webp'
    ? srgb.webp({ quality: 90 }).toBuffer()
    : srgb.jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
};

export async function renderSide(
  side: DesignSide,
  area: StoreArea,
  photos: Photos,
  ppi: number,
  options: { bleed: boolean; transparent: boolean; format: 'jpeg' | 'png' | 'webp' },
): Promise<Buffer> {
  const picture = await drawSide(side, area, photos, ppi, options.transparent);
  const image = options.bleed
    ? sharp(picture.data, { raw: picture.info, limitInputPixels: PRINT_MAX_INPUT_PIXELS })
    : cutAtTrim(picture, area, ppi);
  return encode(image, options.format, options.transparent);
}

/** The pixels per inch a side's file is drawn at. */
export function designFilePpi({ widthMm, heightMm, bleedMm }: StoreArea) {
  const inches = ((widthMm + 2 * bleedMm) / MM_PER_INCH) * ((heightMm + 2 * bleedMm) / MM_PER_INCH);
  return Math.min(FILE_PPI, Math.floor(Math.sqrt(MAX_FILE_PIXELS / inches)));
}

/** A JPEG of at most `bytes`, as good as that allows. */
export async function encodeWithin({ data, info }: Picture, bytes: number): Promise<Buffer> {
  let best: Buffer;
  let quality = 95;
  do {
    best = await sharp(data, { raw: info, limitInputPixels: PRINT_MAX_INPUT_PIXELS })
      .removeAlpha()
      .toColourspace('srgb')
      .withIccProfile('srgb')
      .jpeg({ quality, chromaSubsampling: quality > 90 ? '4:4:4' : '4:2:0' })
      .toBuffer();
    quality -= 7;
  } while (best.length > bytes && quality > 30);
  return best;
}

/** The lines for an address and the place for a stamp, as on the approved postcard. */
function postcardLines({ width: w, height: h }: { width: number; height: number }) {
  const line = (x1: number, y1: number, x2: number, y2: number) => `M${x1 * w} ${y1 * h}L${x2 * w} ${y2 * h}`;
  const lines = [0, 1, 2, 3].map((row) => line(0.56, 0.5 + row * 0.11, 0.94, 0.5 + row * 0.11)).join('');
  return (
    `<g fill="none" stroke="#8a949b" stroke-width="${Math.max(1, w / 400)}"><path d="${line(0.5, 0.12, 0.5, 0.88)}${lines}"/>` +
    `<rect x="${w * 0.8}" y="${h * 0.1}" width="${w * 0.14}" height="${h * 0.2}"/></g>`
  );
}

/** A month's name and days on white, inside `box`; `margin` keeps them clear of the edge. */
function monthDays(
  { year, start, region, weekStart }: NonNullable<PrintDesign['calendar']>,
  page: number,
  box: Box,
  margin: number,
) {
  const month = (start + page) % 12;
  const shown = year + Math.floor((start + page) / 12);
  const weeks = monthGrid(shown, month, weekStart);
  // The list of holidays covers this one year.
  const holidays = shown === 2027 ? holidaysFor(region) : {};
  const inner = {
    left: box.left + margin,
    top: box.top + margin,
    width: box.width - 2 * margin,
    height: box.height - 2 * margin,
  };
  const row = inner.height / (weeks.length + 2.2);
  const column = inner.width / 7;
  const size = Math.min(row * 0.6, column * 0.45);
  const word = (text: string, x: number, y: number, height: number, color = INK, fromLeft = false) => {
    const outline = textOutline({ text, font: 'sans' }, height);
    return `<path transform="translate(${fromLeft ? x + outline.width / 2 : x} ${y})" fill="${color}" d="${outline.path}"/>`;
  };
  const initials = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
  const days = weekStart === 1 ? [...initials.slice(1), initials[0]] : initials;
  const body = [
    `<rect x="${box.left}" y="${box.top}" width="${box.width}" height="${box.height}" fill="#ffffff"/>`,
    word(`${MONTHS[month]} ${shown}`, inner.left + column * 0.25, inner.top + row * 0.6, size * 1.5, INK, true),
    ...days.map((day, at) => word(day, inner.left + column * (at + 0.5), inner.top + row * 1.7, size * 0.8)),
  ];
  for (const [down, week] of weeks.entries()) {
    for (const [at, day] of week.entries()) {
      if (day === null) continue;
      const key = `${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const sunday = at === (weekStart === 1 ? 6 : 0);
      const color = sunday || holidays[key] ? HOLIDAY_INK : INK;
      body.push(word(String(day), inner.left + column * (at + 0.5), inner.top + row * (down + 2.7), size, color));
    }
  }
  return body.join('');
}

/** A whole side as it is printed: the design, and what the product itself adds to it. */
async function drawPage(
  design: PrintDesign,
  product: StoreProductFacts,
  areaId: string,
  page: number,
  photos: Photos,
  ppiOf: (area: StoreArea) => number,
): Promise<{ picture: Picture; area: StoreArea; ppi: number }> {
  const part = designAreas(product, design.turned).find(({ id }) => id === areaId)!;
  const side = design.sides.find((candidate) => candidate.areaId === areaId && candidate.page === page) ?? {
    areaId: areaId as DesignSide['areaId'],
    page,
    background: null,
    layout: null,
    elements: [],
  };
  if (areaId !== 'month' || !design.calendar) {
    const ppi = ppiOf(part);
    const lines = product.productId === 'postcard' && areaId === 'back' ? postcardLines : undefined;
    return { picture: await drawSide(side, part, photos, ppi, product.fileKind === 'png', lines), area: part, ppi };
  }
  const area = product.areas.find(({ id }) => id === areaId)!;
  const ppi = ppiOf(area);
  const scale = ppi / MM_PER_INCH;
  const top = await drawSide(side, part, photos, ppi, false);
  const sheet = {
    width: Math.round((area.widthMm + 2 * area.bleedMm) * scale),
    height: Math.round((area.heightMm + 2 * area.bleedMm) * scale),
  };
  const bleed = area.bleedMm * scale;
  const beside = part.widthMm < area.widthMm;
  const left = beside ? bleed + part.widthMm * scale : 0;
  const under = beside ? 0 : bleed + part.heightMm * scale;
  const days = monthDays(
    design.calendar,
    page,
    { left, top: under, width: sheet.width - left, height: sheet.height - under },
    bleed + area.safeMm * scale * 0.5,
  );
  const picture = await sharp({ create: { ...sheet, channels: 4, background: '#ffffff' } })
    .composite([
      { input: top.data, raw: top.info, left: 0, top: 0 },
      { input: svg(days, { left: 0, top: 0, ...sheet }), left: 0, top: 0 },
    ])
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { picture, area, ppi };
}

/** What a customer approves: one side of their design as the lab will print it, cut at the trim (WebP). */
export async function renderProof(
  design: PrintDesign,
  product: StoreProductFacts,
  sideIndex: number,
  photos: Photos,
): Promise<Buffer> {
  const { areaId, page } = design.sides[sideIndex];
  const { picture, area, ppi } = await drawPage(
    design,
    product,
    areaId,
    page,
    photos,
    ({ widthMm, heightMm }) => (PROOF_PIXELS * MM_PER_INCH) / Math.max(widthMm, heightMm),
  );
  return encode(cutAtTrim(picture, area, ppi), 'webp', product.fileKind === 'png');
}

/** The file the lab prints, with its bleed: a picture, or a PDF of every page the product has. */
export function renderDesignFile(
  design: PrintDesign,
  product: StoreProductFacts,
  photos: Photos,
  out: string,
): Promise<void> {
  const made = lastFile.then(() => makeDesignFile(design, product, photos, out));
  lastFile = made.catch(() => {});
  return made;
}

/** One file at a time in this process, however many orders are waiting: a large one takes a lot of memory. */
let lastFile: Promise<void> = Promise.resolve();

async function makeDesignFile(
  design: PrintDesign,
  product: StoreProductFacts,
  photos: Photos,
  out: string,
): Promise<void> {
  const draw = (areaId: string, page = 0) => drawPage(design, product, areaId, page, photos, designFilePpi);
  if (product.fileKind !== 'pdf') {
    const { picture } = await draw(product.areas[0].id);
    const image = sharp(picture.data, { raw: picture.info, limitInputPixels: PRINT_MAX_INPUT_PIXELS });
    await writeAtomic(out, await encode(image, product.fileKind, product.fileKind === 'png'));
    return;
  }

  const points = (mm: number) => (mm / MM_PER_INCH) * 72;
  const [first] = designAreas(product, design.turned);
  const { bleedMm } = first;
  const [width, height, bleed] = [points(first.widthMm), points(first.heightMm), points(bleedMm)];
  const budget = MAX_PDF_BYTES / Math.max(1, design.sides.length);
  const jpeg = async (areaId: string, page = 0) => encodeWithin((await draw(areaId, page)).picture, budget);
  const full: [number, number] = [width + 2 * bleed, height + 2 * bleed];

  await writePdf(out, 'Print', full[0], full[1], async (doc) => {
    const sheet = (size = full) => doc.addPage({ size, margin: 0 });
    const filled = async (areaId: string, page = 0) => {
      const picture = await jpeg(areaId, page);
      sheet().image(picture, 0, 0, { width: full[0], height: full[1] });
    };

    if (product.productId === 'folded') {
      // Open, it has two panels: side by side, or one above the other when the card is on its side.
      const open: [number, number] = design.turned ? [full[0], full[1] + height] : [full[0] + width, full[1]];
      const second = design.turned ? { x: 0, y: height } : { x: width, y: 0 };
      const panel = (picture: Buffer, { x, y }: { x: number; y: number }) => {
        // Cut at the fold, so that no panel's bleed covers the other.
        const fold = design.turned ? bleed + height : bleed + width;
        doc.save();
        if (design.turned) doc.rect(0, y ? fold : 0, open[0], y ? open[1] - fold : fold).clip();
        else doc.rect(x ? fold : 0, 0, x ? open[0] - fold : fold, open[1]).clip();
        doc.image(picture, x, y, { width: full[0], height: full[1] }).restore();
      };
      sheet(open);
      const back = await jpeg('back');
      // The fold is on top of a card on its side, so its back is printed upside down.
      panel(design.turned ? await sharp(back).rotate(180).keepIccProfile().jpeg({ quality: 95 }).toBuffer() : back, {
        x: 0,
        y: 0,
      });
      panel(await jpeg('front'), second);
      sheet(open);
      panel(await jpeg('inside'), second);
      return;
    }
    if (product.designer !== 'book') {
      for (const { id, pages } of product.areas) for (let page = 0; page < pages; page++) await filled(id, page);
      return;
    }
    await filled('cover');
    const pages = bookLabPages(design);
    sheet();
    for (let spread = 0; spread < (pages - 2) / 2; spread++) {
      if (!design.sides.some(({ areaId, page }) => areaId === 'page' && page === spread)) {
        sheet();
        sheet();
        continue;
      }
      // Each page shows its half of the double page, and runs on a little over the fold.
      // Opened once, so that both pages share one copy in the file (pdfkit's types leave `openImage` out).
      const both = (doc as unknown as { openImage(picture: Buffer): Buffer }).openImage(await jpeg('page', spread));
      const size = { width: full[0] + width, height: full[1] };
      sheet().image(both, 0, 0, size);
      sheet().image(both, -width, 0, size);
    }
    sheet();
  });
}

/**
 * FL-1065 / FL-1067: print-ready files. A print is the photo cropped to the product's shape, in sRGB, as a JPEG at
 * quality 95, at the lab's pixels for the size. A book or calendar is one PDF. Originals are only ever read.
 */
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import sharp from 'sharp';
import type { BookSize, CalendarSize } from 'src/utils/print-catalogue.js';
import type { PrintCrop } from 'src/utils/print-pricing.js';
import {
  type BookDocument,
  type CalendarDocument,
  MONTHS,
  holidaysFor,
  layoutById,
  monthGrid,
} from 'src/utils/print-layout.js';

const fontRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../resources/fonts');
const sans = resolve(fontRoot, 'google-sans.ttf');
const serif = resolve(fontRoot, 'noto-serif.ttf');
const POINTS_PER_CM = 72 / 2.54;
/** The largest source a print is made from (about 32k × 32k); anything bigger is refused rather than decoded. */
const PRINT_MAX_INPUT_PIXELS = 1_000_000_000;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Writes `bytes` to `file` through a temporary file, so a half-written file is never seen. */
export async function writeAtomic(file: string, bytes: Buffer) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, bytes, { mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** The photo's pixel size as it is shown (EXIF orientation applied). */
async function orientedSize(source: string) {
  const meta = await sharp(source, { failOn: 'none' }).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  return (meta.orientation ?? 1) >= 5 ? { width: height, height: width } : { width, height };
}

/** The target in pixels, oriented as printed: the photo's own orientation unless the crop turns the paper. */
export function printPixels(
  photo: { width: number; height: number },
  size: { long: number; short: number },
  crop: PrintCrop,
  ppi: number,
) {
  const landscape = photo.width >= photo.height;
  const acrossCm = (landscape ? crop.turn === 0 : crop.turn === 90) ? size.long : size.short;
  const downCm = acrossCm === size.long ? size.short : size.long;
  return { width: Math.round((acrossCm / 2.54) * ppi), height: Math.round((downCm / 2.54) * ppi) };
}

/** The part of the photo a `fill` crop keeps: the largest box of the paper's shape around the crop's centre. */
export function fillRegion(
  photo: { width: number; height: number },
  target: { width: number; height: number },
  crop: PrintCrop,
) {
  const shape = target.width / target.height;
  const width = photo.width / photo.height > shape ? Math.round(photo.height * shape) : photo.width;
  const height = photo.width / photo.height > shape ? photo.height : Math.round(photo.width / shape);
  const left = clamp(Math.round((crop.x / 100) * photo.width - width / 2), 0, photo.width - width);
  const top = clamp(Math.round((crop.y / 100) * photo.height - height / 2), 0, photo.height - height);
  return { left, top, width, height };
}

/** One print-ready JPEG (sRGB, quality 95, at the lab's pixels), written to `out`. */
export async function renderPrintFile(input: {
  source: string;
  out: string;
  size: { long: number; short: number };
  crop: PrintCrop;
  ppi: number;
}) {
  const photo = await orientedSize(input.source);
  if (!photo.width || !photo.height) throw new Error('The photo could not be read');
  const target = printPixels(photo, input.size, input.crop, input.ppi);
  let image = sharp(input.source, { failOn: 'none', limitInputPixels: PRINT_MAX_INPUT_PIXELS }).rotate();
  image =
    input.crop.fit === 'fill'
      ? image.extract(fillRegion(photo, target, input.crop)).resize(target.width, target.height, { fit: 'fill' })
      : image.resize(target.width, target.height, { fit: 'contain', background: '#ffffff' });
  const bytes = await image
    .flatten({ background: '#ffffff' })
    .toColourspace('srgb')
    .withIccProfile('srgb')
    .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
    .toBuffer();
  await writeAtomic(input.out, bytes);
  return target;
}

/** A photo cut to a box's shape at `ppi`, as JPEG bytes for a PDF. */
async function boxImage(source: string, widthPt: number, heightPt: number, ppi: number) {
  const width = Math.max(1, Math.round((widthPt / 72) * ppi));
  const height = Math.max(1, Math.round((heightPt / 72) * ppi));
  return sharp(source, { failOn: 'none', limitInputPixels: PRINT_MAX_INPUT_PIXELS })
    .rotate()
    .resize(width, height, { fit: 'cover', position: 'attention' })
    .flatten({ background: '#ffffff' })
    .toColourspace('srgb')
    .withIccProfile('srgb')
    .jpeg({ quality: 95 })
    .toBuffer();
}

/**
 * Draws a PDF with `draw` and streams it to `out` through a uniquely named temporary file, so a half-written file is
 * never seen; when drawing fails, the stream is closed and the temporary file removed.
 */
async function writePdf(
  out: string,
  title: string,
  widthPt: number,
  heightPt: number,
  draw: (doc: PDFKit.PDFDocument) => Promise<void>,
) {
  await mkdir(dirname(out), { recursive: true, mode: 0o700 });
  const temporary = `${out}.${randomUUID()}.tmp`;
  const doc = new PDFDocument({ size: [widthPt, heightPt], margin: 0, autoFirstPage: false, info: { Title: title } });
  const file = createWriteStream(temporary, { mode: 0o600 });
  const written = new Promise<void>((resolve, reject) => {
    file.on('finish', resolve);
    file.on('error', reject);
    doc.on('error', reject);
  });
  doc.pipe(file);
  try {
    doc.registerFont('sans', sans);
    doc.registerFont('serif', serif);
    await draw(doc);
    doc.end();
    await written;
    await rename(temporary, out);
  } catch (error) {
    doc.end();
    await written.catch(() => {});
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * A photo book as one PDF: the cover, then each spread as one double-width page (both facing pages). `photos` maps a
 * photo id to the file to print; photos missing from it leave their place blank. `ppi` is 300 for the lab and lower
 * for a preview.
 */
export async function renderBookPdf(
  book: BookDocument,
  size: BookSize,
  photos: Map<string, string>,
  ppi: number,
  out: string,
) {
  const pageW = size.page.width * POINTS_PER_CM;
  const pageH = size.page.height * POINTS_PER_CM;
  await writePdf(out, book.title || 'Photo book', pageW, pageH, async (doc) => {
    doc.addPage({ size: [pageW, pageH], margin: 0 });
    const cover = book.coverId ? photos.get(book.coverId) : undefined;
    if (cover) doc.image(await boxImage(cover, pageW, pageH * 0.78, ppi), 0, 0, { width: pageW, height: pageH * 0.78 });
    doc
      .font('serif')
      .fontSize(Math.max(12, pageH * 0.05))
      .fillColor('#1d1d1b')
      .text(book.title || '', pageW * 0.08, pageH * 0.83, { width: pageW * 0.84, align: 'center' });

    for (const spread of book.spreads) {
      const layout = layoutById(spread.layout);
      doc.addPage({ size: [pageW * 2, pageH], margin: 0 });
      for (const [slot, id] of spread.photoIds.entries()) {
        const box = layout.slots[slot];
        const source = photos.get(id);
        if (!box || !source) continue;
        const [x, y, w, h] = [
          (box[0] / 100) * pageW * 2,
          (box[1] / 100) * pageH,
          (box[2] / 100) * pageW * 2,
          (box[3] / 100) * pageH,
        ];
        doc.image(await boxImage(source, w, h, ppi), x, y, { width: w, height: h });
      }
      if (spread.caption) {
        const inLeft = layout.text === true;
        doc
          .font('serif')
          .fontSize(Math.max(9, pageH * 0.03))
          .fillColor('#1d1d1b')
          .text(spread.caption, inLeft ? pageW * 0.12 : pageW * 0.08, inLeft ? pageH * 0.4 : pageH * 0.95, {
            width: inLeft ? pageW * 0.76 : pageW * 1.84,
            align: inLeft ? 'left' : 'center',
          });
      }
    }
    // The pages the book has but no spread fills stay blank, so the page count is what was ordered.
    for (let page = 2 * book.spreads.length; page < book.pages; page += 2)
      doc.addPage({ size: [pageW * 2, pageH], margin: 0 });
  });
}

/** A calendar as one PDF: a cover, then one page per month with its photo above the month's grid and holidays. */
export async function renderCalendarPdf(
  calendar: CalendarDocument,
  size: CalendarSize,
  title: string,
  photos: Map<string, string>,
  ppi: number,
  out: string,
) {
  const pageW = size.page.width * POINTS_PER_CM;
  const pageH = size.page.height * POINTS_PER_CM;
  await writePdf(out, title || 'Calendar', pageW, pageH, async (doc) => {
    const holidays = holidaysFor(calendar.region);
    const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const days = calendar.weekStart === 1 ? [...weekdays.slice(1), weekdays[0]] : weekdays;

    doc.addPage({ size: [pageW, pageH], margin: 0 });
    const first = calendar.months[0]?.photoId ? photos.get(calendar.months[0].photoId) : undefined;
    if (first) doc.image(await boxImage(first, pageW, pageH * 0.75, ppi), 0, 0, { width: pageW, height: pageH * 0.75 });
    doc
      .font('serif')
      .fontSize(Math.max(12, pageH * 0.06))
      .fillColor('#1d1d1b')
      .text(title || String(calendar.year), 0, pageH * 0.82, { width: pageW, align: 'center' });

    for (const entry of calendar.months) {
      doc.addPage({ size: [pageW, pageH], margin: 0 });
      const photoH = pageH * 0.55;
      const source = entry.photoId ? photos.get(entry.photoId) : undefined;
      if (source) doc.image(await boxImage(source, pageW, photoH, ppi), 0, 0, { width: pageW, height: photoH });
      const margin = pageW * 0.06;
      doc
        .font('serif')
        .fontSize(Math.max(10, pageH * 0.035))
        .fillColor('#1d1d1b')
        .text(`${MONTHS[entry.month]} ${entry.year}`, margin, photoH + pageH * 0.02, { width: pageW - 2 * margin });
      const grid = monthGrid(entry.year, entry.month, calendar.weekStart);
      const top = photoH + pageH * 0.09;
      const cellW = (pageW - 2 * margin) / 7;
      const cellH = (pageH - top - margin) / (grid.length + 1);
      doc.font('sans').fontSize(Math.max(6, cellH * 0.3));
      for (const [column, day] of days.entries())
        doc.text(day, margin + column * cellW, top, { width: cellW, align: 'center' });
      for (const [row, week] of grid.entries()) {
        for (const [column, day] of week.entries()) {
          if (day === null) continue;
          const key = `${String(entry.month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
          doc
            .fillColor(holidays[key] ? '#b3261e' : '#1d1d1b')
            .text(String(day), margin + column * cellW, top + (row + 1) * cellH, { width: cellW, align: 'center' });
        }
      }
    }
  });
}

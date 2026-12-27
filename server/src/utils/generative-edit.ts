import { BadRequestException } from '@nestjs/common';
import sharp from 'sharp';

/**
 * FL-871, FL-906: generative edits (Generative Develop, FL-748). The local ML worker prepares a photo itself (the
 * extended canvas, the placed subject, the crop around the area that may change) and puts its result back at full
 * size. Frameleaf Cloud's worker takes a prepared photo and an optional mask and answers at its working size (at most
 * 4 MP), so for a Cloud edit this server does both halves, the same way the local task does
 * (`machine-learning/frameleaf_ml/models/generative_edit.py`).
 */

/** The `software` of a generative version. */
export const GENERATIVE_SOFTWARE = 'Frameleaf Generate';

const GENERATIVE_LABELS: Record<string, string> = {
  extend: 'Extended',
  relight: 'Relit',
  sky: 'New sky',
  transfer: 'Moved in',
};

/** A generative version's name in the versions list: what was asked, cut to the label's 120 characters. */
export const generativeLabel = ({ mode, prompt }: { mode: string; prompt: string }) => {
  const words = prompt.replaceAll(/\s+/g, ' ').trim();
  const name = mode === 'instruct' ? words : [GENERATIVE_LABELS[mode], words].filter(Boolean).join(': ');
  return name.length > 120 ? `${name.slice(0, 119)}…` : name;
};

/** Frameleaf Cloud frames the words by mode; these stand in when none were typed (the local task's defaults). */
const CLOUD_DEFAULT_WORDS: Record<string, string> = {
  extend: 'the scene, continued naturally',
  relight: 'soft natural light',
  sky: 'a clear blue sky',
  transfer: 'subject',
};

/** The words input of a Cloud edit: UTF-8, 1 to 2,000 characters. */
export const cloudInstruction = (mode: string, prompt: string): string =>
  (prompt.replaceAll(/\s+/g, ' ').trim() || CLOUD_DEFAULT_WORDS[mode] || 'Edit this photo').slice(0, 2000);

/** The largest picture Frameleaf Cloud takes for an edit. */
export const CLOUD_GENERATIVE_MAX_PIXELS = 64_000_000;
/** Context kept around the area that may change: a fraction of its size, at least this many pixels. */
const REGION_MARGIN = 0.25;
const MIN_REGION_MARGIN = 64;
/** How far a placed subject's blend area reaches beyond its box, and how soft its edge is. */
const BLEND_MARGIN = 0.15;
const FEATHER = 8;

export type GenerativeExtend = { aspect?: string; top?: number; bottom?: number; left?: number; right?: number };

type Raw = { data: Buffer; width: number; height: number };

/**
 * How a Cloud result goes back: it is scaled to `sent`, laid at `box` over the full-size `base` picture through the
 * mask (where the mask is black the base stays), and the base is the version's master.
 */
export type CloudGenerativePlan = {
  /** The size of the picture sent (at most 64 MP). */
  sent: { width: number; height: number };
  /** The full-size picture the result goes into: the photo, or the extended canvas. */
  canvas: { width: number; height: number };
  /** Where the area that was sent sits on the canvas, and its size there (larger than `sent` when it was scaled). */
  box: { left: number; top: number };
  area: { width: number; height: number };
};

export type CloudGenerativeInputs = {
  plan: CloudGenerativePlan;
  /** The picture sent, as a JPEG without metadata. */
  photo: Buffer;
  /** The mask sent (white = may change), the size of `photo`, as a PNG; null to change the whole picture. */
  mask: Buffer | null;
  /** A transfer's reference photo, as a JPEG without metadata. */
  reference: Buffer | null;
  /** The full-size picture the result is put into, as a PNG; kept on this server, never sent. */
  base: Buffer;
};

const rgb = async (input: Buffer | Raw): Promise<Raw> => {
  const image = Buffer.isBuffer(input)
    ? sharp(input, { failOn: 'error', limitInputPixels: 200_000_000 })
    : sharp(input.data, { raw: { width: input.width, height: input.height, channels: 3 } });
  const { data, info } = await image.removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
};

const grey = async (input: Buffer, width: number, height: number): Promise<Buffer> =>
  sharp(input, { failOn: 'error', limitInputPixels: 200_000_000 })
    .resize(width, height, { fit: 'fill' })
    .extractChannel(0)
    .raw()
    .toBuffer();

const encodeRgb = (raw: Raw) =>
  sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: 3 } })
    .jpeg({ quality: 95 })
    .toBuffer();
const pngRgb = (raw: Raw) =>
  sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: 3 } })
    .png()
    .toBuffer();
const pngGrey = (data: Buffer, width: number, height: number) =>
  sharp(data, { raw: { width, height, channels: 1 } })
    .png()
    .toBuffer();

/** A picture scaled down (never up) to at most `maxPixels`. */
const fitPixels = async (raw: Raw, maxPixels: number): Promise<Raw> => {
  const scale = Math.min(1, Math.sqrt(maxPixels / (raw.width * raw.height)));
  if (scale >= 1) return raw;
  return rgb(
    await sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: 3 } })
      .resize(Math.max(1, Math.floor(raw.width * scale)), Math.max(1, Math.floor(raw.height * scale)), {
        fit: 'fill',
      })
      .png()
      .toBuffer(),
  );
};

/** The box around a greyscale picture's non-zero pixels, or null when none is set. */
export const markedBox = (mask: Buffer, width: number, height: number) => {
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (mask[row + x] > 0) {
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        bottom = y;
      }
    }
  }
  return right < 0 ? null : { left, top, right: right + 1, bottom: bottom + 1 };
};

/** The new canvas of an Extend, and where the photo sits on it (the local task's `extend_canvas`). */
export const extendCanvas = (width: number, height: number, extend: GenerativeExtend) => {
  if (extend.aspect) {
    const [aspectW, aspectH] = extend.aspect.split(':').map(Number);
    const canvas =
      width * aspectH < height * aspectW
        ? { width: Math.round((height * aspectW) / aspectH), height }
        : { width, height: Math.round((width * aspectH) / aspectW) };
    return {
      ...canvas,
      left: Math.floor((canvas.width - width) / 2),
      top: Math.floor((canvas.height - height) / 2),
    };
  }
  const left = Math.round(width * (extend.left ?? 0));
  const right = Math.round(width * (extend.right ?? 0));
  const top = Math.round(height * (extend.top ?? 0));
  const bottom = Math.round(height * (extend.bottom ?? 0));
  return { width: width + left + right, height: height + top + bottom, left, top };
};

const crop = (raw: Buffer, width: number, channels: number, box: { left: number; top: number }, size: Raw) => {
  const out = Buffer.alloc(size.width * size.height * channels);
  for (let y = 0; y < size.height; y++) {
    const from = ((box.top + y) * width + box.left) * channels;
    raw.copy(out, y * size.width * channels, from, from + size.width * channels);
  }
  return out;
};

/** The photo with the reference's cut-out subject fitted into `placement`, and the feathered blend area. */
const placeSubject = async (photo: Raw, reference: Buffer, referenceMask: Buffer, placement: number[]) => {
  const ref = await rgb(reference);
  const matteFull = await grey(referenceMask, ref.width, ref.height);
  const subjectBox = markedBox(matteFull, ref.width, ref.height);
  if (!subjectBox) throw new BadRequestException('The subject mask marks nothing to bring in');
  const subjectWidth = subjectBox.right - subjectBox.left;
  const subjectHeight = subjectBox.bottom - subjectBox.top;
  const [x, y, w, h] = placement;
  const left = Math.round(x * photo.width);
  const top = Math.round(y * photo.height);
  const boxWidth = Math.max(1, Math.round(w * photo.width));
  const boxHeight = Math.max(1, Math.round(h * photo.height));
  const scale = Math.min(boxWidth / subjectWidth, boxHeight / subjectHeight);
  const size = {
    width: Math.max(1, Math.round(subjectWidth * scale)),
    height: Math.max(1, Math.round(subjectHeight * scale)),
  };
  const extract = { left: subjectBox.left, top: subjectBox.top, width: subjectWidth, height: subjectHeight };
  const subject = await sharp(ref.data, { raw: { width: ref.width, height: ref.height, channels: 3 } })
    .extract(extract)
    .resize(size.width, size.height, { fit: 'fill', kernel: 'lanczos3' })
    .raw()
    .toBuffer();
  const matte = await sharp(matteFull, { raw: { width: ref.width, height: ref.height, channels: 1 } })
    .extract(extract)
    .resize(size.width, size.height, { fit: 'fill', kernel: 'lanczos3' })
    .extractChannel(0)
    .raw()
    .toBuffer();
  // Centred across the box and standing on its bottom edge, as a person or object would.
  const atX = left + Math.floor((boxWidth - size.width) / 2);
  const atY = top + boxHeight - size.height;
  const composite = Buffer.from(photo.data);
  for (let row = 0; row < size.height; row++) {
    const py = atY + row;
    if (py < 0 || py >= photo.height) continue;
    for (let col = 0; col < size.width; col++) {
      const px = atX + col;
      if (px < 0 || px >= photo.width) continue;
      const alpha = matte[row * size.width + col] / 255;
      const to = (py * photo.width + px) * 3;
      const from = (row * size.width + col) * 3;
      for (let c = 0; c < 3; c++) {
        composite[to + c] = Math.round(subject[from + c] * alpha + composite[to + c] * (1 - alpha));
      }
    }
  }
  const padX = Math.round(boxWidth * BLEND_MARGIN);
  const padY = Math.round(boxHeight * BLEND_MARGIN);
  const region = {
    left: Math.max(0, left - padX),
    top: Math.max(0, top - padY),
    right: Math.min(photo.width, left + boxWidth + padX),
    bottom: Math.min(photo.height, top + boxHeight + padY),
  };
  const hard = Buffer.alloc(photo.width * photo.height);
  for (let row = region.top; row < region.bottom; row++) {
    hard.fill(255, row * photo.width + region.left, row * photo.width + region.right);
  }
  // Feather inward only: the blur reaches past the area's edge, and the hard area cuts it back.
  const blend = await sharp(hard, { raw: { width: photo.width, height: photo.height, channels: 1 } })
    .blur(FEATHER)
    .extractChannel(0)
    .raw()
    .toBuffer();
  for (let index = 0; index < hard.length; index++) {
    if (hard[index] === 0) blend[index] = 0;
  }
  return { composite: { data: composite, width: photo.width, height: photo.height }, blend };
};

/**
 * What a Cloud edit sends and how its result comes back. `picture` is the photo (upright, sRGB); `mask`, the same
 * size, is white where it may change (instruct, relight, sky); `extend` makes a new canvas around it; a transfer
 * places the reference's subject (white in `referenceMask`) into `placement` first.
 */
export const prepareCloudGenerative = async (input: {
  mode: string;
  picture: Buffer;
  mask?: Buffer;
  extend?: GenerativeExtend;
  placement?: number[];
  reference?: Buffer;
  referenceMask?: Buffer;
}): Promise<CloudGenerativeInputs> => {
  let photo = await rgb(input.picture);
  if (input.extend) {
    let canvas = extendCanvas(photo.width, photo.height, input.extend);
    if (canvas.width === photo.width && canvas.height === photo.height) {
      throw new BadRequestException('The photo is already this shape; there is nothing to extend');
    }
    // a little under the limit: the sides are rounded again once the photo is scaled
    const scale = Math.min(1, Math.sqrt((CLOUD_GENERATIVE_MAX_PIXELS * 0.99) / (canvas.width * canvas.height)));
    if (scale < 1) {
      photo = await fitPixels(photo, photo.width * photo.height * scale * scale);
      canvas = extendCanvas(photo.width, photo.height, input.extend);
    }
    // The new border starts as a soft stretch of the photo, so the model sees the scene's colours there. Blurred
    // small and scaled up: the same look as one wide blur, at a fraction of the work.
    const small = {
      width: Math.max(1, Math.round(canvas.width / 16)),
      height: Math.max(1, Math.round(canvas.height / 16)),
    };
    // two pipelines: sharp applies one resize per pipeline
    const soft = await sharp(photo.data, { raw: { width: photo.width, height: photo.height, channels: 3 } })
      .resize(small.width, small.height, { fit: 'fill' })
      .blur(Math.max(0.3, Math.max(small.width, small.height) / 32))
      .raw()
      .toBuffer();
    const blurred = await sharp(soft, { raw: { width: small.width, height: small.height, channels: 3 } })
      .resize(canvas.width, canvas.height, { fit: 'fill' })
      .composite([
        {
          input: photo.data,
          raw: { width: photo.width, height: photo.height, channels: 3 },
          left: canvas.left,
          top: canvas.top,
        },
      ])
      .removeAlpha()
      .raw()
      .toBuffer();
    const base = { data: blurred, width: canvas.width, height: canvas.height };
    const mask = Buffer.alloc(canvas.width * canvas.height, 255);
    for (let row = canvas.top; row < canvas.top + photo.height; row++) {
      mask.fill(0, row * canvas.width + canvas.left, row * canvas.width + canvas.left + photo.width);
    }
    const size = { width: canvas.width, height: canvas.height };
    return {
      plan: { sent: size, canvas: size, box: { left: 0, top: 0 }, area: size },
      photo: await encodeRgb(base),
      mask: await pngGrey(mask, canvas.width, canvas.height),
      reference: null,
      base: await pngRgb(base),
    };
  }

  // the photo keeps its own size here; only what is sent is scaled to fit Frameleaf Cloud's 64 MP
  let base = photo;
  let mask: Buffer | null = null;
  let reference: Buffer | null = null;
  if (input.mode === 'transfer') {
    if (!input.reference || !input.referenceMask || !input.placement)
      throw new BadRequestException('Bringing a subject in needs its photo, its subject and where it goes');
    const placed = await placeSubject(photo, input.reference, input.referenceMask, input.placement);
    base = placed.composite;
    mask = placed.blend;
    reference = await encodeRgb(await fitPixels(await rgb(input.reference), CLOUD_GENERATIVE_MAX_PIXELS));
  } else if (input.mask) {
    mask = await grey(input.mask, photo.width, photo.height);
  }
  const size = { width: base.width, height: base.height };
  let box = { left: 0, top: 0 };
  let area = size;
  if (mask) {
    const marked = markedBox(mask, base.width, base.height);
    if (!marked) throw new BadRequestException('The mask marks nothing to change');
    // The area plus a margin is edited at full detail (the local task's `_region`).
    const padX = Math.max(MIN_REGION_MARGIN, Math.round((marked.right - marked.left) * REGION_MARGIN));
    const padY = Math.max(MIN_REGION_MARGIN, Math.round((marked.bottom - marked.top) * REGION_MARGIN));
    box = { left: Math.max(0, marked.left - padX), top: Math.max(0, marked.top - padY) };
    area = {
      width: Math.min(base.width, marked.right + padX) - box.left,
      height: Math.min(base.height, marked.bottom + padY) - box.top,
    };
  }
  const whole = box.left === 0 && box.top === 0 && area.width === size.width && area.height === size.height;
  const areaRaw = whole
    ? base
    : { data: crop(base.data, base.width, 3, box, { ...area, data: Buffer.alloc(0) }), ...area };
  const sentRaw = await fitPixels(areaRaw, CLOUD_GENERATIVE_MAX_PIXELS);
  const sent = { width: sentRaw.width, height: sentRaw.height };
  const sentMask = mask
    ? await sharp(crop(mask, base.width, 1, box, { ...area, data: Buffer.alloc(0) }), {
        raw: { width: area.width, height: area.height, channels: 1 },
      })
        .resize(sent.width, sent.height, { fit: 'fill' })
        .png()
        .toBuffer()
    : null;
  return {
    plan: { sent, canvas: size, box, area },
    photo: await encodeRgb(sentRaw),
    mask: sentMask,
    reference,
    base: await pngRgb(base),
  };
};

/** The longest side the edit model works at (the local task's `MAX_GENERATED_EDGE`). */
const DESKTOP_GENERATIVE_MAX_EDGE = 2048;

/**
 * A generative edit as a connected desktop takes it. A desktop task holds 16 MB, so it is sent only the area that
 * may change, no larger than the model works at; `finish` puts its answer into the full-size picture here.
 */
export const prepareDesktopGenerative = async (input: {
  params: Record<string, unknown>;
  image: Buffer;
  mask?: Buffer;
  reference?: Buffer;
  referenceMask?: Buffer;
}) => {
  const { extend, placement, ...params } = input.params as {
    mode: string;
    extend?: GenerativeExtend;
    placement?: number[];
  };
  const { plan, photo, mask, base } = await prepareCloudGenerative({
    mode: params.mode,
    picture: input.image,
    mask: input.mask,
    extend,
    placement,
    reference: input.reference,
    referenceMask: input.referenceMask,
  });
  const fit = (picture: Buffer) =>
    sharp(picture, { limitInputPixels: 200_000_000 }).resize(DESKTOP_GENERATIVE_MAX_EDGE, DESKTOP_GENERATIVE_MAX_EDGE, {
      fit: 'inside',
      withoutEnlargement: true,
    });
  let box = placement;
  if (placement) {
    // The same place, as fractions of the area sent; kept a hair inside it, where rounding could leave it.
    const x = Math.max(0, (placement[0] * plan.canvas.width - plan.box.left) / plan.area.width);
    const y = Math.max(0, (placement[1] * plan.canvas.height - plan.box.top) / plan.area.height);
    box = [
      x,
      y,
      Math.min((placement[2] * plan.canvas.width) / plan.area.width, 1 - x - 1e-9),
      Math.min((placement[3] * plan.canvas.height) / plan.area.height, 1 - y - 1e-9),
    ];
  }
  return {
    request: {
      // The mask stays here: `finish` keeps every pixel outside it.
      params: { ...params, ...(extend && { extend }), ...(box && { placement: box }) },
      // The desktop makes an Extend's new canvas itself, so it is sent the photo alone.
      image: await fit(extend ? input.image : photo)
        .jpeg({ quality: 95 })
        .toBuffer(),
      ...(input.reference &&
        input.referenceMask && {
          reference: await fit(input.reference).jpeg({ quality: 95 }).toBuffer(),
          referenceMask: await fit(input.referenceMask).png().toBuffer(),
        }),
    },
    finish: async (output: Buffer) => ({
      png: await assembleCloudGenerative({ output, plan, base, mask }),
      ...plan.canvas,
    }),
  };
};

/**
 * A Cloud result at full size: scaled from the working size back to what was sent and laid over the base through the
 * mask, so every pixel the mask keeps is exactly the base's. Answers the master as a PNG.
 */
export const assembleCloudGenerative = async (input: {
  output: Buffer;
  plan: CloudGenerativePlan;
  base: Buffer;
  mask: Buffer | null;
}): Promise<Buffer> => {
  const { plan } = input;
  const { area } = plan;
  const out = await rgb(
    await sharp(input.output, { failOn: 'error', limitInputPixels: 16_384 * 16_384 })
      .resize(area.width, area.height, { fit: 'fill', kernel: 'lanczos3' })
      .png()
      .toBuffer(),
  );
  const base = await rgb(input.base);
  if (base.width !== plan.canvas.width || base.height !== plan.canvas.height)
    throw new Error('The picture kept for this edit changed');
  const mask = input.mask ? await grey(input.mask, area.width, area.height) : null;
  for (let y = 0; y < area.height; y++) {
    for (let x = 0; x < area.width; x++) {
      const alpha = mask ? mask[y * area.width + x] / 255 : 1;
      if (alpha === 0) continue;
      const to = ((plan.box.top + y) * base.width + plan.box.left + x) * 3;
      const from = (y * area.width + x) * 3;
      for (let c = 0; c < 3; c++) {
        base.data[to + c] = Math.round(out.data[from + c] * alpha + base.data[to + c] * (1 - alpha));
      }
    }
  }
  return pngRgb(base);
};

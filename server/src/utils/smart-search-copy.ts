import { createHash } from 'node:crypto';

/**
 * The copy of the smart search index a phone keeps, so it can rank photos itself.
 *
 * Each photo's numbers are sent as signed bytes. Every position has its own step (`scale`), shared by all photos:
 * a few positions are far larger than the rest, and one step for a whole photo loses the small ones. Vectors are
 * made unit length first, so on the phone a cosine distance is one minus a plain sum of products.
 */
export const SCALE_SAMPLE = 1000;
/** Photos past the sample can be larger than anything in it. */
const SCALE_HEADROOM = 1.25;
const BYTE_MAX = 127;

export type SmartSearchScale = { index: string; sampled: number; scale: number[] };

export const unitVector = (vector: number[]): number[] => {
  const length = Math.hypot(...vector);
  return length > 0 ? vector.map((value) => value / length) : vector;
};

export const parseVector = (embedding: string): number[] => unitVector(JSON.parse(embedding) as number[]);

/** The step of each position, in full float32 precision so that what is hashed is what a phone reads. */
export const measureScale = (vectors: number[][]): number[] =>
  (vectors[0] ?? []).map((_, position) => {
    let largest = 0;
    for (const vector of vectors) {
      largest = Math.max(largest, Math.abs(vector[position]));
    }
    return Math.fround((largest * SCALE_HEADROOM || 1) / BYTE_MAX);
  });

export const toBytes = (vectors: number[][], scale: number[]): Buffer => {
  const bytes = Buffer.alloc(vectors.length * scale.length);
  for (const [row, vector] of vectors.entries()) {
    for (const [position, step] of scale.entries()) {
      const value = Math.max(-BYTE_MAX, Math.min(BYTE_MAX, Math.round(vector[position] / step)));
      bytes.writeInt8(value, row * scale.length + position);
    }
  }
  return bytes;
};

/** A scale measured on a small library is measured again once the library has doubled, until the sample is full. */
export const isScaleCurrent = (stored: SmartSearchScale | null, index: string, available: number) =>
  !!stored &&
  stored.index === index &&
  stored.sampled > 0 &&
  (stored.sampled >= SCALE_SAMPLE || available < stored.sampled * 2);

/**
 * Numbers with different identities never compare: another model, another index, or other steps. Other Locked rules
 * (`rules`) start a copy again too: photos a rule hid are behind its cursor, and lifting the rule changes none of them.
 */
export const copyIdentity = (index: string, scale: number[], rules: object = {}) =>
  createHash('sha256')
    .update(JSON.stringify([1, index, scale, rules]))
    .digest('hex')
    .slice(0, 32);

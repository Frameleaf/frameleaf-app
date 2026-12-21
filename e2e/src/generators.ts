import { PNG } from 'pngjs';

const CHANNEL_LIMIT = 255;
const TOTAL_COLORS = CHANNEL_LIMIT ** 3;

const encodeSolidPng = (red: number, green: number, blue: number, width: number, height: number): Buffer => {
  const bitmap = new PNG({ width, height });
  const pixelCount = width * height;
  for (let px = 0; px < pixelCount; px++) {
    const offset = px * 4;
    bitmap.data[offset] = red;
    bitmap.data[offset + 1] = green;
    bitmap.data[offset + 2] = blue;
    bitmap.data[offset + 3] = 255;
  }
  return PNG.sync.write(bitmap);
};

const createRgbSequence = () => {
  let colorCursor = 0;
  return (): readonly [number, number, number] => {
    if (colorCursor >= TOTAL_COLORS) {
      throw new Error('Ran out of random asset data');
    }
    const index = colorCursor++;
    const blue = index % CHANNEL_LIMIT;
    const green = Math.floor(index / CHANNEL_LIMIT) % CHANNEL_LIMIT;
    const red = Math.floor(index / (CHANNEL_LIMIT * CHANNEL_LIMIT));
    return [red, green, blue] as const;
  };
};

const nextRgbTriple = createRgbSequence();

export const makeRandomImage = (width = 1, height = 1): Buffer => {
  const [red, green, blue] = nextRgbTriple();
  return encodeSolidPng(red, green, blue, width, height);
};

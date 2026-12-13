import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fillRegion, writePdf } from 'src/utils/print-render.js';

describe('fillRegion', () => {
  // The same photo, paper and crop as the web's `cropFrame` test: what the buyer sees is what is printed.
  it('places the crop in percent of the room left beside it', () => {
    const photo = { width: 3000, height: 2000 };
    const square = { width: 1000, height: 1000 };
    const region = (x: number) => fillRegion(photo, square, { fit: 'fill', turn: 0, x, y: 50 });
    expect(region(0)).toEqual({ left: 0, top: 0, width: 2000, height: 2000 });
    expect(region(20)).toEqual({ left: 200, top: 0, width: 2000, height: 2000 });
    expect(region(100)).toEqual({ left: 1000, top: 0, width: 2000, height: 2000 });
  });
});

describe('writePdf', () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'print-render-'));
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  it('leaves no file behind when drawing fails', async () => {
    const draw = () => Promise.reject(new Error('A photo could not be read'));
    await expect(writePdf(join(folder, 'book.pdf'), 'Book', 100, 100, draw)).rejects.toThrow('could not be read');
    expect(await readdir(folder)).toEqual([]);
  });
});

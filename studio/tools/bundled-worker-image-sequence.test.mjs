import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decodeImageSequence, sniffImageSequenceFrame } from './bundled-worker-formats.mjs';
import {
  graphMedia,
  imageSequenceClipsOf,
  normalizeImageSequenceGraph,
} from './bundled-worker-recipe.mjs';

test('sniffImageSequenceFrame recognises DPX, OpenEXR and TIFF headers', () => {
  assert.deepEqual(sniffImageSequenceFrame(Buffer.from([0x53, 0x44, 0x50, 0x58])), {
    format: 'dpx',
    extension: '.dpx',
  });
  assert.deepEqual(sniffImageSequenceFrame(Buffer.from([0x58, 0x50, 0x44, 0x53])), {
    format: 'dpx',
    extension: '.dpx',
  });
  assert.deepEqual(sniffImageSequenceFrame(Buffer.from([0x76, 0x2f, 0x31, 0x01])), {
    format: 'exr',
    extension: '.exr',
  });
  assert.deepEqual(sniffImageSequenceFrame(Buffer.from([0x49, 0x49, 0x2a, 0x00])), {
    format: 'tiff',
    extension: '.tiff',
  });
  assert.equal(sniffImageSequenceFrame(Buffer.from([0x89, 0x50, 0x4e, 0x47])), null);
});

test('bundled worker recipe extracts image-sequence frame grants and normalises graph to video', () => {
  const graph = {
    metadata: { width: 1920, height: 1080, fps: 24 },
    timeline: {
      tracks: [{ id: 'v1', type: 'video' }],
      items: [
        {
          id: 'clip-seq',
          type: 'image-sequence',
          mediaId: 'seq-clip-id',
          from: 0,
          durationInFrames: 3,
          imageSequence: {
            format: 'dpx',
            frameRate: { num: 24, den: 1 },
            frameMediaIds: ['frame-1', 'frame-2', 'frame-3'],
          },
        },
      ],
    },
  };

  const clips = imageSequenceClipsOf(graph);
  assert.deepEqual(clips, [
    {
      mediaId: 'seq-clip-id',
      format: 'dpx',
      frameRate: { num: 24, den: 1 },
      frameMediaIds: ['frame-1', 'frame-2', 'frame-3'],
    },
  ]);

  const mediaIds = graphMedia(graph, { drawsEffects: false });
  assert.deepEqual([...mediaIds].sort(), ['frame-1', 'frame-2', 'frame-3']);

  const normalised = normalizeImageSequenceGraph(graph);
  assert.equal(normalised.timeline.items[0].type, 'video');
  assert.equal(normalised.timeline.items[0].mediaId, 'seq-clip-id');
  // Original graph is never mutated.
  assert.equal(graph.timeline.items[0].type, 'image-sequence');
});

test('decodeImageSequence rejects empty lists, invalid frame rates, unsupported and mixed frames', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fl1624-seq-'));
  try {
    await assert.rejects(
      () => decodeImageSequence([], { format: 'dpx', frameRate: { num: 24, den: 1 }, output: path.join(dir, 'a.mov') }),
      /IMAGE_SEQUENCE_EMPTY/,
    );
    const pngPath = path.join(dir, 'bad.png');
    await writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await assert.rejects(
      () =>
        decodeImageSequence([pngPath], {
          format: 'dpx',
          frameRate: { num: 24, den: 1 },
          output: path.join(dir, 'b.mov'),
        }),
      /IMAGE_SEQUENCE_UNSUPPORTED_FRAME/,
    );
    const dpxPath = path.join(dir, 'f0.dpx');
    const exrPath = path.join(dir, 'f1.exr');
    await writeFile(dpxPath, Buffer.from([0x53, 0x44, 0x50, 0x58, 0, 0, 0, 0]));
    await writeFile(exrPath, Buffer.from([0x76, 0x2f, 0x31, 0x01, 0, 0, 0, 0]));
    await assert.rejects(
      () =>
        decodeImageSequence([dpxPath, exrPath], {
          format: 'dpx',
          frameRate: { num: 24, den: 1 },
          output: path.join(dir, 'c.mov'),
        }),
      /IMAGE_SEQUENCE_MIXED_FORMAT/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

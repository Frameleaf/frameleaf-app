import { describe, expect, it } from 'vitest';
import {
  buildImageSequenceFfmpegArgs,
  buildImageSequencePreviewFrameArgs,
  groupImageSequenceFiles,
  isValidImageSequenceFrameRate,
  parseImageSequenceFileName,
  parseImageSequenceManifest,
  sniffImageSequenceFrame,
} from 'src/utils/studio-image-sequence.js';
import {
  STUDIO_IMPORT_MAX_BYTES,
  STUDIO_IMPORT_RESUMABLE_MAX_BYTES,
  sniffStudioImport,
} from 'src/utils/studio-imports.js';

describe('studio-image-sequence', () => {
  it('sniffs DPX (BE/LE), OpenEXR, and TIFF (classic & BigTIFF) magic bytes', () => {
    expect(sniffImageSequenceFrame(new Uint8Array([0x53, 0x44, 0x50, 0x58, 0, 0]))).toEqual({
      format: 'dpx',
      contentType: 'image/x-dpx',
      extension: '.dpx',
    });
    expect(sniffImageSequenceFrame(new Uint8Array([0x58, 0x50, 0x44, 0x53, 0, 0]))).toEqual({
      format: 'dpx',
      contentType: 'image/x-dpx',
      extension: '.dpx',
    });
    expect(sniffImageSequenceFrame(new Uint8Array([0x76, 0x2f, 0x31, 0x01, 2, 0]))).toEqual({
      format: 'exr',
      contentType: 'image/x-exr',
      extension: '.exr',
    });
    expect(sniffImageSequenceFrame(new Uint8Array([0x49, 0x49, 0x2a, 0x00]))).toEqual({
      format: 'tiff',
      contentType: 'image/tiff',
      extension: '.tiff',
    });
    expect(sniffImageSequenceFrame(new Uint8Array([0x4d, 0x4d, 0x00, 0x2a]))).toEqual({
      format: 'tiff',
      contentType: 'image/tiff',
      extension: '.tiff',
    });
    expect(sniffImageSequenceFrame(new Uint8Array([0x49, 0x49, 0x2b, 0x00]))).toEqual({
      format: 'tiff',
      contentType: 'image/tiff',
      extension: '.tiff',
    });
    expect(sniffImageSequenceFrame(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
  });

  it('integrates DPX, EXR, and TIFF sniffing into sniffStudioImport and raises resumable cap above 2 GiB', () => {
    const dpx = new Uint8Array(64);
    dpx.set([0x53, 0x44, 0x50, 0x58]);
    expect(sniffStudioImport(dpx, undefined)).toEqual({
      contentType: 'image/x-dpx',
      kind: 'image',
      extension: '.dpx',
    });

    const exr = new Uint8Array(64);
    exr.set([0x76, 0x2f, 0x31, 0x01]);
    expect(sniffStudioImport(exr, undefined)).toEqual({
      contentType: 'image/x-exr',
      kind: 'image',
      extension: '.exr',
    });

    const tiff = new Uint8Array(64);
    tiff.set([0x49, 0x49, 0x2a, 0x00]);
    expect(sniffStudioImport(tiff, undefined)).toEqual({
      contentType: 'image/tiff',
      kind: 'image',
      extension: '.tiff',
    });

    expect(STUDIO_IMPORT_MAX_BYTES).toBe(2 * 1024 * 1024 * 1024);
    expect(STUDIO_IMPORT_RESUMABLE_MAX_BYTES).toBeGreaterThan(STUDIO_IMPORT_MAX_BYTES);
  });

  it('parses numbered DPX, EXR, and TIFF filenames and rejects non-sequence files', () => {
    expect(parseImageSequenceFileName('shot_01.0001.dpx')).toEqual({
      prefix: 'shot_01.',
      frameNumber: 1,
      padding: 4,
      extension: '.dpx',
      format: 'dpx',
    });
    expect(parseImageSequenceFileName('render_0042.EXR')).toEqual({
      prefix: 'render_',
      frameNumber: 42,
      padding: 4,
      extension: '.exr',
      format: 'exr',
    });
    expect(parseImageSequenceFileName('scan_10.tif')).toEqual({
      prefix: 'scan_',
      frameNumber: 10,
      padding: 0,
      extension: '.tif',
      format: 'tiff',
    });
    expect(parseImageSequenceFileName('still.png')).toBeNull();
    expect(parseImageSequenceFileName('plate.dpx')).toBeNull();
  });

  it('groups numbered frames into sorted sequences, detects missing frames, and computes duration', () => {
    const result = groupImageSequenceFiles(
      [
        { id: 'f3', fileName: 'A001_0003.dpx' },
        { id: 'f1', fileName: 'A001_0001.dpx' },
        { id: 'f4', fileName: 'A001_0004.dpx' },
        { id: 'other', fileName: 'notes.txt' },
      ],
      { num: 24, den: 1 },
    );

    expect(result.unmatched).toEqual([{ id: 'other', fileName: 'notes.txt' }]);
    expect(result.sequences).toHaveLength(1);
    expect(result.sequences[0]).toMatchObject({
      prefix: 'A001_',
      format: 'dpx',
      extension: '.dpx',
      padding: 4,
      startFrame: 1,
      endFrame: 4,
      frameCount: 3,
      missingFrames: [2],
      durationSeconds: 3 / 24,
    });
    expect(result.sequences[0].frames.map((frame) => frame.id)).toEqual(['f1', 'f3', 'f4']);
  });

  it('rejects duplicate frame numbers and invalid frame rates', () => {
    expect(() =>
      groupImageSequenceFiles([
        { id: 'a', fileName: 'shot_0001.exr' },
        { id: 'b', fileName: 'shot_0001.exr' },
      ]),
    ).toThrow(/Duplicate frame number/);

    expect(isValidImageSequenceFrameRate({ num: 24_000, den: 1001 })).toBe(true);
    expect(isValidImageSequenceFrameRate({ num: 0, den: 1 })).toBe(false);
    expect(isValidImageSequenceFrameRate({ num: 300, den: 1 })).toBe(false);
  });

  it('builds deterministic FFmpeg arguments for sequence decode and single-frame preview', () => {
    const exrArgs = buildImageSequenceFfmpegArgs({
      inputPattern: '/tmp/seq/frame_%06d.exr',
      outputPath: '/tmp/seq/out.mov',
      format: 'exr',
      frameRate: { num: 24_000, den: 1001 },
    });
    expect(exrArgs).toContain('-apply_trc');
    expect(exrArgs).toContain('iec61966_2_1');
    expect(exrArgs).toContain('-framerate');
    expect(exrArgs).toContain('24000/1001');
    expect(exrArgs).toContain('yuv420p10le');

    const tiffArgs = buildImageSequenceFfmpegArgs({
      inputPattern: '/tmp/seq/frame_%06d.tiff',
      outputPath: '/tmp/seq/out.mov',
      format: 'tiff',
      frameRate: { num: 25, den: 1 },
    });
    expect(tiffArgs).not.toContain('-apply_trc');
    expect(tiffArgs).toContain('yuv420p');
    expect(tiffArgs).toContain('25/1');

    const previewArgs = buildImageSequencePreviewFrameArgs({
      framePath: '/tmp/seq/frame_000001.exr',
      outputPath: '/tmp/seq/preview.png',
      format: 'exr',
      width: 640,
      height: 360,
    });
    expect(previewArgs).toContain('-apply_trc');
    expect(previewArgs).toContain('-frames:v');
    expect(previewArgs).toContain('scale=640:360:force_original_aspect_ratio=decrease');
  });

  it('validates and sorts image-sequence manifests', () => {
    const parsed = parseImageSequenceManifest({
      version: 1,
      format: 'dpx',
      frameRate: { num: 24, den: 1 },
      frames: [
        { frameNumber: 1002, importId: 'id-2' },
        { frameNumber: 1001, importId: 'id-1' },
      ],
    });
    expect(parsed.startFrame).toBe(1001);
    expect(parsed.frameCount).toBe(2);
    expect(parsed.frames.map((frame) => frame.importId)).toEqual(['id-1', 'id-2']);
  });
});

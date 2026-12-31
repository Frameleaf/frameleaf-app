import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Timeline } from 'src/utils/studio-interchange/model.js';
import { applyStandInsToGraph, mapInterchangeTimeline } from 'src/utils/studio-interchange/map.js';
import {
  CLOSE_MATCH_THRESHOLD,
  compareClipWithMovie,
  compareTimelineWithMovie,
  extractStandInClip,
  parseSsimScore,
} from 'src/utils/studio-interchange/match-check.js';
import { detectClosedEngine } from 'src/utils/studio-interchange/readers/common.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

describe('FL-1565 match check and stand-ins', () => {
  describe('detectClosedEngine', () => {
    it('identifies After Effects, Fusion, Motion templates, and third-party plug-ins', () => {
      expect(detectClosedEngine({ key: '/proj/Intro.aep' })).toBe('After Effects composition');
      expect(detectClosedEngine({ name: 'Fusion Comp 1' })).toBe('Fusion composition');
      expect(detectClosedEngine({ key: '/templates/LowerThird.mogrt' })).toBe('Motion template');
      expect(detectClosedEngine({ effects: [{ name: 'Boris FX', fromPlugin: true }] })).toBe('Boris FX plug-in');
      expect(detectClosedEngine({ effects: [{ name: 'Gaussian Blur' }] })).toBeUndefined();
    });
  });

  describe('parseSsimScore', () => {
    it('parses ffmpeg ssim summary lines into 0..100 scores', () => {
      expect(parseSsimScore('[Parsed_ssim_4 @ 0x1] SSIM Y:0.950000 U:0.960000 V:0.960000 All:0.953210 (13.30)')).toBe(
        95,
      );
      expect(parseSsimScore('SSIM Y:1.000000 All:1.000000 (inf)')).toBe(100);
      expect(parseSsimScore('SSIM All:inf')).toBe(100);
      expect(parseSsimScore('no ssim output here')).toBeNull();
    });
  });

  describe('applyStandInsToGraph', () => {
    it('places stand-in on top track, switches off original underneath, and updates notes', () => {
      const timeline: Timeline = {
        name: 'Summer',
        rate: { num: 24, den: 1 },
        canvas: { width: 1920, height: 1080 },
        tracks: [
          {
            kind: 'video',
            name: 'V1',
            children: [
              {
                type: 'clip',
                name: 'Light leak',
                sourceRange: { startTime: { value: 0, rate: 24 }, duration: { value: 48, rate: 24 } },
                mediaReference: { kind: 'external', key: '/clips/light.mov', name: 'light.mov' },
                frameleaf: { effects: [{ name: 'Boris FX', fromPlugin: true }] },
              },
            ],
          },
        ],
      };

      const mapped = mapInterchangeTimeline(timeline, {
        source: 'premiere',
        seed: 'test-standin',
        now: 1000,
        fonts: new Set(['Inter']),
        resolveMedia: () => ({
          assetId: '00000000-0000-4000-8000-000000000001',
          kind: 'video',
          width: 1920,
          height: 1080,
          fps: 24,
          frameCount: 120,
          durationSeconds: 5,
        }),
      });

      expect(mapped.standInCandidates).toHaveLength(1);
      expect(mapped.standInCandidates[0].what).toBe('Boris FX plug-in');

      const applied = applyStandInsToGraph(
        mapped.graph,
        mapped.losses,
        [
          {
            candidate: mapped.standInCandidates[0],
            assetId: '00000000-0000-4000-8000-000000000099',
            width: 1920,
            height: 1080,
          },
        ],
        'test-standin',
      );

      expect(applied.graph.timeline.tracks[0].name).toBe('Stand-ins');
      expect(applied.graph.timeline.tracks[0].order).toBe(0);
      expect(applied.graph.timeline.tracks[1].order).toBe(1);

      const original = applied.graph.timeline.items.find(
        (item) => item.mediaId === '00000000-0000-4000-8000-000000000001',
      );
      expect(original?.muted).toBe(true);
      expect((original?.transform as { opacity?: number })?.opacity).toBe(0);

      const standIn = applied.graph.timeline.items.find(
        (item) => item.mediaId === '00000000-0000-4000-8000-000000000099',
      );
      expect(standIn?.trackId).toBe(applied.graph.timeline.tracks[0].id);
      expect(standIn?.from).toBe(0);
      expect(standIn?.durationInFrames).toBe(48);

      expect(applied.losses).toEqual([
        expect.objectContaining({
          code: 'stand-in',
          clip: 'light.mov',
          what: 'Boris FX plug-in',
          at: 0,
        }),
      ]);
    });
  });

  describe('compareTimelineWithMovie', () => {
    it('classifies close matches, low matches with reasons, and stand-ins', async () => {
      const result = await compareTimelineWithMovie({
        movieName: 'Summer (export).mp4',
        moviePath: '/tmp/movie.mp4',
        fps: 24,
        items: [
          {
            id: '1',
            trackId: 't1',
            from: 0,
            durationInFrames: 48,
            type: 'video',
            label: 'Close.mov',
            mediaId: 'a1',
            sourceStart: 0,
            sourceFps: 24,
          },
          {
            id: '2',
            trackId: 't1',
            from: 48,
            durationInFrames: 48,
            type: 'video',
            label: 'Graded.mov',
            mediaId: 'a2',
            sourceStart: 0,
            sourceFps: 24,
          },
          {
            id: '3',
            trackId: 't0',
            from: 96,
            durationInFrames: 24,
            type: 'video',
            label: 'Intro logo',
            mediaId: 'standin-1',
            sourceStart: 0,
            sourceFps: 24,
          },
          // Switched-off original underneath stand-in: skipped from comparison count
          {
            id: '4',
            trackId: 't1',
            from: 96,
            durationInFrames: 24,
            type: 'video',
            label: 'Intro logo',
            mediaId: 'orig-1',
            muted: true,
            transform: { opacity: 0 },
          },
        ],
        losses: [
          {
            code: 'grade-approximated',
            clip: 'Graded.mov',
            what: 'ASC CDL',
            became: 'Colour wheels',
            at: 48,
          },
        ],
        standIns: [{ clip: 'Intro logo', atSeconds: 4, what: 'After Effects composition' }],
        standInAssetIds: new Set(['standin-1']),
        assetPaths: new Map([
          ['a1', '/tmp/a1.mp4'],
          ['a2', '/tmp/a2.mp4'],
        ]),
        compareClip: (_movie, clip) => Promise.resolve(clip === '/tmp/a1.mp4' ? 99 : 88),
      });

      expect(result.clips).toBe(3);
      expect(result.close).toBe(2);
      expect(result.low).toEqual([{ clip: 'Graded.mov', atSeconds: 2, score: 88, reasonCode: 'grade-approximated' }]);
      expect(result.standIns).toEqual([{ clip: 'Intro logo', atSeconds: 4, what: 'After Effects composition' }]);
    });
  });

  it.skipIf(!hasFfmpeg)(
    'extracts a stand-in and measures high SSIM against the same movie with real ffmpeg',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'fl-1565-'));
      try {
        const movie = join(dir, 'movie.mp4');
        const standIn = join(dir, 'standin.mp4');
        const gen = spawnSync('ffmpeg', [
          '-v',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'testsrc=duration=2:size=320x180:rate=24',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          movie,
        ]);
        expect(gen.status).toBe(0);

        const dims = await extractStandInClip(movie, 0.5, 1, standIn);
        expect(dims).toEqual({ width: 320, height: 180 });

        const score = await compareClipWithMovie(movie, standIn, {
          atSeconds: 0.5,
          durationSeconds: 1,
          sourceStartSeconds: 0,
          isImage: false,
        });
        expect(score).not.toBeNull();
        expect(score!).toBeGreaterThanOrEqual(CLOSE_MATCH_THRESHOLD);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { defaultFrameSettings, mergeFrameSettings, parseFrameSources } from 'src/dtos/frame.dto.js';
import {
  FrameService,
  decodeFrameCursor,
  encodeFrameCursor,
  frameReason,
  frameScore,
  normalizePairCode,
  pickFramePage,
} from 'src/services/frame.service.js';
import { FRAMES_SETTINGS_KEY } from 'src/types.js';
import { newAccessRepositoryMock } from 'test/repositories/access.repository.mock.js';

const DAY = new Date('2026-12-10');
let next = 0;
const candidate = (over: Partial<Parameters<typeof frameScore>[0]> = {}) => ({
  id: `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}`,
  localDateTime: new Date('2024-06-10T12:00:00.000Z'),
  width: 4000,
  height: 3000,
  exifImageWidth: null,
  exifImageHeight: null,
  orientation: null,
  city: null,
  state: null,
  country: null,
  score: 0.5,
  inMemory: false,
  hasNamedFace: false,
  isFavorite: false,
  ...over,
});

describe('frame feed (FL-815)', () => {
  it('ranks by score, a named person, recency and anniversaries', () => {
    const plain = candidate();
    expect(frameScore(candidate({ score: 0.9 }), DAY)).toBeGreaterThan(frameScore(plain, DAY));
    expect(frameScore(candidate({ hasNamedFace: true }), DAY)).toBeCloseTo(frameScore(plain, DAY) + 0.25);
    expect(frameScore(candidate({ inMemory: true }), DAY)).toBeCloseTo(frameScore(plain, DAY) + 0.1);
    expect(frameScore(candidate({ localDateTime: new Date('2026-06-10T12:00:00.000Z') }), DAY)).toBeGreaterThan(
      frameScore(plain, DAY),
    );
    // on this day two years ago, and across New Year
    const before = frameScore(candidate({ localDateTime: new Date('2024-12-01T12:00:00.000Z') }), DAY);
    expect(frameScore(candidate({ localDateTime: new Date('2024-12-11T12:00:00.000Z') }), DAY)).toBeGreaterThan(
      before + 0.15,
    );
    expect(
      frameScore(candidate({ localDateTime: new Date('2024-01-01T12:00:00.000Z') }), new Date('2026-12-31')),
    ).toBeGreaterThan(
      frameScore(candidate({ localDateTime: new Date('2024-01-10T12:00:00.000Z') }), new Date('2026-12-31')) + 0.15,
    );
  });

  it('shows the best photo of a ten-minute burst first, its other shots last, and spreads a day out', () => {
    const at = (time: string, score: number) => candidate({ localDateTime: new Date(time), score });
    const burst = [at('2024-06-10T12:00:00.000Z', 0.9), at('2024-06-10T12:05:00.000Z', 0.8)];
    const sameDay = [
      at('2024-06-10T13:00:00.000Z', 0.7),
      at('2024-06-10T14:00:00.000Z', 0.6),
      at('2024-06-10T15:00:00.000Z', 0.5),
    ];
    const other = at('2024-06-11T12:00:00.000Z', 0.1);
    const page = pickFramePage([...burst, ...sameDay, other], DAY);
    // the second shot of the burst waits for the end of the page; the other day goes between two of the same day
    expect(page.map(({ id }) => id)).toEqual([
      burst[0].id,
      other.id,
      sameDay[0].id,
      sameDay[1].id,
      sameDay[2].id,
      burst[1].id,
    ]);
  });

  it('never leaves out a photo, even when a whole page is one burst', () => {
    const shots = Array.from({ length: 50 }, (_, i) =>
      candidate({ localDateTime: new Date(Date.UTC(2024, 5, 10, 12, 0, i)), score: Math.random() }),
    );
    expect(new Set(pickFramePage(shots, DAY).map(({ id }) => id))).toEqual(new Set(shots.map(({ id }) => id)));
  });

  it('round-trips a cursor and refuses a made-up one', () => {
    const cursor = { phase: 'scored' as const, after: { score: 0.1234, id: candidate().id } };
    expect(decodeFrameCursor(encodeFrameCursor(cursor))).toEqual(cursor);
    expect(decodeFrameCursor(encodeFrameCursor({ phase: 'unscored' }))).toEqual({ phase: 'unscored' });
    for (const bad of [
      '',
      'nope',
      Buffer.from('["s",1,"x"]').toString('base64url'),
      Buffer.from('["x",null,null]').toString('base64url'),
    ]) {
      expect(() => decodeFrameCursor(bad)).toThrow(BadRequestException);
    }
  });

  it('reads sources', () => {
    const id = candidate().id;
    expect(parseFrameSources('')).toEqual({ highlights: true, memories: false, albumIds: [], personIds: [] });
    expect(parseFrameSources(`memories, album:${id},person:${id}`)).toEqual({
      highlights: false,
      memories: true,
      albumIds: [id],
      personIds: [id],
    });
    for (const bad of ['videos', 'album:1', `album:${id}:x`, 'highlights:1']) {
      expect(parseFrameSources(bad)).toBeUndefined();
    }
  });
});

describe('frame pairing and reasons (FL-858)', () => {
  const all = { highlights: true, memories: true, albumIds: [], personIds: [] };
  const albumsOnly = { highlights: false, memories: false, albumIds: [], personIds: [] };

  it('says why a photo was chosen', () => {
    expect(frameReason(candidate({ localDateTime: new Date('2023-12-11T12:00:00.000Z') }), DAY, all)).toBe(
      'On this day, 3 years ago',
    );
    expect(frameReason(candidate({ localDateTime: new Date('2025-12-09T12:00:00.000Z') }), DAY, all)).toBe(
      'On this day, 1 year ago',
    );
    expect(frameReason(candidate({ inMemory: true }), DAY, all)).toBe('From Memories');
    expect(frameReason(candidate(), DAY, all)).toBe('From Highlights');
    expect(frameReason(candidate(), DAY, albumsOnly)).toBeUndefined();
  });

  it('reads a code however it was typed', () => {
    expect(normalizePairCode(' k7m-2qx ')).toBe('K7M2QX');
  });
});

describe('household frame settings (FL-2021)', () => {
  const userId = '00000000-0000-4000-8000-0000000000f1';
  const albumId = '00000000-0000-4000-8000-0000000000a1';
  const otherAlbumId = '00000000-0000-4000-8000-0000000000a2';
  const setup = (saved: unknown = null) => {
    const access = newAccessRepositoryMock();
    access.album.checkOwnerAccess.mockImplementation((_, ids: Set<string>) =>
      Promise.resolve(new Set([...ids].filter((id) => id === albumId))),
    );
    const frameRepository = { getCandidates: vi.fn().mockResolvedValue([]), getDeviceByToken: vi.fn() };
    const systemMetadataRepository = { get: vi.fn().mockResolvedValue(saved), set: vi.fn() };
    const userRepository = { getMetadata: vi.fn().mockResolvedValue([]) };
    const sut = new FrameService(
      frameRepository as never,
      access as never,
      userRepository as never,
      {} as never,
      systemMetadataRepository as never,
    );
    return { sut, frameRepository, systemMetadataRepository };
  };
  const auth = (over: Partial<AuthDto['user']> = {}) =>
    ({ user: { id: userId, isAdmin: false, ...over }, session: { id: 'session' } }) as AuthDto;
  const withAlbums = (albumIds: string[]) => {
    const settings = defaultFrameSettings();
    return { ...settings, sources: { ...settings.sources, albumIds } };
  };

  it('has the approved defaults and keeps them under what was saved', () => {
    expect(defaultFrameSettings()).toEqual({
      sources: { highlights: true, memories: true, albumIds: [], personIds: [] },
      skips: { videos: true, blurryAndNearCopies: true, archived: true, sharedWithYou: false, unnamedPeople: false },
      look: {
        intervalSeconds: 60,
        clock: 'time',
        captions: true,
        twoUp: true,
        night: { enabled: true, from: '23:00', until: '07:00', mode: 'off' },
        depthMotion: true,
      },
    });
    const merged = mergeFrameSettings({ skips: { archived: false }, look: { night: { mode: 'dim' } } });
    expect(merged.skips).toEqual({ ...defaultFrameSettings().skips, archived: false });
    expect(merged.look.night).toEqual({ enabled: true, from: '23:00', until: '07:00', mode: 'dim' });
  });

  it('reads the saved settings', async () => {
    const { sut } = setup({ look: { intervalSeconds: 300 } });
    await expect(sut.getSettings()).resolves.toMatchObject({ look: { intervalSeconds: 300, clock: 'time' } });
  });

  it('lets administrators and adults change them, not child or guest accounts', async () => {
    const settings = withAlbums([albumId]);
    for (const [user, allowed] of [
      [{}, true],
      [{ accountKind: 'standard' }, true],
      [{ isAdmin: true, accountKind: 'guest' }, true],
      [{ accountKind: 'child' }, false],
      [{ accountKind: 'guest' }, false],
    ] as const) {
      const { sut, systemMetadataRepository } = setup();
      const result = sut.updateSettings(auth(user), settings);
      if (allowed) {
        await expect(result).resolves.toEqual(settings);
        expect(systemMetadataRepository.set).toHaveBeenCalledWith(FRAMES_SETTINGS_KEY, settings);
      } else {
        await expect(result).rejects.toThrow(ForbiddenException);
        expect(systemMetadataRepository.set).not.toHaveBeenCalled();
      }
    }
  });

  it('refuses an album the person cannot open', async () => {
    const { sut, systemMetadataRepository } = setup();
    await expect(sut.updateSettings(auth(), withAlbums([otherAlbumId]))).rejects.toThrow(BadRequestException);
    expect(systemMetadataRepository.set).not.toHaveBeenCalled();
  });

  it('keeps an album another adult chose when this one changes something else', async () => {
    const { sut, systemMetadataRepository } = setup(withAlbums([otherAlbumId]));
    const settings = withAlbums([otherAlbumId, albumId]);
    await expect(sut.updateSettings(auth(), settings)).resolves.toEqual(settings);
    expect(systemMetadataRepository.set).toHaveBeenCalledWith(FRAMES_SETTINGS_KEY, settings);
  });

  it('feeds the household sources and skips when no sources are passed, minus albums the viewer cannot open', async () => {
    const { sut, frameRepository } = setup({
      sources: { highlights: false, memories: true, albumIds: [albumId, otherAlbumId], personIds: [] },
      skips: { archived: false, sharedWithYou: true },
    });
    await sut.getFeed(auth(), {});
    expect(frameRepository.getCandidates).toHaveBeenCalledWith(
      expect.objectContaining({
        sources: { highlights: false, memories: true, albumIds: [albumId], personIds: [] },
        skips: expect.objectContaining({ archived: false, sharedWithYou: true, unnamedPeople: false }),
      }),
    );
  });

  it('tells a paired frame how to look, and nothing to a token that never paired', async () => {
    const { sut, frameRepository } = setup({ look: { intervalSeconds: 300 } });
    frameRepository.getDeviceByToken.mockResolvedValueOnce({
      id: 'frame',
      ownerId: userId,
      sources: {},
      revokedAt: null,
    });
    await expect(sut.getDeviceLook('token', null)).resolves.toEqual({
      ...defaultFrameSettings().look,
      intervalSeconds: 300,
    });
    await expect(sut.getDeviceLook('nope', null)).rejects.toThrow(UnauthorizedException);
    // whoever paired it can no longer sign in, so their library is no longer shown
    const ended = {
      id: 'frame',
      ownerId: userId,
      sources: {},
      revokedAt: null,
      accessEndsAt: new Date(Date.now() - 1),
    };
    frameRepository.getDeviceByToken.mockResolvedValueOnce(ended);
    await expect(sut.getDeviceLook('token', null)).rejects.toMatchObject({
      status: 403,
      response: { code: 'frame_access_ended' },
    });
  });

  it('gives a paired frame with no sources of its own the household mix, and keeps its own otherwise', async () => {
    const { sut, frameRepository } = setup({ sources: { highlights: false, memories: true } });
    const device = (sources: object) =>
      frameRepository.getDeviceByToken.mockResolvedValue({ id: 'frame', ownerId: userId, sources, revokedAt: null });

    device({});
    await sut.getDeviceFeed('token', null);
    expect(frameRepository.getCandidates).toHaveBeenLastCalledWith(
      expect.objectContaining({ sources: { highlights: false, memories: true, albumIds: [], personIds: [] } }),
    );

    device({ highlights: true, memories: false, albumIds: [], personIds: [] });
    await sut.getDeviceFeed('token', null);
    expect(frameRepository.getCandidates).toHaveBeenLastCalledWith(
      expect.objectContaining({ sources: { highlights: true, memories: false, albumIds: [], personIds: [] } }),
    );
  });
});

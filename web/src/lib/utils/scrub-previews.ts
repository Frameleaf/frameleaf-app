/**
 * FL-650: the seek bar's preview thumbnails come from the video's filmstrip, made ahead of time by
 * the AssetWarmFilmstrip job (server/src/utils/studio-media.ts PLAYER_FILMSTRIP). The player reads
 * the tile for a time with `filmstripFrameAt` (`$lib/frameleaf/video-controls`).
 */
export const PLAYER_FILMSTRIP = { count: 120, height: 180 } as const;

import { Kysely } from 'kysely';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { AssetType } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { withAudioStream, withVideoFormat, withVideoPackets, withVideoStream } from 'src/utils/database.js';
import { eiffelTower, train, waterfall } from 'test/fixtures/media.stub.js';
import { ExifTestContext, testAssetsDir } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const PINNED_FFMPEG_PATTERN = /version (?:n)?8\.1\.3/;
const VIDEO_FIXTURES = [eiffelTower, waterfall, train];

function detectFfprobeSkipReason(): string | null {
  let versionOutput: string;
  try {
    versionOutput = execFileSync('ffprobe', ['-version'], { encoding: 'utf8' });
  } catch {
    versionOutput = '';
  }

  if (PINNED_FFMPEG_PATTERN.test(versionOutput)) {
    return null;
  }

  const detectedHeader = versionOutput.split('\n', 1)[0] || '(ffprobe not found)';
  return `requires jellyfin-ffmpeg 8.1.3 (see mise.toml). Detected: ${detectedHeader}. Install via mise or run \`mise run ci-medium\`.`;
}

const skipReason = detectFfprobeSkipReason();

let db: Kysely<DB>;

async function loadExtractedMediaStreams(database: Kysely<DB>, assetId: string) {
  return database
    .selectFrom('asset')
    .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
    .innerJoin('asset_video', 'asset.id', 'asset_video.assetId')
    .innerJoin('asset_keyframe', 'asset.id', 'asset_keyframe.assetId')
    .leftJoin('asset_audio', 'asset.id', 'asset_audio.assetId')
    .where('asset.id', '=', assetId)
    .select((eb) => withVideoStream(eb).$notNull().as('videoStream'))
    .select((eb) => withAudioStream(eb).as('audioStream'))
    .select((eb) => withVideoPackets(eb).$notNull().as('packets'))
    .select((eb) => withVideoFormat(eb).$notNull().as('format'))
    .executeTakeFirst();
}

beforeAll(async () => {
  if (skipReason) {
    console.warn(`[audio-video.spec] SKIP — ${skipReason}`);
  }
  db = await getKyselyDB();
});

describe.skipIf(skipReason !== null)('audio and video metadata probing', () => {
  it.each(VIDEO_FIXTURES)(
    'persists video, keyframe, container format, and audio stream facts for $originalPath',
    async (fixture) => {
      const context = new ExifTestContext(db);
      const { user } = await context.newUser();
      const mediaPath = resolve(testAssetsDir, 'videos', fixture.originalPath);
      const { asset } = await context.newAsset({
        ownerId: user.id,
        originalPath: mediaPath,
        type: AssetType.Video,
      });

      await context.sut.handleMetadataExtraction({ id: asset.id });

      const persisted = await loadExtractedMediaStreams(db, asset.id);
      const { audioStream: persistedAudio, ...videoAndContainer } = persisted ?? {};

      expect(videoAndContainer).toEqual({
        videoStream: fixture.videoStream,
        packets: fixture.packets,
        format: fixture.format,
      });

      // FL-102: channel count, layout, and sample rate must survive probing and persistence.
      expect(persistedAudio).toEqual(fixture.audioStream);
    },
  );
});

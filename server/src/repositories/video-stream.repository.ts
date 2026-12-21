import { Injectable } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import type { Insertable, Kysely } from 'kysely';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { DB } from 'src/schema/index.js';
import {
  VideoStreamSegmentTable,
  VideoStreamSessionTable,
  VideoStreamVariantTable,
} from 'src/schema/tables/video-stream.table.js';
import { withAudioStream, withVideoFormat, withVideoPackets, withVideoStream } from 'src/utils/database.js';

@Injectable()
export class VideoStreamRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  createSession(record: Insertable<VideoStreamSessionTable>) {
    return this.db.insertInto('video_stream_session').values(record).returning(['id']).executeTakeFirstOrThrow();
  }

  createVariant(record: Insertable<VideoStreamVariantTable>) {
    return this.db.insertInto('video_stream_variant').values(record).returning(['id']).executeTakeFirstOrThrow();
  }

  async createSegment(record: Insertable<VideoStreamSegmentTable>) {
    await this.db.insertInto('video_stream_segment').values(record).execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getSession(id: string) {
    return this.db
      .selectFrom('video_stream_session')
      .selectAll()
      .where('id', '=', id)
      .where('expiresAt', '>', new Date())
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getVariant(id: string) {
    return this.db.selectFrom('video_stream_variant').selectAll().where('id', '=', id).executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.NUMBER] })
  getSegment(variantId: string, index: number) {
    return this.db
      .selectFrom('video_stream_segment')
      .selectAll()
      .where('variantId', '=', variantId)
      .where('index', '=', index)
      .executeTakeFirst();
  }

  @GenerateSql()
  getExpiredSessions() {
    return this.db
      .selectFrom('video_stream_session')
      .innerJoin('asset', 'asset.id', 'video_stream_session.assetId')
      .select(['video_stream_session.id', 'asset.ownerId'])
      .where('video_stream_session.expiresAt', '<=', new Date())
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.DATE] })
  async extendSession(id: string, expiresAt: Date) {
    await this.db.updateTable('video_stream_session').set({ expiresAt }).where('id', '=', id).execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async deleteSession(id: string) {
    await this.db.deleteFrom('video_stream_session').where('id', '=', id).execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getForMainPlaylist(id: string) {
    return this.selectVideoStreamBase(id).executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async getForMediaPlaylist(id: string, sessionId: string) {
    return this.selectVideoStreamBase(id)
      .innerJoin('video_stream_session', 'asset.id', 'video_stream_session.assetId')
      .where('video_stream_session.id', '=', sessionId)
      .where('video_stream_session.expiresAt', '>', new Date())
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getForTranscoding(id: string) {
    return this.selectVideoStreamBase(id)
      .leftJoin('asset_audio', 'asset.id', 'asset_audio.assetId')
      .select((eb) => [
        'asset.originalPath',
        withAudioStream(eb).as('audioStream'),
        withVideoFormat(eb).$notNull().as('format'),
      ])
      .executeTakeFirst();
  }

  private selectVideoStreamBase(assetId: string) {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .where('asset.id', '=', assetId)
      .innerJoin('asset_video', 'asset.id', 'asset_video.assetId')
      .innerJoin('asset_keyframe', 'asset.id', 'asset_keyframe.assetId')
      .select((eb) => [
        withVideoStream(eb).$notNull().as('videoStream'),
        withVideoPackets(eb).$notNull().as('packets'),
      ]);
  }
}

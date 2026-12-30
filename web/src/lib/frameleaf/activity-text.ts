import { RenderWorkerRefusalReason, StudioExportFormat, StudioExportResolution } from '@frameleaf/sdk';
import type { Translations } from 'svelte-i18n';
import type { ActivityItem } from './activity';

// Apart from activity.ts, which every page loads for the indicator: only Activity itself says these.

/** A Studio export's format and size as its dialog names them; the server's own words mean nothing to a person. */
const EXPORT_DETAIL_KEY: Readonly<Record<string, Translations>> = {
  [StudioExportFormat.Mp4HevcMain10]: 'frameleaf_studio_export_format_hevc',
  [StudioExportFormat.Mp4H264]: 'frameleaf_studio_export_format_h264',
  [StudioExportFormat.WebmAv1]: 'frameleaf_studio_export_format_av1',
  [StudioExportFormat.Prores422Hq]: 'frameleaf_studio_export_format_prores',
  [StudioExportFormat.Mp4Hevc]: 'frameleaf_studio_export_format_mp4_hevc',
  [StudioExportFormat.Mp4Av1]: 'frameleaf_studio_export_format_mp4_av1',
  [StudioExportFormat.MovH264]: 'frameleaf_studio_export_format_mov_h264',
  [StudioExportFormat.MovHevc]: 'frameleaf_studio_export_format_mov_hevc',
  [StudioExportFormat.MovProres422]: 'frameleaf_studio_export_format_mov_prores_422',
  [StudioExportFormat.WebmVp9]: 'frameleaf_studio_export_format_webm_vp9',
  [StudioExportFormat.WebmVp8]: 'frameleaf_studio_export_format_webm_vp8',
  [StudioExportFormat.WebmAv1Sdr]: 'frameleaf_studio_export_format_webm_av1_sdr',
  [StudioExportFormat.MkvH264]: 'frameleaf_studio_export_format_mkv_h264',
  [StudioExportFormat.MkvHevc]: 'frameleaf_studio_export_format_mkv_hevc',
  [StudioExportFormat.MkvVp9]: 'frameleaf_studio_export_format_mkv_vp9',
  [StudioExportFormat.MkvVp8]: 'frameleaf_studio_export_format_mkv_vp8',
  [StudioExportFormat.MkvAv1]: 'frameleaf_studio_export_format_mkv_av1',
  [StudioExportFormat.AudioAac]: 'frameleaf_studio_export_format_audio_aac',
  [StudioExportFormat.AudioMp3]: 'frameleaf_studio_export_format_audio_mp3',
  [StudioExportFormat.AudioWav]: 'frameleaf_studio_export_format_audio_wav',
  [StudioExportFormat.SdrJpeg]: 'frameleaf_studio_export_format_sdr_jpeg',
  [StudioExportFormat.HdrJpeg]: 'frameleaf_studio_export_format_hdr_jpeg',
  [StudioExportFormat.HdrHeic]: 'frameleaf_studio_export_format_hdr_heic',
  [StudioExportResolution.Original]: 'original',
};

/** One settings fragment in words: a Studio export's own name where it is one, else as the server said it. */
export const activityDetailText = (detail: string, translate: (key: Translations) => string): string =>
  Object.hasOwn(EXPORT_DETAIL_KEY, detail) ? translate(EXPORT_DETAIL_KEY[detail]) : detail;

/** Why a job failed: in the person's language where the reason has a text of its own, else as the server said it. */
export const activityErrorText = (
  item: Pick<ActivityItem, 'error' | 'errorCode'>,
  translate: (key: Translations) => string,
): string | undefined =>
  item.errorCode === 'bundled_effects_need_gpu' ? translate('frameleaf_studio_export_effects_not_drawn') : item.error;

/**
 * Why a queued Studio export may wait for good, and what to do: the last computer that looked at it cannot
 * make it. Undefined for a reason that passes by itself, such as a computer that is busy.
 */
export const exportNotTakenKey = (reason: RenderWorkerRefusalReason | null | undefined): Translations | undefined => {
  switch (reason) {
    case RenderWorkerRefusalReason.CodecUnsupported: {
      return 'frameleaf_studio_export_not_taken_format';
    }
    case RenderWorkerRefusalReason.GpuMemoryInsufficient: {
      return 'frameleaf_studio_export_not_taken_memory';
    }
    default: {
      return undefined;
    }
  }
};

/**
 * One table from each setting to the words on its page (FL-368): its on-screen label, how its
 * options read, and the page it lives on. Change history, "Review changes" before a save and
 * Copy settings all describe a change through `describeChange`, so a change reads the same
 * everywhere: "Star ratings turned on", "Look for updates: Never → Every day", never
 * "Ratings › Enabled: false → true".
 *
 * A page that is rebuilt in plain words adds one line per setting to `SERVER_WORDS` or
 * `PREFERENCE_WORDS`. A setting without a line yet still reads in words (On, Off, Not set, a secret
 * is never shown), under a label made from its name; `settings without words` in the spec lists
 * them so the next stories can see what is left.
 */
import type { DuplicateKeepRule } from '@frameleaf/sdk';
import type { MessageFormatter, Translations } from 'svelte-i18n';
import { get } from 'svelte/store';
import { spaceWords } from '$lib/components/frameleaf/settings/people/space';
import { dayName } from '$lib/frameleaf/backup-schedule';
import { formatDateTime } from '$lib/frameleaf/date-format';
import { KEEP_RULE_WORDS } from '$lib/frameleaf/keep-rules';
import { presentedAreaForSection, type SettingsAreaId } from '$lib/frameleaf/settings-areas';
import {
  configPathLabel,
  isSecretConfigPath,
  reviewValue,
  sectionForConfigPath,
} from '$lib/frameleaf/system-config-draft';
import { locale } from '$lib/stores/preferences.store';
import { convertBCP47, languageChoices, languageCodeFor } from '$lib/utils/i18n';

export type SettingKind = 'server' | 'preference';

type Words = {
  label: Translations;
  /** How a stored value reads: its option's words by stored value, or a function for numbers with a unit. */
  values?: Record<string, Translations> | (($t: MessageFormatter, value: unknown) => string | undefined);
};

// D5: decimal GB
const GB = 1000 ** 3;
const count =
  (key: Translations) =>
  ($t: MessageFormatter, value: unknown): string | undefined =>
    typeof value === 'number' ? $t(key, { values: { count: value } }) : undefined;

/** A space allowance, kept as whole GB; none is no limit. */
const gigabytes = ($t: MessageFormatter, value: unknown): string | undefined =>
  typeof value === 'number' ? spaceWords(value) : value === null ? $t('frameleaf_userpage_space_none') : undefined;
/** The settings that hold a moment; a name or a message that looks like one is shown as written. */
const MOMENT_PATH = /(At|Until|\.since)$/;
const ISO_MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** The names of formats and the like, the same in every language; a list reads as its names. */
const FORMAT_NAMES: Record<string, string> = {
  h264: 'H.264',
  hevc: 'HEVC',
  vp9: 'VP9',
  av1: 'AV1',
  aac: 'AAC',
  mp3: 'MP3',
  opus: 'Opus',
  libopus: 'Opus',
  pcm_s16le: 'PCM 16-bit',
  mov: 'MOV',
  mp4: 'MP4',
  ogg: 'Ogg',
  webm: 'WebM',
  jpeg: 'JPEG',
  webp: 'WebP',
  hable: 'Hable',
  mobius: 'Mobius',
  reinhard: 'Reinhard',
  cqp: 'CQP',
  icq: 'ICQ',
  480: '480p',
  720: '720p',
  1080: '1080p',
  1440: '1440p',
  2160: '4K',
};
const formats =
  (others: Record<string, Translations> = {}) =>
  ($t: MessageFormatter, value: unknown): string | undefined => {
    const said = (Array.isArray(value) ? value : [value]).map((item) => {
      const words = others[String(item)];
      return words ? $t(words) : FORMAT_NAMES[String(item)];
    });
    return said.length > 0 && said.every(Boolean) ? said.join(', ') : undefined;
  };

/** Where AI work runs (Computers › Where each kind of work runs). */
const PLACES: Record<string, Translations> = {
  local: 'frameleaf_workruns_ask_home',
  both: 'frameleaf_workruns_choice_ask',
  cloud: 'frameleaf_workruns_choice_cloud',
};
/**
 * Whether one kind of work goes there. `local` is every other answer: a computer at home, nowhere, or
 * the first place in the order (`work-routes.ts`), so it is not called home.
 */
const ROUTES: Record<string, Translations> = { ...PLACES, local: 'frameleaf_words_route_not_cloud' };
/** When a step of the night runs. */
const TIMINGS: Record<string, Translations> = {
  nightly: 'frameleaf_overnight_timing_nightly',
  weekly: 'frameleaf_server_updates_look_weekly',
  manual: 'frameleaf_overnight_timing_manual',
};
/** A language by the name the picker gives it ("Français"); one it does not list is shown as it is. */
const languageName = (_: MessageFormatter, value: unknown): string | undefined => {
  const code = typeof value === 'string' ? languageCodeFor(value) : undefined;
  return code ? languageChoices(code).find((entry) => convertBCP47(entry.code) === code)?.name : undefined;
};

const LEVELS = Object.fromEntries(
  ['fatal', 'error', 'warn', 'log', 'debug', 'verbose'].map((level) => [
    level,
    `frameleaf_srvadv_trouble_level_${level}` as Translations,
  ]),
);

/** Server settings, by their path in the saved settings. */
export const SERVER_WORDS: Readonly<Record<string, Words>> = Object.freeze({
  // Background work › How many run at once (FL-1265)
  'job.capacity': {
    label: 'frameleaf_bgwork_capacity',
    values: ($t, value) => (value === 0 ? $t('frameleaf_bgwork_capacity_automatic') : undefined),
  },
  'nightlyTasks.reprocessUnfinished': { label: 'frameleaf_overnight_reprocess_unfinished' },
  // Search & intelligence: the one switch and each feature's own (FL-1870: these read "Enabled turned off")
  'machineLearning.enabled': { label: 'frameleaf_intel_master' },
  'machineLearning.clip.enabled': { label: 'frameleaf_intel_search_describe' },
  'machineLearning.clip.wildlife.enabled': { label: 'wildlife_settings_switch' },
  'machineLearning.clip.wildlife.scope': {
    label: 'wildlife_settings_scope',
    values: { all: 'wildlife_settings_scope_all', birds: 'wildlife_settings_scope_birds' },
  },
  'machineLearning.facialRecognition.enabled': { label: 'frameleaf_intel_faces_recognise' },
  'machineLearning.ocr.enabled': { label: 'frameleaf_intel_text_read' },
  'machineLearning.videoUnderstanding.enabled': { label: 'frameleaf_intel_video_understanding' },
  // Intelligence › Faces (FL-927)
  'metadata.faces.write': { label: 'frameleaf_intel_faces_write' },
  // Intelligence › Visual search › Library Assistant (FL-885)
  'localFeatures.assistant.enabled': { label: 'frameleaf_intel_assistant_setting' },
  'localFeatures.assistant.maxResults': { label: 'frameleaf_intel_assistant_most' },
  'localFeatures.assistant.planner': { label: 'frameleaf_intel_assistant_planner' },
  // People & sharing
  // FL-865: Users › Who people can see when sharing; publicUsers is kept in step with it.
  'server.publicUsers': { label: 'frameleaf_user_visibility_title' },
  'server.userVisibility': {
    label: 'frameleaf_user_visibility_title',
    values: {
      everyone: 'frameleaf_user_visibility_everyone',
      sharedWith: 'frameleaf_user_visibility_shared',
      nobody: 'frameleaf_user_visibility_nobody',
    },
  },
  // FL-876: Users › Account requests.
  'server.accountRequests': { label: 'frameleaf_account_request_setting' },
  // FL-922: People & sharing › For everyone on this server.
  'sharedLinks.defaultExpiryDays': {
    label: 'frameleaf_link_expiry_everyone_label',
    values: ($t, value) =>
      value === null ? $t('frameleaf_link_expiry_never') : count('frameleaf_link_expiry_days')($t, value),
  },
  // Server & updates › Server name & welcome
  'server.name': { label: 'frameleaf_server_identity_name' },
  'server.logo': { label: 'frameleaf_server_identity_logo' },
  'server.loginPageMessage': { label: 'frameleaf_server_identity_welcome' },
  'server.loginPageMessageFormat': {
    label: 'frameleaf_server_identity_format',
    values: { plain: 'frameleaf_server_identity_format_plain', html: 'frameleaf_server_identity_format_html' },
  },
  'server.timeZone': {
    label: 'frameleaf_server_identity_zone',
    values: ($t, value) => (value === '' ? $t('frameleaf_server_identity_zone_computer') : undefined),
  },
  'server.lanDiscovery': { label: 'frameleaf_server_identity_lan' },
  'server.automationsLocalNetwork': { label: 'frameleaf_server_automations_local' },
  // Server › Help (FL-489)
  'help.askEnabled': { label: 'frameleaf_help_ask_setting' },
  'icloud.enabled': { label: 'frameleaf_icloud_setting' },
  // Server & updates › Updates
  'newVersionCheck.enabled': { label: 'frameleaf_server_updates_look' },
  'newVersionCheck.frequency': {
    label: 'frameleaf_words_updates_frequency',
    values: { daily: 'frameleaf_server_updates_look_daily', weekly: 'frameleaf_server_updates_look_weekly' },
  },
  'newVersionCheck.channel': {
    label: 'frameleaf_server_updates_early',
    values: { stable: 'frameleaf_server_updates_early_off', releaseCandidate: 'frameleaf_kit_on' },
  },
  // Server & updates › Maps & places
  'map.enabled': { label: 'frameleaf_server_maps_show' },
  'map.lightStyle': { label: 'frameleaf_server_maps_style_light' },
  'map.darkStyle': { label: 'frameleaf_server_maps_style_dark' },
  'reverseGeocoding.enabled': { label: 'frameleaf_server_maps_name' },
  // Server & updates › Troubleshooting
  'logging.enabled': { label: 'frameleaf_srvadv_trouble_keep' },
  'logging.level': { label: 'frameleaf_srvadv_trouble_amount', values: LEVELS },
  'analytics.enabled': { label: 'frameleaf_srvadv_trouble_analytics_keep' },
  // FL-860: Sign-in › Connected apps
  'connectedApps.allowMcp': { label: 'frameleaf_apps_admin_allow_mcp' },
  'connectedApps.allowRegistration': { label: 'frameleaf_apps_admin_allow_registration' },
  'analytics.historyDays': {
    label: 'frameleaf_srvadv_trouble_analytics_for',
    values: count('frameleaf_srvadv_trouble_analytics_days'),
  },
  // Server & updates › Custom styling
  'theme.customCss': { label: 'frameleaf_srvadv_styling_sheet' },
  'theme.customCssEnabled': { label: 'frameleaf_srvadv_styling_use' },
  // Notifications › Email delivery
  'notifications.smtp.enabled': { label: 'frameleaf_notify_delivery_send' },
  'notifications.smtp.from': { label: 'frameleaf_notify_delivery_sender' },
  'notifications.smtp.replyTo': { label: 'frameleaf_notify_delivery_reply' },
  // FL-379: "How email is sent: Through a mail server → By signing in with Google"
  'notifications.smtp.transport.type': {
    label: 'frameleaf_notify_delivery_type',
    values: {
      smtp: 'frameleaf_notify_delivery_type_smtp',
      gmail: 'frameleaf_notify_delivery_type_gmail',
      microsoft: 'frameleaf_notify_delivery_type_microsoft',
    },
  },
  'notifications.smtp.transport.host': { label: 'frameleaf_notify_delivery_host' },
  'notifications.smtp.transport.port': { label: 'frameleaf_notify_delivery_port' },
  'notifications.smtp.transport.username': { label: 'frameleaf_notify_delivery_account' },
  'notifications.smtp.transport.password': { label: 'frameleaf_notify_delivery_password' },
  'notifications.smtp.transport.secure': { label: 'frameleaf_notify_delivery_secure' },
  'notifications.smtp.transport.ignoreCert': { label: 'frameleaf_notify_delivery_ignore_cert' },
  'templates.email.welcomeTemplate': { label: 'frameleaf_notify_wording_welcome' },
  'templates.email.albumInviteTemplate': { label: 'frameleaf_notify_wording_invite' },
  'templates.email.albumUpdateTemplate': { label: 'frameleaf_notify_wording_update' },
  'templates.email.invitationFirstLine': {
    label: 'frameleaf_notify_first_line',
    values: ($t, value) => (value === '' ? $t('frameleaf_notify_wording_standard') : undefined),
  },
  'templates.email.showBranding': { label: 'frameleaf_notify_branding' },
  // Storage & originals and its Deleted items
  'storageWarning.percent': {
    label: 'frameleaf_storage_warn',
    values: ($t, value) =>
      typeof value === 'number' ? $t('frameleaf_storage_warn_at', { values: { percent: value } }) : undefined,
  },
  'trash.days': { label: 'frameleaf_deleted_keep_photos', values: count('frameleaf_deleted_days') },
  'trash.enabled': { label: 'trash' },
  'user.deleteDelay': { label: 'frameleaf_deleted_keep_account', values: count('frameleaf_deleted_days') },
  // Your server › Who can sign in › Require a passkey or two-step (unified sign-in)
  'signInPolicy.require': {
    label: 'frameleaf_signin_require_who',
    values: {
      'administrators-away': 'frameleaf_signin_require_administrators_away',
      'everyone-away': 'frameleaf_signin_require_everyone_away',
      everyone: 'frameleaf_signin_require_everyone',
    },
  },
  // FL-2298: Who can sign in › Sign-in methods. The review names each setting as the page does ("Provider
  // address"), never by its stored key ("Issuer url").
  'passwordLogin.enabled': { label: 'frameleaf_signin_password_switch' },
  'oauth.enabled': { label: 'frameleaf_signin_provider' },
  'oauth.issuerUrl': { label: 'frameleaf_signin_issuer_url' },
  'oauth.clientId': { label: 'frameleaf_signin_client_id_label' },
  'oauth.autoRegister': { label: 'admin.oauth_auto_register' },
  'oauth.buttonText': { label: 'frameleaf_signin_button_words' },
  'oauth.scope': { label: 'frameleaf_signin_scope' },
  'oauth.signingAlgorithm': { label: 'frameleaf_signin_signing' },
  'oauth.profileSigningAlgorithm': { label: 'frameleaf_signin_profile_signing' },
  'oauth.prompt': { label: 'frameleaf_signin_prompt' },
  'oauth.endSessionEndpoint': { label: 'frameleaf_signin_end_session' },
  'oauth.timeout': {
    label: 'frameleaf_signin_wait',
    values: ($t, value) =>
      typeof value === 'number'
        ? $t('frameleaf_prefs_tools_seconds', { values: { count: Math.round(value / 1000) } })
        : undefined,
  },
  'oauth.allowInsecureRequests': { label: 'frameleaf_signin_insecure' },
  'oauth.autoLaunch': { label: 'frameleaf_signin_straight' },
  'oauth.storageLabelClaim': { label: 'frameleaf_signin_folder_claim' },
  'oauth.roleClaim': { label: 'frameleaf_signin_role_claim' },
  'oauth.storageQuotaClaim': { label: 'frameleaf_signin_quota_claim' },
  'oauth.accountManagementUrl': { label: 'admin.oauth_account_management_url' },
  'oauth.mobileOverrideEnabled': { label: 'frameleaf_signin_older_app' },
  'oauth.mobileRedirectUri': { label: 'admin.oauth_mobile_redirect_uri' },
  'oauth.tokenEndpointAuthMethod': {
    label: 'frameleaf_signin_proves',
    values: {
      client_secret_post: 'frameleaf_signin_proves_body',
      client_secret_basic: 'frameleaf_signin_proves_header',
    },
  },
  'signInPolicy.applyToOlderApps': { label: 'frameleaf_signin_require_older_apps' },
  // Storage & originals › Folder layout
  'storageTemplate.enabled': { label: 'frameleaf_layout_sort' },
  // FL-1333: a retired switch the server ignores (every copy is checked); the promise is said on Folder layout only
  'storageTemplate.hashVerificationEnabled': { label: 'frameleaf_folders_copy_check_retired' },
  'storageTemplate.template': { label: 'frameleaf_layout_pattern' },
  // Library care › File checks › When a check finds a problem (FL-1337)
  'libraryCare.autoRepair': { label: 'frameleaf_care_fc_when_problem_repair_name' },
  // Library care › Damaged and missing files › What Frameleaf does by itself
  'libraryCare.askPhones': { label: 'frameleaf_files_auto_phones_name' },
  // Library care › Photos found on the drive › What Frameleaf does by itself (FL-1533)
  'libraryCare.putBackFoundFiles': { label: 'frameleaf_found_auto_put_back_name' },
  'libraryCare.clearGonePreviews': { label: 'frameleaf_found_auto_previews_name' },
  // Access & security › Sign in with Frameleaf
  'frameleafCloud.signIn.showOnLocalLogin': { label: 'frameleaf_signin_offer_home' },
  'frameleafCloud.signIn.buttonText': { label: 'frameleaf_signin_words' },
  // Backup › Cloud Backup › Also backed up (FL-2020)
  'frameleafCloud.cloudBackup.compactPhotos': { label: 'frameleaf_cloud_backup_compact_photos' },
  // Backup › Schedule › Cloud Backup uploads (FL-1677)
  'frameleafCloud.cloudBackup.uploadHours.enabled': { label: 'frameleaf_backup_schedule_upload_hours_switch' },
  'frameleafCloud.cloudBackup.uploadHours.start': { label: 'frameleaf_backup_schedule_upload_hours_start' },
  'frameleafCloud.cloudBackup.uploadHours.stop': { label: 'frameleaf_backup_schedule_upload_hours_stop' },
  'frameleafCloud.cloudBackup.uploadLimit.enabled': { label: 'frameleaf_backup_schedule_upload_limit_switch' },
  'frameleafCloud.cloudBackup.uploadLimit.mbps': { label: 'frameleaf_backup_schedule_upload_limit' },
  // FL-422: Editing & playback › Edited masters and AI restoration
  'user.newUserStorageQuota': { label: 'frameleaf_userpage_space_for_new', values: gigabytes },
  'oauth.defaultStorageQuota': { label: 'frameleaf_userpage_space_for_new', values: gigabytes },
  'frameleafCloud.signIn.invitedStorageQuota': { label: 'frameleaf_userpage_space_for_new', values: gigabytes },
  'editing.trimMode': {
    label: 'frameleaf_editing_masters_trim',
    values: { precise: 'frameleaf_editing_masters_trim_precise', fast: 'frameleaf_editing_masters_trim_fast' },
  },
  // Editing & playback › Pictures and Video playback copies
  'image.thumbnail.format': { label: 'frameleaf_play_thumbnail_format', values: formats() },
  'image.thumbnail.jxlVariant': { label: 'frameleaf_play_thumbnail_jxl' },
  'image.preview.format': { label: 'frameleaf_play_preview_format', values: formats() },
  'image.preview.jxlVariant': { label: 'frameleaf_play_preview_jxl' },
  'image.fullsize.format': { label: 'frameleaf_play_full_format', values: formats() },
  'image.colorspace': {
    label: 'frameleaf_play_colour',
    values: { p3: 'frameleaf_play_colour_p3', srgb: 'frameleaf_play_colour_srgb' },
  },
  'ffmpeg.transcode': {
    label: 'frameleaf_play_rule',
    values: {
      required: 'frameleaf_play_rule_required',
      all: 'frameleaf_play_rule_all',
      optimal: 'frameleaf_play_rule_optimal',
      bitrate: 'frameleaf_play_rule_bitrate',
      disabled: 'frameleaf_play_rule_disabled',
    },
  },
  'ffmpeg.accel': {
    label: 'frameleaf_play_card_kind',
    values: {
      nvenc: 'frameleaf_play_card_nvenc',
      qsv: 'frameleaf_play_card_qsv',
      vaapi: 'frameleaf_play_card_vaapi',
      rkmpp: 'frameleaf_play_card_rkmpp',
      disabled: 'frameleaf_play_off',
    },
  },
  'ffmpeg.acceptedVideoCodecs': { label: 'frameleaf_play_accept_video', values: formats() },
  'ffmpeg.acceptedAudioCodecs': { label: 'frameleaf_play_accept_audio', values: formats() },
  'ffmpeg.acceptedContainers': { label: 'frameleaf_play_accept_files', values: formats() },
  'ffmpeg.targetVideoCodec': { label: 'frameleaf_play_video_format', values: formats() },
  'ffmpeg.targetAudioCodec': { label: 'frameleaf_play_sound', values: formats() },
  'ffmpeg.targetResolution': {
    label: 'frameleaf_play_target_size',
    values: formats({ original: 'frameleaf_play_target_original' }),
  },
  'ffmpeg.tonemap': { label: 'frameleaf_play_tonemap', values: formats({ disabled: 'frameleaf_play_off' }) },
  'ffmpeg.cqMode': { label: 'frameleaf_play_cq_mode', values: formats({ auto: 'frameleaf_play_cq_auto' }) },
  'ffmpeg.realtime.videoCodecs': { label: 'frameleaf_play_stream_formats', values: formats() },
  'ffmpeg.realtime.resolutions': { label: 'frameleaf_play_stream_steps', values: formats() },
  // Background work › Overnight: when each step runs
  'nightlyTasks.steps.cleanup': { label: 'frameleaf_overnight_step_cleanup', values: TIMINGS },
  'nightlyTasks.steps.fileChecks': { label: 'frameleaf_overnight_step_fileChecks', values: TIMINGS },
  'nightlyTasks.steps.folders': { label: 'frameleaf_overnight_step_folders', values: TIMINGS },
  'nightlyTasks.steps.icloud': { label: 'frameleaf_overnight_step_icloud', values: TIMINGS },
  'nightlyTasks.weeklyDay': {
    label: 'frameleaf_overnight_weekly_day',
    values: (_, value) => (typeof value === 'number' ? dayName(value, get(locale)) : undefined),
  },
  // Search & intelligence › Descriptions and Smart albums
  'machineLearning.imageDescription.acceleration': {
    label: 'frameleaf_intel_captions_hardware',
    values: {
      auto: 'frameleaf_intel_captions_hardware_auto',
      cuda: 'frameleaf_intel_captions_hardware_cuda',
      openvino: 'frameleaf_intel_captions_hardware_openvino',
    },
  },
  'machineLearning.imageDescription.prompt.style': {
    label: 'frameleaf_intel_captions_style',
    values: {
      terse: 'frameleaf_intel_captions_style_terse',
      balanced: 'frameleaf_intel_captions_style_balanced',
      rich: 'frameleaf_intel_captions_style_rich',
    },
  },
  'machineLearning.imageDescription.prompt.advanced.placeholderValidation': {
    label: 'frameleaf_intel_captions_schema_missing_label',
    values: { strict: 'frameleaf_intel_captions_schema_strict', warn: 'frameleaf_intel_captions_schema_warn' },
  },
  'smartAlbums.rules.defaultAction': {
    label: 'frameleaf_intel_categories_match',
    values: { review: 'frameleaf_intel_categories_match_review', tag: 'frameleaf_intel_categories_match_tag' },
  },
  // Frameleaf Cloud: where each kind of work runs, Remote access and Cloud Backup
  'frameleafCloud.cloudMl.routing.descriptions': { label: 'frameleaf_workruns_name_descriptions', values: ROUTES },
  'frameleafCloud.cloudMl.routing.interpolation': { label: 'frameleaf_workruns_name_interpolation', values: ROUTES },
  'frameleafCloud.cloudMl.routing.restoration': { label: 'frameleaf_workruns_name_restoration', values: ROUTES },
  'frameleafCloud.cloudMl.routing.studio': { label: 'frameleaf_workruns_name_studio', values: ROUTES },
  'frameleafCloud.cloudMl.routing.upscale': { label: 'frameleaf_workruns_name_upscale', values: ROUTES },
  'frameleafCloud.cloudMl.startWith': { label: 'frameleaf_workruns_ask_label', values: PLACES },
  'frameleafCloud.localHttps.enabled': { label: 'frameleaf_local_https_title' },
  'frameleafCloud.remoteAccess.mode': {
    label: 'frameleaf_ra_how',
    values: { relay: 'frameleaf_ra_how_frameleaf', 'relay-and-direct': 'frameleaf_ra_how_direct' },
  },
  'frameleafCloud.remoteAccess.publicUrl': {
    label: 'frameleaf_ra_links',
    values: { frameleaf: 'frameleaf_ra_links_frameleaf', custom: 'frameleaf_ra_links_own' },
  },
  'frameleafCloud.cloudBackup.target': {
    label: 'frameleaf_cloud_backup_where',
    values: {
      off: 'frameleaf_kit_off',
      managed: 'frameleaf_backup_place_cloud_where',
      'byo-s3': 'frameleaf_cloud_backup_byo',
    },
  },
  'frameleafCloud.cloudBackup.keyMode': {
    label: 'frameleaf_cloud_backup_key_legend',
    values: {
      server: 'frameleaf_cloud_backup_mode_server',
      'own-stored': 'frameleaf_cloud_backup_mode_own_stored',
      'own-memory': 'frameleaf_cloud_backup_mode_own_memory',
    },
  },
  'editing.restoration.style': {
    label: 'frameleaf_editing_restore_style',
    values: { faithful: 'frameleaf_restoration_mode_faithful', creative: 'frameleaf_restoration_mode_creative' },
  },
  'editing.restoration.smoothMotionEnabled': { label: 'frameleaf_editing_smooth_motion_toggle' },
  'machineLearning.studioAudio.translateModel': {
    label: 'frameleaf_editing_studio_translate_model',
    values: {
      'm2m100-418m': 'frameleaf_editing_studio_translate_model_m2m100',
      'translategemma-4b': 'frameleaf_editing_studio_translate_model_translategemma',
    },
  },
});

const TOOLS: Record<string, string> = {
  folders: 'folders',
  memories: 'memories',
  people: 'people',
  sharedLinks: 'shared_links',
  tags: 'tags',
  ratings: 'ratings',
  recentlyAdded: 'recent',
  pets: 'pets',
  bestPhotos: 'best',
};
const WORKSPACES: Record<string, Translations> = {
  boards: 'frameleaf_pro_title',
  studio: 'frameleaf_studio_title',
  clients: 'frameleaf_photography',
};
const SIDEBAR_SECTIONS: Record<string, Translations> = { shared: 'shared', explore: 'explore', albums: 'albums' };
const toolWords = Object.fromEntries(
  Object.entries(TOOLS).flatMap(([path, id]) => [
    [`${path}.enabled`, { label: `frameleaf_prefs_tools_${id}` as Translations }],
    [`${path}.sidebarWeb`, { label: `frameleaf_words_sidebar_${id}` as Translations }],
  ]),
) as Record<string, Words>;

/** Personal preferences, by their path in the account's preferences. */
export const PREFERENCE_WORDS: Readonly<Record<string, Words>> = Object.freeze({
  ...toolWords,
  // FL-953: a tool with no sidebar entry
  'autoStack.enabled': { label: 'frameleaf_prefs_tools_autostack' },
  'autoStack.rawJpeg': { label: 'frameleaf_prefs_tools_autostack_raw_jpeg' },
  'autoStack.rawJpegPrimary': {
    label: 'frameleaf_prefs_tools_autostack_raw_jpeg_primary',
    values: {
      jpeg: 'frameleaf_prefs_tools_autostack_primary_jpeg',
      raw: 'frameleaf_prefs_tools_autostack_primary_raw',
    },
  },
  'autoStack.filenameSuffixes': { label: 'frameleaf_prefs_tools_autostack_suffixes' },
  'autoStack.preferSuffixOnTop': { label: 'frameleaf_prefs_tools_autostack_prefer_suffix' },
  'cast.gCastEnabled': { label: 'frameleaf_prefs_tools_cast' },
  'clients.enabled': { label: 'frameleaf_prefs_tools_clients' },
  'lockedPin.relockMinutes': {
    label: 'frameleaf_access_relock_label',
    values: count('frameleaf_access_relock_minutes'),
  },
  'memories.autoMovies': { label: 'frameleaf_memories_auto_movies' },
  'memories.duration': {
    label: 'frameleaf_prefs_tools_memories_duration',
    values: count('frameleaf_prefs_tools_seconds'),
  },
  'memories.occasions': { label: 'frameleaf_prefs_tools_memories_occasions' },
  'memories.onThisDayPush': { label: 'frameleaf_prefs_tools_memories_day' },
  'memories.pushTime': { label: 'frameleaf_prefs_tools_memories_day_time_label' },
  'memories.pushTimeZone': { label: 'frameleaf_info_time_zone' },
  'memories.occasionRegion': {
    label: 'frameleaf_prefs_tools_memories_occasion_region',
    values: {
      auto: 'frameleaf_prefs_tools_occasion_region_auto',
      'us-ca': 'frameleaf_prefs_tools_occasion_region_us_ca',
      'uk-ie': 'frameleaf_prefs_tools_occasion_region_uk_ie',
      'au-nz': 'frameleaf_prefs_tools_occasion_region_au_nz',
      de: 'frameleaf_prefs_tools_occasion_region_de',
      fr: 'frameleaf_prefs_tools_occasion_region_fr',
      'es-pt': 'frameleaf_prefs_tools_occasion_region_es_pt',
      mx: 'frameleaf_prefs_tools_occasion_region_mx',
      se: 'frameleaf_prefs_tools_occasion_region_se',
    },
  },
  'people.minimumFaces': {
    label: 'frameleaf_prefs_tools_people_minimum',
    values: count('frameleaf_prefs_tools_photos'),
  },
  'people.includeArchived': { label: 'frameleaf_prefs_tools_people_archived' },
  'albums.defaultAssetOrder': {
    label: 'frameleaf_prefs_look_albums',
    values: { desc: 'newest_first', asc: 'oldest_first' },
  },
  'download.archiveSize': {
    label: 'frameleaf_prefs_downloads_split',
    values: ($t, value) =>
      typeof value === 'number'
        ? $t('frameleaf_prefs_downloads_size_gb', { values: { size: Math.round((value / GB) * 100) / 100 } })
        : undefined,
  },
  'download.includeEmbeddedVideos': { label: 'frameleaf_prefs_downloads_motion_label' },
  // ACCOUNT-P2, P3, P5: the account preferences added to Downloads, Look & playback and People & sharing.
  'develop.importXmpEdits': { label: 'frameleaf_develop_import_setting' },
  'download.includeSidecar': { label: 'frameleaf_prefs_downloads_details' },
  'download.defaultFormat': {
    label: 'frameleaf_prefs_downloads_format',
    values: {
      original: 'frameleaf_download_format_original',
      jpeg: 'frameleaf_download_format_jpeg',
      web: 'frameleaf_download_format_web_short',
    },
  },
  'search.includeArchived': { label: 'frameleaf_prefs_look_archived' },
  // FL-918: Look & playback › Search.
  'search.classic': { label: 'frameleaf_prefs_look_classic_search' },
  // FL-2048: Look & playback › Search › Frameleaf Cloud consent.
  'search.cloudConsent': { label: 'frameleaf_prefs_look_assistant_cloud' },
  // FL-1986: Look & playback › Boards.
  'boards.showInPhotos': { label: 'frameleaf_prefs_look_boards_in_photos' },
  // FL-783: Look & playback › Appearance.
  'display.dateFormat': {
    label: 'frameleaf_prefs_look_date_format',
    values: ($t, value) =>
      value === 'auto'
        ? $t('frameleaf_prefs_look_format_auto')
        : { iso: '2026-11-01', dmy: '01/11/2026', mdy: '11/01/2026' }[String(value)],
  },
  'display.hourCycle': {
    label: 'frameleaf_prefs_look_time_format',
    values: {
      auto: 'frameleaf_prefs_look_format_auto',
      h12: 'frameleaf_prefs_look_time_format_h12',
      h23: 'frameleaf_prefs_look_time_format_h23',
    },
  },
  // FL-556: Look & playback › Safety.
  'trash.reuploadUntil': { label: 'frameleaf_prefs_look_reupload' },
  // FL-1625: Phones › Deleted photos. `since` is the time the server keeps for when it was turned on.
  'backup.skipDeleted.enabled': { label: 'frameleaf_upload_skips_setting' },
  'backup.skipDeleted.since': { label: 'frameleaf_upload_skips_since_setting' },
  // FL-1484: Your preferences › Where your photos are processed.
  'cloudProcessing.enabled': { label: 'frameleaf_prefs_processing_title' },
  // FL-832: Library care › Duplicates, which copy to suggest keeping.
  'duplicates.keepRules': {
    label: 'frameleaf_keep_title',
    values: ($t, value) =>
      Array.isArray(value)
        ? value
            .map((rule: DuplicateKeepRule) => $t(`frameleaf_keep_rule_${KEEP_RULE_WORDS[rule]}` as Translations))
            .join(', ')
        : undefined,
  },
  // FL-922: Your preferences › Shared links.
  'sharedLinks.defaultExpiryDays': {
    label: 'frameleaf_link_expiry_label',
    values: ($t, value) =>
      value === null ? $t('frameleaf_words_server_default') : count('frameleaf_link_expiry_days')($t, value),
  },
  'people.suggestInSpaces': { label: 'frameleaf_sharing_suggest_spaces' },
  'albums.showPartnerAlbums': { label: 'frameleaf_sharing_partner_albums' },
  'albums.cleanupBannerDismissed': { label: 'frameleaf_album_cleanup_banner_setting' },
  // FL-1836: the sidebar's Pinned albums.
  'albums.pinned': { label: 'frameleaf_albums_pinned_setting' },
  'albums.pinnedCustomOrder': { label: 'frameleaf_albums_pinned_order_setting' },
  // FL-1398: the Library View menu. Time taken and File name are one pair of switches kept per layout.
  'libraryView.scrubber': { label: 'frameleaf_library_view_scrubber' },
  'libraryView.cover': {
    label: 'frameleaf_library_view_cover',
    values: {
      full: 'frameleaf_library_view_cover_full',
      compact: 'frameleaf_library_view_cover_compact',
      off: 'frameleaf_library_view_cover_off',
    },
  },
  'libraryView.crop': { label: 'frameleaf_library_view_crop' },
  'libraryView.groupBy': {
    label: 'frameleaf_library_view_group_by',
    values: { none: 'none', day: 'day', month: 'month', year: 'year' },
  },
  'libraryView.highlights': { label: 'frameleaf_library_view_highlights' },
  'libraryView.stacksTogether': { label: 'frameleaf_library_view_stacks_together' },
  'libraryView.partnerPhotos': { label: 'frameleaf_library_partner_photos' },
  'libraryView.archived': { label: 'frameleaf_library_view_also_archived' },
  'libraryView.ratings': { label: 'frameleaf_library_view_rating' },
  // FL-953: the one-time question over the timeline
  'autoStack.ask': { label: 'frameleaf_auto_stack_question_words' },
  'libraryView.favorites': { label: 'frameleaf_library_view_favorite' },
  'libraryView.badges': { label: 'frameleaf_library_view_badges' },
  'libraryView.timelineTime': { label: 'frameleaf_library_view_time_timeline' },
  'libraryView.timelineNames': { label: 'frameleaf_library_view_file_name_timeline' },
  'libraryView.browseTime': { label: 'frameleaf_library_view_time_browse' },
  'libraryView.browseNames': { label: 'frameleaf_library_view_file_name_browse' },
  'libraryView.workTime': { label: 'frameleaf_library_view_time_work' },
  'libraryView.workNames': { label: 'frameleaf_prefs_look_file_names' },
  'libraryView.quickFilters': { label: 'frameleaf_prefs_look_quick_filters' },
  'libraryView.quickFilterButtons': { label: 'frameleaf_quick_filters_choose' },
  'emailNotifications.enabled': { label: 'frameleaf_notify_yours_send' },
  'emailNotifications.albumInvite': { label: 'frameleaf_notify_yours_shares' },
  'emailNotifications.albumUpdate': { label: 'frameleaf_notify_yours_updates' },
  'emailNotifications.newSignIn': { label: 'frameleaf_notify_yours_new_sign_in' },
  'avatar.color': {
    label: 'frameleaf_prefs_colour',
    values: Object.fromEntries(
      ['primary', 'pink', 'red', 'yellow', 'blue', 'green', 'purple', 'orange', 'gray', 'amber'].map((color) => [
        color,
        `frameleaf_prefs_colour_${color}` as Translations,
      ]),
    ),
  },
  'sidebar.sectionOrder': {
    label: 'frameleaf_prefs_sidebar_order',
    values: ($t, value) =>
      Array.isArray(value) && value.every((section) => Object.hasOwn(SIDEBAR_SECTIONS, section))
        ? value.map((section) => $t(SIDEBAR_SECTIONS[section])).join(', ')
        : undefined,
  },
  'look.design': {
    label: 'frameleaf_look_design',
    values: { classic: 'frameleaf_look_classic', v2: 'frameleaf_look_v2' },
  },
  'look.view': {
    label: 'frameleaf_look_view',
    values: { everyday: 'frameleaf_look_everyday', advanced: 'frameleaf_look_advanced' },
  },
  'look.used': {
    label: 'frameleaf_look_used',
    values: ($t, value) =>
      Array.isArray(value) && value.every((workspace) => Object.hasOwn(WORKSPACES, workspace))
        ? value.map((workspace) => $t(WORKSPACES[workspace])).join(', ')
        : undefined,
  },
  'topNav.boards': { label: 'frameleaf_words_top_nav_boards' },
  'topNav.clients': { label: 'frameleaf_words_top_nav_clients' },
  'topNav.studio': { label: 'frameleaf_words_top_nav_studio' },
  'privacy.suppression.scope': {
    label: 'frameleaf_locked_rules_scope',
    values: { owned: 'frameleaf_locked_rules_scope_owned', visible: 'frameleaf_locked_rules_scope_visible' },
  },
  'purchase.showSupportBadge': { label: 'frameleaf_words_support_badge' },
  // FL-1437: the language picker saves the account's language for notifications and emails
  'notifications.locale': { label: 'frameleaf_prefs_look_language', values: languageName },
});

export type SettingPage = { area: SettingsAreaId; section?: string };

/** One table of pages by path: the longest matching start wins, and `null` is a setting no page holds. */
type Pages = Readonly<Record<string, SettingPage | null>>;
const pageIn = (pages: Pages, path: string): SettingPage | null | undefined => {
  const parts = path.split('.');
  for (let length = parts.length; length > 0; length--) {
    const page = pages[parts.slice(0, length).join('.')];
    if (page !== undefined) {
      return page;
    }
  }
};

const FEATURES: SettingPage = { area: 'preferences', section: 'feature' };
const LOOK: SettingPage = { area: 'preferences', section: 'app-settings' };
const SHARING: SettingPage = { area: 'sharing', section: 'sharing' };

/** The page a personal preference lives on. */
const PREFERENCE_PAGES: Pages = {
  ...Object.fromEntries(Object.keys(TOOLS).map((path) => [path, FEATURES])),
  autoStack: FEATURES,
  // the one-time question over the timeline
  'autoStack.ask': null,
  cast: FEATURES,
  // an administrator's lock, on the account's own page in Users
  'cast.adminDisabled': null,
  clients: FEATURES,
  'memories.autoMovies': null,
  'memories.weeklyRecapPush': null,
  'look.layouts': FEATURES,
  sidebar: FEATURES,
  topNav: FEATURES,
  'albums.defaultAssetOrder': LOOK,
  'albums.showPartnerAlbums': SHARING,
  'people.suggestInSpaces': SHARING,
  boards: LOOK,
  develop: LOOK,
  display: LOOK,
  // the other Library View choices are in the menu over the photos
  'libraryView.quickFilters': LOOK,
  'libraryView.workNames': LOOK,
  'notifications.locale': LOOK,
  search: LOOK,
  trash: LOOK,
  download: { area: 'preferences', section: 'download-settings' },
  'sharedLinks.defaultExpiryDays': { area: 'preferences', section: 'shared-link-defaults' },
  cloudProcessing: { area: 'preferences', section: 'cloud-processing' },
  avatar: { area: 'preferences', section: 'account' },
  'purchase.showSupportBadge': { area: 'preferences', section: 'user-purchase-settings' },
  emailNotifications: { area: 'notifications', section: 'email-preferences' },
  lockedPin: { area: 'privacy', section: 'user-pin-code-settings' },
  privacy: { area: 'privacy', section: 'suppressed-content' },
  duplicates: { area: 'care', section: 'duplicates' },
  backup: { area: 'utilities', section: 'phones' },
};

/** Server settings whose page is not a settings section of its own, or not the one that saves them. */
const SERVER_PAGES: Pages = {
  'server.publicUsers': { area: 'users', section: 'accounts' },
  'server.userVisibility': { area: 'users', section: 'accounts' },
  'server.accountRequests': { area: 'users', section: 'accounts' },
  // on the landing page of their area
  'storageWarning.percent': { area: 'storage' },
  'machineLearning.enabled': { area: 'intelligence' },
  'machineLearning.urls': { area: 'intelligence' },
  'machineLearning.availabilityChecks': { area: 'intelligence' },
  'machineLearning.eyeScores.enabled': { area: 'intelligence', section: 'faces' },
  'machineLearning.petRecognition': { area: 'intelligence', section: 'faces' },
  'machineLearning.speech': { area: 'editing', section: 'studio' },
  'machineLearning.studioAudio': { area: 'editing', section: 'studio' },
  // Backup's pages (`backupPageFor`)
  backup: { area: 'backups', section: 'schedule' },
  'backup.database.enabled': { area: 'backups', section: 'local' },
  'backup.database.keepLastAmount': { area: 'backups', section: 'local' },
  'frameleafCloud.cloudBackup': { area: 'backups', section: 'cloud' },
  'frameleafCloud.cloudBackup.schedule': { area: 'backups', section: 'schedule' },
  'frameleafCloud.cloudBackup.uploadHours': { area: 'backups', section: 'schedule' },
  'frameleafCloud.cloudBackup.uploadLimit': { area: 'backups', section: 'schedule' },
  // set through the API only
  'machineLearning.eyeScores': null,
  'metadata.dateFromFileName': null,
  'notifications.unifiedPush': null,
};

/** The page a setting lives on, where the app knows it. */
export const settingPage = (kind: SettingKind, path: string): SettingPage | undefined => {
  if (kind === 'preference') {
    return pageIn(PREFERENCE_PAGES, path) ?? undefined;
  }
  const page = pageIn(SERVER_PAGES, path);
  if (page !== undefined) {
    return page ?? undefined;
  }
  const section = sectionForConfigPath(path);
  const area = section ? presentedAreaForSection(section) : undefined;
  return area && section ? { area, section } : undefined;
};

const wordsFor = (kind: SettingKind, path: string) => (kind === 'server' ? SERVER_WORDS : PREFERENCE_WORDS)[path];

/** Whether a setting has its own line in the table (the spec lists the ones that do not yet). */
export const hasWords = (kind: SettingKind, path: string) => wordsFor(kind, path) !== undefined;

/** The label of a setting as its page says it. */
export const settingLabel = ($t: MessageFormatter, kind: SettingKind, path: string) => {
  const words = wordsFor(kind, path);
  if (words) {
    return $t(words.label);
  }
  // A schedule is stored as an expression; nobody is shown that word.
  if (path.endsWith('.cronExpression')) {
    return $t('frameleaf_words_schedule');
  }
  // FL-1870: a switch with no words of its own is stored as "<what>.enabled". It is named by what it
  // switches ("New version check turned off"), never by the field ("Enabled turned off").
  const named = path.endsWith('.enabled') ? path.slice(0, -'.enabled'.length) : path;
  return configPathLabel(kind === 'preference' ? `preferences.${named}` : named);
};

/** One stored value in words. A secret is never shown. */
export const settingValue = ($t: MessageFormatter, kind: SettingKind, path: string, value: unknown): string => {
  if (kind === 'server' && isSecretConfigPath(path)) {
    return value ? $t('frameleaf_words_secret_saved') : $t('frameleaf_words_not_set');
  }
  const words = wordsFor(kind, path);
  // An empty value reads "Not set" unless the setting has words for it ("Same as this computer", "No limit").
  if (words?.values && value !== undefined) {
    const said =
      typeof words.values === 'function'
        ? words.values($t, value)
        : words.values[String(value)] && $t(words.values[String(value)]);
    if (said) {
      return said;
    }
  }
  if (path.endsWith('.cronExpression') && value) {
    return $t('frameleaf_words_schedule_custom');
  }
  // A list of things, such as saved searches, is said by their names, or by how many there are (FL-2513).
  if (Array.isArray(value) && value.some((item) => typeof item === 'object' && item !== null)) {
    const names = value.map((item: { name?: unknown } | null) => item?.name);
    return names.every((name) => typeof name === 'string' && name)
      ? names.join(', ')
      : $t('items_count', { values: { count: value.length } });
  }
  const shown = reviewValue(kind === 'server' ? path : '', value);
  switch (shown.kind) {
    case 'secret': {
      return $t('frameleaf_words_secret_saved');
    }
    case 'empty': {
      return $t('frameleaf_words_not_set');
    }
    case 'on': {
      return $t('frameleaf_kit_on');
    }
    case 'off': {
      return $t('frameleaf_kit_off');
    }
    default: {
      // A moment is stored as 2026-12-11T23:05:42.123Z; nobody is shown that.
      return MOMENT_PATH.test(path) && ISO_MOMENT.test(shown.text) ? formatDateTime(shown.text) : shown.text;
    }
  }
};

export type ChangeWords = {
  label: string;
  before: string;
  after: string;
  /** The change as one sentence: "Star ratings turned on", "Look for updates: Never → Every day". */
  said: string;
  page?: SettingPage;
};

/** A change in the words on the page it came from. */
export const describeChange = (
  $t: MessageFormatter,
  kind: SettingKind,
  change: { path: string; before: unknown; after: unknown },
): ChangeWords => {
  const label = settingLabel($t, kind, change.path);
  const before = settingValue($t, kind, change.path, change.before);
  const after = settingValue($t, kind, change.path, change.after);
  const said =
    typeof change.after === 'boolean' && !hasOptionWords(kind, change.path)
      ? $t(change.after ? 'frameleaf_words_turned_on' : 'frameleaf_words_turned_off', { values: { label } })
      : $t('frameleaf_words_changed', { values: { label, before, after } });
  return { label, before, after, said, page: settingPage(kind, change.path) };
};

const hasOptionWords = (kind: SettingKind, path: string) => wordsFor(kind, path)?.values !== undefined;

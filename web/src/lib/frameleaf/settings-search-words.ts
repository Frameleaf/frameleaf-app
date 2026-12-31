/**
 * What Settings search finds each settings page by (FL-2110): the settings on it, by the name they
 * have there, and other words people use for them. A setting in `setting-words.ts` is already found
 * by its label, so it is listed here only for its other words. Every page needs a line:
 * `settings-search.spec.ts` fails for one without.
 *
 * `name` is a setting's label exactly as its page draws it, because choosing the result opens the
 * page at it. `words` is one string of other words, parted by commas, in every language. "license"
 * and "licence", "color" and "colour", "2FA" and the like go there. Every language keeps the English
 * words after its own: they are typed in all of them, and English text is not loaded beside another.
 *
 * A page is named by its section, or by `<area>/<section>` where two areas have a section of that name. `<area>/`
 * is the page an area opens on.
 */
import type { Translations } from 'svelte-i18n';

export type SearchWords = {
  name?: Translations;
  words?: Translations;
  /** A server setting on a page every account has: only administrators see it there. */
  server?: boolean;
};

const named = (...names: Translations[]): SearchWords[] => names.map((name) => ({ name }));

export type SettingsSearchWords = Readonly<Record<string, readonly SearchWords[]>>;

export const SETTINGS_SEARCH_WORDS: SettingsSearchWords = Object.freeze({
  // Overview
  'overview/': named(
    'frameleaf_overview_checked_title',
    'frameleaf_overview_storage_meter',
    'frameleaf_overview_library_title',
  ),
  // Storage & originals
  'storage/': [{ words: 'frameleaf_cc_words_space' }],
  // FL-2292: the words Immich users and the app's own copy use ("storage template", "machine learning", "MCP").
  'storage-template': [
    { words: 'frameleaf_cc_words_storage_template' },
    ...named('frameleaf_layout_label', 'frameleaf_layout_how_title'),
  ],
  trash: [
    { name: 'frameleaf_deleted_keep_photos', words: 'frameleaf_cc_words_trash' },
    { name: 'frameleaf_deleted_keep_account' },
  ],
  migration: [
    { name: 'frameleaf_move_what_title', words: 'frameleaf_cc_words_move' },
    ...named('frameleaf_move_way_copy'),
  ],
  // Import
  backup: [
    { name: 'frameleaf_backup_schedule_every' },
    { name: 'frameleaf_backup_schedule_upload_limit' },
    { name: 'frameleaf_backup_schedule_upload_hours' },
  ],
  'devices-backup': [{ words: 'frameleaf_cc_words_phones' }],
  takeout: [{ words: 'frameleaf_cc_words_import' }],
  'cloud-drive': [{ words: 'frameleaf_cc_words_drives' }],
  flickr: [{ words: 'frameleaf_cc_words_flickr' }],
  'chat-export': [{ words: 'frameleaf_cc_words_chats' }],
  preservation: named('frameleaf_preservation_packages', 'frameleaf_preservation_restore_open'),
  'cloud-backup-choice': named('frameleaf_backup_keeps_mode_label', 'frameleaf_backup_keeps_favorites'),
  // Search & intelligence
  'smart-search': [
    { name: 'frameleaf_intel_search_describe', words: 'frameleaf_cc_words_smart_search' },
    { words: 'frameleaf_cc_words_machine_learning' },
  ],
  faces: [
    { name: 'frameleaf_intel_faces_recognise', words: 'frameleaf_cc_words_faces' },
    ...named('frameleaf_intel_faces_grouping', 'frameleaf_intel_faces_import'),
  ],
  documents: [
    { name: 'frameleaf_intel_text_read', words: 'frameleaf_cc_words_ocr' },
    ...named('frameleaf_intel_text_languages'),
  ],
  'sensitive-detection': named('frameleaf_intel_locked_suggest', 'frameleaf_intel_locked_caution'),
  descriptions: named(
    'frameleaf_intel_captions_write',
    'frameleaf_intel_captions_length',
    'frameleaf_intel_captions_names',
  ),
  'smart-albums': named('frameleaf_intel_album_words', 'frameleaf_intel_album_strict'),
  // Editing & playback
  image: [
    { name: 'frameleaf_play_img_quality', words: 'frameleaf_cc_words_thumbnails' },
    ...named('frameleaf_play_img_full', 'frameleaf_play_img_rebuild_row'),
  ],
  'video-transcoding': [
    { name: 'frameleaf_play_vid_which', words: 'frameleaf_cc_words_video' },
    ...named('frameleaf_play_vid_quality', 'frameleaf_play_vid_remake_row', 'frameleaf_play_vid_hdr'),
  ],
  masters: named(
    'frameleaf_editing_masters_resolution',
    'frameleaf_editing_masters_colour',
    'frameleaf_editing_masters_audio',
  ),
  restoration: named('frameleaf_editing_restore_style', 'frameleaf_editing_restore_runs'),
  studio: named('frameleaf_editing_studio_export', 'frameleaf_editing_studio_dolby', 'frameleaf_editing_studio_where'),
  // People & sharing
  sharing: [
    { name: 'frameleaf_link_expiry_everyone_label', words: 'frameleaf_cc_words_expiry', server: true },
    { words: 'frameleaf_cc_words_who_sees' },
    ...named('frameleaf_sharing_family_title'),
  ],
  // Library care
  'integrity-checks': named('frameleaf_care_fc_checks_title', 'frameleaf_care_fc_when_problem_title'),
  'found-files': named('frameleaf_found_auto_put_back_name'),
  'same-photo': named('frameleaf_same_photo_title'),
  repair: named('frameleaf_care_fix_list_title'),
  files: [{ name: 'frameleaf_files_pledge' }, { name: 'frameleaf_files_auto_phones_name', server: true }],
  'couldnt-process': named('frameleaf_processing_failure_files'),
  dates: named('frameleaf_date_doctor_recent'),
  rotation: named('frameleaf_rotation_section_title'),
  'tidy-up': named('frameleaf_tidy_what', 'frameleaf_tidy_how_strict'),
  'tidy-up-review': named('frameleaf_tidy_review_title'),
  // FL-940: Nothing lost is found by what people fear ("deleted", "missing", "who deleted").
  'nothing-lost': [{ words: 'frameleaf_ledger_search_keywords' }],
  duplicates: named('frameleaf_dupes_find', 'frameleaf_dupes_how_alike', 'frameleaf_keep_title'),
  'enrichment-care': named('frameleaf_care_prog_list_title', 'frameleaf_care_prog_when_title'),
  'unused-files': named('frameleaf_unused_waiting_title'),
  'location-scan': [{ words: 'frameleaf_cc_words_places' }],
  // Computers & background work
  queues: [{ name: 'frameleaf_bgwork_capacity', words: 'frameleaf_cc_words_jobs' }],
  computers: [
    { words: 'frameleaf_cc_words_machine_learning' },
    ...named('frameleaf_workruns_who', 'frameleaf_workruns_away_title', 'frameleaf_workruns_quality'),
  ],
  hardware: [{ words: 'frameleaf_cc_words_gpu' }],
  'nightly-tasks': named('frameleaf_overnight_run', 'frameleaf_overnight_start_at'),
  // Frameleaf Cloud
  // FL-196: the linked-server tour is reopened from Account & link.
  'cloud-account': [{ words: 'frameleaf_cloud_tour_search_keywords' }],
  'cloud-plan': named('frameleaf_yc_gives', 'frameleaf_yc_cost'),
  'cloud-license': [{ words: 'frameleaf_cc_words_license' }],
  // FL-168: the Public server URL is set there as the address in shared links.
  'cloud-remote': [
    { name: 'frameleaf_ra_links', words: 'frameleaf_remote_public_url_title' },
    { name: 'frameleaf_ra_links', words: 'frameleaf_cc_words_public_url' },
    ...named('frameleaf_remote_domain_title', 'frameleaf_remote_hostname'),
  ],
  'cloud/cloud-processing': named('frameleaf_cp_may_use', 'frameleaf_cp_estimate'),
  'preferences/cloud-processing': named('frameleaf_prefs_processing_yours'),
  'cloud-backup': named('frameleaf_cloud_backup_include_thumbs'),
  // Who can sign in
  authentication: [
    { name: 'frameleaf_signin_provider', words: 'frameleaf_cc_words_sso' },
    { name: 'frameleaf_apps_admin_allow_mcp', words: 'frameleaf_cc_words_mcp' },
    ...named('frameleaf_signin_password', 'frameleaf_signin_require_title'),
  ],
  'frameleaf-signin': named('frameleaf_signin_offer_home', 'frameleaf_signin_who'),
  // Notifications
  notifications: [{ name: 'frameleaf_notify_delivery_host', words: 'frameleaf_cc_words_email' }],
  // FL-421: the prototype finds "What needs your attention" by its alerts.
  signals: [{ words: 'frameleaf_attention_search_keywords' }],
  'email-preferences': named('frameleaf_notify_yours_send'),
  // Server & updates
  'version-check': named('frameleaf_server_updates_look', 'frameleaf_server_updates_early'),
  'after-update': named('frameleaf_after_update_different'),
  // OPS-14: the Public server URL is on this page for every server; Remote access keeps a copy.
  server: [
    { name: 'frameleaf_server_identity_zone', words: 'frameleaf_cc_words_time_zone' },
    { name: 'frameleaf_remote_public_url_title', words: 'frameleaf_cc_words_public_url' },
  ],
  location: [
    { name: 'frameleaf_server_maps_name', words: 'frameleaf_cc_words_geocoding' },
    ...named('frameleaf_server_maps_show'),
  ],
  logging: named('frameleaf_srvadv_trouble_amount'),
  // FL-893: the log viewer is found by the words people use for it.
  logs: [{ words: 'frameleaf_logs_search_keywords' }],
  theme: named('frameleaf_srvadv_styling_use'),
  configuration: named('frameleaf_srvadv_copy_save_or_load', 'frameleaf_srvadv_copy_included'),
  // Maintenance
  mode: [{ words: 'frameleaf_cc_words_maintenance' }],
  backups: named('frameleaf_backup_local_keep', 'frameleaf_backup_local_saved'),
  integrity: named('frameleaf_care_fc_checks_title'),
  // Your preferences
  account: [
    { name: 'frameleaf_prefs_colour', words: 'frameleaf_cc_words_color' },
    { words: 'frameleaf_cc_words_profile' },
    ...named('frameleaf_prefs_profile_photo', 'frameleaf_userpage_username', 'frameleaf_prefs_profile_email'),
  ],
  'app-settings': [
    { name: 'frameleaf_prefs_look_theme', words: 'frameleaf_cc_words_theme' },
    ...named(
      'frameleaf_prefs_look_dates',
      'frameleaf_prefs_look_system_font',
      'frameleaf_prefs_look_motion',
      'frameleaf_prefs_look_start',
      'frameleaf_prefs_look_full_quality',
      'frameleaf_prefs_look_hover',
    ),
  ],
  feature: named('frameleaf_prefs_tools_ratings', 'frameleaf_prefs_tools_cast', 'frameleaf_prefs_top_nav'),
  'download-settings': [{ name: 'frameleaf_prefs_downloads_split', words: 'frameleaf_cc_words_downloads' }],
  'shared-link-defaults': [{ name: 'frameleaf_link_expiry_label', words: 'frameleaf_cc_words_expiry' }],
  'frameleaf-account': named('frameleaf_personal_what_title'),
  children: named('frameleaf_children_list_title', 'frameleaf_userpage_child_password_title'),
  'user-usage-info': [
    { name: 'frameleaf_prefs_numbers_room', words: 'frameleaf_cc_words_quota' },
    { name: 'frameleaf_prefs_numbers_room', words: 'frameleaf_cc_words_space' },
  ],
  'user-purchase-settings': [{ name: 'frameleaf_prefs_supporter_yours', words: 'frameleaf_cc_words_license' }],
  // Your sign-in & privacy
  password: [{ name: 'frameleaf_how_ways', words: 'frameleaf_cc_words_password' }],
  passkeys: named('frameleaf_passkey_yours'),
  'two-step': [
    { name: 'frameleaf_two_step_yours', words: 'frameleaf_cc_words_two_step' },
    ...named('frameleaf_two_step_codes', 'frameleaf_two_step_trusted'),
  ],
  oauth: [{ words: 'frameleaf_cc_words_sso' }],
  'authorized-devices': [{ words: 'frameleaf_cc_words_devices' }],
  'connected-apps': [
    { name: 'frameleaf_apps_setup_title', words: 'frameleaf_cc_words_mcp' },
    ...named('frameleaf_apps_yours'),
  ],
  'account-activity': named('frameleaf_account_activity_what_happened'),
  'legacy-contact': named('frameleaf_legacy_choose', 'frameleaf_legacy_wait'),
  'api-keys': [{ name: 'frameleaf_access_keys_yours', words: 'frameleaf_cc_words_api' }],
  'user-pin-code-settings': [
    { name: 'frameleaf_access_pin_yours', words: 'frameleaf_cc_words_pin' },
    ...named('frameleaf_access_relock_label'),
  ],
  'suppressed-content': [
    { name: 'frameleaf_locked_rules_whose', words: 'frameleaf_cc_words_hide_people' },
    ...named('frameleaf_locked_rules_scope'),
  ],
  'locked-encryption': named('frameleaf_le_passphrase', 'frameleaf_le_again_label'),
  // Users, Libraries and the Trash
  accounts: [
    { name: 'frameleaf_users_create', words: 'frameleaf_cc_words_person' },
    { name: 'frameleaf_userpage_space_for_new', words: 'frameleaf_cc_words_quota' },
  ],
  'external-library': [
    { name: 'frameleaf_checks_nightly', words: 'frameleaf_cc_words_folders' },
    ...named('frameleaf_checks_watch'),
  ],
  contents: named('trash'),
});

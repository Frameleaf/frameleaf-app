import { fillLibraryString } from './library-strings';

/**
 * The storyboard's words (FL-2495), translated by the host and drawn by the adapter. A value the
 * storyboard fills in at run time travels as a `{{name}}` marker, as the bin's Library view does.
 */
export const STORYBOARD_STRINGS = {
  storyboard: { host: 'frameleaf_story_board' },
  storyTrim: { host: 'frameleaf_studio_timeline_tool_trim' },
  storyLength: { host: 'frameleaf_studio_controls_markers_length' },
  storyCrop: { host: 'frameleaf_editor_tool_crop' },
  storyLook: { host: 'frameleaf_story_look' },
  storySpeed: { host: 'frameleaf_video_editor_tool_speed' },
  storySound: { host: 'frameleaf_studio_bin_sound' },
  storyLookOriginal: { host: 'frameleaf_develop_look_original' },
  storyLookWarm: { host: 'frameleaf_develop_look_warm' },
  storyLookCool: { host: 'frameleaf_develop_look_cool' },
  storyLookVivid: { host: 'frameleaf_develop_look_vivid' },
  storyLookFade: { host: 'frameleaf_develop_look_fade' },
  storyLookVintage: { host: 'frameleaf_create_style_vintage' },
  storyLookNoir: { host: 'frameleaf_develop_look_noir' },
  storySteady: { host: 'frameleaf_story_steady' },
  storyMovement: { host: 'frameleaf_create_movement' },
  storyTitle: { host: 'frameleaf_metadata_title' },
  storyOverlay: { host: 'frameleaf_story_overlay' },
  storyCutout: { host: 'frameleaf_studio_cutout_title' },
  storyTransition: { host: 'frameleaf_slideshow_transition' },
  storyMix: { host: 'frameleaf_story_mix' },
  storyCaptions: { host: 'frameleaf_studio_shell_workspace_captions' },
  storyTranscript: { host: 'frameleaf_story_transcript' },
  storyRestore: { host: 'frameleaf_studio_shell_workspace_restore' },
  storyChapters: { host: 'frameleaf_video_chapters' },
  storyChapterHere: { host: 'frameleaf_story_chapter_here' },
  storyShape: { host: 'frameleaf_story_shape' },
  storySplit: { host: 'frameleaf_story_split' },
  storySplitHint: { host: 'frameleaf_story_split_hint' },
  storyFreeze: { host: 'frameleaf_story_freeze' },
  storyBackwards: { host: 'frameleaf_story_backwards' },
  storyEarlier: { host: 'frameleaf_albums_move_earlier' },
  storyLater: { host: 'frameleaf_albums_move_later' },
  storyDelete: { host: 'delete' },
  storyClear: { host: 'clear' },
  storyClose: { host: 'close' },
  storyEdit: { host: 'edit' },
  storyMoreClip: { host: 'frameleaf_story_more_clip' },
  storyMoreFilm: { host: 'frameleaf_story_more_film' },
  storyShortcuts: { host: 'frameleaf_studio_shell_shortcuts' },
  storySettings: { host: 'frameleaf_studio_shell_settings' },
  storyAddMedia: { host: 'frameleaf_story_add_media' },
  storyAdd: { host: 'add' },
  storyAddToFilm: { host: 'frameleaf_story_add_to_film' },
  storyMusic: { host: 'frameleaf_movie_music' },
  storyAddMusic: { host: 'frameleaf_story_add_music' },
  storyNoMusic: { host: 'frameleaf_story_no_music' },
  storyAddFiles: { host: 'frameleaf_studio_bin_add' },
  storyVoice: { host: 'frameleaf_story_voice' },
  storyClips: { host: 'frameleaf_story_clips' },
  storyClipLabel: { host: 'frameleaf_story_clip_label', values: ['number', 'total', 'name', 'length'] },
  storyClipHint: { host: 'frameleaf_story_clip_hint' },
  storyChoose: { host: 'frameleaf_story_choose' },
  storyEmpty: { host: 'frameleaf_story_empty' },
  storySelected: { host: 'frameleaf_story_selected', values: ['count'] },
  storyMoved: { host: 'frameleaf_story_moved', values: ['name', 'number', 'total'] },
  storyPrevious: { host: 'frameleaf_story_previous' },
  storyNext: { host: 'frameleaf_story_next' },
  storyPlay: { host: 'play' },
  storyPause: { host: 'pause' },
  storyPosition: { host: 'frameleaf_story_position' },
  storyFullScreen: { host: 'frameleaf_studio_site_full_screen' },
  storyExitFullScreen: { host: 'frameleaf_viewer_exit_fullscreen' },
  storyStarts: { host: 'frameleaf_story_starts' },
  storyEnds: { host: 'frameleaf_story_ends' },
  storyPart: { host: 'frameleaf_story_part', values: ['length', 'total', 'start', 'end'] },
  storyTrimNote: { host: 'frameleaf_story_trim_note' },
  storyInFilm: { host: 'frameleaf_story_in_film', values: ['length'] },
  storyNormal: { host: 'frameleaf_color_normal' },
  storySlow: { host: 'frameleaf_story_slow' },
  storyFast: { host: 'frameleaf_bgwork_preset_fast' },
  storyJoinAdd: { host: 'frameleaf_story_join_add', values: ['name'] },
  storyJoinEdit: { host: 'frameleaf_story_join_edit', values: ['name'] },
  storyFilm: { host: 'frameleaf_story_film', values: ['name'] },
  storyMainFilm: { host: 'frameleaf_story_main_film' },
  storyLocked: { host: 'frameleaf_story_locked' },
  storyBeforeStart: { host: 'frameleaf_story_before_start' },
  storyUnsynchronized: { host: 'frameleaf_story_unsynchronized' },
  storySpeedRefused: { host: 'frameleaf_story_speed_refused' },
  storyLeft: { host: 'frameleaf_story_left', values: ['count'] },
  storyRemoveLeft: { host: 'remove' },
  storyUndo: { host: 'undo' },
  storyTransitionRemoved: { host: 'frameleaf_story_transition_removed' },
  storyTransitionShorter: { host: 'frameleaf_story_transition_shorter' },
  storyTransitionMoved: { host: 'frameleaf_story_transition_moved' },
  storyCaptionsCut: { host: 'frameleaf_story_captions_cut', values: ['count'] },
  storySoundCut: { host: 'frameleaf_story_sound_cut', values: ['count'] },
  storyKeyframesLost: { host: 'frameleaf_story_keyframes_lost' },
  storyAddFailed: { host: 'frameleaf_studio_bin_library_add_failed' },
} as const satisfies Record<string, { host: string; values?: readonly string[] }>;

export type StoryboardString = keyof typeof STORYBOARD_STRINGS;
type HostKey = (typeof STORYBOARD_STRINGS)[StoryboardString]['host'];
type Translate = (key: HostKey, options?: { values?: Record<string, string> }) => string;

/** The host's translation of every storyboard string, with run-time markers left in place. */
export const storyboardStrings = (translate: Translate): Record<StoryboardString, string> =>
  Object.fromEntries(
    Object.entries(STORYBOARD_STRINGS).map(([name, entry]) => [
      name,
      'values' in entry
        ? translate(entry.host, { values: Object.fromEntries(entry.values.map((value) => [value, `{{${value}}}`])) })
        : translate(entry.host),
    ]),
  ) as Record<StoryboardString, string>;

export const fillStoryboardString = fillLibraryString;

/**
 * The words of the editor controls added in one engine pass (FL-1562 "Your fonts", FL-1555 the
 * transition's sound and alignment, FL-1561 a sound clip's channels, FL-1563 marker ranges, notes and
 * clip markers, FL-1559 the grade panels, FL-1560 the timecode settings, FL-1644 the weight names),
 * translated by the host.
 *
 * The controls live in the engine, whose locale files carry only its English for strings Frameleaf
 * adds. The host sends its own translation of each in `context.strings`, and the adapter writes it
 * over the engine key (`host-engine-strings.ts`), as for the transcript panel (FL-562). A value the
 * engine fills in at run time travels as an i18next `{{name}}` marker.
 */
export const ENGINE_CONTROLS_STRINGS = {
  controlsFontsYours: { host: 'frameleaf_studio_controls_fonts_yours', engine: 'engineControls.fonts.yourFonts' },
  controlsFontsAdd: { host: 'frameleaf_studio_controls_fonts_add', engine: 'engineControls.fonts.addFont' },
  controlsFontsFrameleaf: {
    host: 'frameleaf_studio_controls_fonts_frameleaf',
    engine: 'engineControls.fonts.frameleafFonts',
  },
  controlsFontsWeightCount: {
    host: 'frameleaf_studio_controls_fonts_weight_count',
    engine: 'engineControls.fonts.weightCount',
    values: ['number'],
  },
  // FL-1644: the Weight list's names, 100 to 900.
  controlsFontsWeightName100: {
    host: 'frameleaf_studio_controls_fonts_weight_name_100',
    engine: 'engineControls.fonts.weightNames.100',
  },
  controlsFontsWeightName200: {
    host: 'frameleaf_studio_controls_fonts_weight_name_200',
    engine: 'engineControls.fonts.weightNames.200',
  },
  controlsFontsWeightName300: {
    host: 'frameleaf_studio_controls_fonts_weight_name_300',
    engine: 'engineControls.fonts.weightNames.300',
  },
  controlsFontsWeightName400: {
    host: 'frameleaf_studio_controls_fonts_weight_name_400',
    engine: 'engineControls.fonts.weightNames.400',
  },
  controlsFontsWeightName500: {
    host: 'frameleaf_studio_controls_fonts_weight_name_500',
    engine: 'engineControls.fonts.weightNames.500',
  },
  controlsFontsWeightName600: {
    host: 'frameleaf_studio_controls_fonts_weight_name_600',
    engine: 'engineControls.fonts.weightNames.600',
  },
  controlsFontsWeightName700: {
    host: 'frameleaf_studio_controls_fonts_weight_name_700',
    engine: 'engineControls.fonts.weightNames.700',
  },
  controlsFontsWeightName800: {
    host: 'frameleaf_studio_controls_fonts_weight_name_800',
    engine: 'engineControls.fonts.weightNames.800',
  },
  controlsFontsWeightName900: {
    host: 'frameleaf_studio_controls_fonts_weight_name_900',
    engine: 'engineControls.fonts.weightNames.900',
  },
  controlsTextStrikethrough: {
    host: 'frameleaf_studio_controls_text_strikethrough',
    engine: 'engineControls.text.strikethrough',
  },
  controlsTextCase: { host: 'frameleaf_studio_controls_text_case', engine: 'engineControls.text.case' },
  controlsTextCaseAsTyped: {
    host: 'frameleaf_studio_controls_text_case_as_typed',
    engine: 'engineControls.text.caseAsTyped',
  },
  controlsTextCaseAllCaps: {
    host: 'frameleaf_studio_controls_text_case_all_caps',
    engine: 'engineControls.text.caseAllCaps',
  },
  controlsTextCaseSmallCaps: {
    host: 'frameleaf_studio_controls_text_case_small_caps',
    engine: 'engineControls.text.caseSmallCaps',
  },
  controlsTextShadowNumber: {
    host: 'frameleaf_studio_controls_text_shadow_number',
    engine: 'engineControls.text.shadowNumber',
    values: ['number'],
  },
  controlsTextAddShadow: {
    host: 'frameleaf_studio_controls_text_add_shadow',
    engine: 'engineControls.text.addShadow',
  },
  controlsTextRemoveShadow: {
    host: 'frameleaf_studio_controls_text_remove_shadow',
    engine: 'engineControls.text.removeShadow',
    values: ['number'],
  },
  controlsTextStrokeNumber: {
    host: 'frameleaf_studio_controls_text_stroke_number',
    engine: 'engineControls.text.strokeNumber',
    values: ['number'],
  },
  controlsTextAddStroke: {
    host: 'frameleaf_studio_controls_text_add_stroke',
    engine: 'engineControls.text.addStroke',
  },
  controlsTextRemoveStroke: {
    host: 'frameleaf_studio_controls_text_remove_stroke',
    engine: 'engineControls.text.removeStroke',
    values: ['number'],
  },
  controlsTextDirection: {
    host: 'frameleaf_studio_controls_text_direction',
    engine: 'engineControls.text.direction',
  },
  controlsTextDirectionHorizontal: {
    host: 'frameleaf_studio_controls_text_direction_horizontal',
    engine: 'engineControls.text.directionHorizontal',
  },
  controlsTextDirectionVertical: {
    host: 'frameleaf_studio_controls_text_direction_vertical',
    engine: 'engineControls.text.directionVertical',
  },
  controlsTextPath: {
    host: 'frameleaf_studio_controls_text_path',
    engine: 'engineControls.text.path',
  },
  controlsTextPathNone: {
    host: 'frameleaf_studio_controls_text_path_none',
    engine: 'engineControls.text.pathNone',
  },
  controlsTextPathArc: {
    host: 'frameleaf_studio_controls_text_path_arc',
    engine: 'engineControls.text.pathArc',
  },
  controlsTextPathCircle: {
    host: 'frameleaf_studio_controls_text_path_circle',
    engine: 'engineControls.text.pathCircle',
  },
  controlsTextPathWave: {
    host: 'frameleaf_studio_controls_text_path_wave',
    engine: 'engineControls.text.pathWave',
  },
  controlsTextPathBend: {
    host: 'frameleaf_studio_controls_text_path_bend',
    engine: 'engineControls.text.pathBend',
  },
  controlsTextPathRadius: {
    host: 'frameleaf_studio_controls_text_path_radius',
    engine: 'engineControls.text.pathRadius',
  },
  controlsTextPathOffset: {
    host: 'frameleaf_studio_controls_text_path_offset',
    engine: 'engineControls.text.pathOffset',
  },
  controlsTextPathFlip: {
    host: 'frameleaf_studio_controls_text_path_flip',
    engine: 'engineControls.text.pathFlip',
  },
  controlsTextPathNormal: {
    host: 'frameleaf_studio_controls_text_path_normal',
    engine: 'engineControls.text.pathNormal',
  },
  controlsTextPathFlipped: {
    host: 'frameleaf_studio_controls_text_path_flipped',
    engine: 'engineControls.text.pathFlipped',
  },
  controlsFontsKeptNote: { host: 'frameleaf_studio_controls_fonts_kept_note', engine: 'engineControls.fonts.keptNote' },
  controlsFontsNotServed: {
    host: 'frameleaf_studio_controls_fonts_not_served',
    engine: 'engineControls.fonts.notServed',
    values: ['name'],
  },
  controlsFontsCaptionNotServed: {
    host: 'frameleaf_studio_controls_fonts_caption_not_served',
    engine: 'engineControls.fonts.captionNotServed',
    values: ['name'],
  },
  controlsFontsAddFailed: {
    host: 'frameleaf_studio_controls_fonts_add_failed',
    engine: 'engineControls.fonts.addFailed',
  },
  controlsFontsFull: { host: 'frameleaf_studio_controls_fonts_full', engine: 'engineControls.fonts.full' },
  controlsFontsTooLarge: { host: 'frameleaf_studio_controls_fonts_too_large', engine: 'engineControls.fonts.tooLarge' },
  controlsTransitionAlignment: {
    host: 'frameleaf_studio_controls_transition_alignment',
    engine: 'engineControls.transition.alignment',
  },
  controlsTransitionAlignStart: {
    host: 'frameleaf_studio_controls_transition_align_start',
    engine: 'engineControls.transition.align.start',
  },
  controlsTransitionAlignCentre: {
    host: 'frameleaf_studio_controls_transition_align_centre',
    engine: 'engineControls.transition.align.centre',
  },
  controlsTransitionAlignEnd: {
    host: 'frameleaf_studio_controls_transition_align_end',
    engine: 'engineControls.transition.align.end',
  },
  controlsTransitionAlignNoteStart: {
    host: 'frameleaf_studio_controls_transition_align_note_start',
    engine: 'engineControls.transition.alignNote.start',
  },
  controlsTransitionAlignNoteCentre: {
    host: 'frameleaf_studio_controls_transition_align_note_centre',
    engine: 'engineControls.transition.alignNote.centre',
  },
  controlsTransitionAlignNoteEnd: {
    host: 'frameleaf_studio_controls_transition_align_note_end',
    engine: 'engineControls.transition.alignNote.end',
  },
  controlsTransitionSound: {
    host: 'frameleaf_studio_controls_transition_sound',
    engine: 'engineControls.transition.sound',
  },
  controlsTransitionCurvePower: {
    host: 'frameleaf_studio_controls_transition_curve_power',
    engine: 'engineControls.transition.curve.power',
  },
  controlsTransitionCurveGain: {
    host: 'frameleaf_studio_controls_transition_curve_gain',
    engine: 'engineControls.transition.curve.gain',
  },
  controlsTransitionCurveExponential: {
    host: 'frameleaf_studio_controls_transition_curve_exponential',
    engine: 'engineControls.transition.curve.exponential',
  },
  controlsTransitionCurveNotePower: {
    host: 'frameleaf_studio_controls_transition_curve_note_power',
    engine: 'engineControls.transition.curveNote.power',
  },
  controlsTransitionCurveNoteGain: {
    host: 'frameleaf_studio_controls_transition_curve_note_gain',
    engine: 'engineControls.transition.curveNote.gain',
  },
  controlsTransitionCurveNoteExponential: {
    host: 'frameleaf_studio_controls_transition_curve_note_exponential',
    engine: 'engineControls.transition.curveNote.exponential',
  },
  controlsTransitionCurveGraph: {
    host: 'frameleaf_studio_controls_transition_curve_graph',
    engine: 'engineControls.transition.curveGraph',
  },
  controlsTransitionSoundApplies: {
    host: 'frameleaf_studio_controls_transition_sound_applies',
    engine: 'engineControls.transition.soundApplies',
  },
  controlsTransitionSoundPair: {
    host: 'frameleaf_studio_controls_transition_sound_pair',
    engine: 'engineControls.transition.soundPair',
    values: ['before', 'after'],
  },
  controlsChannelsLabel: { host: 'frameleaf_studio_controls_channels_label', engine: 'engineControls.channels.label' },
  controlsChannelsStereo: {
    host: 'frameleaf_studio_controls_channels_stereo',
    engine: 'engineControls.channels.choice.stereo',
  },
  controlsChannelsMonoLeft: {
    host: 'frameleaf_studio_controls_channels_mono_left',
    engine: 'engineControls.channels.choice.monoLeft',
  },
  controlsChannelsMonoRight: {
    host: 'frameleaf_studio_controls_channels_mono_right',
    engine: 'engineControls.channels.choice.monoRight',
  },
  controlsChannelsMonoMix: {
    host: 'frameleaf_studio_controls_channels_mono_mix',
    engine: 'engineControls.channels.choice.monoMix',
  },
  controlsChannelsDualMono: {
    host: 'frameleaf_studio_controls_channels_dual_mono',
    engine: 'engineControls.channels.choice.dualMono',
  },
  controlsChannelsFront: {
    host: 'frameleaf_studio_controls_channels_front',
    engine: 'engineControls.channels.choice.front',
  },
  controlsChannelsCentre: {
    host: 'frameleaf_studio_controls_channels_centre',
    engine: 'engineControls.channels.choice.centre',
  },
  controlsChannelsLfe: { host: 'frameleaf_studio_controls_channels_lfe', engine: 'engineControls.channels.choice.lfe' },
  controlsChannelsSurround: {
    host: 'frameleaf_studio_controls_channels_surround',
    engine: 'engineControls.channels.choice.surround',
  },
  controlsChannelsSurroundGroup: {
    host: 'frameleaf_studio_controls_channels_surround_group',
    engine: 'engineControls.channels.surroundGroup',
  },
  controlsChannelsMixed: { host: 'frameleaf_studio_controls_channels_mixed', engine: 'engineControls.channels.mixed' },
  controlsChannelsCustom: {
    host: 'frameleaf_studio_controls_channels_custom',
    engine: 'engineControls.channels.custom',
  },
  controlsChannelsNote: { host: 'frameleaf_studio_controls_channels_note', engine: 'engineControls.channels.note' },
  controlsMarkersLength: { host: 'frameleaf_studio_controls_markers_length', engine: 'engineControls.markers.length' },
  controlsMarkersNote: { host: 'frameleaf_studio_controls_markers_note', engine: 'engineControls.markers.note' },
  controlsMarkersAddNote: {
    host: 'frameleaf_studio_controls_markers_add_note',
    engine: 'engineControls.markers.addNote',
  },
  controlsMarkersClipMarkers: {
    host: 'frameleaf_studio_controls_markers_clip_markers',
    engine: 'engineControls.markers.clipMarkers',
  },
  controlsMarkersName: { host: 'frameleaf_studio_controls_markers_name', engine: 'engineControls.markers.name' },
  controlsMarkersTimeIn: {
    host: 'frameleaf_studio_controls_markers_time_in',
    engine: 'engineControls.markers.timeIn',
    values: ['time'],
  },
  controlsMarkersTrimmedOut: {
    host: 'frameleaf_studio_controls_markers_trimmed_out',
    engine: 'engineControls.markers.trimmedOut',
  },
  controlsMarkersAddClipMarker: {
    host: 'frameleaf_studio_controls_markers_add_clip_marker',
    engine: 'engineControls.markers.addClipMarker',
  },
  controlsMarkersRemoveClipMarker: {
    host: 'frameleaf_studio_controls_markers_remove_clip_marker',
    engine: 'engineControls.markers.removeClipMarker',
  },
  controlsMarkersClipMarkersNote: {
    host: 'frameleaf_studio_controls_markers_clip_markers_note',
    engine: 'engineControls.markers.clipMarkersNote',
  },
  controlsGradeHdr: { host: 'frameleaf_studio_controls_grade_hdr', engine: 'engineControls.grade.hdr' },
  controlsGradeCdlNote: { host: 'frameleaf_studio_controls_grade_cdl_note', engine: 'engineControls.grade.cdlNote' },
  controlsGradeFineAdjust: {
    host: 'frameleaf_studio_controls_grade_fine_adjust',
    engine: 'engineControls.grade.fineAdjust',
  },
  controlsGradeRowSlope: {
    host: 'frameleaf_studio_controls_grade_row_slope',
    engine: 'engineControls.grade.row.slope',
  },
  controlsGradeRowOffset: {
    host: 'frameleaf_studio_controls_grade_row_offset',
    engine: 'engineControls.grade.row.offset',
  },
  controlsGradeRowPower: {
    host: 'frameleaf_studio_controls_grade_row_power',
    engine: 'engineControls.grade.row.power',
  },
  controlsGradeRowLift: { host: 'frameleaf_studio_controls_grade_row_lift', engine: 'engineControls.grade.row.lift' },
  controlsGradeRowGamma: {
    host: 'frameleaf_studio_controls_grade_row_gamma',
    engine: 'engineControls.grade.row.gamma',
  },
  controlsGradeRowGain: { host: 'frameleaf_studio_controls_grade_row_gain', engine: 'engineControls.grade.row.gain' },
  controlsGradeLoadCdl: { host: 'frameleaf_studio_controls_grade_load_cdl', engine: 'engineControls.grade.loadCdl' },
  controlsGradeLoadFailed: {
    host: 'frameleaf_studio_controls_grade_load_failed',
    engine: 'engineControls.grade.loadFailed',
  },
  controlsGradeHueHue: { host: 'frameleaf_studio_controls_grade_hue_hue', engine: 'engineControls.grade.hue.hue' },
  controlsGradeHueSat: { host: 'frameleaf_studio_controls_grade_hue_sat', engine: 'engineControls.grade.hue.sat' },
  controlsGradeHueLuma: { host: 'frameleaf_studio_controls_grade_hue_luma', engine: 'engineControls.grade.hue.luma' },
  controlsGradeHueCurve: {
    host: 'frameleaf_studio_controls_grade_hue_curve',
    engine: 'engineControls.grade.hue.curve',
    values: ['kind'],
  },
  controlsGradeHuePoint: {
    host: 'frameleaf_studio_controls_grade_hue_point',
    engine: 'engineControls.grade.hue.point',
    values: ['degrees'],
  },
  controlsGradeHueAddPoint: {
    host: 'frameleaf_studio_controls_grade_hue_add_point',
    engine: 'engineControls.grade.hue.addPoint',
  },
  controlsGradeHueHint: { host: 'frameleaf_studio_controls_grade_hue_hint', engine: 'engineControls.grade.hue.hint' },
  // The scopes' warning (FL-1822): the two states that change how far the readings can be trusted.
  controlsScopeFloatUnavailable: {
    host: 'frameleaf_studio_controls_scope_float_unavailable',
    engine: 'preview.scopes.floatUnavailable',
  },
  controlsScopeStale: { host: 'frameleaf_studio_controls_scope_stale', engine: 'preview.scopes.stale' },
  // Timecode settings and a clip's source timecode (FL-1560).
  controlsTimecodeTitle: {
    host: 'frameleaf_studio_controls_timecode_title',
    engine: 'engineControls.timecode.title',
  },
  controlsTimecodeStartsAt: {
    host: 'frameleaf_studio_controls_timecode_starts_at',
    engine: 'engineControls.timecode.startsAt',
  },
  controlsTimecodeInvalid: {
    host: 'frameleaf_studio_controls_timecode_invalid',
    engine: 'engineControls.timecode.invalid',
  },
  controlsTimecodeDropFrame: {
    host: 'frameleaf_studio_controls_timecode_drop_frame',
    engine: 'engineControls.timecode.dropFrame',
  },
  controlsTimecodeDropFrameHint: {
    host: 'frameleaf_studio_controls_timecode_drop_frame_hint',
    engine: 'engineControls.timecode.dropFrameHint',
  },
  controlsTimecodeDropFrameUnavailable: {
    host: 'frameleaf_studio_controls_timecode_drop_frame_unavailable',
    engine: 'engineControls.timecode.dropFrameUnavailable',
  },
  controlsTimecodeSourceInClipInfo: {
    host: 'frameleaf_studio_controls_timecode_source_in_clip_info',
    engine: 'engineControls.timecode.sourceInClipInfo',
  },
  controlsTimecodeSourceInClipInfoHint: {
    host: 'frameleaf_studio_controls_timecode_source_in_clip_info_hint',
    engine: 'engineControls.timecode.sourceInClipInfoHint',
  },
  controlsTimecodeFrameNumbers: {
    host: 'frameleaf_studio_controls_timecode_frame_numbers',
    engine: 'engineControls.timecode.frameNumbers',
  },
  controlsTimecodeFrameNumbersHint: {
    host: 'frameleaf_studio_controls_timecode_frame_numbers_hint',
    engine: 'engineControls.timecode.frameNumbersHint',
  },
  controlsTimecodePlayheadReads: {
    host: 'frameleaf_studio_controls_timecode_playhead_reads',
    engine: 'engineControls.timecode.playheadReads',
    values: ['timecode'],
  },
  controlsTimecodeSaveFailed: {
    host: 'frameleaf_studio_controls_timecode_save_failed',
    engine: 'engineControls.timecode.saveFailed',
  },
  controlsTimecodeSourceTimecode: {
    host: 'frameleaf_studio_controls_timecode_source_timecode',
    engine: 'engineControls.timecode.sourceTimecode',
  },
  // FL-1639: Slow-motion frames (frame blending and optical-flow retiming).
  controlsTimeInterpolationLabel: {
    host: 'frameleaf_studio_controls_time_interpolation_label',
    engine: 'engineControls.timeInterpolation.label',
  },
  controlsTimeInterpolationOff: {
    host: 'frameleaf_studio_controls_time_interpolation_off',
    engine: 'engineControls.timeInterpolation.choice.off',
  },
  controlsTimeInterpolationFrameBlend: {
    host: 'frameleaf_studio_controls_time_interpolation_frame_blend',
    engine: 'engineControls.timeInterpolation.choice.frameBlend',
  },
  controlsTimeInterpolationOpticalFlow: {
    host: 'frameleaf_studio_controls_time_interpolation_optical_flow',
    engine: 'engineControls.timeInterpolation.choice.opticalFlow',
  },
  controlsTimeInterpolationMixed: {
    host: 'frameleaf_studio_controls_time_interpolation_mixed',
    engine: 'engineControls.timeInterpolation.mixed',
  },
  controlsTimeInterpolationNote: {
    host: 'frameleaf_studio_controls_time_interpolation_note',
    engine: 'engineControls.timeInterpolation.note',
  },
  // Multicam beyond four angles and source timecode sync (FL-1623).
  controlsMulticamSyncByTimecode: {
    host: 'frameleaf_studio_controls_multicam_sync_by_timecode',
    engine: 'engineControls.multicam.syncByTimecode',
  },
  controlsMulticamMatchedByTimecode: {
    host: 'frameleaf_studio_controls_multicam_matched_by_timecode',
    engine: 'engineControls.multicam.matchedByTimecode',
    values: ['timecode'],
  },
  controlsMulticamFlagNoTimecode: {
    host: 'frameleaf_studio_controls_multicam_flag_no_timecode',
    engine: 'engineControls.multicam.flagNoTimecode',
  },
  controlsMulticamRefusalMissingTimecode: {
    host: 'frameleaf_studio_controls_multicam_refusal_missing_timecode',
    engine: 'engineControls.multicam.refusalMissingTimecode',
  },
  controlsMulticamRefusalAngleCount: {
    host: 'frameleaf_studio_controls_multicam_refusal_angle_count',
    engine: 'engineControls.multicam.refusalAngleCount',
  },
  controlsMulticamGridLayout: {
    host: 'frameleaf_studio_controls_multicam_grid_layout',
    engine: 'engineControls.multicam.gridLayout',
  },
  controlsMulticamGridSize: {
    host: 'frameleaf_studio_controls_multicam_grid_size',
    engine: 'engineControls.multicam.gridSize',
    values: ['size'],
  },
  controlsMulticamPageOf: {
    host: 'frameleaf_studio_controls_multicam_page_of',
    engine: 'engineControls.multicam.pageOf',
    values: ['page', 'total'],
  },
  controlsMulticamPreviousPage: {
    host: 'frameleaf_studio_controls_multicam_previous_page',
    engine: 'engineControls.multicam.previousPage',
  },
  controlsMulticamNextPage: {
    host: 'frameleaf_studio_controls_multicam_next_page',
    engine: 'engineControls.multicam.nextPage',
  },
  controlsMulticamCutNote16: {
    host: 'frameleaf_studio_controls_multicam_cut_note_16',
    engine: 'engineControls.multicam.cutNote16',
  },
  // FL-1619: chroma key custom colour, luma key threshold, spatial video noise reduction edge preserve.
  controlsEffectCustomColor: {
    host: 'frameleaf_studio_controls_effect_custom_color',
    engine: 'effects.params.customColor',
  },
  controlsEffectThreshold: {
    host: 'frameleaf_studio_controls_effect_threshold',
    engine: 'effects.params.threshold',
  },
  controlsEffectEdgePreserve: {
    host: 'frameleaf_studio_controls_effect_edge_preserve',
    engine: 'effects.params.edgePreserve',
  },
  // FL-1628: Sound effects stack on sound clips.
  controlsSoundEffectsTitle: {
    host: 'frameleaf_studio_controls_sound_effects_title',
    engine: 'engineControls.soundEffects.title',
  },
  controlsSoundEffectsAdd: {
    host: 'frameleaf_studio_controls_sound_effects_add',
    engine: 'engineControls.soundEffects.add',
  },
  controlsSoundEffectsAddEffect: {
    host: 'frameleaf_studio_controls_sound_effects_add_effect',
    engine: 'engineControls.soundEffects.addEffect',
  },
  controlsSoundEffectsEmpty: {
    host: 'frameleaf_studio_controls_sound_effects_empty',
    engine: 'engineControls.soundEffects.empty',
  },
  controlsSoundEffectsBypass: {
    host: 'frameleaf_studio_controls_sound_effects_bypass',
    engine: 'engineControls.soundEffects.bypass',
  },
  controlsSoundEffectsEnable: {
    host: 'frameleaf_studio_controls_sound_effects_enable',
    engine: 'engineControls.soundEffects.enable',
  },
  controlsSoundEffectsBypassed: {
    host: 'frameleaf_studio_controls_sound_effects_bypassed',
    engine: 'engineControls.soundEffects.bypassed',
  },
  controlsSoundEffectsMoveUp: {
    host: 'frameleaf_studio_controls_sound_effects_move_up',
    engine: 'engineControls.soundEffects.moveUp',
  },
  controlsSoundEffectsMoveDown: {
    host: 'frameleaf_studio_controls_sound_effects_move_down',
    engine: 'engineControls.soundEffects.moveDown',
  },
  controlsSoundEffectsRemove: {
    host: 'frameleaf_studio_controls_sound_effects_remove',
    engine: 'engineControls.soundEffects.remove',
  },
  controlsSoundEffectsTypeCompressor: {
    host: 'frameleaf_studio_controls_sound_effects_type_compressor',
    engine: 'engineControls.soundEffects.types.compressor',
  },
  controlsSoundEffectsTypeLimiter: {
    host: 'frameleaf_studio_controls_sound_effects_type_limiter',
    engine: 'engineControls.soundEffects.types.limiter',
  },
  controlsSoundEffectsTypeGate: {
    host: 'frameleaf_studio_controls_sound_effects_type_gate',
    engine: 'engineControls.soundEffects.types.gate',
  },
  controlsSoundEffectsTypeDeEsser: {
    host: 'frameleaf_studio_controls_sound_effects_type_de_esser',
    engine: 'engineControls.soundEffects.types.deEsser',
  },
  controlsSoundEffectsTypeReverb: {
    host: 'frameleaf_studio_controls_sound_effects_type_reverb',
    engine: 'engineControls.soundEffects.types.reverb',
  },
  controlsSoundEffectsTypeNoiseReduction: {
    host: 'frameleaf_studio_controls_sound_effects_type_noise_reduction',
    engine: 'engineControls.soundEffects.types.noiseReduction',
  },
  controlsSoundEffectsTypeParametricEq: {
    host: 'frameleaf_studio_controls_sound_effects_type_parametric_eq',
    engine: 'engineControls.soundEffects.types.parametricEq',
  },
  controlsSoundEffectsParamThreshold: {
    host: 'frameleaf_studio_controls_sound_effects_param_threshold',
    engine: 'engineControls.soundEffects.params.threshold',
  },
  controlsSoundEffectsParamRatio: {
    host: 'frameleaf_studio_controls_sound_effects_param_ratio',
    engine: 'engineControls.soundEffects.params.ratio',
  },
  controlsSoundEffectsParamAttack: {
    host: 'frameleaf_studio_controls_sound_effects_param_attack',
    engine: 'engineControls.soundEffects.params.attack',
  },
  controlsSoundEffectsParamRelease: {
    host: 'frameleaf_studio_controls_sound_effects_param_release',
    engine: 'engineControls.soundEffects.params.release',
  },
  controlsSoundEffectsParamMakeup: {
    host: 'frameleaf_studio_controls_sound_effects_param_makeup',
    engine: 'engineControls.soundEffects.params.makeup',
  },
  controlsSoundEffectsParamCeiling: {
    host: 'frameleaf_studio_controls_sound_effects_param_ceiling',
    engine: 'engineControls.soundEffects.params.ceiling',
  },
  controlsSoundEffectsParamLookahead: {
    host: 'frameleaf_studio_controls_sound_effects_param_lookahead',
    engine: 'engineControls.soundEffects.params.lookahead',
  },
  controlsSoundEffectsParamHold: {
    host: 'frameleaf_studio_controls_sound_effects_param_hold',
    engine: 'engineControls.soundEffects.params.hold',
  },
  controlsSoundEffectsParamRange: {
    host: 'frameleaf_studio_controls_sound_effects_param_range',
    engine: 'engineControls.soundEffects.params.range',
  },
  controlsSoundEffectsParamFrequency: {
    host: 'frameleaf_studio_controls_sound_effects_param_frequency',
    engine: 'engineControls.soundEffects.params.frequency',
  },
  controlsSoundEffectsParamMaxReduction: {
    host: 'frameleaf_studio_controls_sound_effects_param_max_reduction',
    engine: 'engineControls.soundEffects.params.maxReduction',
  },
  controlsSoundEffectsParamRoomSize: {
    host: 'frameleaf_studio_controls_sound_effects_param_room_size',
    engine: 'engineControls.soundEffects.params.roomSize',
  },
  controlsSoundEffectsParamDamping: {
    host: 'frameleaf_studio_controls_sound_effects_param_damping',
    engine: 'engineControls.soundEffects.params.damping',
  },
  controlsSoundEffectsParamWet: {
    host: 'frameleaf_studio_controls_sound_effects_param_wet',
    engine: 'engineControls.soundEffects.params.wet',
  },
  controlsSoundEffectsParamAmount: {
    host: 'frameleaf_studio_controls_sound_effects_param_amount',
    engine: 'engineControls.soundEffects.params.amount',
  },
  controlsSoundEffectsParamFloor: {
    host: 'frameleaf_studio_controls_sound_effects_param_floor',
    engine: 'engineControls.soundEffects.params.floor',
  },
  controlsSoundEffectsParamOutputGain: {
    host: 'frameleaf_studio_controls_sound_effects_param_output_gain',
    engine: 'engineControls.soundEffects.params.outputGain',
  },
} as const satisfies Record<string, { host: string; engine: string; values?: readonly string[] }>;

export type EngineControlsString = keyof typeof ENGINE_CONTROLS_STRINGS;

type EngineControlsHostKey = (typeof ENGINE_CONTROLS_STRINGS)[EngineControlsString]['host'];
type Translate = (key: EngineControlsHostKey, options?: { values?: Record<string, string> }) => string;

/** The host's translation of every control string, with engine markers left in place. */
export function engineControlsStrings(translate: Translate): Record<EngineControlsString, string> {
  const strings = {} as Record<EngineControlsString, string>;
  for (const [name, entry] of Object.entries(ENGINE_CONTROLS_STRINGS) as Array<
    [EngineControlsString, { host: EngineControlsHostKey; values?: readonly string[] }]
  >) {
    const values = Object.fromEntries((entry.values ?? []).map((value) => [value, `{{${value}}}`]));
    strings[name] = entry.values ? translate(entry.host, { values }) : translate(entry.host);
  }
  return strings;
}

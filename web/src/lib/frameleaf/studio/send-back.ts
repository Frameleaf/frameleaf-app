/**
 * Send a Studio project to another video editor (FL-1566): the editors offered, and how the server's
 * list of what a file can't carry is grouped for the dialog.
 */

export type SendBackTarget = 'premiere' | 'resolve' | 'finalcut' | 'aaf' | 'edl';

/**
 * Each target's editor and the file it gets. Product and format names are not translated; the edit
 * decision list, which any editor opens, takes both its lines from the catalogue.
 */
export const SEND_BACK_TARGETS: Record<SendBackTarget, { editor?: string; file?: string }> = {
  premiere: { editor: 'Premiere Pro', file: 'Final Cut Pro 7 XML (.xml)' },
  resolve: { editor: 'DaVinci Resolve', file: 'OpenTimelineIO (.otio)' },
  finalcut: { editor: 'Final Cut Pro', file: 'Final Cut Pro XML (.fcpxml)' },
  aaf: { editor: 'Media Composer, Pro Tools', file: 'AAF (.aaf)' },
  edl: {},
};

/** The OpenTimelineIO archive that also holds the media. */
export const sendBackArchiveName = (fileName: string) => `${fileName.replace(/\.otio$/i, '')}.otioz`;

export type SendBackGroupCode =
  'titles' | 'effects' | 'grades' | 'picture_moves' | 'nests' | 'upper_tracks' | 'edl_cuts';
export type SendBackGroup = { code: SendBackGroupCode; clips: string[] };

type Note = { code: string; clips: string[] };

/**
 * What stays behind, as the dialog lists it. An edit decision list carries cuts, dissolves and speed
 * only, so its titles, effects, picture moves and colour are one line rather than four lists.
 */
export const sendBackGroups = (target: SendBackTarget, notes: readonly Note[]): SendBackGroup[] => {
  const clipsOf = (code: string) => notes.find((note) => note.code === code)?.clips ?? [];
  const groups: SendBackGroup[] =
    target === 'edl'
      ? [
          { code: 'edl_cuts', clips: [] },
          { code: 'upper_tracks', clips: clipsOf('upper-tracks') },
          { code: 'nests', clips: clipsOf('nests') },
        ]
      : [
          { code: 'titles', clips: clipsOf('titles') },
          { code: 'effects', clips: clipsOf('effects') },
          { code: 'grades', clips: clipsOf('grades') },
          { code: 'picture_moves', clips: clipsOf('picture-moves') },
          { code: 'nests', clips: clipsOf('nests') },
        ];
  return groups.filter((group) => group.code === 'edl_cuts' || group.clips.length > 0);
};

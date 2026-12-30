/**
 * The Studio host adapter contract (FL-88, `STU-201`).
 *
 * Svelte stays the authentication, navigation, permission, library and settings host. The
 * vendored React editor is mounted into one element through the small typed lifecycle
 * boundary defined here: `mount` once, `update` when the host's view of the world changes,
 * `dispose` on exit or on access loss.
 *
 * Boundary rules, including FL-96 (no client API dependency in preview):
 *
 * - The contract passes data, never credentials: there is no token, no API base URL and no SDK
 *   instance in `StudioHostContext`, media arrives as URLs the host built, and everything else goes
 *   through `StudioHostServices`. This is a design discipline, not a security boundary: the engine
 *   runs same-origin with the session's cookies, so it could call the API itself. It is trusted
 *   because it is the pinned, hash-verified Freecut revision built with Frameleaf's adapter; the
 *   server still authorizes every request on its own.
 * - The engine never writes storage. A canonical change is a `StudioCommandEnvelope` handed to
 *   `submitCommands`; the editor's own autosave hands the complete graph to `stageDraft` (the
 *   FL-89 draft primitive). Either way the host applies revision, lease and access rules, and the
 *   server validates the envelope again before it stores a revision.
 * - The engine renders into the element it is given and owns nothing global. The host owns
 *   the route, the document title, the theme and the full-screen chrome.
 * - `dispose` must release media element sources and object URLs, AudioContexts, GPU
 *   devices, workers, subscriptions and the project lease, and must be safe to call twice.
 *
 * The adapters that satisfy this contract live outside `studio/vendor/freecut`, which is a
 * provenance-checked snapshot that no story edits.
 */
import type { StudioSourceResolutionRequestDto, StudioSourceResolutionDto } from '@frameleaf/sdk';
import type { StudioRenderCandidateDto } from '@frameleaf/sdk';
import type { AdvancedString } from './advanced-strings';
import type { BinString } from './bin-strings';
import type { CaptionLanguageEngineString } from './caption-language-strings';
import type { StudioCaptionTranslationRequest, StudioCaptionTranslationResult } from './caption-languages';
import type { CaptionStyleEngineString } from './caption-style-strings';
import type {
  CloudCaptionEngineString,
  StudioCloudCaptionJob,
  StudioCloudCaptionRequest,
  StudioCloudCaptionState,
} from './cloud-captions';
import { studioCapabilityIds } from './commands';
import type { StudioCapabilityId, StudioCommandEnvelope, StudioCommandResult, StudioDuration } from './commands';
import type { StudioCutoutRequest, StudioCutoutState, StudioCutoutSubjectRef } from './cutout';
import type { CutoutEngineString } from './cutout-strings';
import type { DialogString } from './dialog-strings';
import type { EngineControlsString } from './engine-controls-strings';
import type { StudioGeneratedMedia } from './generated-media';
import type { LibraryPanelString } from './library-strings';
import type { StudioPreviewView } from './preview';
import type { ShellString } from './shell-strings';
import type { StabiliseEngineString } from './stabilise-strings';
import type { StoryboardString } from './storyboard-strings';
import type { TimelineString } from './timeline-strings';
import type { TranscriptEngineString } from './transcript-strings';
import type { VoiceCleanupEngineString } from './voice-cleanup-strings';

/* ------------------------------------------------------------------ */
/* What the host tells the engine                                       */
/* ------------------------------------------------------------------ */

/**
 * Who is editing. Identity only: the engine shows it and attributes review comments with
 * it. Authorization is decided by the server on every command, never by this object.
 */
export interface StudioAuthContext {
  userId: string;
  name: string;
  /** Absolute URL for the avatar, or null when the account has no profile image. */
  avatarUrl: string | null;
  /** BCP 47 tag the shell resolved, so the engine formats numbers and dates the same way. */
  locale: string;
  /**
   * The person's "Dates and numbers" choice (FL-1822), a BCP 47 tag, which can differ from the
   * interface language. Absent means the device's format. The editor writes numbers with it.
   */
  numberLocale?: string;
}

export type StudioAssetKind = 'image' | 'video';

/**
 * One item of library media the engine may place on the timeline. The host resolves every
 * URL with the session's own credentials before handing it over; the engine only ever puts
 * these strings into `src` attributes.
 */
export interface StudioAssetRef {
  id: string;
  kind: StudioAssetKind;
  name: string;
  /**
   * Source duration in seconds for video, null for stills — an exact rational (FL-93), not a
   * float. The library stores whole milliseconds, so 12500 ms arrives as 25/2 and a clip placed
   * at the end of this one starts at exactly 25/2, not at 12.499999999999998.
   */
  duration: StudioDuration | null;
  thumbnailUrl: string;
  previewUrl: string;
  /** Video playback source, null for stills. */
  playbackUrl: string | null;
  /** The original is missing from storage, so the engine must not offer it as a source. */
  isOffline: boolean;
  /** Pixel size the library recorded, when it has one; the engine probes the rest. */
  width?: number | null;
  height?: number | null;
  /** The original's MIME type, when the library knows it. */
  mimeType?: string | null;
  /** Exact source cadence for admitted generated media. */
  frameRate?: { num: number; den: number };
  /**
   * FL-97 owner decision: the original is HDR (PQ, HLG or Dolby Vision), as the server's
   * `resources.hdrSources` says for placed videos. A project that places it is an HDR project.
   * The playback stream the engine reads is not the original, so it cannot tell by itself.
   */
  hdr?: boolean;
  /**
   * FL-97: the Studio HDR intermediate of an HDR original (10-bit BT.2020 PQ/HLG, no metadata),
   * once the server has made it (`resources.hdrProxySources`). An HDR project decodes it for real
   * HDR pixels; until then the engine reads the SDR playback stream.
   */
  hdrSourceUrl?: string;
  /**
   * FL-1560: the original's own timecode, its first frame's label as the camera wrote it
   * (`HH:MM:SS:FF`, `;` before the frames for drop-frame), when the file carries one.
   */
  sourceTimecode?: string | null;
}

/* ------------------------------------------------------------------ */
/* Add from your library (FL-636)                                       */
/* ------------------------------------------------------------------ */

export type StudioLibraryType = 'all' | 'photo' | 'video';

/**
 * A search of the person's whole library from the bin's Library view: smart search for `text`, with
 * the same filters as the library's Search. `month` is `YYYY-MM`; `page` starts at 1.
 */
export interface StudioLibraryQuery {
  text?: string | null;
  type?: StudioLibraryType;
  personId?: string | null;
  city?: string | null;
  month?: string | null;
  page?: number;
}

/** One page of results, already projected and authorized by the host like `StudioHostContext.assets`. */
export interface StudioLibraryResults {
  items: StudioAssetRef[];
  nextPage: number | null;
}

export interface StudioLibraryPerson {
  id: string;
  name: string;
  count: number;
  thumbnailUrl: string;
}

export interface StudioLibraryFacetValue {
  value: string;
  count: number;
}

/** What the Library view's filters offer: named people, places and months (`YYYY-MM`, newest first). */
export interface StudioLibraryFacets {
  people: StudioLibraryPerson[];
  places: StudioLibraryFacetValue[];
  months: StudioLibraryFacetValue[];
}

/**
 * The resolved Frameleaf design tokens for the current theme, as a plain snapshot. The
 * engine styles itself from these rather than reaching into the host's stylesheet, so
 * React and Svelte never share a global CSS scope.
 */
export interface StudioThemeTokens {
  theme: 'dark' | 'light';
  /** Token name (with the leading `--`) to computed value. */
  tokens: Readonly<Record<string, string>>;
}

/**
 * What the deployment can actually do. Ordinary library use and the quick editor stay
 * GPU-free; full Studio needs a worker. `missing` is what the unavailable state names to
 * the person, so it must identify capabilities rather than say "unavailable".
 */
export interface StudioCapabilities {
  /** Local AI analysis: captioning, scene detection, silence and filler detection. */
  analysisWorker: boolean;
  /** Local generation: text to speech and music generation. */
  generationWorker: boolean;
  gpuWorker: boolean;
  renderWorker: boolean;
  previewWorker?: boolean;
  previewStreamWorker?: boolean;
  restorationWorker: boolean;
  transcriptionWorker: boolean;
}

/** One destination's verified render facts, as `GET /ml-destinations/capabilities` publishes them (FL-42). */
export interface StudioRenderEvidence {
  /** Export proof stays together for each qualified StudioExport session. Missing proof admits no export. */
  candidates?: readonly StudioRenderCandidateDto[];
  destination: string;
  sessions: number;
  gpuMemoryBytes: number | null;
  codecs: readonly string[];
  maxBitDepth: number;
  hdr10: boolean;
  dolbyVision: boolean;
}

export const emptyStudioCapabilities = (): StudioCapabilities => ({
  analysisWorker: false,
  generationWorker: false,
  gpuWorker: false,
  renderWorker: false,
  previewWorker: false,
  previewStreamWorker: false,
  restorationWorker: false,
  transcriptionWorker: false,
});

export const missingStudioCapabilities = (capabilities: StudioCapabilities): StudioCapabilityId[] =>
  studioCapabilityIds.filter((id) => capabilities[id] !== true).sort();

/** The capabilities the editor cannot open at all without. */
export const requiredStudioCapabilities: readonly StudioCapabilityId[] = ['gpuWorker', 'renderWorker'];

export const unmetRequiredCapabilities = (capabilities: StudioCapabilities): StudioCapabilityId[] =>
  requiredStudioCapabilities.filter((id) => capabilities[id] !== true);

/**
 * A project the engine opens. `graph` is Freecut's own document, passed through opaquely:
 * the host stores and transports it and never interprets it, so a graph field the host
 * does not know about survives a round trip unchanged. `revision` is what commands are
 * issued against.
 */
export interface StudioProjectHandle {
  id: string;
  name: string;
  revision: number;
  /** Server acknowledgement of this exact saved envelope; never a local graph hash. */
  graphDigest: string | null;
  leaseEpoch: number;
  leaseExpiresAt: string | null;
  /** Opaque Freecut graph. `null` while a project has been created but never saved. */
  graph: unknown;
  /** True when this session holds the write lease; false means read-only review. */
  hasLease: boolean;
  /**
   * Counts the graphs the host put in place itself: a canonical command, undo or redo, Reload and a
   * restore (FL-174). The editor's own drafts never change it. The editor sends back the version its
   * graph was loaded from with every draft; a draft from before the host's latest graph is refused as
   * `superseded`, so it can never replace a change the host made (the editor reloads to show it).
   * Absent means 0.
   */
  graphVersion?: number;
}

/** Historical client-reported processing evidence; source labels grant no access. */
export type ProcessingProvenanceInput = {
  version: 1;
  family: 'anime4k';
  evidence: 'client-reported';
  variant: 'animation' | 'liveAction' | 'threeD';
  source: { namespace: 'freecut-media'; id: string; projectId: string };
  input: { width: number; height: number };
  output: { width: number; height: number; fps: number; frameCount: number; codec: string };
  modelBinding?: { resourceId: string; sha256: string };
};

export type RetainedProcessingProvenance = ProcessingProvenanceInput & { outputSha256: string };

/** A file kept with the project (FL-103 / FL-105), as the editor reads it. */
export interface StudioProjectImportRef {
  /** The media id the editor gave the file; clips place it by this id. */
  id: string;
  /**
   * What the server read from the bytes. A `font` (FL-1562) is never bin media: the editor reads
   * it by id for the titles whose family the project's `metadata.fonts` maps to it. A `lut` is a
   * `.cube` file a colour effect names by `lutId` (FL-1558); the editor never offers it in the bin.
   */
  kind: 'audio' | 'image' | 'video' | 'vector' | 'font' | 'lut';
  name: string;
  /** Content type the server read from the bytes. */
  mimeType: string;
  sizeBytes: number;
  /** SHA-256 verified by the server; older hosts may omit it. */
  checksum?: string;
  processingProvenance?: RetainedProcessingProvenance;
  /**
   * Same-origin path of the bytes. It carries no credential: the owner's session cookie authorizes
   * it, exactly as for the page itself.
   */
  url: string;
}

/** A file the editor imported, for the host to keep with the project. */
export interface StudioEditorScope {
  projectId: string;
  userId: string;
  graphVersion: number;
}

export type StudioEditorCommitResult =
  { status: 'saved'; revision: number; graphDigest: string | null } | { status: 'rejected'; reason: string };

/** A font file added in the editor (FL-1562), for the host to keep with the project. */
export interface StudioProjectFontUpload {
  /** The import id the editor gave the font; `metadata.fonts` names it as `importId`. */
  id: string;
  fileName: string;
  file: Blob;
}

/** A kept font: where the editor reads its bytes, and the face the server read from them. */
export interface StudioProjectFontRef extends StudioProjectImportRef {
  kind: 'font';
  /** The family name the file gives itself. */
  family: string;
  /** 100 to 900. */
  weight: number;
  style: 'normal' | 'italic';
}

export interface StudioProjectImportUpload {
  id: string;
  fileName: string;
  file: Blob;
  scope?: StudioEditorScope;
  publicationId?: string;
  processingProvenance?: ProcessingProvenanceInput;
}

export interface StudioPublicationReceipt {
  publicationId: string;
  importId: string;
  state: 'registered' | 'preparing' | 'published' | 'aborted';
  createdAt: string;
  expiresAt: string;
  cleanupPending: boolean;
  imported?: StudioProjectImportRef;
}

export type StudioReceiptPage = { items: StudioPublicationReceipt[]; nextCursor: string | null };
export type StudioCancelResult = { status: 'cancelled' | 'already-published'; receipt: StudioPublicationReceipt };

export interface StudioHostContext {
  project: StudioProjectHandle;
  /** Changes whenever acknowledged sources or host authority change. */
  sourceEpoch?: number;
  /**
   * Library media offered in the bin, including the selection a "make a movie" handoff
   * carried in. Ordering is the host's: the handoff selection first, in the order the
   * person chose it.
   */
  assets: readonly StudioAssetRef[];
  /** Authenticated generated resources, kept separate from library identities. */
  generatedMedia?: readonly StudioGeneratedMedia[];
  /**
   * Files kept with this project rather than the library (FL-103 recordings, FL-105 imports): the
   * owner's own, each under the media id the editor gave it, so the clips that place it resolve.
   */
  projectImports?: readonly StudioProjectImportRef[];
  /** Asset ids the handoff asked the editor to start from, in order. */
  handoffAssetIds: readonly string[];
  auth: StudioAuthContext;
  theme: StudioThemeTokens;
  capabilities: StudioCapabilities;
  /**
   * What qualified render workers verified, per destination (FL-42): GPU memory, encoders and colour
   * precision. The export sheet judges each format, colour and resolution with
   * `studioRenderChoices` (`render-output.ts`) and shows a choice the server would refuse as
   * disabled with its reason; the server still decides when the export is submitted. Absent or
   * empty means no qualified render worker is live, so every export would be refused.
   */
  renderEvidence?: readonly StudioRenderEvidence[];
  /**
   * The remote preview, as data (FL-96).
   *
   * This is the `preview-ready` direction of the preview contract. The engine asks for a frame
   * by sending a `preview.request` command envelope and receives the answer here on the next
   * `update`; it never fetches a frame itself, because it has nothing to fetch one with. The
   * phase is honest — `rendering`, `stale` and `unavailable` mean what they say — so the engine
   * and the host chrome can both show the truth rather than an old frame passed off as current.
   */
  preview: StudioPreviewView;
  /**
   * The host shows the server preview in its own panel (FL-96): exact frames while paused and the
   * streamed playback while playing. Present means the engine's own server preview panel stays out
   * of sight and only asks for exact frames, while this is `true`, on the host's behalf.
   */
  serverPreviewOpen?: boolean;
  /** False when the browser reports no network; the engine must go read-only. */
  online: boolean;
  /**
   * The workspace layout, when the host can store one (FL-91). Absent or `unavailable` means the
   * engine uses its defaults and must not assume anything it lays out is kept.
   */
  workspace?: StudioWorkspaceView;
  /**
   * Basic or Advanced (`Studio.jsx:2626-2633`, `setSettings({ mode })`). The host owns the
   * header's switch and hands the choice to the engine, which shows the fuller workspace in
   * Advanced. Absent means Basic.
   */
  mode?: StudioWorkspaceMode;
  /** Outside Advanced, show the storyboard (FL-2495, Frameleaf 2.0) instead of the editor's own layout. */
  storyboard?: boolean;
  /** The host's Restore panel is open, so the editor draws its Restore tab as the chosen one (FL-2118). */
  restoreOpen?: boolean;
  /**
   * The few words the adapter's own chrome shows (the server preview panel), already translated by
   * the host, because the engine's locale files do not carry Frameleaf strings.
   */
  strings?: Readonly<Partial<Record<StudioAdapterString, string>>>;
  /**
   * The host answers the bin's Library view (FL-636): `searchLibrary`, `libraryFacets` and
   * `addLibraryAssets` are all present. Set by the frame engine from the services it was given; absent
   * or false means the bin offers no Library view.
   */
  librarySearch?: boolean;
  /**
   * The host keeps font files added in the title inspector (FL-1562): `uploadProjectFont` is present.
   * Set by the frame engine from the services it was given; absent or false means no "Add font…".
   */
  projectFonts?: boolean;
  /**
   * Where the quick editor that opened Studio had its playhead (FL-113), as exact seconds. The engine
   * starts there once, when it mounts; later updates never move the playhead.
   */
  handoffPlayhead?: { num: number; den: number } | null;
  /**
   * Move the playhead to an exact instant (FL-1545: a note of an imported project). Applied once per
   * `id`; the same request in a later update does nothing.
   */
  seekRequest?: { id: number; num: number; den: number } | null;
  /** Undo or redo one change in the editor (FL-2495); each `id` is acted on once. */
  historyRequest?: { id: number; kind: 'undo' | 'redo' } | null;
  /**
   * The host holds edits the person has not decided about: a conflict (the head moved, for example
   * after a take over) or a lost lease. The engine keeps showing those edits and does not reload
   * from `project.graph` until the person chooses Reload, Take over or Save as copy.
   */
  draftHeld?: boolean;
}

export type StudioAdapterString =
  | AdvancedString
  | 'previewTitle'
  | 'previewShow'
  | 'previewHide'
  | 'previewRendering'
  | 'previewStale'
  | 'previewUnavailable'
  | 'previewToneMapped'
  | 'previewNoWorker'
  /** The browser has no WebGPU: the editor's own picture leaves out GPU effects (FL-96, FL-112). */
  | 'previewWithoutWebGpu'
  /** An edit made on a graph the host has since replaced was not kept (FL-174). */
  | 'editSuperseded'
  /**
   * A file imported or recorded in the editor could not be kept with the project (FL-103 / FL-105).
   * `{file}` is its name and `{reason}` the server's answer.
   */
  | 'importNotKept'
  /** An upscaled file's cancel could not be confirmed: it may still be kept with the project. */
  | 'importCancelUnknown'
  /** A relinked file is saved, but this editor must be reloaded before more edits. */
  | 'relinkReload'
  /** A missing file was relinked and the project saved. */
  | 'relinkSaved'
  /**
   * A drag or add onto a locked track was refused (FL-450). The adapter writes it over the
   * engine's own English for that message, so the editor's refusal speaks the host's language.
   */
  | 'lockedTrackRefused'
  /** The transcript panel's words (FL-562), written over the engine's English the same way. */
  | TranscriptEngineString
  /** The cut-out card's words (FL-639), the same way. */
  | CutoutEngineString
  /** The Stabilise card's words (FL-638), the same way. */
  | StabiliseEngineString
  /** The Caption style card's words (FL-640), written over the engine's English the same way. */
  | CaptionStyleEngineString
  /** The "Clean up voice" card's words (FL-637), the same way. */
  | VoiceCleanupEngineString
  /** The captions Languages card's words (FL-641), the same way. */
  | CaptionLanguageEngineString
  | CloudCaptionEngineString
  /** The editor controls of FL-1562, FL-1555, FL-1561, FL-1563 and FL-1559, the same way. */
  | EngineControlsString
  /** The editor's tab bar, its More menu and its error screen (FL-1822), the same way. */
  | ShellString
  /** The editor's timeline toolbar (FL-1822), the same way. */
  | TimelineString
  /** The editor's media bin (FL-1822), the same way. */
  | BinString
  /** The editor's Keyboard shortcuts and Editor settings dialogs (FL-1822), the same way. */
  | DialogString
  /** The bin's Library view (FL-636), drawn by the adapter. */
  | LibraryPanelString
  /** The storyboard (FL-2495), drawn by the adapter. */
  | StoryboardString;

export type StudioWorkspaceMode = 'basic' | 'advanced';

/* ------------------------------------------------------------------ */
/* Workspace layout (FL-91)                                             */
/* ------------------------------------------------------------------ */

/**
 * The editor's own workspace: which panels are open, their sizes, the zoom of the timeline.
 *
 * Freecut keeps this in a workspace folder (`infrastructure/storage/workspace-fs`). In Frameleaf it
 * is stored per account on the server (`GET`/`PUT /studio/workspace`), never in a folder handle, so
 * it follows the person to Safari and Firefox and to another device. What it contains is the
 * engine's to define; the server keeps it as the same JSON value (not its key order). When it cannot be read or kept the host
 * says so plainly: `unavailable` means the engine starts from its own defaults and nothing it lays
 * out is persisted. It is never a silent no-op that looks like a save.
 *
 * The project document itself is not workspace state. It is stored, versioned and exported through
 * the project session and portable bundles, which work today.
 */
export type StudioWorkspaceView =
  /**
   * `engine-absent`: nothing to lay out yet. `storage-unavailable`: the server could not read the
   * stored layout (offline, or the fork schema mid-handoff), so the engine starts from defaults.
   */
  | { state: 'unavailable'; reason: 'engine-absent' | 'storage-unavailable' }
  | {
      state: 'ready';
      /** Opaque engine layout, returned as the same JSON value it was saved as (key order and spacing are not kept). */
      layout: unknown;
      savedAt: string | null;
    };

export type StudioWorkspaceSaveResult = { status: 'saved'; savedAt: string } | { status: 'unavailable' };

/**
 * The answer to `stageDraft`. `staged` means the host holds the graph and autosave will store it
 * as the next revision; every other status says why it will not, so the editor never believes an
 * edit is kept when it is not.
 */
export type StudioDraftResult =
  | { status: 'staged' }
  | {
      status: 'rejected';
      /**
       * `superseded`: the draft was built on a graph the host has since replaced itself (FL-174). It is
       * not kept; the editor takes the host's graph instead.
       */
      reason: 'invalid' | 'forbidden' | 'lease-lost' | 'offline' | 'superseded';
    };

export const unavailableStudioWorkspace = (): StudioWorkspaceView => ({
  state: 'unavailable',
  reason: 'engine-absent',
});

/* ------------------------------------------------------------------ */
/* What the engine may ask the host to do                               */
/* ------------------------------------------------------------------ */

export type StudioNavigationTarget = { kind: 'library' } | { kind: 'activity' } | { kind: 'asset'; assetId: string };

export type StudioNotificationTone = 'info' | 'error';

/**
 * The only channel out of the engine. Every method is async or fire-and-forget on purpose:
 * the engine may not assume any of them succeed, and none of them expose transport
 * details.
 */
export interface StudioHostServices {
  /**
   * Submit an ordered batch. The host validates, authorizes and applies; the results come
   * back in the same order, one per envelope. A rejected envelope does not stop the ones
   * after it from being evaluated, so partial batches are reported honestly rather than
   * silently dropped.
   */
  submitCommands(envelopes: readonly StudioCommandEnvelope[]): Promise<StudioCommandResult[]>;
  /**
   * Hand the host the editor's complete graph after its own edits (FL-89 autosave, FL-92's
   * "replace graph" draft primitive). `commandIds` names the editor actions the draft contains,
   * for the revision summary. `baseRevision` is the project revision the editor's graph was loaded
   * from, so a draft from an editor still showing an older revision is never judged against a newer
   * head. `graphVersion` is the `StudioProjectHandle.graphVersion` the graph was loaded from (FL-174).
   * The editor frame always sends both; a draft without them is refused as `invalid`, never staged as
   * the host's own. Optional: a host without project storage leaves it out and the editor stays
   * read-only.
   */
  stageDraft?(
    graph: unknown,
    commandIds: readonly string[],
    baseRevision?: number,
    graphVersion?: number,
  ): Promise<StudioDraftResult>;
  /** Save one complete relink graph and acknowledge the leased CAS, never just a staged draft. */
  commitEditorDraft?(graph: unknown, baseRevision: number, scope: StudioEditorScope): Promise<StudioEditorCommitResult>;
  /** Re-read the project, for reconciling after a `stale-revision` rejection. */
  reloadProject(): Promise<StudioProjectHandle>;
  resolveStudioProjectSource?(
    request: StudioSourceResolutionRequestDto,
    scope: StudioEditorScope,
  ): Promise<StudioSourceResolutionDto>;
  /** Resolve one asset the engine knows only by id. */
  resolveAsset(assetId: string): StudioAssetRef | undefined;
  /** Show a message in the host's own notification surface. */
  notify(message: string, tone?: StudioNotificationTone): void;
  /** Ask the host to leave Studio. The host runs the unsaved-changes guard first. */
  navigate(target: StudioNavigationTarget): void;
  /**
   * Report whether the engine holds changes that are not yet persisted. The host uses it
   * for the save indicator and for the navigation guard; it is the engine's only way to
   * block a route change.
   */
  setDirty(dirty: boolean): void;
  /** Report a fatal engine error so the host can show its error state and dispose. */
  reportFatal(error: unknown): void;
  /**
   * Keep the workspace layout (FL-91). Optional: a host without workspace storage leaves it out or
   * answers `unavailable`, and the engine then keeps its layout for the session only.
   */
  saveWorkspace?(layout: unknown): Promise<StudioWorkspaceSaveResult>;
  /**
   * Keep a file the person imported or recorded in the editor with the project (FL-103 / FL-105).
   * The server checks the bytes and refuses what it cannot place. Optional: without it an import
   * lasts only as long as the editor document.
   */
  uploadProjectImport?(upload: StudioProjectImportUpload): Promise<StudioProjectImportRef>;
  /**
   * Keep a font file added in the title inspector with the project (FL-1562). The server reads the
   * family, weight and style from the bytes and refuses what is not a .ttf, .otf or .woff2 font; the
   * editor lists the answered face in the project's `metadata.fonts`. Optional: without it the
   * editor offers no "Add font…".
   */
  uploadProjectFont?(upload: StudioProjectFontUpload): Promise<StudioProjectFontRef>;
  /** A committed publication is reconciled in its original project, never erased by cancellation. */
  cancelProjectImportPublication?(
    importId: string,
    publicationId: string,
    scope: StudioEditorScope,
  ): Promise<StudioCancelResult>;
  /**
   * Report where the playhead is, as an exact rational instant (FL-93), so review comments the
   * person adds from the host's Review panel are pinned there (`Studio.jsx:1759`) rather than at
   * the start of the sequence. Optional; fire and forget.
   */
  reportPlayhead?(time: { num: number; den: number }): void;
  /**
   * The editor's transport (FL-96): playback started or stopped, or the playhead jumped (`seek`).
   * The host drives streamed server playback with it, so the editor's own controls play the server
   * picture in browsers that cannot decode locally. Optional; fire and forget.
   */
  reportTransport?(state: { playing: boolean; time: { num: number; den: number }; seek: boolean }): void;
  /**
   * What this browser can preview locally (FL-96), as the editor measured it when it mounted. Without
   * WebCodecs the host opens its server preview by itself. Optional.
   */
  reportLocalPreviewSupport?(support: { webCodecs: boolean; webGpu: boolean }): void;
  /**
   * The editor's own Export control. The host opens its export dialog, which queues a render-worker
   * job followed in Activity (FL-104, FL-106); the editor never renders or saves an export itself.
   */
  requestExport?(kind: 'video'): void;
  /**
   * The editor's Restore tab (FL-1822). The host opens its Restore panel (FL-115, FL-162); without
   * this the tab still shows and does nothing. `assetId` is the chosen clip's library item (FL-2511), or
   * null when nothing from the library is chosen.
   */
  requestRestore?(assetId: string | null): void;
  /** A workspace tab was chosen while the Restore panel was open: the host component closes it (FL-2118). */
  closeRestore?(): void;
  /** Whether the editor has a change to undo or to redo (FL-2495). `historyRequest` asks for one. */
  reportHistory?(history: { canUndo: boolean; canRedo: boolean }): void;
  /**
   * Cut out the subject (FL-639): who the editor's cut-out card can follow in a clip of the head
   * revision (the named people recognised in it, or the main subject). Optional: without these three
   * the card is not offered.
   */
  listCutoutSubjects?(clipId: string): Promise<StudioCutoutSubjectRef[]>;
  /** Start following the subject through the clip on this server or a computer at home. */
  startCutout?(request: StudioCutoutRequest): Promise<StudioCutoutState>;
  /** Where a cut-out is. A completed one's matte is already among `projectImports` when it answers. */
  readCutout?(cutoutId: string): Promise<StudioCutoutState>;
  /**
   * Captions on Frameleaf Cloud (FL-1304): show the price for one clip. Resolves with the job once it is
   * confirmed, or null when nothing was sent. Optional: without it the editor offers this device only.
   */
  startCloudCaptions?(request: StudioCloudCaptionRequest): Promise<StudioCloudCaptionJob | null>;
  /** Where a confirmed Cloud captions job is, with its lines once it has completed. */
  readCloudCaptions?(id: string): Promise<StudioCloudCaptionState>;
  /** Cloud captions jobs confirmed in this project whose lines have not been read yet. */
  pendingCloudCaptions?(): Promise<StudioCloudCaptionJob[]>;
  /** The editor is done with a job: its lines are added, or the person kept their own. */
  forgetCloudCaptions?(id: string): Promise<void>;
  /**
   * Captions in other languages (FL-641): translate caption lines, sent as text only, on the processing
   * order ("Where work runs"). One translation per line comes back, in order; the editor keeps the
   * timing. Optional: without it the editor says translation is not available.
   */
  translateCaptions?(request: StudioCaptionTranslationRequest): Promise<StudioCaptionTranslationResult>;
  /**
   * Search the whole library for the bin's Library view (FL-636), with the scope and privacy of the
   * library's Search. Optional: without it the bin offers only `assets`.
   */
  searchLibrary?(query: StudioLibraryQuery): Promise<StudioLibraryResults>;
  /** The people, places and months the Library view's filters offer (FL-636). */
  libraryFacets?(): Promise<StudioLibraryFacets>;
  /**
   * Bring library results into this session (FL-636): the host adds each one it may still offer to
   * `StudioHostContext.assets` and answers with their refs, so the engine can place them at once.
   * An id it may not offer (Locked after a relock, trashed, no longer shared) is left out.
   */
  addLibraryAssets?(assetIds: readonly string[]): Promise<StudioAssetRef[]>;
}

/* ------------------------------------------------------------------ */
/* Lifecycle                                                            */
/* ------------------------------------------------------------------ */

export interface StudioEngineInstance {
  /**
   * The host calls this whenever the context changes (theme, capabilities, online state,
   * asset list, project revision). It must be cheap and must not remount.
   */
  update(context: StudioHostContext): void;
  /**
   * Release everything the engine acquired. Must be idempotent: the host calls it on route
   * change, on sign-out, on relock and on a fatal error, and any two of those can race.
   */
  dispose(): Promise<void> | void;
}

/**
 * Canonical command semantics against the real engine (FL-92). Given a stored graph and an ordered
 * batch, the engine applies every command with its own timeline actions and returns the resulting
 * graph, or refuses the whole batch and names the envelope that failed: a batch is atomic, so a
 * partial result is never staged.
 */
export interface StudioCommandEngine {
  apply(
    graph: unknown,
    envelopes: readonly StudioCommandEnvelope[],
    assets: readonly StudioAssetRef[],
    projectId?: string,
    projectImports?: readonly StudioProjectImportRef[],
  ): Promise<StudioCommandApplication>;
  dispose(): void;
}

export type StudioCommandApplication =
  | { status: 'applied'; graph: unknown; digest: string }
  | { status: 'rejected'; index: number; reason: 'invalid' | 'not-implemented' | 'failed'; detail: string };

export interface StudioEngineModule {
  /**
   * The pinned Freecut revision this adapter was built from. The loader refuses a module
   * whose revision is not the one `studio/freecut-provenance.json` records, so a stale or
   * substituted bundle cannot mount silently.
   */
  readonly engineRevision: string;
  /** Feature manifest rows this build claims. Used by the conformance work in FL-85. */
  readonly features: readonly string[];
  mount(target: HTMLElement, context: StudioHostContext, services: StudioHostServices): Promise<StudioEngineInstance>;
  /**
   * Start the command engine (FL-92), separate from any mounted editor so applying a command never
   * disturbs what the person is editing. Absent when the build has no command runtime.
   */
  createCommandEngine?(): Promise<StudioCommandEngine>;
}

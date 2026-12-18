import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SemVer } from 'semver';
import {
  ApiTag,
  AudioCodec,
  DatabaseExtension,
  ExifOrientation,
  JobName,
  TranscodeHardwareAcceleration,
  VectorIndex,
  VideoCodec,
} from 'src/enum.js';

export const IMMICH_SERVER_START = 'Frameleaf Server is listening';

/** FL-863: the eye scoring stored in `asset_face.eyeScoreVersion` (FL-843's landmark model and fit). */
export const EYE_SCORE_VERSION = 1;

/**
 * FL-71: jobs whose data must never be kept or logged: the signup notice carries the new account's
 * password, the mail it queues carries it in the rendered body, and push notices carry private text.
 */
export const JOBS_WITH_SENSITIVE_DATA: ReadonlySet<JobName> = new Set([
  JobName.NotifyUserSignup,
  JobName.SendMail,
  JobName.PushDeliver,
]);

/**
 * FL-71: jobs that are reported (JobError) when their handler throws but are not recorded as failed,
 * so "Retry failed" can never run them again. Each is either sensitive (above), acts on a snapshot
 * that a later retry would replay after it went stale, has side effects a partial run already made,
 * or holds a fixed jobId that a kept failed record would block.
 */
export const JOBS_NOT_RETRIED: ReadonlySet<JobName> = new Set([
  ...JOBS_WITH_SENSITIVE_DATA,
  // the in-app notification and websocket message go out before the steps that can throw
  JobName.NotifyAlbumInvite,
  JobName.NotifyAlbumUpdate,
  // the reports in the data are the ones listed when the job was queued; a retry would trash assets
  // that have been fixed or restored since
  JobName.IntegrityDeleteReports,
  // jobId is the asset id: a kept failed record would silently drop every later migration of it
  JobName.StorageTemplateMigrationSingle,
  // the insert has happened when the event and follow-up jobs throw, so a retry only fails on the
  // unique path; the next library scan picks up whatever was not imported
  JobName.LibrarySyncFiles,
  // FL-179: a run has its own automatic retry and a Retry in run history (a full re-run). A replay of a
  // stalled run skips the steps it completed, but only while those are kept; a failed record retried
  // from the Job manager later would run completed steps again
  JobName.WorkflowAssetTrigger,
  // FL-819: the same, for a run on a Frameleaf event
  JobName.WorkflowEventTrigger,
  // FL-228: a notice is news of the moment; one retried later from the Job manager would be stale
  JobName.PushDeliver,
]);

/**
 * FL-291: jobs that a server stop does not hand back to waiting when they are still running at the end
 * of the grace period; they are recorded as failed instead (and kept or removed per their failure
 * policy). This cannot be JOBS_NOT_RETRIED itself: that set governs failed records and "Retry failed",
 * which is a different question from whether the same job may simply start again seconds later. Two of
 * its members are safe to rerun after a stop, so they are handed back:
 *
 * - WorkflowAssetTrigger: a replay of an interrupted run skips the steps it completed, which are kept
 *   well past a restart (it is never retried because a later "Retry failed" could outlive them).
 * - StorageTemplateMigrationSingle: StorageCore.moveFile records each move and a rerun finishes the
 *   recorded one (checking which copy exists and verifying it) or does nothing when the file is already
 *   in place (it is never retried because a kept failed record would hold its fixed jobId).
 *
 * Every other never-retried job may already have made its side effect (a mail, notice or push sent, a
 * person or group created, reports trashed, files imported) and is guarded. A job added to
 * JOBS_NOT_RETRIED is guarded here too unless it is listed as safe below.
 */
const JOBS_SAFE_TO_RERUN_AFTER_STOP: ReadonlySet<JobName> = new Set([
  JobName.WorkflowAssetTrigger,
  JobName.WorkflowEventTrigger,
  JobName.StorageTemplateMigrationSingle,
]);

export const JOBS_UNSAFE_TO_RERUN_AFTER_STOP: ReadonlySet<JobName> =
  JOBS_NOT_RETRIED.difference(JOBS_SAFE_TO_RERUN_AFTER_STOP);

export const ErrorMessages = {
  InconsistentMediaLocation:
    'Detected an inconsistent media location. For more information, see https://frameleaf.app/docs/admin/system-integrity/',
  SchemaDrift: `Detected schema drift. For more information, see https://frameleaf.app/docs/admin/server-commands/`,
  TypeOrmUpgrade: 'Invalid upgrade path. For more information, see https://frameleaf.app/docs/admin/upgrading/',
};

export const POSTGRES_VERSION_RANGE = '>=19.0.0 <20.0.0';
export const VECTOR_VERSION_RANGE = '>=0.8.7 <0.9.0';

export const JOBS_ASSET_PAGINATION_SIZE = 1000;
export const JOBS_LIBRARY_PAGINATION_SIZE = 10_000;

export const EXTENSION_NAMES: Record<DatabaseExtension, string> = {
  cube: 'cube',
  earthdistance: 'earthdistance',
  vector: 'pgvector',
} as const;

export const VECTOR_EXTENSIONS = [DatabaseExtension.Vector] as const;

export const VECTOR_INDEX_TABLES = {
  [VectorIndex.Clip]: 'smart_search',
  [VectorIndex.Face]: 'face_search',
  [VectorIndex.VideoMomentFrame]: 'video_moment_frame_embedding',
} as const;

export const SALT_ROUNDS = 10;
// Syntactically valid bcrypt hash used in login() preventing timing-based user enumeration.
export const LOGIN_DUMMY_HASH = '$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZabcde';

export const IWorker = 'IWorker';

const basePath = dirname(import.meta.filename);
const packageFile = join(basePath, '..', 'package.json');
const { version } = JSON.parse(readFileSync(packageFile, 'utf8'));
export const serverVersion = new SemVer(version);

/**
 * FL-156: the Ed25519 keys Frameleaf licence certificates are verified with: the active signing key
 * and a spare, pinned in source so a certificate is only ever trusted if one of them signed it
 * (instance contract, "License certificate"). A certificate signed by any other key is refused.
 *
 * Production public keys, verified against the signing service and its publication. A rotation
 * requires a reviewed release with the next public key; remote discovery never adds trust.
 */
export const FRAMELEAF_LICENSE_KEYS: ReadonlyArray<{ kid: string; x: string; status: 'active' | 'spare' }> =
  Object.freeze([
    {
      kid: 'cdE6k9KvACebltQ-j-HlKNYz28580yVTfLxhZYRJGSc',
      x: 'wtEzaxbYXHNlOm8giBlumxxEJDSW6kKzwFzHnAAujhE',
      status: 'active',
    },
    {
      kid: 'xgldSJcOACOmfFqNONvNp6Nrmk8IKOjlGlbzA4-Ahgg',
      x: 'Iw89VmiDUUdaVDnJVc4bCJ4KSMSDc9a70ZlOUaZFhc0',
      status: 'spare',
    },
  ]);

export const citiesFile = 'cities500.txt';
export const reverseGeocodeMaxDistance = 25_000;
/** Widest place in the place pack; matches MAX_RADIUS_M in base-image/geodata/landmarks/build.mjs. */
export const LANDMARK_MAX_RADIUS_M = 200_000;
/** A landmark wider than this is an area around things (a resort, a national park), not a spot. */
export const LANDMARK_WIDE_RADIUS_M = 1000;
/**
 * The landmark brand icon pack (FL-355), made by base-image/geodata/landmarks/icons/pack.mjs. A server
 * downloads the whole file once and checks it against this SHA-256, so no request ever names a place
 * anyone has been. A new pack goes in a new folder; change the address and the checksum together.
 */
export const LANDMARK_ICON_PACK = {
  url: 'https://static.frameleaf.cloud/landmark-icons/2026-10-11/landmark-icons.ndjson.gz',
  sha256: 'e6139ccd9995a2a74638688bb905ee7ddea173818c3920a3b58b72ecd60dd6fa',
};

/**
 * The place-name pack (FL-987), made by bin/build-place-names-pack.mjs: city, region and country names in
 * Frameleaf's ten languages, from GeoNames (CC BY 4.0). A server downloads the whole file once and checks
 * it against this SHA-256. A new pack goes in a new folder; change the address and the checksum together.
 */
export const PLACE_NAME_PACK = {
  url: 'https://static.frameleaf.cloud/place-names/2026-11-22/place-names.tsv.gz',
  sha256: 'c88af5a15d5a23780603453136d2a2262539faf741f3fc875adab3797efeeccc',
};
/** FL-987: how many items one slice of the place-name backfill links, and how long it rests between slices. */
export const PLACE_NAME_BACKFILL_SLICE = 500;
export const PLACE_NAME_BACKFILL_PAUSE_MS = 250;
/** FL-804: how many items one slice of the C2PA content-credentials backfill inspects, and how long it rests between slices. */
export const CONTENT_CREDENTIALS_BACKFILL_SLICE = 50;
export const CONTENT_CREDENTIALS_BACKFILL_PAUSE_MS = 250;

export const MOBILE_REDIRECT = 'app.immich:///oauth-callback';
/**
 * The Frameleaf mobile app's own sign-in callback (FL-131, REL-102). Kept apart from the Immich
 * app's so both apps can be installed and sign in on one device.
 */
export const FRAMELEAF_MOBILE_REDIRECT = 'frameleaf-auth:///oauth-callback';
/** The HTTP endpoint that forwards an OAuth callback to the Frameleaf app. */
export const FRAMELEAF_MOBILE_REDIRECT_PATH = '/oauth/frameleaf-mobile-redirect';
export const LOGIN_URL = '/auth/login?autoLaunch=0';

// FL-803: OAuth discovery for connected apps (RFC 8414, RFC 9728) is served at the root too.
export const excludePaths = [
  '/.well-known/frameleaf',
  '/.well-known/immich',
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-protected-resource',
  '/custom.css',
  '/favicon.ico',
];
/** Routes outside `/api` with a path under them, for Nest's prefix exclusion (`excludePaths` match by prefix elsewhere). */
export const excludeRoutePatterns = ['/.well-known/oauth-protected-resource/*path'];

export const FACE_THUMBNAIL_SIZE = 250;
/** FL-1383: the size the face detector reads a person thumbnail's crop at to tell which way is up. */
export const FACE_UPRIGHT_PROBE_SIZE = 500;
/** FL-1383: how long one upright check may wait for the face detector before the thumbnail is left as it is. */
export const FACE_UPRIGHT_PROBE_TIMEOUT_MS = 15_000;

type ModelInfo = { dimSize: number };
/**
 * The embedding sizes accepted for a person's own Hugging Face search model. The upper bound is
 * pgvector's limit for an HNSW index on `vector` columns, so a resize can never fail on the index.
 */
export const CUSTOM_CLIP_DIM_SIZE = { min: 32, max: 2000 } as const;

export const CLIP_MODEL_INFO: Record<string, ModelInfo> = {
  RN101__openai: { dimSize: 512 },
  RN101__yfcc15m: { dimSize: 512 },
  'ViT-B-16__laion400m_e31': { dimSize: 512 },
  'ViT-B-16__laion400m_e32': { dimSize: 512 },
  'ViT-B-16__openai': { dimSize: 512 },
  'ViT-B-32__laion2b-s34b-b79k': { dimSize: 512 },
  'ViT-B-32__laion2b_e16': { dimSize: 512 },
  'ViT-B-32__laion400m_e31': { dimSize: 512 },
  'ViT-B-32__laion400m_e32': { dimSize: 512 },
  'ViT-B-32__openai': { dimSize: 512 },
  'XLM-Roberta-Base-ViT-B-32__laion5b_s13b_b90k': { dimSize: 512 },
  'XLM-Roberta-Large-Vit-B-32': { dimSize: 512 },
  RN50x4__openai: { dimSize: 640 },
  'ViT-B-16-plus-240__laion400m_e31': { dimSize: 640 },
  'ViT-B-16-plus-240__laion400m_e32': { dimSize: 640 },
  'XLM-Roberta-Large-Vit-B-16Plus': { dimSize: 640 },
  'LABSE-Vit-L-14': { dimSize: 768 },
  RN50x16__openai: { dimSize: 768 },
  'ViT-B-16-SigLIP-256__webli': { dimSize: 768 },
  'ViT-B-16-SigLIP-384__webli': { dimSize: 768 },
  'ViT-B-16-SigLIP-512__webli': { dimSize: 768 },
  'ViT-B-16-SigLIP-i18n-256__webli': { dimSize: 768 },
  'ViT-B-16-SigLIP__webli': { dimSize: 768 },
  'ViT-L-14-336__openai': { dimSize: 768 },
  'ViT-L-14-quickgelu__dfn2b': { dimSize: 768 },
  'ViT-L-14__laion2b-s32b-b82k': { dimSize: 768 },
  'ViT-L-14__laion400m_e31': { dimSize: 768 },
  'ViT-L-14__laion400m_e32': { dimSize: 768 },
  'ViT-L-14__openai': { dimSize: 768 },
  'XLM-Roberta-Large-Vit-L-14': { dimSize: 768 },
  'nllb-clip-base-siglip__mrl': { dimSize: 768 },
  'nllb-clip-base-siglip__v1': { dimSize: 768 },
  RN50__cc12m: { dimSize: 1024 },
  RN50__openai: { dimSize: 1024 },
  RN50__yfcc15m: { dimSize: 1024 },
  RN50x64__openai: { dimSize: 1024 },
  'ViT-H-14-378-quickgelu__dfn5b': { dimSize: 1024 },
  'ViT-H-14-quickgelu__dfn5b': { dimSize: 1024 },
  'ViT-H-14__laion2b-s32b-b79k': { dimSize: 1024 },
  'ViT-L-16-SigLIP-256__webli': { dimSize: 1024 },
  'ViT-L-16-SigLIP-384__webli': { dimSize: 1024 },
  'ViT-g-14__laion2b-s12b-b42k': { dimSize: 1024 },
  'XLM-Roberta-Large-ViT-H-14__frozen_laion5b_s13b_b90k': { dimSize: 1024 },
  'ViT-SO400M-14-SigLIP-384__webli': { dimSize: 1152 },
  'nllb-clip-large-siglip__mrl': { dimSize: 1152 },
  'nllb-clip-large-siglip__v1': { dimSize: 1152 },
  'ViT-B-16-SigLIP2__webli': { dimSize: 768 },
  'ViT-B-32-SigLIP2-256__webli': { dimSize: 768 },
  'ViT-L-16-SigLIP2-256__webli': { dimSize: 1024 },
  'ViT-L-16-SigLIP2-384__webli': { dimSize: 1024 },
  'ViT-L-16-SigLIP2-512__webli': { dimSize: 1024 },
  'ViT-SO400M-14-SigLIP2__webli': { dimSize: 1152 },
  'ViT-SO400M-14-SigLIP2-378__webli': { dimSize: 1152 },
  'ViT-SO400M-16-SigLIP2-256__webli': { dimSize: 1152 },
  'ViT-SO400M-16-SigLIP2-384__webli': { dimSize: 1152 },
  'ViT-SO400M-16-SigLIP2-512__webli': { dimSize: 1152 },
  'ViT-gopt-16-SigLIP2-256__webli': { dimSize: 1536 },
  'ViT-gopt-16-SigLIP2-384__webli': { dimSize: 1536 },
};

type SharpRotationData = {
  angle?: number;
  flip?: boolean;
  flop?: boolean;
};
export const ORIENTATION_TO_SHARP_ROTATION: Record<ExifOrientation, SharpRotationData> = {
  [ExifOrientation.Horizontal]: { angle: 0 },
  [ExifOrientation.MirrorHorizontal]: { angle: 0, flop: true },
  [ExifOrientation.Rotate180]: { angle: 180 },
  [ExifOrientation.MirrorVertical]: { angle: 180, flop: true },
  [ExifOrientation.MirrorHorizontalRotate270CW]: { angle: 270, flip: true },
  [ExifOrientation.Rotate90CW]: { angle: 90 },
  [ExifOrientation.MirrorHorizontalRotate90CW]: { angle: 90, flip: true },
  [ExifOrientation.Rotate270CW]: { angle: 270 },
} as const;

export const endpointTags: Record<ApiTag, string> = {
  [ApiTag.Capture]: 'Save design assets and web references with narrow, revocable capture access.',
  [ApiTag.Bookmarks]: 'Saved web references organized using existing albums and tags.',
  [ApiTag.Feed]:
    'The family feed: new items, comments, likes and emoji reactions from the people you share with, and reactions to items.',
  [ApiTag.Activities]: 'An activity is a like or a comment made by a user on an asset or album.',
  [ApiTag.Albums]: 'An album is a collection of assets that can be shared with other users or via shared links.',
  [ApiTag.AlbumSources]:
    'Album source links map phone albums and folders to server albums, so the native apps sync phone albums without duplicates.',
  [ApiTag.Analytics]:
    'Library analytics: counts, sizes, dated history and processing outcomes for the whole server, one account or one external library. Everything is computed and kept on this server; nothing is sent elsewhere.',
  [ApiTag.ApiKeys]: 'An api key can be used to programmatically access the Frameleaf API.',
  [ApiTag.Assets]: 'An asset is an image or video that has been uploaded to Frameleaf.',
  [ApiTag.AssetFiles]: 'An asset file is a file associated with an asset, including edited versions, thumbnails, etc.',
  [ApiTag.Help]:
    'In-app help: the frameleaf.app help articles, kept on this server so help opens offline, and Ask Frameleaf, relayed to frameleaf.app with this server’s hardware.',
  [ApiTag.Attention]:
    'What needs an administrator on this server: a drive filling up, a missed backup, background work that stopped or a new version.',
  [ApiTag.Authentication]: 'Endpoints related to user authentication, including OAuth.',
  [ApiTag.AuthenticationAdmin]: 'Administrative endpoints related to authentication.',
  [ApiTag.ClusterGroups]:
    'A cluster group is a set of users whose faces are clustered together, so that a person can be shared between them.',
  [ApiTag.ConfigUser]: 'The system configuration properties that are visible to logged in users.',
  [ApiTag.UserGroups]:
    'Household groups of accounts, such as "Family". Albums and spaces shared with a group reach every member.',
  [ApiTag.ConfigAdmin]: 'Endpoints to view and modify the full system configuration.',
  [ApiTag.ConfigPublic]: 'The system configuration properties that are visible to everyone.',
  [ApiTag.DatabaseBackups]: 'Manage backups of the Frameleaf database.',
  [ApiTag.Deprecated]: 'Deprecated endpoints that are planned for removal in the next major release.',
  [ApiTag.Documents]:
    'A document is a photo with recognized text. Its lines, and the values suggested from them, can be corrected or dismissed by the owner; corrections are kept apart from the recognized text and survive reading the photo again.',
  [ApiTag.Download]: 'Endpoints for downloading assets or collections of assets.',
  [ApiTag.Duplicates]: 'Endpoints for managing and identifying duplicate assets.',
  [ApiTag.Enrichment]:
    'Enrichment previews, durable enrichment plans and timestamped video moments. A preview runs a draft prompt or model on chosen samples without writing anything; a plan runs chosen stages on a frozen set of assets through the destinations pinned when it was queued.',
  [ApiTag.Faces]:
    'A face is a detected human face within an asset, which can be associated with a person. Faces are normally detected via machine learning, but can also be created manually.',
  [ApiTag.FrameleafCloud]:
    'Linking this server to a Frameleaf account: status, the device-code link, the check-in and what Frameleaf Cloud may ask this server to do. Nothing is contacted until an administrator starts linking, and an unset FRAMELEAF_CLOUD_URL is never replaced by a default host.',
  [ApiTag.FrameleafLicense]:
    'Frameleaf licence certificates: activation by key or offline file, refresh with a grace period, and the entitlements cloud-connected features read. Self-hosted features never depend on a licence.',
  [ApiTag.FrameleafCloudBackup]:
    'Cloud backup to one bucket per server: the claim, the bucket key in one of three key modes (never returned after the recovery kit) and chunked, deduplicated runs encrypted on this server that store each unchanged piece once.',
  [ApiTag.FrameleafCloudMl]:
    'Frameleaf Cloud as an explicit processing destination: created only by an administrator, admitted only with consent, entitlement and AI Wallet balance, and never used as a fallback.',
  [ApiTag.FrameleafCloudJobs]:
    'Restoration, upscaling and Smooth motion on Frameleaf Cloud for your own media: an estimate from metered GPU time, a confirmation with consent, then a durable job in Activity. Nothing is sent without that confirmation.',
  [ApiTag.FileTrash]:
    'The Library Care file trash holds originals no library references any more, until an administrator restores them or deletes them permanently.',
  [ApiTag.Integrity]: 'Endpoints for viewing and managing integrity reports.',
  [ApiTag.Jobs]:
    'Queues and background jobs are used for processing tasks asynchronously. Queues can be paused and resumed as needed.',
  [ApiTag.Libraries]:
    'An external library is made up of input file paths or expressions that are scanned for asset files. Discovered files are automatically imported. Assets must be unique within a library, but can be duplicated across libraries. Each user has a default upload library, and can have one or more external libraries.',
  [ApiTag.LivePhoto]:
    'Endpoints for finding and reassembling separated live photos (a still image and its paired motion video).',
  [ApiTag.LockedEncryption]:
    'Optional encryption of your Locked items’ files with your Locked PIN or a passphrase. Keys stay wrapped on this server’s disk and open only in its memory; the recovery key is shown once, when it is made.',
  [ApiTag.Maintenance]:
    'Maintenance mode allows you to put Frameleaf in a read-only state to perform various operations.',
  [ApiTag.Map]:
    'Map endpoints include supplemental functionality related to geolocation, such as reverse geocoding and retrieving map markers for assets with geolocation data.',
  [ApiTag.LegacyContact]:
    'A legacy contact is another account on this server that can ask for access to your library. If you do not refuse within the waiting period, they receive your library as a partner, Locked items included. With Locked encryption on, they can open the encrypted Locked copies only once your Locked key has been sealed for them (see lockedReady); until then they receive the copies but cannot open them.',
  [ApiTag.MediaHealth]: 'Media health utilities identify missing and corrupt source files.',
  [ApiTag.MediaOperations]:
    'A media operation is a durable record of long-running media work, such as a render or a bulk change, with its progress, checkpoints and outcome. Operations can be cancelled or retried by the account that started them.',
  [ApiTag.MlDestinations]: 'Machine-learning destinations and enrolled workers.',
  [ApiTag.Memories]:
    'A memory is a specialized collection of assets with dedicated viewing implementations in the web and mobile clients. A memory includes fields related to visibility and are automatically generated per user via a background job.',
  [ApiTag.Notifications]:
    'A notification is a specialized message sent to users to inform them of important events. Currently, these notifications are only shown in the Frameleaf web application.',
  [ApiTag.NotificationsAdmin]: 'Notification administrative endpoints.',
  [ApiTag.Partners]: 'A partner is a link with another user that allows sharing of assets between two users.',
  [ApiTag.People]:
    'A person is a collection of faces, which can be favorited and named. A person can also be merged into another person. People are automatically created via the face recognition job.',
  [ApiTag.Pets]:
    "A pet is a durable named animal identity. Pets carry a species, an optional birthday and a featured photo, and collect observations: the owner's own record of which photos the animal appears in. Recognition proposals are reviewed against those identities and never overwrite them.",
  [ApiTag.Plugins]:
    'A plugin is an installed module that makes filters and actions available for the workflow feature.',
  [ApiTag.Prints]:
    'Prints, wall art, photo books and calendars, and the Clients print store. Products, prices, delivery, tax, the fee and the print lab are sample figures until the print partner is chosen; nothing is charged or printed for real.',
  [ApiTag.Preservation]:
    'A preservation package is an independent copy of selected originals with checksums, metadata sidecars, album structure, people, tags, Locked records and edit recipes. Packages are written, verified, reviewed and restored by durable media operations; a restoration never overwrites an existing original and never creates a duplicate.',
  [ApiTag.Push]:
    'Push notifications for the native apps (FL-228). A device registers its push token and a per-device public key; the server encrypts each notification to that key and hands only the target and the encrypted blob to the Frameleaf push gateway, so it never holds APNs or FCM keys. Push works only on a server linked to Frameleaf Cloud.',
  [ApiTag.Queues]:
    'Queues and background jobs are used for processing tasks asynchronously. Queues can be paused and resumed as needed.',
  [ApiTag.RenderWorkers]: 'Render workers and their admitted media operations.',
  [ApiTag.Search]:
    'Endpoints related to searching assets via text, smart search, optical character recognition (OCR), and other filters like person, album, and other metadata. Search endpoints usually support pagination and sorting.',
  [ApiTag.Server]:
    'Information about the current server deployment, including version and build information, available features, supported media types, and more.',
  [ApiTag.Sessions]:
    'A session represents an authenticated login session for a user. Sessions also appear in the web application as "Authorized devices".',
  [ApiTag.SharedSpaces]:
    'A shared space is a top-level album that a group of people share. Its members hold the album roles - owner, editor or viewer - and somebody joins only by accepting an invitation, which they can preview first.',
  [ApiTag.ItemShares]:
    'Share individual items with people who have an account on this server; they see them in their own library, under Sharing.',
  [ApiTag.SharedLinks]:
    'A shared link is a public url that provides access to a specific album, asset, or collection of assets. A shared link can be protected with a password, include a specific slug, allow or disallow downloads, and optionally include an expiration date.',
  [ApiTag.Stacks]:
    'A stack is a group of related assets. One asset is the "primary" asset, and the rest are "child" assets. On the main timeline, stack parents are included by default, while child assets are hidden.',
  [ApiTag.StudioPreviews]:
    'Revision-bound Studio preview frames. A frame is delivered only to the account that requested it, and only while the project revision it was rendered for is still current.',
  [ApiTag.StudioProjects]:
    'A Studio project is an edit in progress: an opaque engine document stored as immutable revisions behind one writer lease, with a history that only appends and thins old autosaves when it is full, review comments pinned to exact timeline instants, and read-only review for members of a shared space the owner chose.',
  [ApiTag.Sync]: 'A collection of endpoints for the new mobile synchronization implementation.',
  [ApiTag.SystemConfig]: 'Endpoints to view, modify, and validate the system configuration settings.',
  [ApiTag.SystemMetadata]:
    'Endpoints to view, modify, and validate the system metadata, which includes information about things like admin onboarding status.',
  [ApiTag.Tags]:
    'A tag is a user-defined label that can be applied to assets for organizational purposes. Tags can also be hierarchical, allowing for parent-child relationships between tags.',
  [ApiTag.Timeline]:
    'Specialized endpoints related to the timeline implementation used in the web application. External applications or tools should not use or rely on these endpoints, as they are subject to change without notice.',
  [ApiTag.Trash]:
    'Endpoints for managing the trash can, which includes assets that have been discarded. Items in the trash are automatically deleted after a configured amount of time.',
  [ApiTag.UsersAdmin]:
    'Administrative endpoints for managing users, including creating, updating, deleting, and restoring users. Also includes endpoints for resetting passwords and PIN codes.',
  [ApiTag.Users]:
    'Endpoints for viewing and updating the current users, including product key information, profile picture data, onboarding progress, and more.',
  [ApiTag.VideoUnderstanding]:
    'Frameleaf reads videos in the background: the people in them, with the times they appear, and for videos of two minutes or more scene chapters with a title and a caption each. Results follow the video’s own access; Locked and hidden items reach only those who could already open them.',
  [ApiTag.Views]: 'Endpoints for specialized views, such as the folder view.',
  [ApiTag.Workflows]:
    'A workflow is a set of actions that run whenever a triggering event occurs. Workflows also can include filters to further limit execution.',
};

export const AUDIO_ENCODER: Record<AudioCodec, string> = {
  [AudioCodec.Aac]: 'aac',
  [AudioCodec.Libopus]: 'libopus',
  [AudioCodec.Mp3]: 'mp3',
  [AudioCodec.Opus]: 'libopus',
  [AudioCodec.PcmS16le]: 'pcm_s16le',
};

export const SUPPORTED_HWA_CODECS: Record<TranscodeHardwareAcceleration, VideoCodec[]> = {
  [TranscodeHardwareAcceleration.Nvenc]: [VideoCodec.H264, VideoCodec.Hevc, VideoCodec.Av1],
  [TranscodeHardwareAcceleration.Qsv]: [VideoCodec.H264, VideoCodec.Hevc, VideoCodec.Vp9, VideoCodec.Av1],
  [TranscodeHardwareAcceleration.Vaapi]: [VideoCodec.H264, VideoCodec.Hevc, VideoCodec.Vp9, VideoCodec.Av1],
  [TranscodeHardwareAcceleration.Rkmpp]: [VideoCodec.H264, VideoCodec.Hevc],
  [TranscodeHardwareAcceleration.Disabled]: [VideoCodec.H264, VideoCodec.Hevc, VideoCodec.Vp9, VideoCodec.Av1],
};

export const HLS_BACKPRESSURE_PAUSE_SEGMENTS = 30;
export const HLS_BACKPRESSURE_RESUME_SEGMENTS = 15;
export const HLS_CLEANUP_INTERVAL_MS = 60 * 1000;
export const HLS_CRF: Record<VideoCodec, number> = {
  [VideoCodec.H264]: 23,
  [VideoCodec.Hevc]: 28,
  [VideoCodec.Vp9]: 31,
  [VideoCodec.Av1]: 35,
};
export const HLS_INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;
export const HLS_LEASE_DURATION_MS = 30 * 60 * 1000;
export const HLS_PLAYLIST_CONTENT_TYPE = 'application/vnd.apple.mpegurl';
// A request this many segments past the transcode head waits for it instead of restarting ffmpeg.
// Covers hls.js skipping ahead after a short seek or buffer-starved switch; restart costs more than ~10s of catch-up.
export const HLS_RESTART_LOOKAHEAD_SEGMENTS = 5;
export const HLS_SEGMENT_DURATION = 2;
export const HLS_SEGMENT_FILENAME_REGEX = /^seg_(\d+)\.m4s$/;
export const HLS_VARIANTS = [
  { resolution: 480, codec: VideoCodec.Av1, bitrate: 1_000_000 },
  { resolution: 480, codec: VideoCodec.Hevc, bitrate: 1_200_000 },
  { resolution: 480, codec: VideoCodec.H264, bitrate: 2_500_000 },
  { resolution: 720, codec: VideoCodec.Av1, bitrate: 2_000_000 },
  { resolution: 720, codec: VideoCodec.Hevc, bitrate: 2_500_000 },
  { resolution: 720, codec: VideoCodec.H264, bitrate: 5_000_000 },
  { resolution: 1080, codec: VideoCodec.Av1, bitrate: 4_000_000 },
  { resolution: 1080, codec: VideoCodec.Hevc, bitrate: 4_500_000 },
  { resolution: 1080, codec: VideoCodec.H264, bitrate: 8_000_000 },
  { resolution: 1440, codec: VideoCodec.Av1, bitrate: 7_000_000 },
  { resolution: 1440, codec: VideoCodec.Hevc, bitrate: 8_000_000 },
  { resolution: 1440, codec: VideoCodec.H264, bitrate: 14_000_000 },
  { resolution: 2160, codec: VideoCodec.Av1, bitrate: 12_000_000 },
  { resolution: 2160, codec: VideoCodec.Hevc, bitrate: 14_000_000 },
  { resolution: 2160, codec: VideoCodec.H264, bitrate: 25_000_000 },
];
export const HLS_VERSION = 7;

export type CodecLevel = { maxFrame: number; maxRate: number; token: string };

// H.264 High profile: token is the hex level_idc.
export const H264_LEVELS: CodecLevel[] = [
  { maxFrame: 1620, maxRate: 40_500, token: '1e' }, // 3.0
  { maxFrame: 3600, maxRate: 108_000, token: '1f' }, // 3.1
  { maxFrame: 5120, maxRate: 216_000, token: '20' }, // 3.2
  { maxFrame: 8192, maxRate: 245_760, token: '28' }, // 4.0
  { maxFrame: 8704, maxRate: 522_240, token: '2a' }, // 4.2
  { maxFrame: 22_080, maxRate: 589_824, token: '32' }, // 5.0
  { maxFrame: 36_864, maxRate: 983_040, token: '33' }, // 5.1
  { maxFrame: 36_864, maxRate: 2_073_600, token: '34' }, // 5.2
  { maxFrame: 139_264, maxRate: 4_177_920, token: '3c' }, // 6.0
  { maxFrame: 139_264, maxRate: 8_355_840, token: '3d' }, // 6.1
  { maxFrame: 139_264, maxRate: 16_711_680, token: '3e' }, // 6.2
];

// HEVC Main profile, Main tier: token is `L` + level_idc (level × 30).
export const HEVC_LEVELS: CodecLevel[] = [
  { maxFrame: 552_960, maxRate: 16_588_800, token: 'L90' }, // 3.0
  { maxFrame: 983_040, maxRate: 33_177_600, token: 'L93' }, // 3.1
  { maxFrame: 2_228_224, maxRate: 66_846_720, token: 'L120' }, // 4.0
  { maxFrame: 2_228_224, maxRate: 133_693_440, token: 'L123' }, // 4.1
  { maxFrame: 8_912_896, maxRate: 267_386_880, token: 'L150' }, // 5.0
  { maxFrame: 8_912_896, maxRate: 534_773_760, token: 'L153' }, // 5.1
  { maxFrame: 8_912_896, maxRate: 1_069_547_520, token: 'L156' }, // 5.2
  { maxFrame: 35_651_584, maxRate: 1_069_547_520, token: 'L180' }, // 6.0
  { maxFrame: 35_651_584, maxRate: 2_139_095_040, token: 'L183' }, // 6.1
  { maxFrame: 35_651_584, maxRate: 4_278_190_080, token: 'L186' }, // 6.2
];

// AV1 Main profile (0), Main tier (M): token is the two-digit seq_level_idx + `M`.
export const AV1_LEVELS: CodecLevel[] = [
  { maxFrame: 665_856, maxRate: 19_975_168, token: '04M' }, // 3.0
  { maxFrame: 1_065_024, maxRate: 31_950_336, token: '05M' }, // 3.1
  { maxFrame: 2_359_296, maxRate: 70_778_880, token: '08M' }, // 4.0
  { maxFrame: 2_359_296, maxRate: 141_557_760, token: '09M' }, // 4.1
  { maxFrame: 8_912_896, maxRate: 267_386_880, token: '12M' }, // 5.0
  { maxFrame: 8_912_896, maxRate: 534_773_760, token: '13M' }, // 5.1
  { maxFrame: 8_912_896, maxRate: 1_069_547_520, token: '14M' }, // 5.2
  { maxFrame: 35_651_584, maxRate: 1_069_547_520, token: '16M' }, // 6.0
  { maxFrame: 35_651_584, maxRate: 2_139_095_040, token: '17M' }, // 6.1
  { maxFrame: 35_651_584, maxRate: 4_278_190_080, token: '18M' }, // 6.2
];

/**
 * FL-69: `public.asset_checksum.evidence.source` of an external-library original's digests, read by
 * a Library Care scan. Bytes on an external mount are not a managed copy: duplicate pre-checks, sync and
 * the untracked-file restore leave these rows out (and every other row of an asset with a path checksum).
 * Only reviewed repairs match them: Library Care's copy verification and
 * iCloud recovery's candidate lookup.
 */
export const EXTERNAL_SCAN_CHECKSUM = 'external-scan';

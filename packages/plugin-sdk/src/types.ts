import type {
  AssetTypeEnum,
  AssetVisibility,
  TagResponseDto,
  WorkflowType,
} from '@frameleaf/sdk';

type RecursivePartial<T> = T extends Date
  ? T
  : T extends Record<string, unknown>
    ? { [K in keyof T]?: RecursivePartial<T[K]> }
    : T extends Array<infer Item>
      ? Array<RecursivePartial<Item>>
      : T;

/**
 * Event payload types supported by workflow steps.
 * `EventV1` covers Frameleaf-native system events without altering the published `WorkflowType` enum.
 */
export type WorkflowEventType = `${WorkflowType}` | 'EventV1';

export type WorkflowEventMap = {
  AssetV1: AssetV1;
  EventV1: EventV1;
} & { [K in WorkflowEventType]: unknown };

export type WorkflowEventData<T extends WorkflowEventType> = WorkflowEventMap[T];

export enum WorkflowTrigger {
  AssetCreate = 'AssetCreate',
  AssetChanged = 'AssetChanged',
  Schedule = 'Schedule',
  AssetMetadataExtraction = 'AssetMetadataExtraction',
  AssetTagged = 'AssetTagged',
  StudioExportCompleted = 'StudioExportCompleted',
  CloudBackupCompleted = 'CloudBackupCompleted',
  CloudBackupFailed = 'CloudBackupFailed',
  ClientsGalleryApproved = 'ClientsGalleryApproved',
  CloudJobCompleted = 'CloudJobCompleted',
  PersonNamed = 'PersonNamed',
  AssetFavorited = 'AssetFavorited',
  AssetAddedToAlbum = 'AssetAddedToAlbum',
}

/** Photo triggers advertised via discovery rather than the legacy closed `WorkflowTrigger` enum. */
export const NEWER_PHOTO_TRIGGERS = [
  WorkflowTrigger.PersonNamed,
  WorkflowTrigger.AssetFavorited,
  WorkflowTrigger.AssetAddedToAlbum,
] as const;

/** Frameleaf-native event triggers that dispatch `EventV1` payloads. */
export const FRAMELEAF_EVENT_TRIGGERS = [
  WorkflowTrigger.StudioExportCompleted,
  WorkflowTrigger.CloudBackupCompleted,
  WorkflowTrigger.CloudBackupFailed,
  WorkflowTrigger.ClientsGalleryApproved,
  WorkflowTrigger.CloudJobCompleted,
] as const;

export type FrameleafEventTrigger = (typeof FRAMELEAF_EVENT_TRIGGERS)[number];

export type ConfigValue =
  | string
  | number
  | boolean
  | null
  | ConfigValue[]
  | { [key: string]: ConfigValue };

export type WorkflowStepConfig = {
  [key: string]: ConfigValue;
};

export type WorkflowEventPayload<
  T extends WorkflowEventType,
  TConfig = WorkflowStepConfig,
> = {
  trigger: WorkflowTrigger;
  type: T;
  data: WorkflowEventData<T>;
  config: TConfig;
  workflow: {
    id: string;
    authToken: string;
    stepId: string;
    debug?: boolean;
  };
};

export type WorkflowChanges<T extends WorkflowEventType> = RecursivePartial<WorkflowEventData<T>>;

export type WorkflowResponse<T extends WorkflowEventType> = {
  workflow?: {
    /** Set to `false` to halt subsequent steps in the workflow. */
    continue?: boolean;
  };
  changes?: WorkflowChanges<T>;
  /** Key-value data forwarded to downstream workflow steps. */
  data?: Record<string, unknown>;
  /** Updated configuration persisted for this step. */
  config?: WorkflowStepConfig;
};

export type AssetExifV1 = {
  make: string | null;
  model: string | null;
  exifImageWidth: number | null;
  exifImageHeight: number | null;
  fileSizeInByte: number | null;
  orientation: string | null;
  dateTimeOriginal: string | null;
  modifyDate: string | null;
  lensModel: string | null;
  fNumber: number | null;
  focalLength: number | null;
  iso: number | null;
  latitude: number | null;
  longitude: number | null;
  city: string | null;
  state: string | null;
  country: string | null;
  description: string | null;
  fps: number | null;
  exposureTime: string | null;
  livePhotoCID: string | null;
  timeZone: string | null;
  projectionType: string | null;
  profileDescription: string | null;
  colorspace: string | null;
  bitsPerSample: number | null;
  autoStackId: string | null;
  rating: number | null;
  tags: string[] | null;
  updatedAt: string | null;
};

export type AssetV1 = {
  asset: {
    id: string;
    ownerId: string;
    type: AssetTypeEnum;
    originalPath: string;
    fileCreatedAt: string;
    fileModifiedAt: string;
    isFavorite: boolean;
    checksum: Buffer;
    livePhotoVideoId: string | null;
    updatedAt: string;
    createdAt: string;
    originalFileName: string;
    isOffline: boolean;
    libraryId: string | null;
    isExternal: boolean;
    deletedAt: string | null;
    localDateTime: string;
    stackId: string | null;
    duplicateId: string | null;
    visibility: AssetVisibility;
    isEdited: boolean;
    tags: TagResponseDto[];
    exifInfo: AssetExifV1 | null;
  };
};

/**
 * Payload emitted for Frameleaf system events.
 * Detail fields are intentionally restricted to safe, non-sensitive scalar values.
 */
export type EventV1 = {
  /** Event identifier, e.g. `cloud.backup.failed`. */
  event: string;
  /** Idempotency identifier for this event occurrence. */
  deliveryId: string;
  occurredAt: string;
  subject: { kind: string; id: string; name: string | null };
  detail: Record<string, string | number | boolean | null>;
};

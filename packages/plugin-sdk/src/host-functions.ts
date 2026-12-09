import type {
  getAllAlbums,
  AlbumResponseDto,
  BulkIdResponseDto,
  BulkIdsDto,
  CreateAlbumDto,
  TagBulkAssetsDto,
  TagBulkAssetsResponseDto,
} from '@frameleaf/sdk';

declare module 'extism:host' {
  interface user extends Record<
    (typeof availableFunctions)[number],
    (ptr: PTR) => I64
  > {}
}

type AlbumsToAssets = {
  assetIds: string[];
  albumIds: string[];
};

type HostFunctionSuccessResult<T> = { success: true; response: T };
type HostFunctionErrorResult = {
  success: false;
  status: number;
  message: unknown;
};
type HostFunctionResult<T> =
  HostFunctionSuccessResult<T> | HostFunctionErrorResult;

type QueryParams<T extends (...args: any) => any> = Parameters<T>[0];
type AlbumSearchDto = QueryParams<typeof getAllAlbums>;
type HttpRequestOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** FL-819: sign the message with this shared secret (`X-Frameleaf-Signature`). */
  signingSecret?: string;
};
/** FL-1971: which photos "Stack with similar" stacks the photo with. */
type StackSimilarOptions = {
  assetId: string;
  /** `time`: taken within `seconds` of it; `name`: that, and the same file name without the extension. */
  match?: 'time' | 'name';
  seconds?: number;
};
/** FL-1972: a message an automation sends its owner. At most one an hour per automation and channel. */
type OwnerMessage = { workflowId: string; title: string; message?: string };
type HttpResponse = {
  ok: boolean;
  status: number;
  body: string;
};

export const availableFunctions = [
  'searchAlbums',
  'createAlbum',
  'addAssetsToAlbum',
  'addAssetsToAlbums',
  'httpRequest',
  'bulkTagAssets',
  'removeAssetsFromAlbum',
  'removeTagFromAssets',
  'trashAssets',
  'stackSimilar',
  'shareAssets',
  'notifyOwner',
  'emailOwner',
  'setAssetLocation',
  'shiftAssetTime',
  'applyPreset',
  'backUpToCloud',
] as const;

export const hostFunctions = (authToken: string) => {
  const host = Host.getFunctions();
  type HostFunctionName = keyof typeof host;

  const call = <T, R>(name: HostFunctionName, args: T) => {
    const input = Memory.fromString(JSON.stringify({ authToken, args }));
    try {
      const fn = host[name];
      const output = Memory.find(fn(input.offset));
      try {
        const result = JSON.parse(output.readString()) as HostFunctionResult<R>;
        if (result.success) {
          return result.response;
        }
        throw new Error(
          `Failed to call host function "${String(name)}", received ${result.status} - ${JSON.stringify(result.message)}`,
        );
      } finally {
        output.free();
      }
    } finally {
      input.free();
    }
  };

  return {
    // album
    searchAlbums: (dto: AlbumSearchDto) =>
      call<[AlbumSearchDto], AlbumResponseDto[]>('searchAlbums', [dto]),
    createAlbum: (dto: CreateAlbumDto) =>
      call<[CreateAlbumDto], AlbumResponseDto>('createAlbum', [dto]),
    addAssetsToAlbum: (albumId: string, assetIds: string[]) =>
      call<[string, BulkIdsDto], BulkIdResponseDto[]>('addAssetsToAlbum', [
        albumId,
        { ids: assetIds },
      ]),
    addAssetsToAlbums: ({ assetIds, albumIds }: AlbumsToAssets) =>
      call('addAssetsToAlbums', [{ albumIds, assetIds }]),
    httpRequest: (url: string, options?: HttpRequestOptions) =>
      call<[string, HttpRequestOptions | undefined], HttpResponse>(
        'httpRequest',
        [url, options],
      ),
    bulkTagAssets: (dto: TagBulkAssetsDto) =>
      call<[TagBulkAssetsDto], TagBulkAssetsResponseDto>('bulkTagAssets', [
        dto,
      ]),
    // FL-1971
    removeAssetsFromAlbum: (albumId: string, assetIds: string[]) =>
      call<[string, BulkIdsDto], BulkIdResponseDto[]>('removeAssetsFromAlbum', [
        albumId,
        { ids: assetIds },
      ]),
    removeTagFromAssets: (tagId: string, assetIds: string[]) =>
      call<[string, BulkIdsDto], BulkIdResponseDto[]>('removeTagFromAssets', [
        tagId,
        { ids: assetIds },
      ]),
    /** Moves the photos to the Trash. Never deletes them for good. */
    trashAssets: (assetIds: string[]) =>
      call<[BulkIdsDto], Record<string, never>>('trashAssets', [
        { ids: assetIds },
      ]),
    stackSimilar: (options: StackSimilarOptions) =>
      call<[StackSimilarOptions], { stacked: number }>('stackSimilar', [
        options,
      ]),
    // FL-1972
    /** Shares the items with people who have an account here. Locked and hidden items are refused. */
    shareAssets: (assetIds: string[], userIds: string[]) =>
      call<[{ assetIds: string[]; userIds: string[] }], unknown>(
        'shareAssets',
        [{ assetIds, userIds }],
      ),
    /** An in-app notification to the automation's owner. */
    notifyOwner: (message: OwnerMessage) =>
      call<[OwnerMessage], { sent: boolean }>('notifyOwner', [message]),
    /** An email to the automation's owner. */
    emailOwner: (message: OwnerMessage) =>
      call<[OwnerMessage], { sent: boolean }>('emailOwner', [message]),
    // FL-1973
    /** Sets the items to a place the owner named, or takes their location off with `null`. */
    setAssetLocation: (assetIds: string[], placeId: string | null) =>
      call<[{ assetIds: string[]; placeId: string | null }], unknown>(
        'setAssetLocation',
        [{ assetIds, placeId }],
      ),
    /** Moves each item's date and time by `minutes`, from the time it was read at. */
    shiftAssetTime: (items: { id: string; from: string }[], minutes: number) =>
      call<
        [{ items: { id: string; from: string }[]; minutes: number }],
        unknown
      >('shiftAssetTime', [{ items, minutes }]),
    /** Applies one of the owner's editing presets on top of the photo's current edit. */
    applyPreset: (assetId: string, presetId: string) =>
      call<[{ assetId: string; presetId: string }], unknown>('applyPreset', [
        { assetId, presetId },
      ]),
    /** Starts a Cloud Backup run now; administrators only. */
    backUpToCloud: () => call<[], unknown>('backUpToCloud', []),
  } satisfies Record<(typeof availableFunctions)[number], unknown>;
};

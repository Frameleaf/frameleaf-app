import type {
  AlbumResponseDto,
  BulkIdResponseDto,
  BulkIdsDto,
  CreateAlbumDto,
  getAllAlbums,
  TagBulkAssetsDto,
  TagBulkAssetsResponseDto,
} from '@frameleaf/sdk';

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

export type AvailableHostFunction = (typeof availableFunctions)[number];

declare module 'extism:host' {
  interface user extends Record<AvailableHostFunction, (ptr: PTR) => I64> {}
}

type AlbumSearchDto = Parameters<typeof getAllAlbums>[0];

type AlbumsToAssets = {
  assetIds: string[];
  albumIds: string[];
};

type HttpRequestOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** Shared HMAC secret used by the host to attach `X-Frameleaf-Signature`. */
  signingSecret?: string;
};

type HttpResponse = {
  ok: boolean;
  status: number;
  body: string;
};

type StackSimilarOptions = {
  assetId: string;
  match?: 'time' | 'name';
  seconds?: number;
};

type OwnerMessage = {
  workflowId: string;
  title: string;
  message?: string;
};

type TimeShiftItem = {
  id: string;
  from: string;
};

type HostReply<T> =
  | { success: true; response: T }
  | { success: false; status: number; message: unknown };

export function hostFunctions(authToken: string) {
  const host = Host.getFunctions();
  type HostFnKey = keyof typeof host;

  function invokeHost<TArgs extends unknown[], TResult>(name: HostFnKey, args: TArgs): TResult {
    const requestBlock = Memory.fromString(JSON.stringify({ authToken, args }));
    try {
      const handler = host[name];
      const responseOffset = handler(requestBlock.offset);
      const responseBlock = Memory.find(responseOffset);
      try {
        const parsed = JSON.parse(responseBlock.readString()) as HostReply<TResult>;
        if (parsed.success) {
          return parsed.response;
        }
        throw new Error(
          `Failed to call host function "${String(name)}", received ${parsed.status} - ${JSON.stringify(parsed.message)}`,
        );
      } finally {
        responseBlock.free();
      }
    } finally {
      requestBlock.free();
    }
  }

  return {
    searchAlbums: (dto: AlbumSearchDto) =>
      invokeHost<[AlbumSearchDto], AlbumResponseDto[]>('searchAlbums', [dto]),

    createAlbum: (dto: CreateAlbumDto) =>
      invokeHost<[CreateAlbumDto], AlbumResponseDto>('createAlbum', [dto]),

    addAssetsToAlbum: (albumId: string, assetIds: string[]) =>
      invokeHost<[string, BulkIdsDto], BulkIdResponseDto[]>('addAssetsToAlbum', [
        albumId,
        { ids: assetIds },
      ]),

    addAssetsToAlbums: ({ assetIds, albumIds }: AlbumsToAssets) =>
      invokeHost<[AlbumsToAssets], unknown>('addAssetsToAlbums', [{ albumIds, assetIds }]),

    httpRequest: (url: string, options?: HttpRequestOptions) =>
      invokeHost<[string, HttpRequestOptions | undefined], HttpResponse>('httpRequest', [
        url,
        options,
      ]),

    bulkTagAssets: (dto: TagBulkAssetsDto) =>
      invokeHost<[TagBulkAssetsDto], TagBulkAssetsResponseDto>('bulkTagAssets', [dto]),

    removeAssetsFromAlbum: (albumId: string, assetIds: string[]) =>
      invokeHost<[string, BulkIdsDto], BulkIdResponseDto[]>('removeAssetsFromAlbum', [
        albumId,
        { ids: assetIds },
      ]),

    removeTagFromAssets: (tagId: string, assetIds: string[]) =>
      invokeHost<[string, BulkIdsDto], BulkIdResponseDto[]>('removeTagFromAssets', [
        tagId,
        { ids: assetIds },
      ]),

    trashAssets: (assetIds: string[]) =>
      invokeHost<[BulkIdsDto], Record<string, never>>('trashAssets', [{ ids: assetIds }]),

    stackSimilar: (options: StackSimilarOptions) =>
      invokeHost<[StackSimilarOptions], { stacked: number }>('stackSimilar', [options]),

    shareAssets: (assetIds: string[], userIds: string[]) =>
      invokeHost<[{ assetIds: string[]; userIds: string[] }], unknown>('shareAssets', [
        { assetIds, userIds },
      ]),

    notifyOwner: (message: OwnerMessage) =>
      invokeHost<[OwnerMessage], { sent: boolean }>('notifyOwner', [message]),

    emailOwner: (message: OwnerMessage) =>
      invokeHost<[OwnerMessage], { sent: boolean }>('emailOwner', [message]),

    setAssetLocation: (assetIds: string[], placeId: string | null) =>
      invokeHost<[{ assetIds: string[]; placeId: string | null }], unknown>('setAssetLocation', [
        { assetIds, placeId },
      ]),

    shiftAssetTime: (items: TimeShiftItem[], minutes: number) =>
      invokeHost<[{ items: TimeShiftItem[]; minutes: number }], unknown>('shiftAssetTime', [
        { items, minutes },
      ]),

    applyPreset: (assetId: string, presetId: string) =>
      invokeHost<[{ assetId: string; presetId: string }], unknown>('applyPreset', [
        { assetId, presetId },
      ]),

    backUpToCloud: () => invokeHost<[], unknown>('backUpToCloud', []),
  } satisfies Record<AvailableHostFunction, unknown>;
}

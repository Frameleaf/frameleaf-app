import { ShallowDehydrateObject } from 'kysely';
import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { isValidAlbumIcon } from 'src/constants/album-icons.js';
import { AlbumUser, AuthSharedLink } from 'src/database.js';
import { HistoryBuilder } from 'src/decorators.js';
import { AlbumTextCardResponseSchema } from 'src/dtos/album-order.dto.js';
import { BulkIdErrorReasonSchema } from 'src/dtos/asset-ids.response.dto.js';
import { MapAsset } from 'src/dtos/asset-response.dto.js';
import { SubfolderRuleSchema } from 'src/dtos/library.dto.js';
import { PartnerOriginSchema } from 'src/dtos/partner-origin.dto.js';
import { SMART_ALBUM_BUILT_IN_KINDS } from 'src/dtos/system-config.dto.js';
import { AlbumGroupResponseSchema } from 'src/dtos/user-group.dto.js';
import { UserResponseSchema, mapMember } from 'src/dtos/user.dto.js';
import {
  AlbumKind,
  AlbumKindSchema,
  AlbumUserRole,
  AlbumUserRoleSchema,
  AssetOrder,
  AssetOrderSchema,
  LibraryScope,
  LibraryScopeSchema,
  LibraryViewScopeSchema,
} from 'src/enum.js';
import { MaybeDehydrated } from 'src/types.js';
import { asDateTimeString } from 'src/utils/date.js';
import { stringToBool } from 'src/validation.js';

// ============================================================================
// Constants & Reusable Field Builders
// ============================================================================

export const ALBUM_COLORS = ['grey', 'green', 'teal', 'blue', 'purple', 'pink', 'amber', 'red'] as const;
export const ALBUM_FOLDER_SECTION_ITEMS = 21;
export const BOARDS_COVER_PICTURES = 4;

const ALBUM_KIND_SET: ReadonlySet<string> = new Set(Object.values(AlbumKind));

const dateTimeStringField = () => z.string().meta({ format: 'date-time' });
const doubleField = () => z.number().meta({ format: 'double' });
const nonNegativeIntField = () => z.int().min(0);

/** Validated on writes via refine to preserve the `string` wire type across icon catalogue updates. */
export const AlbumIconSchema = z
  .string()
  .max(80)
  .refine((value) => isValidAlbumIcon(value), {
    message: 'Invalid album icon: expected a name from the icon catalogue',
  });

/** Named colour palette shared with tags; validated on writes while keeping a `string` wire type. */
export const AlbumColorSchema = z.string().refine((value) => (ALBUM_COLORS as readonly string[]).includes(value), {
  message: `Invalid album color: expected one of ${ALBUM_COLORS.join(', ')}`,
});

const albumDescriptionInputField = () =>
  z
    .string()
    .nullable()
    .transform((value) => (value === '' ? null : value))
    .optional()
    .describe('Album description')
    .meta({
      ...new HistoryBuilder()
        .added('v1')
        .updated(
          'v3',
          'Sending an empty string is deprecated; send null instead. Empty strings will no longer be coerced to null in v4.',
        )
        .getExtensions(),
    });

// ============================================================================
// Membership & Asset Mutation Request Schemas
// ============================================================================

const AlbumUserAddSchema = z
  .object({
    userId: z.uuidv4().describe('User ID'),
    role: AlbumUserRoleSchema.default(AlbumUserRole.Editor).optional().describe('Album user role'),
  })
  .meta({ id: 'AlbumUserAddDto' });

const AddUsersSchema = z
  .object({
    albumUsers: z.array(AlbumUserAddSchema).min(1).describe('Album users to add'),
    includeSubAlbums: z
      .boolean()
      .optional()
      .describe(
        'Also share the sub-albums below this album or collection with the same role, including ones added later. Locked sub-albums and sub-albums of other owners stay out. Not for shared spaces. Left out: an existing member keeps their choice',
      )
      .meta(new HistoryBuilder().added('v3').getExtensions()),
  })
  .meta({ id: 'AddUsersDto' });

export const AlbumUserCreateSchema = z
  .object({
    userId: z.uuidv4().describe('User ID'),
    role: AlbumUserRoleSchema,
  })
  .meta({ id: 'AlbumUserCreateDto' });

const UpdateAlbumUserSchema = z
  .object({
    role: AlbumUserRoleSchema,
    includeSubAlbums: z
      .boolean()
      .optional()
      .describe('Whether the share also covers the sub-albums, including ones added later. Left out: unchanged')
      .meta(new HistoryBuilder().added('v3').getExtensions()),
  })
  .meta({ id: 'UpdateAlbumUserDto' });

const AlbumUserParamSchema = z.object({
  id: z.uuidv4().describe('Album ID'),
  userId: z
    .string()
    .refine((value) => value === 'me' || z.uuidv4().safeParse(value).success, {
      error: 'Must be a UUID v4 or "me"',
    })
    .describe('Album user ID, or "me" to reference the current user.')
    .meta(new HistoryBuilder().updated('v3', '"me" as a value is deprecated').getExtensions()),
});

const AlbumsAddAssetsSchema = z
  .object({
    albumIds: z.array(z.uuidv4()).describe('Album IDs'),
    assetIds: z.array(z.uuidv4()).describe('Asset IDs'),
  })
  .meta({ id: 'AlbumsAddAssetsDto' });

const AlbumsAddAssetsResponseSchema = z
  .object({
    success: z.boolean().describe('Operation success'),
    error: BulkIdErrorReasonSchema.optional(),
  })
  .meta({ id: 'AlbumsAddAssetsResponseDto' });

// ============================================================================
// Album CRUD, Query & Organization Request Schemas
// ============================================================================

const CreateAlbumSchema = z
  .object({
    libraryScope: LibraryScopeSchema.optional(),
    albumName: z.string().describe('Album name'),
    description: albumDescriptionInputField(),
    albumUsers: z.array(AlbumUserCreateSchema).optional().describe('Album users'),
    assetIds: z.array(z.uuidv4()).optional().describe('Initial asset IDs'),
    parentId: z
      .uuidv4()
      .optional()
      .describe('Parent album or collection (omit for top-level). Shared spaces cannot nest.'),
    icon: AlbumIconSchema.optional().describe('Optional icon: any Material Design Icons name (see GET /albums/icons)'),
    color: AlbumColorSchema.optional().describe('Optional colour: grey, green, teal, blue, purple, pink, amber or red'),
    kind: AlbumKindSchema.default(AlbumKind.Album)
      .optional()
      .describe('What to create: an album (default), a collection of albums or a shared space'),
  })
  .meta({ id: 'CreateAlbumDto' });

const UpdateAlbumSchema = z
  .object({
    libraryScope: LibraryScopeSchema.optional(),
    albumName: z.string().optional().describe('Album name'),
    description: albumDescriptionInputField(),
    albumThumbnailAssetId: z
      .uuidv4()
      .optional()
      .describe('Album thumbnail asset ID. Picking an item stops the cover following the newest item.'),
    coverFollowsNewest: z
      .boolean()
      .optional()
      .describe(
        'Always use the newest item as the cover (true), or keep the current cover from now on (false). Cannot be true together with albumThumbnailAssetId.',
      ),
    isActivityEnabled: z.boolean().optional().describe('Enable activity feed'),
    isLocked: z
      .boolean()
      .optional()
      .describe(
        "Lock the album: the owner's items in it (photos, videos and any other files) are locked now, together with the rest of their stacks and Live Photo videos, even those outside the album. The owner's items added later through the album's add actions are locked as they are added (if that fails, the hourly check retries); any that arrive another way (smart-album rules, iCloud sync, capture) are locked by an hourly check, which can take more than one run for a very large backlog. Other members' items and links are not locked. Unlocking the album stops locking new items and leaves the locked ones locked. While the item, or any other part of its stack or Live Photo, is in a locked album its owner owns, unlocking that item alone does not last: the hourly check locks it again. To keep an item unlocked, remove it and its stack and Live Photo parts from every locked album of the item's owner, or unlock those albums, first. Locked albums of other people don't lock it. Only the album owner may send this field; other members must leave it out, or the whole update is refused (403).",
      ),
    holdsScans: z
      .boolean()
      .optional()
      .describe(
        'Check uploads into this album for several photos on one scan and offer to split them. Nothing is split without the owner confirming.',
      ),
    order: AssetOrderSchema.optional(),
    isCustomOrder: z
      .boolean()
      .optional()
      .describe(
        'Show the album in its own order instead of by date. Turning it on the first time orders the photos by the current date order; turning it off keeps the custom order for next time. Read the custom order with GET /timeline/ordered?sort=custom&albumId=…',
      ),
    parentId: z
      .uuidv4()
      .nullable()
      .optional()
      .describe('Parent album or collection (null = move to top-level, omit = no change)'),
    icon: AlbumIconSchema.nullable()
      .optional()
      .describe('Icon: any Material Design Icons name (null = clear / use default icon)'),
    color: AlbumColorSchema.nullable()
      .optional()
      .describe('Colour: grey, green, teal, blue, purple, pink, amber or red (null = no colour)'),
    sortOrder: doubleField()
      .optional()
      .describe('Sibling display position. Lower values appear first. Computed by the client as a midpoint.'),
  })
  .meta({ id: 'UpdateAlbumDto' });

const AlbumViewSchema = z
  .object({
    libraryScope: LibraryViewScopeSchema.optional(),
  })
  .meta({ id: 'AlbumViewDto' });

const AlbumTreeQuerySchema = AlbumViewSchema.extend({
  standaloneLimit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'Return only this many standalone albums, ordered by updatedAt descending (collections and spaces are returned empty)',
    ),
  sharedOnly: stringToBool
    .optional()
    .describe('Return only shared spaces and the albums other people share with you, not the albums you own'),
}).meta({ id: 'AlbumTreeQueryDto' });

const GetAlbumsSchema = z
  .object({
    libraryScope: LibraryViewScopeSchema.optional(),
    id: z.uuidv4().optional().describe('Album ID'),
    name: z.string().optional().describe('Album name (exact match)'),
    search: z
      .string()
      .trim()
      .max(100)
      .optional()
      .describe('Only albums whose name contains this text, ignoring case (a search-as-you-type picker)'),
    take: z.coerce.number().int().min(1).max(100).optional().describe('At most this many albums'),
    isOwned: stringToBool
      .optional()
      .describe('Filter by ownership: true = only owned, false = only shared-with-me, undefined = no filter'),
    isShared: stringToBool
      .optional()
      .describe('Filter by shared status: true = only shared, false = not shared, undefined = no filter'),
    assetId: z.uuidv4().optional().describe('Filter albums containing this asset ID (ignores other parameters)'),
    suppressedOnly: stringToBool.optional().describe('Return album metadata for suppressed content only'),
  })
  .meta({ id: 'GetAlbumsDto' });

const GetAlbumInfoSchema = z
  .object({
    suppressedOnly: stringToBool.optional().describe('Return album metadata for suppressed content only'),
  })
  .meta({ id: 'GetAlbumInfoDto' });

const MoveAlbumSchema = z
  .object({
    collectionId: z.uuidv4().nullable().describe('Parent album or collection, or null for top level'),
    expectedParentId: z
      .uuidv4()
      .nullable()
      .optional()
      .describe(
        'Where the client last saw the album (its parent, or null for top level). When given and the album has been moved since, the move is refused with 409 instead of undoing the other change.',
      ),
  })
  .meta({ id: 'MoveAlbumDto' });

const AlbumOrderSchema = z
  .object({
    libraryScope: LibraryViewScopeSchema.optional(),
    hierarchy: z
      .boolean()
      .optional()
      .describe('Order actual siblings in the recursive hierarchy; omitted for the legacy flattened directory'),
    parentId: z
      .uuidv4()
      .nullable()
      .describe(
        'Collection whose albums are ordered, or null for a top-level group (collections, albums on their own, or shared spaces)',
      ),
    albumIds: z
      .array(z.uuidv4())
      .min(1)
      .max(5000)
      .describe(
        'Every item of the group, in the order to show them. Must be exactly the group as it is now; a group that changed since the client loaded it is refused with 409.',
      ),
  })
  .meta({ id: 'AlbumOrderDto' });

const AlbumStatsSchema = z
  .object({
    albumIds: z.array(z.uuidv4()).min(1).max(5000).describe('Albums to read the numbers of'),
  })
  .meta({ id: 'AlbumStatsDto' });

// ============================================================================
// Core Album & Directory Response Schemas
// ============================================================================

const AlbumStatisticsResponseSchema = z
  .object({
    owned: nonNegativeIntField().describe('Number of owned albums'),
    shared: nonNegativeIntField().describe('Number of shared albums'),
    notShared: nonNegativeIntField().describe('Number of non-shared albums'),
  })
  .meta({ id: 'AlbumStatisticsResponseDto' });

const AlbumUserResponseSchema = z
  .object({
    user: UserResponseSchema,
    role: AlbumUserRoleSchema,
    includeSubAlbums: z
      .boolean()
      .optional()
      .describe('True when the share also covers the sub-albums, now and later. Populated by GET /albums/{id}.')
      .meta(new HistoryBuilder().added('v3').getExtensions()),
    supporter: z
      .boolean()
      .optional()
      .describe(
        'Whether this person is a Frameleaf supporter: they hold an Individual licence, or this server holds a Server licence. Sent by GET /albums and GET /albums/{id}',
      )
      .meta(new HistoryBuilder().added('v3').getExtensions()),
  })
  .meta({ id: 'AlbumUserResponseDto' });

const ContributorCountResponseSchema = z
  .object({
    userId: z.uuidv4().describe('User ID'),
    assetCount: nonNegativeIntField().describe('Number of assets contributed'),
  })
  .meta({ id: 'ContributorCountResponseDto' });

const AlbumFolderSourceSchema = z
  .object({
    libraryId: z.uuidv4().describe('External library ID'),
    folderPath: z.string().describe('The folder on the server the album shows'),
  })
  .meta({ id: 'AlbumFolderSourceDto' });

export const AlbumResponseSchema = z
  .object({
    libraryScope: LibraryScopeSchema.optional(),
    id: z.uuidv4().describe('Album ID'),
    albumName: z.string().describe('Album name'),
    description: z
      .string()
      .describe('Album description')
      .meta({
        ...new HistoryBuilder()
          .added('v1')
          .updated(
            'v3',
            'An empty string is returned instead of null for backwards compatibility; null will be returned in v4.',
          )
          .getExtensions(),
      }),
    createdAt: dateTimeStringField().describe('Creation date'),
    updatedAt: dateTimeStringField().describe('Last update date'),
    albumThumbnailAssetId: z.uuidv4().nullable().describe('Thumbnail asset ID'),
    coverAssetIds: z
      .array(z.uuidv4())
      .max(BOARDS_COVER_PICTURES)
      .optional()
      .describe(
        'Up to four pictures for the cover of a Boards collection: its own cover first, one from each collection directly inside it, then its own newest. Never a Locked, sensitive, trashed or hidden item. Populated by GET /albums/tree and GET /albums/hierarchy with libraryScope=design.',
      ),
    shared: z.boolean().describe('Is shared album'),
    albumUsers: z
      .array(AlbumUserResponseSchema)
      .min(1)
      .describe(
        'First entry is always the album owner. Second entry is the auth user, if it differs from the owner. The rest are ordered alphabetically.',
      ),
    hasSharedLink: z.boolean().describe('Has shared link'),
    assetCount: nonNegativeIntField().describe('Number of assets'),
    bookmarkCount: nonNegativeIntField()
      .optional()
      .describe('Number of links (Boards). Populated by GET /albums/tree and GET /albums/hierarchy.'),
    lastModifiedAssetTimestamp: dateTimeStringField().optional().describe('Last modified asset timestamp'),
    startDate: dateTimeStringField().optional().describe('Start date (earliest asset)'),
    endDate: dateTimeStringField().optional().describe('End date (latest asset)'),
    isActivityEnabled: z.boolean().describe('Activity feed enabled'),
    isLocked: z
      .boolean()
      .optional()
      .describe(
        'The owner chose to lock this album: their items in it are locked as they are added, or by the hourly check. Unlocking stops that; items already locked stay locked. It does not prove that every item is locked yet.',
      ),
    holdsScans: z.boolean().optional().describe('Uploads into this album are checked for several photos on one scan'),
    order: AssetOrderSchema.optional(),
    isCustomOrder: z
      .boolean()
      .optional()
      .describe(
        'True when the album shows its own order (GET /timeline/ordered?sort=custom&albumId=…) instead of the date order in order',
      ),
    textCards: z
      .array(AlbumTextCardResponseSchema)
      .optional()
      .describe(
        'Text cards between the photos, in album order. Populated by GET /albums/{id} for a custom-order album.',
      ),
    contributorCounts: z.array(ContributorCountResponseSchema).optional(),
    groups: z
      .array(AlbumGroupResponseSchema)
      .optional()
      .describe('Household groups the album or space is shared with. Populated by GET /albums/{id}.'),
    parentId: z.string().nullable().describe('Parent album or collection (null = top-level)'),
    // Read path stays tolerant of pre-validation rows; writes are checked with AlbumIconSchema.
    icon: z.string().nullable().describe('Icon: a Material Design Icons name or legacy key (null = default icon)'),
    color: z.string().nullable().describe('Colour name (grey, green, teal, blue, purple, pink, amber, red) or null'),
    kind: AlbumKindSchema,
    isSmart: z
      .boolean()
      .optional()
      .describe(
        'True when the album is filled by smart album rules. Populated by GET /albums/tree and GET /albums/{id}.',
      ),
    smartRuleId: z
      .string()
      .nullable()
      .optional()
      .describe('Your classification rule behind this smart album, when it is one of yours'),
    smartKind: z
      .enum(SMART_ALBUM_BUILT_IN_KINDS)
      .meta({ id: 'SmartAlbumBuiltInKind' })
      .nullable()
      .optional()
      .describe('Built-in smart album kind behind this album, when it is a built-in smart album'),
    coverFollowsNewest: z
      .boolean()
      .optional()
      .describe(
        'True when the cover always follows the newest item. Populated by GET /albums/{id} and PATCH /albums/{id}.',
      ),
    sortOrder: doubleField().nullable().describe('Sibling display position. Lower values appear first.'),
    recovered: z
      .boolean()
      .optional()
      .describe(
        'True for a Recovered Media album: files the imported library had lost track of, brought back after the import. Populated by GET /albums/tree and GET /albums/{id}.',
      ),
    statsPending: z
      .boolean()
      .optional()
      .describe(
        "True while this album's count and dates are still being worked out for this viewer; assetCount is 0 until then. Populated by the album lists: GET /albums, GET /albums/tree and GET /albums/hierarchy.",
      ),
    spaceAlbumCount: nonNegativeIntField()
      .optional()
      .describe(
        'For a shared space: the albums linked into it, as GET /shared-spaces/{id}/albums lists them. Populated by GET /albums/tree and GET /albums/{id}.',
      ),
    spaceAlbumAssetCount: nonNegativeIntField()
      .optional()
      .describe(
        "For a shared space: the items its members can see in its linked albums, added up as GET /shared-spaces/{id}/albums counts each album. assetCount is the space's own items only. Populated by GET /albums/tree and GET /albums/{id}.",
      ),
    origin: PartnerOriginSchema.optional().describe(
      'Present on your own album when partner sharing copied it from another library',
    ),
    folderAlbum: AlbumFolderSourceSchema.optional().describe(
      "Present when the album was made for a folder of one of your external libraries and is kept in sync with it. Only the library's owner is told. Populated by GET /albums, GET /albums/tree, GET /albums/hierarchy and GET /albums/{id}.",
    ),
    icloudSharedAlbum: z
      .string()
      .optional()
      .describe(
        "Present when the album is one of your iCloud Shared Albums kept by iCloud sync: made (you made it), joined (someone invited you) or ended (no longer shared in iCloud; kept, no longer synced). Only the iCloud connection's owner is told. Populated by GET /albums, GET /albums/tree, GET /albums/hierarchy and GET /albums/{id}.",
      ),
    fromFolder: z
      .boolean()
      .optional()
      .describe(
        "True when the album was made from a folder and shows its folders as chosen (GET /albums/{id}/folders), told to everyone signed in who can open the album (not to a share link's visitor, who gets every photo together); which folder is told only to the library's owner (folderAlbum). Populated by GET /albums/{id}.",
      ),
  })
  .meta({ id: 'AlbumResponseDto' });

const AlbumCollectionResponseSchema = z
  .object({
    collection: AlbumResponseSchema,
    albums: z.array(AlbumResponseSchema).describe('Albums inside the collection, in display order'),
    albumCount: nonNegativeIntField().describe('Number of albums inside the collection'),
    assetCount: nonNegativeIntField().describe('Items in the collection and its albums (sum, not deduplicated)'),
  })
  .meta({ id: 'AlbumCollectionResponseDto' });

const AlbumTreeResponseSchema = z
  .object({
    collections: z.array(AlbumCollectionResponseSchema).describe('Collections visible to the user with their albums'),
    albums: z.array(AlbumResponseSchema).describe('Albums that stand on their own (not inside a visible collection)'),
    spaces: z.array(AlbumResponseSchema).describe('Shared spaces, always top level'),
  })
  .meta({ id: 'AlbumTreeResponseDto' });

export interface AlbumHierarchyNode {
  album: AlbumResponseDto;
  children: AlbumHierarchyNode[];
}

const AlbumHierarchyNodeSchema: z.ZodType<AlbumHierarchyNode> = z
  .lazy(() => z.object({ album: AlbumResponseSchema, children: z.array(AlbumHierarchyNodeSchema) }))
  .meta({ id: 'AlbumHierarchyNode' });

const AlbumHierarchyResponseSchema = z
  .object({
    roots: z.array(AlbumHierarchyNodeSchema),
  })
  .meta({ id: 'AlbumHierarchyResponseDto' });

const AlbumRailItemSchema = z
  .object({
    id: z.string().describe('Album ID'),
    albumName: z.string().describe('Album name'),
    parentId: z
      .string()
      .nullable()
      .describe(
        'Parent album or collection in this list (null = top level). Never names an album the list leaves out.',
      ),
    kind: AlbumKindSchema,
    icon: z.string().nullable().describe('Icon: a Material Design Icons name or legacy key (null = default icon)'),
    color: z.string().nullable().describe('Colour name (grey, green, teal, blue, purple, pink, amber, red) or null'),
    sortOrder: doubleField().nullable().describe('Sibling display position. Lower values appear first.'),
    role: AlbumUserRoleSchema.describe("The authenticated user's own role in the album"),
    shared: z.boolean().describe('Is shared album'),
    isLocked: z.boolean().describe('The owner chose to lock this album'),
    isSmart: z.boolean().describe('True when the album is filled by smart album rules'),
    smartRuleId: z
      .string()
      .nullable()
      .describe('Your classification rule behind this smart album, when it is one of yours'),
    assetCount: nonNegativeIntField().describe('Number of assets'),
    bookmarkCount: nonNegativeIntField().describe('Number of links (Boards)'),
    updatedAt: dateTimeStringField().describe('Last update date'),
    startDate: dateTimeStringField().optional().describe('Start date (earliest asset)'),
    endDate: dateTimeStringField().optional().describe('End date (latest asset)'),
    isHidden: z
      .boolean()
      .optional()
      .describe('True for one of your smart albums that you hid from your library; album pickers leave it out'),
    statsPending: z
      .boolean()
      .optional()
      .describe("True while this album's count is still being worked out for this viewer; assetCount is 0 until then."),
  })
  .meta({ id: 'AlbumRailItemDto' });

const AlbumRailResponseSchema = z
  .object({
    albums: z
      .array(AlbumRailItemSchema)
      .describe('Every album of the directory in display order, each parent before its children'),
  })
  .meta({ id: 'AlbumRailResponseDto' });

const AlbumStatsItemSchema = z
  .object({
    id: z.string().describe('Album ID'),
    assetCount: nonNegativeIntField().describe('Number of assets'),
    startDate: dateTimeStringField().optional().describe('Start date (earliest asset)'),
    endDate: dateTimeStringField().optional().describe('End date (latest asset)'),
    lastModifiedAssetTimestamp: dateTimeStringField().optional().describe('Last modified asset timestamp'),
    albumThumbnailAssetId: z
      .string()
      .nullable()
      .optional()
      .describe('Cover the user may open, as GET /albums sends it (null = none)'),
    statsPending: z
      .boolean()
      .optional()
      .describe("True while this album's count and dates are still being worked out; assetCount is 0 until then."),
  })
  .meta({ id: 'AlbumStatsItemDto' });

const AlbumStatsResponseSchema = z
  .object({
    albums: z
      .array(AlbumStatsItemSchema)
      .describe('One entry per requested album the user can read; the others are left out'),
  })
  .meta({ id: 'AlbumStatsResponseDto' });

const AlbumIconSuggestionResponseSchema = z
  .object({
    name: z.string().describe('Material Design Icons name, e.g. mdiCameraOutline'),
    label: z.string().describe('Human label for search and accessibility'),
  })
  .meta({ id: 'AlbumIconSuggestionResponseDto' });

const AlbumIconGroupResponseSchema = z
  .object({
    label: z.string().describe('Category label'),
    icons: z.array(AlbumIconSuggestionResponseSchema).describe('Suggested icons in this category'),
  })
  .meta({ id: 'AlbumIconGroupResponseDto' });

const AlbumIconCatalogueResponseSchema = z
  .object({
    version: z.string().describe('Material Design Icons catalogue version the names come from'),
    names: z.array(z.string()).describe('Every valid icon name, sorted'),
    suggested: z.array(AlbumIconGroupResponseSchema).describe('Categorised suggested set offered first'),
  })
  .meta({ id: 'AlbumIconCatalogueResponseDto' });

const AlbumDescendantCountResponseSchema = z
  .object({
    count: nonNegativeIntField().describe('Number of descendant albums (children, grandchildren, etc.)'),
  })
  .meta({ id: 'AlbumDescendantCountResponseDto' });

const AlbumPersonResponseSchema = z
  .object({
    id: z.uuidv4().describe('Person ID'),
    name: z.string().describe('Person name'),
    count: z.int().min(1).describe('Number of album items showing this person'),
    updatedAt: dateTimeStringField().describe('Last update date, for the thumbnail cache'),
  })
  .describe('A named person who appears in an album, with how many of its items show them')
  .meta({ id: 'AlbumPersonResponseDto' });

const AlbumRecentlyAddedResponseSchema = z
  .object({
    albumIds: z
      .array(z.uuidv4())
      .describe(
        'Albums the user may add to, the one that most recently received an item first. A stand-in until the user has added to an album: empty once usedAlbumIds has any.',
      ),
    usedAlbumIds: z
      .array(z.uuidv4())
      .describe('Albums the user may add to that the user itself last added items to, most recent first'),
  })
  .meta({ id: 'AlbumRecentlyAddedResponseDto' });

// ============================================================================
// Folder-Backed Album & Version Schemas
// ============================================================================

const AlbumFolderDisplaySchema = z
  .enum(['with', 'section', 'album', 'hidden'])
  .describe(
    'with: its photos sit with the others; section: in a headed section of their own below them; album: as an album inside this one; hidden: not shown in the album (they stay in the library, in search and in the folder)',
  )
  .meta({ id: 'AlbumFolderDisplay' });

const AlbumFolderVersionsSchema = z
  .enum(['one', 'each'])
  .describe(
    'The same photo in more than one folder. one: the version from the folder first in `prefer` stands in front, the others behind it; each: every file shows',
  )
  .meta({ id: 'AlbumFolderVersions' });

const FolderNameSchema = z.string().min(1).max(255);

const albumFolderChoiceFields = {
  folders: z
    .record(FolderNameSchema, AlbumFolderDisplaySchema)
    .refine((value) => Object.keys(value).length <= 100, 'At most 100 folders')
    .describe(
      'Per folder name (matched without regard to case). A folder left out uses the default: RAW hidden, Video and Videos in their own section, any other with the others',
    ),
  versions: AlbumFolderVersionsSchema,
  prefer: z.array(FolderNameSchema).max(100).describe('The folders whose version stands in front, first wins'),
};

const AlbumFolderSchema = z
  .object({
    name: z.string().describe("The folder inside the album's folder"),
    photos: nonNegativeIntField().describe('Photos in it'),
    videos: nonNegativeIntField().describe('Videos in it'),
    display: AlbumFolderDisplaySchema,
  })
  .meta({ id: 'AlbumFolderDto' });

const AlbumFolderItemSchema = z
  .object({
    id: z.uuidv4().describe('Asset ID'),
    isVideo: z.boolean(),
  })
  .meta({ id: 'AlbumFolderItemDto' });

const AlbumFolderSectionSchema = z
  .object({
    name: z.string().describe('The folder'),
    count: nonNegativeIntField().describe('Photos and videos in the section'),
    items: z.array(AlbumFolderItemSchema).describe('The first 21 of them, oldest first'),
  })
  .meta({ id: 'AlbumFolderSectionDto' });

const AlbumFolderInsideSchema = z
  .object({
    albumId: z.uuidv4().describe('The album made for the folder, inside this one'),
    name: z.string(),
    count: nonNegativeIntField(),
    coverAssetId: z.uuidv4().nullable(),
  })
  .meta({ id: 'AlbumFolderInsideDto' });

const AlbumFolderChoicesSchema = z.object(albumFolderChoiceFields).meta({ id: 'AlbumFolderChoicesDto' });

const AlbumFoldersUndoSchema = z
  .object({
    choices: AlbumFolderChoicesSchema.nullable().describe(
      "The album's own choices as they were; null when it had none and followed its library",
    ),
    library: z
      .object({
        choices: AlbumFolderChoicesSchema.nullable().describe(
          "The library's choices as they were; null when it had none",
        ),
        subfolders: z
          .record(FolderNameSchema, SubfolderRuleSchema)
          .describe('Which folders inside an album had an album of their own, by the rules of the library'),
      })
      .meta({ id: 'AlbumFoldersLibraryUndoDto' })
      .optional()
      .describe('Only after `applyToLibrary`'),
  })
  .meta({ id: 'AlbumFoldersUndoDto' });

const AlbumFoldersResponseSchema = z
  .object({
    libraryId: z.uuidv4().optional().describe("The library the album's folder is in; told only to its owner"),
    libraryName: z.string().optional().describe("The library's name; told only to its owner"),
    folderPath: z.string().optional().describe("The album's folder on the server; told only to the library's owner"),
    canEdit: z.boolean().describe("Whether you may change these choices (the library's owner)"),
    usesLibraryChoice: z.boolean().describe("The album has no choice of its own and follows its library's"),
    folders: z
      .array(AlbumFolderSchema)
      .describe("The folders inside the album's folder, by name, each with how it shows"),
    versions: albumFolderChoiceFields.versions,
    prefer: albumFolderChoiceFields.prefer,
    matchedByName: nonNegativeIntField().describe('Photos found in more than one file that matched by file name'),
    matchedByTime: nonNegativeIntField().describe(
      'Photos found in more than one file that needed the capture time, for an edit saved under a new name',
    ),
    shownPhotos: nonNegativeIntField().describe('Photos the album shows with these choices'),
    shownVideos: nonNegativeIntField().describe('Videos the album shows with these choices'),
    sections: z
      .array(AlbumFolderSectionSchema)
      .describe('The folders shown in a section of their own, in folder order'),
    albums: z
      .array(AlbumFolderInsideSchema)
      .describe('The folders that have an album of their own inside this one (an album inside)'),
    versionsChanged: z
      .boolean()
      .describe('The versions were worked out again just now, so a timeline read before this is out of date'),
    undo: AlbumFoldersUndoSchema.optional()
      .describe('Only after saving: what the save replaced. Send it to POST /albums/{id}/folders/undo to put it back')
      .meta(new HistoryBuilder().added('v3').getExtensions()),
  })
  .meta({ id: 'AlbumFoldersResponseDto' });

const AlbumFoldersUpdateSchema = z
  .object({
    ...albumFolderChoiceFields,
    applyToLibrary: z
      .boolean()
      .optional()
      .describe(
        "Use these for every album from the album's library: they become the library's choice, which this album then follows. Albums with a choice of their own keep it.",
      ),
  })
  .meta({ id: 'AlbumFoldersUpdateDto' });

const AlbumVersionsQuerySchema = z
  .object({
    assetId: z.uuidv4().describe('A photo in the album'),
  })
  .meta({ id: 'AlbumVersionsDto' });

const AlbumVersionItemSchema = z
  .object({
    id: z.uuidv4().describe('Asset ID'),
    originalFileName: z.string(),
    folder: z.string().describe("The folder inside the album's folder holding it ('' for the album's folder)"),
    matchedBy: z.string().describe('name or time: how it was matched'),
    isFront: z.boolean().describe('The version the album shows in front'),
  })
  .meta({ id: 'AlbumVersionDto' });

const AlbumVersionsResponseSchema = z
  .object({
    versions: z
      .array(AlbumVersionItemSchema)
      .describe('The versions of the photo, the one in front first; empty when it has none'),
  })
  .meta({ id: 'AlbumVersionsResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

class AlbumUserResponseDto extends createZodDto(AlbumUserResponseSchema) {}

export class AlbumUserParamDto extends createZodDto(AlbumUserParamSchema) {}
export class AddUsersDto extends createZodDto(AddUsersSchema) {}
export class AlbumUserCreateDto extends createZodDto(AlbumUserCreateSchema) {}
export class CreateAlbumDto extends createZodDto(CreateAlbumSchema) {}
export class AlbumsAddAssetsDto extends createZodDto(AlbumsAddAssetsSchema) {}
export class AlbumsAddAssetsResponseDto extends createZodDto(AlbumsAddAssetsResponseSchema) {}
export class UpdateAlbumDto extends createZodDto(UpdateAlbumSchema) {}
export class AlbumViewDto extends createZodDto(AlbumViewSchema) {}
export class AlbumTreeQueryDto extends createZodDto(AlbumTreeQuerySchema) {}
export class GetAlbumsDto extends createZodDto(GetAlbumsSchema) {}
export class GetAlbumInfoDto extends createZodDto(GetAlbumInfoSchema) {}
export class AlbumStatisticsResponseDto extends createZodDto(AlbumStatisticsResponseSchema) {}
export class AlbumRecentlyAddedResponseDto extends createZodDto(AlbumRecentlyAddedResponseSchema) {}
export class UpdateAlbumUserDto extends createZodDto(UpdateAlbumUserSchema) {}
export class AlbumResponseDto extends createZodDto(AlbumResponseSchema) {}
export class AlbumDescendantCountResponseDto extends createZodDto(AlbumDescendantCountResponseSchema) {}
export class AlbumPersonResponseDto extends createZodDto(AlbumPersonResponseSchema) {}
export class MoveAlbumDto extends createZodDto(MoveAlbumSchema) {}
export class AlbumOrderDto extends createZodDto(AlbumOrderSchema) {}
export class AlbumCollectionResponseDto extends createZodDto(AlbumCollectionResponseSchema) {}
export class AlbumTreeResponseDto extends createZodDto(AlbumTreeResponseSchema) {}
export class AlbumHierarchyResponseDto extends createZodDto(AlbumHierarchyResponseSchema) {}
export class AlbumRailItemDto extends createZodDto(AlbumRailItemSchema) {}
export class AlbumRailResponseDto extends createZodDto(AlbumRailResponseSchema) {}
export class AlbumStatsDto extends createZodDto(AlbumStatsSchema) {}
export class AlbumStatsResponseDto extends createZodDto(AlbumStatsResponseSchema) {}
export class AlbumIconCatalogueResponseDto extends createZodDto(AlbumIconCatalogueResponseSchema) {}
export class AlbumFoldersResponseDto extends createZodDto(AlbumFoldersResponseSchema) {}
export class AlbumFoldersUndoDto extends createZodDto(AlbumFoldersUndoSchema) {}
export class AlbumFoldersUpdateDto extends createZodDto(AlbumFoldersUpdateSchema) {}
export class AlbumVersionsDto extends createZodDto(AlbumVersionsQuerySchema) {}
export class AlbumVersionsResponseDto extends createZodDto(AlbumVersionsResponseSchema) {}

// ============================================================================
// Mappers
// ============================================================================

/** What deciding whether a viewer may see an album's cover needs: the cover and whose album it is. */
export type AlbumCover = Pick<MapAlbumDto, 'id' | 'albumThumbnailAssetId'> & {
  albumUsers?: { role: AlbumUserRole; user: { id: string } }[];
};

export type MapAlbumDto = {
  libraryScope?: LibraryScope;
  albumUsers?: AlbumUser[];
  assets?: ShallowDehydrateObject<MapAsset>[];
  sharedLinks?: ShallowDehydrateObject<AuthSharedLink>[];
  albumName: string;
  description: string | null;
  albumThumbnailAssetId: string | null;
  createdAt: Date;
  updatedAt: Date;
  id: string;
  isActivityEnabled: boolean;
  isLocked?: boolean;
  order: AssetOrder;
  isCustomOrder?: boolean;
  holdsScans?: boolean;
  parentId: string | null;
  icon: string | null;
  color?: string | null;
  sortOrder: number | null;
  kind: AlbumKind | string;
};

/** Normalizes unrecognized or null kind values to standard albums. */
export const asAlbumKind = (value: string | null | undefined): AlbumKind =>
  value && ALBUM_KIND_SET.has(value) ? (value as AlbumKind) : AlbumKind.Album;

export const mapAlbum = (entity: MaybeDehydrated<MapAlbumDto>): AlbumResponseDto => {
  const albumUsers: AlbumUserResponseDto[] = (entity.albumUsers ?? []).map((membership) => ({
    user: mapMember(membership.user),
    role: membership.role,
  }));

  const assets = entity.assets ?? [];
  const hasSharedLink = Boolean(entity.sharedLinks?.length);
  const hasSharedUser = albumUsers.length > 1;

  const firstTimestamp = assets.at(0)?.localDateTime;
  const lastTimestamp = assets.at(-1)?.localDateTime;
  const [startDate, endDate] =
    firstTimestamp && lastTimestamp && firstTimestamp > lastTimestamp
      ? [lastTimestamp, firstTimestamp]
      : [firstTimestamp, lastTimestamp];

  return {
    albumName: entity.albumName,
    libraryScope: entity.libraryScope,
    description: entity.description ?? '',
    albumThumbnailAssetId: entity.albumThumbnailAssetId,
    createdAt: asDateTimeString(entity.createdAt),
    updatedAt: asDateTimeString(entity.updatedAt),
    id: entity.id,
    albumUsers,
    shared: hasSharedUser || hasSharedLink,
    hasSharedLink,
    startDate: asDateTimeString(startDate),
    endDate: asDateTimeString(endDate),
    assetCount: assets.length,
    isActivityEnabled: entity.isActivityEnabled,
    isLocked: entity.isLocked ?? false,
    order: entity.order,
    isCustomOrder: entity.isCustomOrder ?? false,
    holdsScans: entity.holdsScans ?? false,
    parentId: entity.parentId,
    icon: entity.icon,
    color: entity.color ?? null,
    sortOrder: entity.sortOrder,
    kind: asAlbumKind(entity.kind),
  };
};

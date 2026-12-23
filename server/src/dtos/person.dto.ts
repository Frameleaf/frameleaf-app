import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import type { ImageDimensions, MaybeDehydrated } from 'src/types.js';
import { AssetFace, Person } from 'src/database.js';
import { HistoryBuilder } from 'src/decorators.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetEditActionItem } from 'src/dtos/editing.dto.js';
import { SourceTypeSchema, UserAvatarColorSchema } from 'src/enum.js';
import { LIFE_DATE_PRECISIONS, asDateString, asDateTimeString } from 'src/utils/date.js';
import { FAMILY_TREE_DEFAULT_GENERATIONS, FAMILY_TREE_MAX_GENERATIONS } from 'src/utils/family-tree.js';
import { PERSON_RELATIONS } from 'src/utils/person-relationship.js';
import { transformFaceBoundingBox } from 'src/utils/transform.js';
import { hexColor, stringToBool } from 'src/validation.js';

// ============================================================================
// Constants & Reusable Field Builders
// ============================================================================

/** Maximum character length for private owner notes on a person. */
export const PERSON_NOTES_MAX_LENGTH = 2000;

const doubleValue = () => z.number().meta({ format: 'double' });
const dateString = () => z.string().meta({ format: 'date' });
const dateTimeString = () => z.string().meta({ format: 'date-time' });
const nonPastDateField = (error: string, description: string) =>
  dateString()
    .nullable()
    .optional()
    .refine((value) => (value ? new Date(value) <= new Date() : true), { error })
    .describe(description);

const expectedSourceRevisionField = z
  .string()
  .optional()
  .describe(
    'The face source revision (GET /faces/source) the coordinates were drawn on. When the image, its orientation or its edits changed since, the request is refused with 409',
  )
  .meta(new HistoryBuilder().added('v3.2.1').getExtensions());

// ============================================================================
// Person Request & Search Schemas
// ============================================================================

const PersonCreateSchema = z
  .object({
    name: z.string().optional().describe('Person name'),
    birthDate: nonPastDateField('Birth date cannot be in the future', 'Person date of birth'),
    isHidden: z.boolean().optional().describe('Person visibility (hidden)'),
    isFavorite: z.boolean().optional().describe('Mark as favorite'),
    color: hexColor.nullable().optional().describe('Person color (hex)'),
  })
  .meta({ id: 'PersonCreateDto' });

const PersonUpdateSchema = PersonCreateSchema.extend({
  featureFaceAssetId: z.uuidv4().optional().describe('Asset ID used for feature face thumbnail'),
  deathDate: nonPastDateField(
    'Date of passing cannot be in the future',
    'Date of passing (FL-864). Null clears it. Refused when it is before the date of birth (the one sent, or the stored one)',
  ),
  birthDatePrecision: z
    .enum(LIFE_DATE_PRECISIONS)
    .nullable()
    .optional()
    .describe(
      'How much of the date of birth is known (FL-1814): `month`, `year`, or `about` (around that year); null is the exact day. Sent with birthDate, which is then the start of that period (the 1st of the month, or 1 January). A birthDate sent without it is an exact day.',
    ),
  deathDatePrecision: z
    .enum(LIFE_DATE_PRECISIONS)
    .nullable()
    .optional()
    .describe('As birthDatePrecision, for the date of passing; sent with deathDate.'),
  notes: z
    .string()
    .max(PERSON_NOTES_MAX_LENGTH)
    .nullable()
    .optional()
    .describe(
      `Private plain-text notes about the person (FL-941), at most ${PERSON_NOTES_MAX_LENGTH} characters. An empty string or null clears them`,
    ),
  linkedUserId: z
    .uuidv4()
    .nullable()
    .optional()
    .describe(
      "FL-856: the account on this server this person is (the caller, or someone the caller can see in the list of people on this server). Null unlinks. Only the person's owner can set it, and an account is linked to at most one of their people",
    ),
  keepSharedAlbum: z
    .boolean()
    .optional()
    .describe(
      "FL-856: when unlinking (or linking someone else) while the person's photos are shared with the linked account: true keeps the shared album as it is and stops it updating, false stops sharing it. Required in that case",
    ),
}).meta({ id: 'PersonUpdateDto' });

const PeopleUpdateItemSchema = PersonUpdateSchema.omit({ linkedUserId: true, keepSharedAlbum: true })
  .extend({
    id: z.uuidv4().describe('Person ID'),
  })
  .meta({ id: 'PeopleUpdateItem' });

const PeopleUpdateSchema = z
  .object({
    people: z.array(PeopleUpdateItemSchema).describe('People to update'),
  })
  .meta({ id: 'PeopleUpdateDto' });

const MergeConfirmedSchema = z
  .boolean()
  .optional()
  .describe(
    'FL-2385: the caller checked that the faces are all one person. Needed once more than 20 people would stand ' +
      'merged into one person in total; without it such a merge answers 409 with reason `merge-needs-confirmation`',
  );

const MergePersonSchema = z
  .object({
    ids: z.array(z.uuidv4()).describe('Person IDs to merge; at most 20 in one merge, the person kept included'),
    confirmed: MergeConfirmedSchema,
    undoSplit: z
      .boolean()
      .optional()
      .describe(
        'FL-2385: puts back a person who was split off the first one. Does not ask for `confirmed` then, and says ' +
          'nothing about the people merged in before; for anybody else it changes nothing',
      ),
  })
  .meta({ id: 'MergePersonDto' });

const PeopleSortSchema = z.enum(['name', 'count', 'recent']).meta({ id: 'PeopleSort' });

const PersonSearchSchema = z
  .object({
    withHidden: stringToBool.optional().describe('Include hidden people'),
    closestPersonId: z.uuidv4().optional().describe('Closest person ID for similarity search'),
    closestAssetId: z.uuidv4().optional().describe('Closest asset ID for similarity search'),
    page: z.coerce.number().int().min(1).default(1).describe('Page number for pagination'),
    size: z.coerce.number().int().min(1).max(1000).default(500).describe('Number of items per page'),
    name: z
      .string()
      .trim()
      .optional()
      .describe('Only people whose name contains this text, whatever the case; empty matches everyone'),
    sort: PeopleSortSchema.optional().describe(
      'Order: by name (unnamed people last), by photo count, or by the most recent photo. Without it, favorites first, then named people by the number of faces. Ignored with closestPersonId or closestAssetId.',
    ),
  })
  .meta({ id: 'PersonSearchDto' });

const PeoplePickerSearchSchema = PersonSearchSchema.omit({
  closestPersonId: true,
  closestAssetId: true,
}).meta({ id: 'PeoplePickerSearchDto' });

const PersonThumbnailSchema = z
  .object({
    updatedAt: z
      .string()
      .optional()
      .describe("Cache version: the person's current updatedAt. A matching thumbnail is served as immutable."),
  })
  .meta({ id: 'PersonThumbnailDto' });

// ============================================================================
// Family Relationships & Family Tree Schemas
// ============================================================================

const PersonRelativeSchema = z
  .object({
    id: z.uuidv4().describe('Person ID'),
    name: z.string().describe('Person name'),
    birthDate: dateString().describe('Person date of birth').nullable(),
    thumbnailPath: z.string().describe('Thumbnail path'),
    isHidden: z.boolean().describe('Is hidden'),
    updatedAt: dateTimeString().optional().describe('Last update date'),
  })
  .meta({ id: 'PersonRelativeDto' });

const PersonParentRelativeSchema = z
  .object({
    person: PersonRelativeSchema,
    parentRole: z
      .string()
      .describe('Which parent the parent is to the child: mother, father or parent. Unknown values may be added'),
  })
  .meta({ id: 'PersonParentRelativeDto' });

const PersonRelationshipsResponseSchema = z
  .object({
    parents: z.array(PersonParentRelativeSchema).describe("The person's parents, each with which parent they are"),
    children: z
      .array(PersonParentRelativeSchema)
      .describe("The person's children; `parentRole` is which parent the person is to that child"),
    partners: z.array(PersonRelativeSchema).describe("The person's partners"),
    siblings: z
      .array(PersonRelativeSchema)
      .describe("The person's siblings: the ones recorded, and everyone who shares a parent with them"),
    inferredSiblingIds: z
      .array(z.uuidv4())
      .describe(
        'The siblings listed only because they share a parent. There is no recorded relationship with them to remove',
      ),
  })
  .meta({ id: 'PersonRelationshipsResponseDto' });

const PersonRelationshipCreateSchema = z
  .object({
    relatedPersonId: z.uuidv4().describe("The other person; one of the caller's own people"),
    relation: z
      .enum(PERSON_RELATIONS)
      .describe(
        'What the other person is to the person in the path: "mother" records that the other person is their mother, "child" that the other person is their child',
      )
      .meta({ id: 'PersonRelationshipRelation' }),
  })
  .meta({ id: 'PersonRelationshipCreateDto' });

const PersonRelationshipParamSchema = z.object({
  id: z.uuidv4().describe('Person ID'),
  relatedPersonId: z.uuidv4().describe('The other person in the relationship'),
});

const FamilyTreeSearchSchema = z
  .object({
    rootId: z
      .uuidv4()
      .optional()
      .describe(
        "The person the tree starts from; one of the caller's own people. Without it: the person linked to the caller's own account, or else the person with the most relationships",
      ),
    generations: z.coerce
      .number()
      .int()
      .min(1)
      .max(FAMILY_TREE_MAX_GENERATIONS)
      .default(FAMILY_TREE_DEFAULT_GENERATIONS)
      .describe('How many generations above and below the root to include'),
    withHidden: stringToBool
      .optional()
      .describe('Include hidden people. Without it they are left out, with anyone only related through them'),
  })
  .meta({ id: 'FamilyTreeSearchDto' });

const FamilyTreeNodeSchema = z
  .object({
    id: z.string().describe("The node's id within this tree; what `edges` and `rootId` refer to"),
    name: z.string().describe("The person's name; empty when they have none yet"),
    generation: z
      .int()
      .describe(
        "The row the node is in, relative to the root: 0 is the root's generation, -1 their parents', 1 their children's",
      ),
    personId: z
      .uuidv4()
      .nullish()
      .describe('The library person this node is, to open them or show their face; absent when the node is not one'),
    birthDate: dateString().nullish().describe('Date of birth, when known'),
    birthDatePrecision: z
      .string()
      .nullish()
      .describe(
        'How much of the date of birth is known: `month`, `year` or `about`; absent or null for the exact day. Other values may be added: treat an unknown one as approximate',
      ),
    deathDate: dateString().nullish().describe('Date of passing, when one is set'),
    deathDatePrecision: z.string().nullish().describe('As birthDatePrecision, for the date of passing'),
    hasThumbnail: z.boolean().optional().describe('Whether the person has a face thumbnail to show'),
    isHidden: z.boolean().optional().describe('Whether the person is hidden; only ever true with withHidden'),
    updatedAt: dateTimeString()
      .optional()
      .describe("The person's last update, which is also the version of their thumbnail"),
  })
  .meta({ id: 'FamilyTreeNodeDto' });

const FamilyTreeEdgeSchema = z
  .object({
    type: z
      .string()
      .describe(
        '`parent` (`from` is the parent of `to`), `partner` or `sibling` (no direction). Other values may be added: ignore an unknown one',
      ),
    from: z.string().describe('A node id'),
    to: z.string().describe('A node id'),
    role: z
      .string()
      .optional()
      .describe('For `parent`: which parent `from` is to `to`: mother, father or parent. Unknown values may be added'),
  })
  .meta({ id: 'FamilyTreeEdgeDto' });

const FamilyTreeResponseSchema = z
  .object({
    rootId: z.string().nullable().describe('The node the tree starts from; null when there is no tree to show'),
    selfId: z
      .string()
      .nullable()
      .describe("The node that is the person linked to the caller's own account; null when they are not in the tree"),
    nodes: z.array(FamilyTreeNodeSchema).describe('Everyone in the tree, nearest to the root first'),
    edges: z.array(FamilyTreeEdgeSchema).describe('The relationships between the nodes'),
    truncated: z
      .boolean()
      .describe(
        'More relatives exist further from the root than the tree goes: ask for more generations or another root',
      ),
  })
  .meta({ id: 'FamilyTreeResponseDto' });

// ============================================================================
// Person & People List Response Schemas
// ============================================================================

const PersonLinkedUserSchema = z
  .object({
    id: z.uuidv4().describe('User ID'),
    name: z.string().describe('User name'),
    profileImagePath: z.string().describe('Profile image path'),
    avatarColor: UserAvatarColorSchema,
    profileChangedAt: dateTimeString().describe('Profile change date'),
  })
  .meta({ id: 'PersonLinkedUserDto' });

export const PersonResponseSchema = z
  .object({
    id: z.uuidv4().describe('Person ID'),
    name: z.string().describe('Person name'),
    birthDate: dateString().describe('Person date of birth').nullable(),
    thumbnailPath: z.string().describe('Thumbnail path'),
    isHidden: z.boolean().describe('Is hidden'),
    updatedAt: dateTimeString()
      .optional()
      .describe('Last update date')
      .meta(new HistoryBuilder().added('v1.107.0').stable('v2').getExtensions()),
    isFavorite: z
      .boolean()
      .optional()
      .describe('Is favorite')
      .meta(new HistoryBuilder().added('v1.126.0').stable('v2').getExtensions()),
    color: z
      .string()
      .optional()
      .describe('Person color (hex)')
      .meta(new HistoryBuilder().added('v1.126.0').stable('v2').getExtensions()),
    featuredAssetId: z
      .uuidv4()
      .nullable()
      .optional()
      .describe(
        "The photo the person's featured face is in (FL-37). Returned only to the person's owner, by GET and PUT " +
          "/people/:id; null when there is none, when it is another account's photo, or when it may not be shown " +
          '(trashed, hidden, Locked, a removed or invisible face, or hidden as NSFW)',
      )
      .meta(new HistoryBuilder().added('v3.2.1').alpha('v3.2.1').getExtensions()),
    categoryIds: z
      .array(z.uuidv4())
      .optional()
      .describe(
        "The caller's categories the person is in (FL-874), such as Family, Friends or Work. Returned only to the " +
          "person's owner, by GET /people and by GET and PUT /people/:id; never to anyone else",
      )
      .meta(new HistoryBuilder().added('v3.2.1').alpha('v3.2.1').getExtensions()),
    deathDate: dateString()
      .nullable()
      .optional()
      .describe(
        'Date of passing (FL-864); null when none is set. Returned by the People endpoints, wherever the person is returned to the caller',
      ),
    birthDatePrecision: z
      .string()
      .nullish()
      .describe(
        "How much of the date of birth is known (FL-1814): `month`, `year` or `about`; absent or null for the exact day. Returned to the person's owner with the profile. Other values may be added: treat an unknown one as approximate.",
      ),
    deathDatePrecision: z.string().nullish().describe('As birthDatePrecision, for the date of passing.'),
    notes: z
      .string()
      .nullable()
      .optional()
      .describe(
        "The owner's private notes about the person (FL-941); null when there are none. Only ever returned to the person's owner",
      ),
    relationships: PersonRelationshipsResponseSchema.optional()
      .describe(
        "The person's family (FL-842). Returned only to the person's owner, and only by GET /people/:id; never in a list",
      )
      .meta(new HistoryBuilder().added('v3.2.1').alpha('v3.2.1').getExtensions()),
    linkedUser: PersonLinkedUserSchema.nullable()
      .optional()
      .describe(
        "FL-856: the account this person is linked to; null when none. Returned only to the person's owner, by GET and PUT /people/:id",
      )
      .meta(new HistoryBuilder().added('v3.2.1').alpha('v3.2.1').getExtensions()),
  })
  .meta({ id: 'PersonResponseDto' });

const PersonShareResponseSchema = z
  .object({
    active: z.boolean().describe("Whether the person's photos are shared with the linked account now"),
    albumId: z.uuidv4().nullable().describe('The shared album that holds them, when there is one'),
    count: z
      .int()
      .min(0)
      .describe(
        'How many photos and videos of the person are shared, or would be: never Locked items or ones the owner hides with Locked rules',
      ),
  })
  .meta({ id: 'PersonShareResponseDto' });

const PersonStatisticsResponseSchema = z
  .object({
    assets: z.int().describe('Number of assets'),
    photos: z.int().describe('Number of photos among the assets'),
    videos: z.int().describe('Number of videos among the assets'),
  })
  .meta({ id: 'PersonStatisticsResponseDto' });

const PeopleListItemSchema = PersonResponseSchema.extend({
  assetCount: z.int().min(0).describe('Number of timeline assets showing this person'),
  lastSeenAt: dateTimeString()
    .nullable()
    .describe('Capture date of the most recent timeline asset showing this person'),
}).meta({ id: 'PeopleListItemDto' });

const PeoplePickerItemSchema = z
  .object({
    id: z.string().describe('Person ID'),
    name: z.string().describe('Person name'),
    updatedAt: dateTimeString().describe('Last update date; the version of the thumbnail URL'),
    assetCount: z.int().min(0).describe('Number of timeline assets showing this person'),
  })
  .meta({ id: 'PeoplePickerItemDto' });

const PeoplePickerResponseSchema = z
  .object({
    people: z.array(PeoplePickerItemSchema),
    hasNextPage: z.boolean().describe('Whether there are more pages'),
  })
  .meta({ id: 'PeoplePickerResponseDto' });

const PeopleResponseSchema = z
  .object({
    total: z.int().min(0).describe('Total number of people'),
    hidden: z.int().min(0).describe('Number of hidden people'),
    people: z.array(PeopleListItemSchema),
    hasNextPage: z
      .boolean()
      .optional()
      .describe('Whether there are more pages')
      .meta(new HistoryBuilder().added('v1.110.0').stable('v2').getExtensions()),
    scanning: z
      .boolean()
      .optional()
      .describe('Nobody has been found yet and face recognition is still working through this account’s photos'),
  })
  .describe('People response');

// ============================================================================
// Merge Suggestions, Split Suggestions & Correction History Schemas
// ============================================================================

const FaceEvidenceSchema = z
  .object({
    assetId: z.uuidv4().describe('The complete photo the face is in'),
    faceId: z.uuidv4().nullable().describe('The face, when it still exists'),
    box: z
      .object({
        x: doubleValue().describe('Left edge, as a fraction of the photo width'),
        y: doubleValue().describe('Top edge, as a fraction of the photo height'),
        width: doubleValue().describe('Width, as a fraction of the photo width'),
        height: doubleValue().describe('Height, as a fraction of the photo height'),
      })
      .nullable()
      .describe('Where the face is in the photo'),
  })
  .meta({ id: 'FaceEvidenceDto' });

const PersonMergeSuggestionSchema = z
  .object({
    person: PersonResponseSchema.describe('The person being reviewed'),
    suggestion: PersonResponseSchema.describe('The suggested match for that person'),
    distance: doubleValue().min(0).describe('Face embedding distance between the two people (lower is more similar)'),
    personEvidence: FaceEvidenceSchema.nullable().describe(
      "The reviewed person's reference face and its complete photo, or null when none may be shown",
    ),
    suggestionEvidence: FaceEvidenceSchema.nullable().describe(
      "The suggested person's reference face and its complete photo, or null when none may be shown",
    ),
  })
  .meta({ id: 'PersonMergeSuggestionDto' });

const MergeSuggestionsResponseSchema = z
  .object({
    suggestions: z.array(PersonMergeSuggestionSchema).describe('Suggested pairs of people that may be the same person'),
  })
  .meta({ id: 'MergeSuggestionsResponseDto' });

const PersonMergeVerdictSchema = z
  .enum(['same', 'different', 'later', 'ignore'])
  .describe(
    '"same": merge the two people now (the named one survives, or `personId` when both or neither are named); ' +
      '"different": never suggest this pair again; "later": skip it for 30 days; ' +
      '"ignore": stop suggesting `personId` with anyone',
  )
  .meta({ id: 'PersonMergeVerdict' });

const PersonMergePairSchema = z.object({
  personId: z.uuidv4().describe('One person of the suggested pair (the reviewed person, for "ignore")'),
  suggestionId: z.uuidv4().describe('The other person of the suggested pair'),
});

const PersonMergeVerdictCreateSchema = PersonMergePairSchema.extend({
  verdict: PersonMergeVerdictSchema,
  confirmed: MergeConfirmedSchema,
}).meta({ id: 'PersonMergeVerdictCreateDto' });

const PersonMergeVerdictDeleteSchema = PersonMergePairSchema.meta({ id: 'PersonMergeVerdictDeleteDto' });

const PersonMergeVerdictResponseSchema = z
  .object({
    personId: z
      .uuidv4()
      .describe(
        'The person of the pair whose id sorts first; the ignored person for "ignore"; the surviving person for "same"',
      ),
    suggestionId: z
      .uuidv4()
      .describe('The other person of the pair; the ignored person again for "ignore"; the merged person for "same"'),
    verdict: PersonMergeVerdictSchema,
    createdAt: dateTimeString().describe('When the verdict was recorded'),
  })
  .meta({ id: 'PersonMergeVerdictResponseDto' });

const PersonSplitSuggestionSchema = z
  .object({
    person: PersonResponseSchema.describe('The person being reviewed'),
    faceCount: z.int().min(0).describe('How many of the faces look like someone else'),
    totalFaceCount: z.int().min(0).describe('How many faces the person has'),
    distance: doubleValue()
      .min(0)
      .describe('Face embedding distance between the two groups of faces (higher is less alike)'),
    personEvidence: z.array(FaceEvidenceSchema).describe('A few of the faces that look like most of the person'),
    otherEvidence: z.array(FaceEvidenceSchema).describe('A few of the faces that look like someone else'),
  })
  .meta({ id: 'PersonSplitSuggestionDto' });

const SplitSuggestionsResponseSchema = z
  .object({
    suggestions: z.array(PersonSplitSuggestionSchema).describe('People who may hold two different people'),
  })
  .meta({ id: 'SplitSuggestionsResponseDto' });

const PersonSplitVerdictSchema = z
  .enum(['split', 'same', 'later'])
  .describe(
    '"split": move the faces that look like someone else to a new, unnamed person now; ' +
      '"same": it is all one person, never ask again; "later": skip it for 30 days',
  )
  .meta({ id: 'PersonSplitVerdict' });

const PersonSplitVerdictDeleteSchema = z
  .object({ personId: z.uuidv4().describe('The reviewed person') })
  .meta({ id: 'PersonSplitVerdictDeleteDto' });

const PersonSplitVerdictCreateSchema = z
  .object({ personId: z.uuidv4().describe('The reviewed person'), verdict: PersonSplitVerdictSchema })
  .meta({ id: 'PersonSplitVerdictCreateDto' });

const PersonSplitVerdictResponseSchema = z
  .object({
    personId: z.uuidv4().describe('The reviewed person'),
    verdict: PersonSplitVerdictSchema,
    newPersonId: z.uuidv4().nullable().describe('The person the faces moved to, for "split"'),
    movedFaceCount: z.int().min(0).describe('How many faces moved, for "split"'),
  })
  .meta({ id: 'PersonSplitVerdictResponseDto' });

const PersonCorrectionActionSchema = z
  .enum(['reassign', 'new-person', 'unassign', 'remove', 'merge', 'box-move', 'partner-merge'])
  .describe('What the decision did')
  .meta({ id: 'PersonCorrectionAction' });

const PersonCorrectionPersonSchema = z
  .object({
    id: z.uuidv4().describe('Person ID'),
    name: z.string().describe('The current name, or the name at the time when the person no longer exists'),
    exists: z.boolean().describe('Whether the person still exists'),
  })
  .meta({ id: 'PersonCorrectionPersonDto' });

const PersonCorrectionSchema = z
  .object({
    id: z.uuidv4().describe('Correction ID'),
    action: PersonCorrectionActionSchema,
    createdAt: dateTimeString().describe('When the decision was made'),
    undoneAt: dateTimeString().nullable().describe('When the decision was undone'),
    fromPerson: PersonCorrectionPersonSchema.nullable().describe('Who the face belonged to before'),
    toPerson: PersonCorrectionPersonSchema.nullable().describe('Who the face belongs to after'),
    evidence: FaceEvidenceSchema.nullable().describe('The photo and face, when it may still be shown'),
    evidenceRevoked: z
      .boolean()
      .describe('True when the decision was about a photo that can no longer be shown (trashed, Locked, hidden)'),
    undoable: z.boolean().describe('Whether this kind of decision can be undone and has not been'),
  })
  .meta({ id: 'PersonCorrectionDto' });

const PersonCorrectionsResponseSchema = z
  .object({
    corrections: z.array(PersonCorrectionSchema).describe('Manual face decisions for this person, most recent first'),
    hasNextPage: z.boolean().describe('Whether there are more pages'),
  })
  .meta({ id: 'PersonCorrectionsResponseDto' });

const PersonCorrectionSearchSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1).describe('Page number'),
    size: z.coerce.number().int().min(1).max(100).default(25).describe('Number of decisions per page'),
    withMerges: stringToBool
      .optional()
      .describe(
        'False leaves out merges (FL-2385), for a client that shows them by day with GET /people/:id/merge-days',
      ),
  })
  .meta({ id: 'PersonCorrectionSearchDto' });

// ============================================================================
// Asset Face Schemas
// ============================================================================

export const AssetFaceResponseSchema = z
  .object({
    id: z.uuidv4().describe('Face ID'),
    imageHeight: z.int().min(0).describe('Image height in pixels'),
    imageWidth: z.int().min(0).describe('Image width in pixels'),
    boundingBoxX1: z.int().describe('Bounding box X1 coordinate'),
    boundingBoxX2: z.int().describe('Bounding box X2 coordinate'),
    boundingBoxY1: z.int().describe('Bounding box Y1 coordinate'),
    boundingBoxY2: z.int().describe('Bounding box Y2 coordinate'),
    sourceType: SourceTypeSchema.optional(),
    revision: z
      .string()
      .describe(
        'Changes whenever this face changes; send it back as expectedRevision so a correction made against an older face is refused with 409',
      )
      .meta(new HistoryBuilder().added('v3.2.1').getExtensions()),
    correctedAt: dateTimeString()
      .nullable()
      .describe('When a person last corrected this face (moved, resized, reassigned or unassigned it), or null')
      .meta(new HistoryBuilder().added('v3.2.1').getExtensions()),
    hiddenAt: dateTimeString()
      .nullable()
      .describe('When the owner hid this face, or null. Hidden faces are only listed with withHidden')
      .meta(new HistoryBuilder().added('v3.2.1').getExtensions()),
    eyesOpen: z
      .number()
      .min(0)
      .max(1)
      .nullable()
      .optional()
      .describe(
        "How open the face's eyes are (0 closed, 1 open); null when the eyes can't be seen or aren't scored yet",
      )
      .meta({ format: 'double' }),
    eyeSharpness: z
      .number()
      .min(0)
      .max(1)
      .nullable()
      .optional()
      .describe(
        "How sharp the face's eyes are (0 soft, 1 sharp); null when the eyes can't be seen or aren't scored yet",
      )
      .meta({ format: 'double' }),
    person: PersonResponseSchema.nullable(),
  })
  .describe('Asset face with person')
  .meta({ id: 'AssetFaceResponseDto' });

const AssetFaceUpdateItemSchema = z
  .object({
    personId: z.uuidv4().describe('Person ID'),
    assetId: z.uuidv4().describe('Asset ID'),
  })
  .meta({ id: 'AssetFaceUpdateItem' });

const AssetFaceUpdateSchema = z
  .object({
    data: z.array(AssetFaceUpdateItemSchema).describe('Face update items'),
  })
  .meta({ id: 'AssetFaceUpdateDto' });

const FaceSchema = z
  .object({
    id: z.uuidv4().describe('Face ID'),
  })
  .meta({ id: 'FaceDto' });

const FaceSearchSchema = FaceSchema.extend({
  withHidden: stringToBool
    .optional()
    .describe("Also list faces the asset's owner hid (owner only)")
    .meta(new HistoryBuilder().added('v3.2.1').getExtensions()),
}).meta({ id: 'FaceSearchDto' });

const AssetFaceBoxSchema = z
  .object({
    imageWidth: z.int().min(1).describe('Width in pixels of the image the box was drawn on'),
    imageHeight: z.int().min(1).describe('Height in pixels of the image the box was drawn on'),
    x: z.int().min(0).describe('Face bounding box X coordinate'),
    y: z.int().min(0).describe('Face bounding box Y coordinate'),
    width: z.int().min(1).describe('Face bounding box width'),
    height: z.int().min(1).describe('Face bounding box height'),
  })
  .refine((box) => box.x + box.width <= box.imageWidth && box.y + box.height <= box.imageHeight, {
    error: 'The face box must lie inside the image',
  })
  .meta({ id: 'AssetFaceBoxDto' });

const AssetFaceCorrectionSchema = z
  .object({
    expectedRevision: z
      .string()
      .describe('The face revision this correction was made against; a different current revision is refused with 409'),
    expectedPersonId: z
      .uuidv4()
      .nullable()
      .optional()
      .describe('The person the face was assigned to when the correction was made (null when unassigned)'),
    expectedSourceRevision: expectedSourceRevisionField,
    personId: z.uuidv4().nullable().optional().describe('Assign the face to this person, or null to unassign it'),
    box: AssetFaceBoxSchema.optional().describe('Move or resize the face, in the displayed (edited) image'),
    hidden: z.boolean().optional().describe('Hide the face, or show a hidden face again'),
  })
  .refine((dto) => dto.personId !== undefined || dto.box !== undefined || dto.hidden !== undefined, {
    error: 'Nothing to change',
  })
  .meta({ id: 'AssetFaceCorrectionDto' });

const AssetFaceSourceResponseSchema = z
  .object({
    assetId: z.uuidv4().describe('Asset ID'),
    revision: z
      .string()
      .describe('Changes when the image, its orientation or its edits change; send it back as expectedSourceRevision'),
  })
  .meta({ id: 'AssetFaceSourceResponseDto' });

const AssetFaceCreateSchema = AssetFaceUpdateItemSchema.extend({
  imageWidth: z.int().describe('Image width in pixels'),
  imageHeight: z.int().describe('Image height in pixels'),
  x: z.int().describe('Face bounding box X coordinate'),
  y: z.int().describe('Face bounding box Y coordinate'),
  width: z.int().describe('Face bounding box width'),
  height: z.int().describe('Face bounding box height'),
  expectedSourceRevision: expectedSourceRevisionField,
}).meta({ id: 'AssetFaceCreateDto' });

const AssetFaceDeleteSchema = z
  .object({
    force: z.boolean().describe('Force delete even if person has other faces'),
    expectedRevision: z
      .string()
      .optional()
      .describe('The face revision the deletion was decided on; a different current revision is refused with 409')
      .meta(new HistoryBuilder().added('v3.2.1').getExtensions()),
  })
  .meta({ id: 'AssetFaceDeleteDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class PersonLinkedUserDto extends createZodDto(PersonLinkedUserSchema) {}
export class PersonShareResponseDto extends createZodDto(PersonShareResponseSchema) {}
export class PersonCreateDto extends createZodDto(PersonCreateSchema) {}
export class PersonThumbnailDto extends createZodDto(PersonThumbnailSchema) {}
export class PersonUpdateDto extends createZodDto(PersonUpdateSchema) {}
export class PeopleUpdateDto extends createZodDto(PeopleUpdateSchema) {}
export class MergePersonDto extends createZodDto(MergePersonSchema) {}
export class PersonSearchDto extends createZodDto(PersonSearchSchema) {}
export class PeoplePickerSearchDto extends createZodDto(PeoplePickerSearchSchema) {}
export class PersonResponseDto extends createZodDto(PersonResponseSchema) {}
export class PersonRelativeDto extends createZodDto(PersonRelativeSchema) {}
export class PersonRelationshipsResponseDto extends createZodDto(PersonRelationshipsResponseSchema) {}
export class PersonRelationshipCreateDto extends createZodDto(PersonRelationshipCreateSchema) {}
export class PersonRelationshipParamDto extends createZodDto(PersonRelationshipParamSchema) {}
export class FamilyTreeSearchDto extends createZodDto(FamilyTreeSearchSchema) {}
export class FamilyTreeNodeDto extends createZodDto(FamilyTreeNodeSchema) {}
export class FamilyTreeEdgeDto extends createZodDto(FamilyTreeEdgeSchema) {}
export class FamilyTreeResponseDto extends createZodDto(FamilyTreeResponseSchema) {}
export class FaceEvidenceDto extends createZodDto(FaceEvidenceSchema) {}
export class PersonSplitSuggestionDto extends createZodDto(PersonSplitSuggestionSchema) {}
export class SplitSuggestionsResponseDto extends createZodDto(SplitSuggestionsResponseSchema) {}
export class PersonSplitVerdictCreateDto extends createZodDto(PersonSplitVerdictCreateSchema) {}
export class PersonSplitVerdictDeleteDto extends createZodDto(PersonSplitVerdictDeleteSchema) {}
export class PersonSplitVerdictResponseDto extends createZodDto(PersonSplitVerdictResponseSchema) {}
export class PersonMergeSuggestionDto extends createZodDto(PersonMergeSuggestionSchema) {}
export class PersonMergeVerdictCreateDto extends createZodDto(PersonMergeVerdictCreateSchema) {}
export class PersonMergeVerdictDeleteDto extends createZodDto(PersonMergeVerdictDeleteSchema) {}
export class PersonMergeVerdictResponseDto extends createZodDto(PersonMergeVerdictResponseSchema) {}
export class MergeSuggestionsResponseDto extends createZodDto(MergeSuggestionsResponseSchema) {}
export class PersonCorrectionDto extends createZodDto(PersonCorrectionSchema) {}
export class PersonCorrectionsResponseDto extends createZodDto(PersonCorrectionsResponseSchema) {}
export class PersonCorrectionSearchDto extends createZodDto(PersonCorrectionSearchSchema) {}
export class AssetFaceResponseDto extends createZodDto(AssetFaceResponseSchema) {}
export class AssetFaceUpdateDto extends createZodDto(AssetFaceUpdateSchema) {}
export class FaceDto extends createZodDto(FaceSchema) {}
export class FaceSearchDto extends createZodDto(FaceSearchSchema) {}
export class AssetFaceBoxDto extends createZodDto(AssetFaceBoxSchema) {}
export class AssetFaceCorrectionDto extends createZodDto(AssetFaceCorrectionSchema) {}
export class AssetFaceSourceResponseDto extends createZodDto(AssetFaceSourceResponseSchema) {}
export class AssetFaceCreateDto extends createZodDto(AssetFaceCreateSchema) {}
export class AssetFaceDeleteDto extends createZodDto(AssetFaceDeleteSchema) {}
export class PersonStatisticsResponseDto extends createZodDto(PersonStatisticsResponseSchema) {}
export class PeoplePickerResponseDto extends createZodDto(PeoplePickerResponseSchema) {}
export class PeopleResponseDto extends createZodDto(PeopleResponseSchema) {}

// ============================================================================
// Mappers
// ============================================================================

/** Optional `person_profile` columns joined on person queries; omitted fields stay omitted in the DTO. */
export type PersonProfileFields = {
  deathDate?: Date | string | null;
  notes?: string | null;
  birthDatePrecision?: string | null;
  deathDatePrecision?: string | null;
};

export function mapPerson(person: MaybeDehydrated<Person> & PersonProfileFields): PersonResponseDto {
  const dto: PersonResponseDto = {
    id: person.personGroupId,
    name: person.name,
    birthDate: asDateString(person.birthDate),
    thumbnailPath: person.thumbnailPath,
    isHidden: person.isHidden,
    isFavorite: person.isFavorite,
    color: person.color ?? undefined,
    updatedAt: asDateTimeString(person.updatedAt),
  };

  if (person.deathDate !== undefined) dto.deathDate = asDateString(person.deathDate);
  if (person.notes !== undefined) dto.notes = person.notes;
  if (person.birthDatePrecision !== undefined) dto.birthDatePrecision = person.birthDatePrecision;
  if (person.deathDatePrecision !== undefined) dto.deathDatePrecision = person.deathDatePrecision;

  return dto;
}

export function mapPersonRelative(person: MaybeDehydrated<Person>): PersonRelativeDto {
  return {
    id: person.personGroupId,
    name: person.name,
    birthDate: asDateString(person.birthDate),
    thumbnailPath: person.thumbnailPath,
    isHidden: person.isHidden,
    updatedAt: asDateTimeString(person.updatedAt),
  };
}

function mapFaceBase(face: AssetFace, edits?: AssetEditActionItem[], assetDimensions?: ImageDimensions) {
  const transformedBox = transformFaceBoundingBox(
    {
      boundingBoxX1: face.boundingBoxX1,
      boundingBoxY1: face.boundingBoxY1,
      boundingBoxX2: face.boundingBoxX2,
      boundingBoxY2: face.boundingBoxY2,
      imageWidth: face.imageWidth,
      imageHeight: face.imageHeight,
    },
    edits ?? [],
    assetDimensions ?? { width: face.imageWidth, height: face.imageHeight },
  );

  const hasEyeScores = face.eyeScoreVersion !== null && face.eyeScoreVersion !== undefined;

  return {
    id: face.id,
    ...transformedBox,
    sourceType: face.sourceType,
    revision: face.updateId,
    correctedAt: asDateTimeString(face.correctedAt ?? null) ?? null,
    hiddenAt: asDateTimeString(face.deletedAt) ?? null,
    ...(hasEyeScores && {
      eyesOpen: face.eyesOpen ?? null,
      eyeSharpness: face.eyeSharpness ?? null,
    }),
  };
}

export function mapFaces(
  face: AssetFace,
  _auth: AuthDto,
  edits?: AssetEditActionItem[],
  assetDimensions?: ImageDimensions,
): AssetFaceResponseDto {
  return {
    ...mapFaceBase(face, edits, assetDimensions),
    person: face.person ? mapPerson(face.person) : null,
  };
}

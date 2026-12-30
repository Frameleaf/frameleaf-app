import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { AlbumUserRole, AlbumUserRoleSchema } from 'src/enum.js';

const groupName = z.string().trim().min(1).max(100).describe('Group name, for example "Family"');
const groupColor = z.string().max(32).nullable().optional().describe('Colour name or hex value for the group chip');

export class UserGroupCreateDto extends createZodDto(
  z
    .object({
      name: groupName,
      color: groupColor,
      userIds: z.array(z.uuidv4()).max(1000).optional().describe('Accounts to add as members'),
    })
    .meta({ id: 'UserGroupCreateDto' }),
) {}

export class UserGroupUpdateDto extends createZodDto(
  z.object({ name: groupName.optional(), color: groupColor }).meta({ id: 'UserGroupUpdateDto' }),
) {}

export class UserGroupMembersDto extends createZodDto(
  z.object({ userIds: z.array(z.uuidv4()).min(1).max(1000) }).meta({ id: 'UserGroupMembersDto' }),
) {}

export class UserGroupAlbumDto extends createZodDto(
  z
    .object({
      role: z
        .enum([AlbumUserRole.Editor, AlbumUserRole.Viewer])
        .meta({ id: 'UserGroupRole' })
        .default(AlbumUserRole.Viewer)
        .optional()
        .describe('The role every member gets: editor or viewer'),
    })
    .meta({ id: 'UserGroupAlbumDto' }),
) {}

export class UserGroupAlbumParamDto extends createZodDto(
  z.object({ id: z.uuidv4(), albumId: z.uuidv4() }).meta({ id: 'UserGroupAlbumParamDto' }),
) {}

const UserGroupMemberSchema = z
  .object({ id: z.uuidv4(), name: z.string() })
  .describe('A group member, by name only')
  .meta({ id: 'UserGroupMemberResponseDto' });

const UserGroupAlbumSchema = z
  .object({
    albumId: z.uuidv4(),
    albumName: z.string(),
    isSpace: z.boolean().describe('A shared space rather than an album'),
    role: AlbumUserRoleSchema,
    sharedByName: z.string().nullable().describe('Name of the person who shared this album or space with the group'),
    assetCount: z.number().int().nonnegative().describe('Visible item count, excluding Locked and rule-hidden items'),
    albumThumbnailAssetId: z.uuidv4().nullable().describe('Cover asset ID, excluding Locked and rule-hidden items'),
  })
  .meta({ id: 'UserGroupAlbumResponseDto' });

export const UserGroupResponseSchema = z
  .object({
    id: z.uuidv4(),
    name: z.string(),
    color: z.string().nullable(),
    createdAt: z.string().meta({ format: 'date-time' }),
    updatedAt: z.string().meta({ format: 'date-time' }),
    members: z.array(UserGroupMemberSchema),
    albums: z.array(UserGroupAlbumSchema).optional().describe('Albums and spaces shared with the group.'),
  })
  .meta({ id: 'UserGroupResponseDto' });
export class UserGroupResponseDto extends createZodDto(UserGroupResponseSchema) {}

/** On an album or space: a group it is shared with, and the members who came through it. */
export const AlbumGroupResponseSchema = z
  .object({
    id: z.uuidv4(),
    name: z.string(),
    color: z.string().nullable(),
    role: AlbumUserRoleSchema,
    userIds: z.array(z.uuidv4()).describe('Members and invited people whose access came through this group'),
    memberUserIds: z
      .array(z.uuidv4())
      .describe(
        'Everyone in this group who has the album or an invitation to the space, including people who had it before the group was given it',
      ),
  })
  .meta({ id: 'AlbumGroupResponseDto' });
export type AlbumGroupResponseDto = z.infer<typeof AlbumGroupResponseSchema>;

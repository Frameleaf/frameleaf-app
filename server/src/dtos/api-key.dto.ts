import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { HistoryBuilder } from 'src/decorators.js';
import { Permission } from 'src/enum.js';
import { isoDatetimeToDate } from 'src/validation.js';

// ============================================================================
// Permission Partitions & Schemas
// ============================================================================

/** Design workspace permissions separated in responses for strict enum compatibility. */
export const DESIGN_PERMISSIONS = [
  Permission.AssetSourceRead,
  Permission.BookmarkCreate,
  Permission.BookmarkRead,
  Permission.BookmarkUpdate,
  Permission.BookmarkDelete,
  Permission.CaptureCreate,
  Permission.CaptureCatalogRead,
] as const;

/** Boards media download permissions separated in responses for strict enum compatibility. */
export const MEDIA_PERMISSIONS = [
  Permission.MediaImportRead,
  Permission.MediaImportCreate,
  Permission.MediaImportUpdate,
  Permission.MediaConnectionRead,
  Permission.MediaConnectionWrite,
  Permission.MediaSubscriptionRead,
  Permission.MediaSubscriptionWrite,
] as const;

const DESIGN_PERMISSION_SET = new Set<Permission>(DESIGN_PERMISSIONS);
const MEDIA_PERMISSION_SET = new Set<Permission>(MEDIA_PERMISSIONS);

const isCoreResponsePermission = (permission: Permission): boolean =>
  !DESIGN_PERMISSION_SET.has(permission) && !MEDIA_PERMISSION_SET.has(permission);

const PermissionSchema = z.enum(Permission).describe('List of permissions').meta({ id: 'Permission' });

const ResponsePermissionSchema = z
  .enum(Object.values(Permission).filter((permission) => isCoreResponsePermission(permission)))
  .describe('List of permissions')
  .meta({ id: 'ApiKeyResponsePermission' });

const DesignPermissionSchema = z
  .enum(DESIGN_PERMISSIONS)
  .describe('Design workspace permission')
  .meta({ id: 'DesignPermission' });

const MediaPermissionSchema = z
  .enum(MEDIA_PERMISSIONS)
  .describe('Media download permission')
  .meta({ id: 'MediaPermission' });

// ============================================================================
// Request & Response Schemas
// ============================================================================

const ApiKeyCreateSchema = z
  .object({
    name: z.string().optional().describe('API key name'),
    permissions: z.array(PermissionSchema).min(1).describe('List of permissions'),
  })
  .meta({ id: 'ApiKeyCreateDto' });

const ApiKeyUpdateSchema = z
  .object({
    name: z.string().optional().describe('API key name'),
    permissions: z.array(PermissionSchema).min(1).optional().describe('List of permissions'),
  })
  .meta({ id: 'ApiKeyUpdateDto' });

const ApiKeyResponseSchema = z
  .object({
    id: z.uuidv4().describe('API key ID'),
    name: z.string().describe('API key name'),
    createdAt: isoDatetimeToDate.describe('Creation date'),
    updatedAt: isoDatetimeToDate.describe('Last update date'),
    permissions: z.array(ResponsePermissionSchema).describe('List of permissions'),
    designPermissions: z
      .array(DesignPermissionSchema)
      .describe('Design workspace permissions, listed apart from permissions so older clients can still read keys'),
    mediaPermissions: z
      .array(MediaPermissionSchema)
      .describe('Media download permissions, listed apart from permissions so older clients can still read keys'),
    lastUsedAt: z
      .string()
      .meta({ format: 'date-time' })
      .nullable()
      .describe('When the key was last used to reach the server; null when it never has been'),
    signedInFrom: z
      .string()
      .nullable()
      .describe(
        'The browser (chrome or edge) when Save to Frameleaf added this key by signing in; null for a key made by hand. It has no value to copy or replace.',
      ),
  })
  .meta({ id: 'ApiKeyResponseDto' });

const ApiKeyCreateResponseSchema = z
  .object({
    ...ApiKeyResponseSchema.shape,
    secret: z.string().describe('API key secret (only shown once)'),
    apiKey: ApiKeyResponseSchema.meta({ ...new HistoryBuilder().added('v1').deprecated('v3.2.0').getExtensions() }),
  })
  .meta({ id: 'ApiKeyCreateResponseDto' });

// ============================================================================
// DTO Classes & Helpers
// ============================================================================

export class ApiKeyCreateDto extends createZodDto(ApiKeyCreateSchema) {}
export class ApiKeyUpdateDto extends createZodDto(ApiKeyUpdateSchema) {}
export class ApiKeyResponseDto extends createZodDto(ApiKeyResponseSchema) {}
export class ApiKeyCreateResponseDto extends createZodDto(ApiKeyCreateResponseSchema) {}

export const splitApiKeyPermissions = (permissions: Permission[]) => ({
  permissions: permissions.filter((permission) =>
    isCoreResponsePermission(permission),
  ) as ApiKeyResponseDto['permissions'],
  mediaPermissions: permissions.filter((permission) =>
    MEDIA_PERMISSION_SET.has(permission),
  ) as ApiKeyResponseDto['mediaPermissions'],
  designPermissions: permissions.filter((permission) =>
    DESIGN_PERMISSION_SET.has(permission),
  ) as ApiKeyResponseDto['designPermissions'],
});

import { FileValidator, Injectable } from '@nestjs/common';
import { DateTime } from 'luxon';
import { createZodDto } from 'nestjs-zod';
import sanitize from 'sanitize-filename';
import z from 'zod';

// eslint-disable-next-line no-restricted-imports -- Shared pure IP range validator used across runtime and bootstrap.
export { IsIPRange, type IsIPRangeOptions } from './utils/ip-range.ts';

// Object & structural schema combinators

/** Partial object schema that requires at least one defined field. */
export function nonEmptyPartial<T extends z.ZodRawShape>(shape: T) {
  const fieldList = Object.keys(shape).join(', ');
  return z
    .object(shape)
    .partial()
    .refine((record) => Object.values(record as Record<string, unknown>).some((entry) => entry !== undefined), {
      message: `At least one of the following fields is required: ${fieldList}`,
    });
}

/** Ensures `property` is not supplied alongside any of its mutually exclusive `siblings`. */
export function IsNotSiblingOf<
  TSchema extends z.ZodObject<z.ZodRawShape>,
  TKey extends z.infer<ReturnType<TSchema['keyof']>> & keyof z.infer<TSchema>,
>(_schema: TSchema, property: TKey, siblings: TKey[]) {
  type Shape = z.infer<TSchema>;
  const conflictMessage = `${property} cannot exist alongside ${siblings.join(' or ')}`;
  return z
    .custom<Shape>()
    .refine(
      (payload) => payload[property] === undefined || siblings.every((sibling) => payload[sibling] === undefined),
      { message: conflictMessage },
    );
}

/** Verifies that all required multipart upload fields are populated. */
@Injectable()
export class FileNotEmptyValidator extends FileValidator {
  constructor(private readonly requiredFields: string[]) {
    super({});
  }

  isValid(files?: Record<string, unknown> | unknown): boolean {
    if (!files || typeof files !== 'object') {
      return false;
    }
    const record = files as Record<string, unknown>;
    return this.requiredFields.every((field) => record[field]);
  }

  buildErrorMessage(): string {
    return `Field(s) ${this.requiredFields.join(', ')} should not be empty`;
  }
}

// Route parameter DTOs

const SAFE_FILENAME_PATTERN = /^[a-zA-Z0-9_\-.]+$/;

export class UUIDParamDto extends createZodDto(z.object({ id: z.uuidv4() })) {}

export class UUIDv7ParamDto extends createZodDto(z.object({ id: z.uuidv7() })) {}

export class UUIDAssetIDParamDto extends createZodDto(z.object({ id: z.uuidv4(), assetId: z.uuidv4() })) {}

export class FilenameParamDto extends createZodDto(
  z.object({
    filename: z.string().regex(SAFE_FILENAME_PATTERN, {
      error: 'Filename contains invalid characters',
    }),
  }),
) {}

// Account identifier & credential schemas

const INTERNATIONAL_EMAIL_PATTERN =
  /^[\p{L}\p{M}\p{N}.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]{0,61}[\p{L}\p{M}\p{N}])?(?:\.[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]{0,61}[\p{L}\p{M}\p{N}])?)*$/u;

export const toEmail = z
  .email({
    pattern: INTERNATIONAL_EMAIL_PATTERN,
    error: (issue) => `Invalid input: expected email, received ${typeof issue.input}`,
  })
  .transform((value) => value.toLowerCase());

export const MAX_USERNAME_LENGTH = 64;

/** Returns a user-facing validation failure reason for a username, or `null` if valid. */
export const usernameProblem = (value: string): string | null => {
  if (value.length === 0) {
    return 'A username cannot be empty';
  }
  if ([...value].length > MAX_USERNAME_LENGTH) {
    return `A username can have at most ${MAX_USERNAME_LENGTH} characters`;
  }
  if (value.includes('@')) {
    return 'A username cannot contain @';
  }
  return null;
};

export const toUsername = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    const issue = usernameProblem(value);
    if (issue) {
      ctx.addIssue({ code: 'custom', message: issue });
    }
  });

export const toEmailOrUsername = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    const valid = value.includes('@') ? INTERNATIONAL_EMAIL_PATTERN.test(value) : usernameProblem(value) === null;
    if (!valid) {
      ctx.addIssue({ code: 'custom', message: 'Enter an email address or a username' });
    }
  })
  .transform((value) => value.toLowerCase());

export const isUsernameSignIn = (value: string): boolean => !value.includes('@');

// Temporal, geographic & scalar codecs

export const isoDatetimeToDate = z
  .codec(
    z.iso.datetime({
      error: (issue) => `Invalid input: expected ISO 8601 datetime string, received ${typeof issue.input}`,
      offset: true,
    }),
    z.date(),
    {
      decode: (raw) => new Date(raw),
      encode: (date) => date.toISOString(),
    },
  )
  .meta({ example: '2024-01-01T00:00:00.000Z' });

export const isoDateToDate = z
  .codec(
    z.iso.date({
      error: (issue) => `Invalid input: expected ISO date string (YYYY-MM-DD), received ${typeof issue.input}`,
    }),
    z.date(),
    {
      decode: (raw) => new Date(raw),
      encode: (date) => DateTime.fromJSDate(date, { zone: 'utc' }).toFormat('yyyy-MM-dd'),
    },
  )
  .meta({ example: '2024-01-01' });

export const latitudeSchema = z.number().meta({ format: 'double' }).min(-90).max(90);

export const longitudeSchema = z.number().meta({ format: 'double' }).min(-180).max(180);

export const stringToBool = z
  .stringbool({ truthy: ['true'], falsy: ['false'], case: 'sensitive' })
  .meta({ type: 'boolean' });

export const JsonParsed = z.transform((value, ctx) => {
  if (typeof value !== 'string') {
    return value;
  }

  try {
    return JSON.parse(value);
  } catch {
    ctx.issues.push({
      code: 'custom',
      message: `Invalid input: expected JSON string, received ${typeof value}`,
      input: value,
    });
    return z.NEVER;
  }
});

const HEX_COLOR_PATTERN = /^#?([0-9A-Fa-f]{3}|[0-9A-Fa-f]{4}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/;

export const hexColor = z
  .string()
  .regex(HEX_COLOR_PATTERN)
  .transform((value) => (value.startsWith('#') ? value : `#${value}`));

export const emptyStringToNull = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((value) => (value === '' ? null : value), schema);

export const sanitizeFilename = z.string().transform((value) => sanitize(value.replaceAll('.', '')));

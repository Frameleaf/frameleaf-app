import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { ACCOUNT_KINDS } from 'src/utils/account-kind.js';
import { toEmail } from 'src/validation.js';

// FL-876: asking for an account from the sign-in page, and an administrator's answer

/** The longest message someone can leave with a request (the form counts to it). */
export const ACCOUNT_REQUEST_MESSAGE_LIMIT = 300;
export const ACCOUNT_REQUEST_NAME_LIMIT = 100;
/** The longest address email can be sent to (RFC 5321). Anyone can call this endpoint, so it is checked here. */
export const ACCOUNT_REQUEST_EMAIL_LIMIT = 254;

const AccountRequestCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(ACCOUNT_REQUEST_NAME_LIMIT).describe('Your name'),
    email: toEmail
      .refine((email) => email.length <= ACCOUNT_REQUEST_EMAIL_LIMIT, { error: 'Email address is too long' })
      .describe("Where you're written to if the request is approved"),
    message: z
      .string()
      .trim()
      .max(ACCOUNT_REQUEST_MESSAGE_LIMIT)
      .optional()
      .describe('A short message for the administrators, so they know who is asking'),
  })
  .meta({ id: 'AccountRequestCreateDto' });

const AccountRequestResponseSchema = z
  .object({
    id: z.uuidv4().describe('Request ID'),
    name: z.string().describe('The name they gave'),
    email: z.string().describe('The email address they gave'),
    message: z.string().nullable().describe('Their message, or null when they left none'),
    createdAt: z.string().meta({ format: 'date-time' }).describe('When they asked'),
  })
  .meta({ id: 'AccountRequestResponseDto' });

const AccountRequestApproveSchema = z
  .object({
    accountKind: z
      .enum(ACCOUNT_KINDS)
      .optional()
      .describe(
        'standard (the default) or guest (starts with uploads paused). Never an administrator. A child account needs guardians, so it is refused here: make the account, then change it from Users',
      ),
    quotaSizeInBytes: z
      .int()
      .min(0)
      .nullish()
      .describe('Storage quota in bytes; null is no limit, left out is the space each new person gets'),
    spaceIds: z
      .array(z.uuidv4())
      .max(20)
      .optional()
      .describe('Shared spaces you own to invite them to, with edit rights'),
  })
  .meta({ id: 'AccountRequestApproveDto' });

export class AccountRequestCreateDto extends createZodDto(AccountRequestCreateSchema) {}
export class AccountRequestResponseDto extends createZodDto(AccountRequestResponseSchema) {}
export class AccountRequestApproveDto extends createZodDto(AccountRequestApproveSchema) {}

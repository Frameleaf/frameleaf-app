import { createZodDto } from 'nestjs-zod';
import z from 'zod';

// FL-833: an owner's legacy contact and the contact's claims on the owner's library

const LegacyContactUpdateSchema = z
  .object({
    contactId: z.uuidv4().describe('The account on this server to name as legacy contact'),
    waitDays: z
      .union([z.literal(7), z.literal(14), z.literal(30)])
      .describe('How many days a claim waits before the library is released: 7, 14 or 30'),
  })
  .meta({ id: 'LegacyContactUpdateDto' });

const LegacyPersonSchema = z
  .object({
    id: z.uuidv4().describe('User ID'),
    name: z.string().describe('Display name'),
  })
  .meta({ id: 'LegacyPersonDto' });

const LegacyClaimResponseSchema = z
  .object({
    id: z.uuidv4().describe('Claim ID'),
    requestedAt: z.string().meta({ format: 'date-time' }).describe('When the contact asked for access'),
    releaseAt: z
      .string()
      .meta({ format: 'date-time' })
      .describe('When the library is released if the owner does not refuse'),
    outcome: z.string().describe('`waiting`, `refused`, `released` or `cancelled` (the owner changed their contact)'),
    decidedAt: z
      .string()
      .meta({ format: 'date-time' })
      .nullable()
      .describe('When the claim was refused, released or cancelled'),
  })
  .meta({ id: 'LegacyClaimResponseDto' });

const LegacyContactResponseSchema = z
  .object({
    contact: LegacyPersonSchema.nullable().describe('Your legacy contact, or null when you have none'),
    waitDays: z.int().nullable().describe('How many days a claim waits'),
    invitedAt: z.string().meta({ format: 'date-time' }).nullable().describe('When you named this contact'),
    acceptedAt: z
      .string()
      .meta({ format: 'date-time' })
      .nullable()
      .describe('When the contact accepted; null until they do'),
    claim: LegacyClaimResponseSchema.nullable().describe("The contact's newest claim on your library"),
    lockedReady: z
      .boolean()
      .describe(
        'Whether a release would also let the contact open your encrypted Locked copies (they receive the copies either way). False until they accept and, with Locked encryption on, until your Locked key is sealed for both your current key pairs, which happens the next time you unlock Locked',
      ),
  })
  .meta({ id: 'LegacyContactResponseDto' });

const LegacyContactForMeSchema = z
  .object({
    owner: LegacyPersonSchema.describe('The person who named you'),
    waitDays: z.int().describe('How many days a claim waits'),
    invitedAt: z.string().meta({ format: 'date-time' }).describe('When they named you'),
    acceptedAt: z.string().meta({ format: 'date-time' }).nullable().describe('When you accepted; null until you do'),
    claim: LegacyClaimResponseSchema.nullable().describe('Your newest claim on their library'),
    lockedReady: z
      .boolean()
      .describe(
        'Whether a release would also let you open their encrypted Locked copies (you receive the copies either way). False until you accept and, with Locked encryption on, until their Locked key is sealed for both current key pairs, which happens the next time they unlock Locked',
      ),
  })
  .meta({ id: 'LegacyContactForMeResponseDto' });

const LegacyOwnerParamSchema = z
  .object({ ownerId: z.uuidv4().describe('The person who named you as legacy contact') })
  .meta({ id: 'LegacyOwnerParamDto' });

export class LegacyContactUpdateDto extends createZodDto(LegacyContactUpdateSchema) {}
export class LegacyPersonDto extends createZodDto(LegacyPersonSchema) {}
export class LegacyClaimResponseDto extends createZodDto(LegacyClaimResponseSchema) {}
export class LegacyContactResponseDto extends createZodDto(LegacyContactResponseSchema) {}
export class LegacyContactForMeResponseDto extends createZodDto(LegacyContactForMeSchema) {}
export class LegacyOwnerParamDto extends createZodDto(LegacyOwnerParamSchema) {}

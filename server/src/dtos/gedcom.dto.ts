import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const dateString = () => z.string().meta({ format: 'date' });
const dateTimeString = () => z.string().meta({ format: 'date-time' });

const GedcomImportIndividualSchema = z
  .object({
    gedcomId: z.string().describe('GEDCOM individual cross-reference identifier (e.g. @I1@)'),
    name: z.string().describe('Individual display name parsed from the GEDCOM file'),
    birthDate: dateString().nullish().describe('Date of birth parsed from BIRT/DATE, when present'),
    birthDatePrecision: z.string().nullish().describe('Date precision: month, year, about, or null for exact day'),
    deathDate: dateString().nullish().describe('Date of passing parsed from DEAT/DATE, when present'),
    deathDatePrecision: z.string().nullish().describe('Date precision: month, year, about, or null for exact day'),
    suggestedPersonId: z
      .uuidv4()
      .nullable()
      .describe('Proposed matching library person ID, or null when no library match was found'),
    suggestedPersonName: z.string().nullable().describe('Display name of the proposed matching library person'),
    suggestedPersonUpdatedAt: dateTimeString()
      .nullable()
      .describe('Updated timestamp of the proposed matching library person (for avatar cache busting)'),
    suggestedPersonHasThumbnail: z.boolean().describe('Whether the proposed matching library person has a face photo'),
    matchConfidence: z
      .string()
      .describe('Confidence of the proposed library match: high, low, or none'),
    existingTreePersonId: z
      .uuidv4()
      .nullable()
      .describe('Existing tree_person ID already matched by gedcomId from an earlier import'),
  })
  .meta({ id: 'GedcomImportIndividualDto' });

const GedcomImportPreviewResponseSchema = z
  .object({
    importId: z.uuidv4().describe('Identifier of this pending GEDCOM import session'),
    fileName: z.string().describe('Uploaded GEDCOM file name'),
    peopleCount: z.int().min(0).describe('Total individuals parsed from the file'),
    relationshipCount: z.int().min(0).describe('Total relationships parsed from the file'),
    individuals: z.array(GedcomImportIndividualSchema).describe('Individuals with proposed matches for review'),
  })
  .meta({ id: 'GedcomImportPreviewResponseDto' });

const GedcomImportDecisionSchema = z
  .object({
    gedcomId: z.string().min(1).describe('GEDCOM individual identifier from the preview'),
    action: z
      .enum(['match', 'create', 'skip'])
      .describe('"match" links to an existing library person, "create" adds/updates a tree person, "skip" omits'),
    personId: z.uuidv4().optional().describe('Target library person ID when action is "match"'),
  })
  .meta({ id: 'GedcomImportDecisionDto' });

const GedcomImportApplySchema = z
  .object({
    decisions: z.array(GedcomImportDecisionSchema).describe('Confirmed disposition for each individual'),
  })
  .meta({ id: 'GedcomImportApplyDto' });

const GedcomImportApplyResponseSchema = z
  .object({
    matchedCount: z.int().min(0).describe('Individuals linked to existing library people'),
    createdTreePeopleCount: z.int().min(0).describe('New face-less tree people created'),
    reusedTreePeopleCount: z.int().min(0).describe('Existing tree people matched by gedcomId without duplicating'),
    relationshipsAddedCount: z.int().min(0).describe('New family relationships created'),
    skippedCount: z.int().min(0).describe('Individuals skipped by the user'),
  })
  .meta({ id: 'GedcomImportApplyResponseDto' });

const GedcomImportParamSchema = z.object({
  importId: z.uuidv4().describe('Pending GEDCOM import session ID'),
});

export class GedcomImportIndividualDto extends createZodDto(GedcomImportIndividualSchema) {}
export class GedcomImportPreviewResponseDto extends createZodDto(GedcomImportPreviewResponseSchema) {}
export class GedcomImportDecisionDto extends createZodDto(GedcomImportDecisionSchema) {}
export class GedcomImportApplyDto extends createZodDto(GedcomImportApplySchema) {}
export class GedcomImportApplyResponseDto extends createZodDto(GedcomImportApplyResponseSchema) {}
export class GedcomImportParamDto extends createZodDto(GedcomImportParamSchema) {}

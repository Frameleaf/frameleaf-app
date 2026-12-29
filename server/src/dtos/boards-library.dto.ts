import { createZodDto } from 'nestjs-zod';
import z from 'zod';

const choices = z.array(z.object({ id: z.uuid(), shown: z.boolean() }).meta({ id: 'BoardsLibraryChoiceDto' }));

export class BoardsLibraryResponseDto extends createZodDto(
  z
    .object({
      collections: choices.describe(
        'Collections with a choice of their own. Any other follows the nearest collection it is in that has one, and is otherwise not shown.',
      ),
      creators: choices.describe('Creators with a choice of their own. Any other follows allCreators.'),
      allCreators: z.boolean().describe('Whether every creator is shown, those added later included'),
      updating: z.boolean().describe('Whether items are still coming into the Library or leaving it'),
    })
    .meta({ id: 'BoardsLibraryResponseDto' }),
) {}

export class BoardsLibraryUpdateDto extends createZodDto(
  z
    .object({
      collectionId: z.uuid().optional().describe('A Boards collection of yours, with every collection inside it'),
      creatorId: z.uuid().optional().describe('One creator'),
      allCreators: z.literal(true).optional().describe('Every creator, those added later included'),
      shown: z
        .boolean()
        .describe('Whether its photos and videos show in the Library too. False takes an earlier choice back.'),
    })
    .refine(
      ({ collectionId, creatorId, allCreators }) =>
        [collectionId, creatorId, allCreators].filter((target) => target !== undefined).length === 1,
      'Name one collection, one creator or every creator',
    )
    .meta({ id: 'BoardsLibraryUpdateDto' }),
) {}

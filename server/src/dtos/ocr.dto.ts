import { createZodDto } from 'nestjs-zod';
import z from 'zod';

// ============================================================================
// Shared Field Builders
// ============================================================================

const doubleField = (description: string) => z.number().meta({ format: 'double' }).describe(description);
const normalizedCornerField = (axis: 'x' | 'y', corner: 1 | 2 | 3 | 4) =>
  doubleField(`Normalized ${axis} coordinate of box corner ${corner} (0-1)`);

// ============================================================================
// OCR Response Schema & DTO
// ============================================================================

const AssetOcrResponseSchema = z
  .object({
    assetId: z.uuidv4(),
    boxScore: doubleField('Confidence score for text detection box'),
    id: z.uuidv4(),
    text: z.string().describe('Recognized text'),
    textScore: doubleField('Confidence score for text recognition'),
    x1: normalizedCornerField('x', 1),
    x2: normalizedCornerField('x', 2),
    x3: normalizedCornerField('x', 3),
    x4: normalizedCornerField('x', 4),
    y1: normalizedCornerField('y', 1),
    y2: normalizedCornerField('y', 2),
    y3: normalizedCornerField('y', 3),
    y4: normalizedCornerField('y', 4),
  })
  .meta({ id: 'AssetOcrResponseDto' });

export class AssetOcrResponseDto extends createZodDto(AssetOcrResponseSchema) {}

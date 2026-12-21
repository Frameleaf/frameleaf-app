import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { ManualJobNameSchema } from 'src/enum.js';

// ============================================================================
// Manual Job Dispatch Schema & DTO
// ============================================================================

const JobCreateSchema = z
  .object({
    name: ManualJobNameSchema,
  })
  .meta({ id: 'JobCreateDto' });

export class JobCreateDto extends createZodDto(JobCreateSchema) {}

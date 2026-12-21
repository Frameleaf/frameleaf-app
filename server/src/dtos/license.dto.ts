import { createZodDto } from 'nestjs-zod';
import { UserSupporterSchema } from 'src/dtos/user.dto.js';

// ============================================================================
// Supporter License Response Schema & DTO
// ============================================================================

const LicenseResponseSchema = UserSupporterSchema.meta({ id: 'LicenseResponseDto' });

export class LicenseResponseDto extends createZodDto(LicenseResponseSchema) {}
export { UserSupporterSchema } from 'src/dtos/user.dto.js';

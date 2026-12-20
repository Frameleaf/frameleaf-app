import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { RequestHeader } from 'src/enum.js';

// ============================================================================
// Shared Validation Constants
// ============================================================================

const HLS_SEGMENT_FILENAME_PATTERN = /^(init\.mp4|seg_\d+\.m4s)$/;

// ============================================================================
// HLS Route Parameter Schemas
// ============================================================================

const HlsSessionParamSchema = z.object({
  id: z.uuidv4(),
  sessionId: z.uuidv4(),
});

const HlsVariantParamSchema = HlsSessionParamSchema.extend({
  variantIndex: z.coerce.number().int().min(0),
});

const HlsSegmentParamSchema = HlsVariantParamSchema.extend({
  filename: z.string().regex(HLS_SEGMENT_FILENAME_PATTERN, { error: 'Invalid HLS segment filename' }),
});

// ============================================================================
// HLS Hint Header Schemas
// ============================================================================

const HlsSegmentHeaderSchema = z.object({
  // Optional client hint for the first media segment requested after init.mp4.
  [RequestHeader.HlsInitSegment]: z.coerce.number().int().min(0).optional(),
});

const HlsPlaylistHeaderSchema = z.object({
  // Optional playback-position hint in seconds (variant-independent unlike segment indices).
  [RequestHeader.HlsPosition]: z.coerce.number().min(0).optional(),
});

// ============================================================================
// DTO Classes
// ============================================================================

export class HlsSessionParamDto extends createZodDto(HlsSessionParamSchema) {}
export class HlsVariantParamDto extends createZodDto(HlsVariantParamSchema) {}
export class HlsSegmentParamDto extends createZodDto(HlsSegmentParamSchema) {}
export class HlsSegmentHeaderDto extends createZodDto(HlsSegmentHeaderSchema) {}
export class HlsPlaylistHeaderDto extends createZodDto(HlsPlaylistHeaderSchema) {}

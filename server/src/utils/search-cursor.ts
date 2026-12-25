import { BadRequestException } from '@nestjs/common';
import z from 'zod';

const cursorSchema = z.object({
  offset: z.int().min(0),
  /** How many results the first page held, when later pages leave those out (`rankSmartSearch`). */
  lead: z.int().min(1).max(1000).optional(),
});

type CursorPayload = z.infer<typeof cursorSchema>;

export const encodeSearchCursor = (offset: number, lead?: number): string => {
  const payload: CursorPayload = { offset, lead };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
};

export const decodeSearchCursor = (cursor?: string): CursorPayload => {
  if (cursor === undefined) {
    return { offset: 0 };
  }

  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    return cursorSchema.parse(JSON.parse(raw));
  } catch {
    throw new BadRequestException('Invalid cursor');
  }
};

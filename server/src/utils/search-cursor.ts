import { BadRequestException } from '@nestjs/common';
import z from 'zod';

const cursorSchema = z.object({
  offset: z.int().min(0),
});

type CursorPayload = z.infer<typeof cursorSchema>;

export const encodeSearchCursor = (offset: number): string => {
  const payload: CursorPayload = { offset };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
};

export const decodeSearchCursor = (cursor?: string): { offset: number } => {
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

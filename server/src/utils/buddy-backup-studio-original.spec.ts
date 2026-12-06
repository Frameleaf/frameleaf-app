import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buddyStudioProjectSchema, validateBuddyStudioImport } from 'src/utils/buddy-backup-studio.js';
import { STUDIO_IMPORT_EDITOR_ORIGINAL_TYPE } from 'src/utils/studio-imports.js';

// FL-1542: another editor's project file kept with a project is restored as it was kept.
describe('validateBuddyStudioImport: an original project file', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'buddy-original-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  const item = (sizeBytes: number, contentType = STUDIO_IMPORT_EDITOR_ORIGINAL_TYPE) =>
    ({ contentType, sizeBytes }) as Parameters<typeof validateBuddyStudioImport>[0];

  it('accepts the file as it was kept, whatever its bytes', async () => {
    const path = join(directory, 'original.fcpxml');
    const bytes = Buffer.from('<?xml version="1.0"?><fcpxml version="1.11"></fcpxml>');
    await writeFile(path, bytes);
    await expect(validateBuddyStudioImport(item(bytes.length), path)).resolves.toBeUndefined();
  });

  it('refuses one whose size changed, and still checks every other kind by its bytes', async () => {
    const path = join(directory, 'original.fcpxml');
    await writeFile(path, 'project');
    await expect(validateBuddyStudioImport(item(99), path)).rejects.toThrow(/size changed/);
    await expect(validateBuddyStudioImport(item(7, 'audio/wav'), path)).rejects.toThrow();
  });
});

describe('buddyStudioProjectSchema: an imported project’s lineage', () => {
  const digest = buddyStudioProjectSchema.shape.importedFromDigest;

  it('keeps a bundle’s digest and another editor’s `editor:<source>:<sha256>`', () => {
    const sha = 'a'.repeat(64);
    expect(digest.parse(sha)).toBe(sha);
    expect(digest.parse(`editor:finalcut:${sha}`)).toBe(`editor:finalcut:${sha}`);
    expect(digest.parse(`editor:fcp7:${sha}`)).toBe(`editor:fcp7:${sha}`);
    expect(digest.parse(null)).toBeNull();
  });

  it('refuses anything else', () => {
    expect(() => digest.parse('editor:finalcut:nope')).toThrow();
    expect(() => digest.parse(`editor::${'a'.repeat(64)}`)).toThrow();
  });
});

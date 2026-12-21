import { readFileSync, writeFileSync } from 'node:fs';

export const RELEASE_TYPES = [
  'minor',
  'patch',
  'premajor',
  'preminor',
  'prepatch',
  'prerelease',
  'release',
] as const;

export type ReleaseType = (typeof RELEASE_TYPES)[number];
export type ReleaseOptions = { type: string };

export class TextFile {
  constructor(private readonly filePath: string) {}

  read(): string {
    return readFileSync(this.filePath, 'utf8');
  }

  write(content: string): void {
    writeFileSync(this.filePath, content);
  }
}

export class JsonFile<T extends object> {
  private readonly textFile: TextFile;

  constructor(filePath: string) {
    this.textFile = new TextFile(filePath);
  }

  read(): T {
    return JSON.parse(this.textFile.read()) as T;
  }

  write<V = T>(value: V): void {
    this.textFile.write(`${JSON.stringify(value, null, 2)}\n`);
  }
}

export class ReleaseInputError extends Error {
  constructor(message = 'Invalid release input') {
    super(message);
    this.name = 'ReleaseInputError';
  }
}

export class ReleaseError extends Error {
  readonly version: string;
  readonly newVersion: string;

  constructor(options: { version: string; newVersion: string }) {
    super('Invalid pump');
    this.name = 'ReleaseError';
    this.version = options.version;
    this.newVersion = options.newVersion;
  }
}

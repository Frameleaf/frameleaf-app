import { readFileSync } from 'node:fs';
import { immichCli } from 'src/utils.js';
import { describe, expect, it } from 'vitest';

const cliPackage = JSON.parse(readFileSync('../packages/cli/package.json', 'utf8')) as { version: string };

describe('CLI version flags', () => {
  it.each(['--version', '-V'])('prints the package version for %s', async (flag) => {
    const result = await immichCli([flag]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(cliPackage.version);
  });
});

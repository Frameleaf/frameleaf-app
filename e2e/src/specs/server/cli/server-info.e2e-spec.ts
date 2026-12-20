import { immichCli, utils } from 'src/utils.js';
import { beforeAll, describe, expect, it } from 'vitest';

describe('CLI server-info', () => {
  beforeAll(async () => {
    await utils.resetDatabase();
    const adminAccount = await utils.adminSetup();
    await utils.cliLogin(adminAccount.accessToken);
  });

  it('prints server details, supported formats, and zeroed statistics', async () => {
    const result = await immichCli(['server-info']);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.split('\n')).toEqual([
      expect.stringContaining('Server Info (via admin@example.com'),
      '  Url: http://127.0.0.1:2285/api',
      expect.stringContaining('Version:'),
      '  Formats:',
      expect.stringContaining('Images:'),
      expect.stringContaining('Videos:'),
      '  Statistics:',
      '    Images: 0',
      '    Videos: 0',
      '    Total: 0',
    ]);
  });
});

import { getAllAlbums, getAssetStatistics, LoginResponseDto } from '@frameleaf/sdk';
import { cpSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { asKeyAuth, immichCli, specialCharStrings, tempDir, testAssetDir, utils } from 'src/utils.js';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

interface PathCase {
  label: string;
  cliArgs: string[];
  fixtureMap: Record<string, boolean>;
}

const SPECIAL_PATH_CASES: PathCase[] = [
  {
    label: 'globbing with *',
    cliArgs: ['/photos*'],
    fixtureMap: { '/photos1/image1.jpg': true, '/photos2/image2.jpg': true, '/images/image3.jpg': false },
  },
  {
    label: 'literal asterisk in folder name',
    cliArgs: ['/photos*/image1.jpg'],
    fixtureMap: { '/photos*/image1.jpg': true, '/photos*/image2.jpg': false, '/images/image3.jpg': false },
  },
  {
    label: 'spaces in folder name',
    cliArgs: ['/my photos/image1.jpg'],
    fixtureMap: { '/my photos/image1.jpg': true, '/my photos/image2.jpg': false, '/images/image3.jpg': false },
  },
  {
    label: 'single quote in folder name',
    cliArgs: ["/photos'/image1.jpg"],
    fixtureMap: { "/photos'/image1.jpg": true, "/photos'/image2.jpg": false, '/images/image3.jpg': false },
  },
  {
    label: 'double quote in folder name',
    cliArgs: ['/photos"/image1.jpg'],
    fixtureMap: { '/photos"/image1.jpg': true, '/photos"/image2.jpg': false, '/images/image3.jpg': false },
  },
  {
    label: 'comma in folder name',
    cliArgs: ['/photos, eh/image1.jpg'],
    fixtureMap: { '/photos, eh/image1.jpg': true, '/photos, eh/image2.jpg': false, '/images/image3.jpg': false },
  },
  {
    label: 'opening brace in folder name',
    cliArgs: ['/photos{/image1.jpg'],
    fixtureMap: { '/photos{/image1.jpg': true, '/photos{/image2.jpg': false, '/images/image3.jpg': false },
  },
  {
    label: 'closing brace in folder name',
    cliArgs: ['/photos}/image1.jpg'],
    fixtureMap: { '/photos}/image1.jpg': true, '/photos}/image2.jpg': false, '/images/image3.jpg': false },
  },
];

const NATURE_DIR = `${testAssetDir}/albums/nature/`;
const SILVER_FIR = `${testAssetDir}/albums/nature/silver_fir.jpg`;
const STAGING_DIR = '/tmp/albums/nature';

const expectLines = (stdout: string, substrings: string[]) => {
  expect(stdout.split('\n')).toEqual(expect.arrayContaining(substrings.map((text) => expect.stringContaining(text))));
};

const stageNatureSymlinks = async (fileNames?: string[]) => {
  await mkdir(STAGING_DIR, { recursive: true });
  const entries = fileNames ?? (await readdir(`${testAssetDir}/albums/nature`));
  for (const entry of entries) {
    await symlink(`${testAssetDir}/albums/nature/${entry}`, `${STAGING_DIR}/${entry}`);
  }
};

const inspectAndCleanStaging = async () => {
  const remaining = await readdir(STAGING_DIR);
  await rm(STAGING_DIR, { recursive: true, force: true });
  return remaining;
};

describe('CLI upload', () => {
  let adminAccount: LoginResponseDto;
  let apiKey: string;

  const expectTotalAssets = async (expected: number) => {
    const stats = await getAssetStatistics({}, { headers: asKeyAuth(apiKey) });
    expect(stats.total).toBe(expected);
  };

  const expectAlbumList = async (expectedNames: string[]) => {
    const albums = await getAllAlbums({}, { headers: asKeyAuth(apiKey) });
    expect(albums.map((album) => album.albumName)).toEqual(expectedNames);
  };

  beforeAll(async () => {
    await utils.resetDatabase();
    adminAccount = await utils.adminSetup();
    apiKey = await utils.cliLogin(adminAccount.accessToken);
  });

  beforeEach(async () => {
    await utils.resetDatabase(['asset', 'album']);
  });

  describe('single files, paths, duplicates, and dry runs', () => {
    it('uploads a single image file', async () => {
      const res = await immichCli(['upload', SILVER_FIR]);
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toContain('{message}');
      expectLines(res.stdout, ['Successfully uploaded 1 new asset']);
      await expectTotalAssets(1);
    });

    it.each(SPECIAL_PATH_CASES)('handles $label', async ({ cliArgs, fixtureMap }) => {
      const scratch = await mkdtemp(join(tempDir, 'frameleaf-upload-'));
      try {
        for (const relPath of Object.keys(fixtureMap)) {
          utils.createImageFile(`${scratch}/${relPath}`);
        }
        const expectedCount = Object.values(fixtureMap).filter(Boolean).length;
        const resolvedArgs = cliArgs.map((arg) => `${scratch}/${arg}`);

        const res = await immichCli(['upload', ...resolvedArgs]);
        expect(res.exitCode).toBe(0);
        expect(res.stderr).toContain('{message}');
        expectLines(res.stdout, [`Successfully uploaded ${expectedCount} new asset`]);
        await expectTotalAssets(expectedCount);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    });

    it.each(specialCharStrings)('uploads multiple paths containing special characters (%s)', async (token) => {
      const paths = [
        `${testAssetDir}/temp/dir1${token}name/asset.jpg`,
        `${testAssetDir}/temp/dir2${token}name/asset.jpg`,
      ];
      cpSync(`${testAssetDir}/albums/nature/tanners_ridge.jpg`, paths[0]);
      cpSync(SILVER_FIR, paths[1]);

      try {
        const res = await immichCli(['upload', ...paths]);
        expect(res.exitCode).toBe(0);
        expect(res.stderr).toContain('{message}');
        expectLines(res.stdout, ['Successfully uploaded 2 new assets']);
      } finally {
        utils.removeImageFile(paths[0]);
        utils.removeImageFile(paths[1]);
      }
      await expectTotalAssets(2);
    });

    it('skips files already uploaded on a second pass', async () => {
      const first = await immichCli(['upload', SILVER_FIR]);
      expect(first.exitCode).toBe(0);
      expect(first.stderr).toContain('{message}');
      expectLines(first.stdout, ['Successfully uploaded 1 new asset']);
      await expectTotalAssets(1);

      const second = await immichCli(['upload', SILVER_FIR]);
      expect(second.exitCode).toBe(0);
      expect(second.stderr).toContain('{message}');
      expectLines(second.stdout, [
        'Found 0 new files and 1 duplicate',
        'All assets were already uploaded, nothing to do',
      ]);
    });

    it('exits cleanly when given a non-existent path', async () => {
      const res = await immichCli(['upload', '/path/to/file']);
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe('');
      expectLines(res.stdout, ['No files found, exiting']);
      await expectTotalAssets(0);
    });

    it('reports pending uploads in dry-run mode without mutating server state', async () => {
      const single = await immichCli(['upload', SILVER_FIR, '--dry-run']);
      expect(single.exitCode).toBe(0);
      expect(single.stderr).toContain('{message}');
      expectLines(single.stdout, ['Would have uploaded 1 asset']);
      await expectTotalAssets(0);

      const seeded = await immichCli(['upload', SILVER_FIR]);
      expect(seeded.exitCode).toBe(0);
      await expectTotalAssets(1);

      const folderDry = await immichCli(['upload', NATURE_DIR, '--dry-run']);
      expect(folderDry.exitCode).toBe(0);
      expect(folderDry.stderr).toContain('{message}');
      expectLines(folderDry.stdout, ['Found 8 new files and 1 duplicate', 'Would have uploaded 8 assets']);
    });
  });

  describe('recursive and album options', () => {
    it('uploads a folder recursively', async () => {
      const res = await immichCli(['upload', NATURE_DIR, '--recursive']);
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toContain('{message}');
      expectLines(res.stdout, ['Successfully uploaded 9 new assets']);
      await expectTotalAssets(9);
    });

    it('creates folder-named albums and assigns existing assets on rerun', async () => {
      const created = await immichCli(['upload', NATURE_DIR, '--recursive', '--album']);
      expect(created.exitCode).toBe(0);
      expect(created.stderr).toContain('{message}');
      expectLines(created.stdout, [
        'Successfully uploaded 9 new assets',
        'Successfully created 1 new album',
        'Successfully updated 9 assets',
      ]);
      await expectTotalAssets(9);
      await expectAlbumList(['nature']);
    });

    it('links previously uploaded assets into a newly requested folder album', async () => {
      const initial = await immichCli(['upload', NATURE_DIR, '--recursive']);
      expect(initial.exitCode).toBe(0);
      expectLines(initial.stdout, ['Successfully uploaded 9 new assets']);
      await expectTotalAssets(9);
      await expectAlbumList([]);

      const assign = await immichCli(['upload', NATURE_DIR, '--recursive', '--album']);
      expect(assign.exitCode).toBe(0);
      expect(assign.stderr).toContain('{message}');
      expectLines(assign.stdout, ['All assets were already uploaded, nothing to do.', 'Successfully updated 9 assets']);
      await expectTotalAssets(9);
      await expectAlbumList(['nature']);
    });

    it('creates an explicitly named album with --album-name', async () => {
      const res = await immichCli(['upload', NATURE_DIR, '--recursive', '--album-name=e2e']);
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toContain('{message}');
      expectLines(res.stdout, [
        'Successfully uploaded 9 new assets',
        'Successfully created 1 new album',
        'Successfully updated 9 assets',
      ]);
      await expectTotalAssets(9);
      await expectAlbumList(['e2e']);
    });

    it.each([
      { flagLabel: '--album', extraFlags: ['--album'] },
      { flagLabel: '--album-name=e2e', extraFlags: ['--album-name=e2e'] },
    ])('simulates album creation accurately under --dry-run ($flagLabel)', async ({ extraFlags }) => {
      const res = await immichCli(['upload', NATURE_DIR, '--recursive', ...extraFlags, '--dry-run']);
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toContain('{message}');
      expectLines(res.stdout, [
        'Would have uploaded 9 assets',
        'Would have created 1 new album',
        'Would have updated albums of 9 assets',
      ]);
      await expectTotalAssets(0);
      await expectAlbumList([]);
    });
  });

  describe('--delete and --delete-duplicates', () => {
    it('deletes local files after upload when --delete is passed', async () => {
      await stageNatureSymlinks();
      const res = await immichCli(['upload', STAGING_DIR, '--delete']);
      const remaining = await inspectAndCleanStaging();

      expect(remaining).toEqual([]);
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toContain('{message}');
      expectLines(res.stdout, ['Successfully uploaded 9 new assets', 'Deleting assets that have been uploaded']);
      await expectTotalAssets(9);
    });

    it('preserves local files when --delete is paired with --dry-run', async () => {
      await stageNatureSymlinks();
      const res = await immichCli(['upload', STAGING_DIR, '--delete', '--dry-run']);
      const remaining = await inspectAndCleanStaging();

      expect(remaining).toHaveLength(9);
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toContain('{message}');
      expectLines(res.stdout, ['Would have uploaded 9 assets', 'Would have deleted 9 local assets']);
      await expectTotalAssets(0);
    });

    it('deletes local duplicates only, honoring --dry-run and combining cleanly with --delete', async () => {
      const seed = await immichCli(['upload', SILVER_FIR]);
      expect(seed.exitCode).toBe(0);
      await expectTotalAssets(1);

      // Dry-run with --delete-duplicates keeps the local file
      await stageNatureSymlinks(['silver_fir.jpg']);
      const dryDup = await immichCli(['upload', `${STAGING_DIR}/silver_fir.jpg`, '--delete-duplicates', '--dry-run']);
      expect(await inspectAndCleanStaging()).toHaveLength(1);
      expect(dryDup.exitCode).toBe(0);
      expect(dryDup.stderr).toContain('{message}');
      expectLines(dryDup.stdout, ['Found 0 new files and 1 duplicate', 'Would have deleted 1 local asset']);
      await expectTotalAssets(1);

      // Live --delete-duplicates removes the duplicate symlink
      await stageNatureSymlinks(['silver_fir.jpg']);
      const liveDup = await immichCli(['upload', `${STAGING_DIR}/silver_fir.jpg`, '--delete-duplicates']);
      expect(await inspectAndCleanStaging()).toHaveLength(0);
      expect(liveDup.exitCode).toBe(0);
      expect(liveDup.stderr).toContain('{message}');
      expectLines(liveDup.stdout, [
        'Found 0 new files and 1 duplicate',
        'All assets were already uploaded, nothing to do',
      ]);
      await expectTotalAssets(1);
    });

    it('deletes both new and duplicate local files when --delete and --delete-duplicates are combined', async () => {
      const seedRes = await immichCli(['upload', SILVER_FIR]);
      expect(seedRes.exitCode).toBe(0);

      await stageNatureSymlinks(['silver_fir.jpg', 'el_torcal_rocks.jpg']);
      const res = await immichCli(['upload', STAGING_DIR, '--delete', '--delete-duplicates']);
      expect(await inspectAndCleanStaging()).toHaveLength(0);

      expect(res.exitCode).toBe(0);
      expect(res.stderr).toContain('{message}');
      expectLines(res.stdout, [
        'Found 1 new files and 1 duplicate',
        'Successfully uploaded 1 new asset',
        'Deleting assets that have been uploaded',
      ]);
      await expectTotalAssets(2);
    });

    it('deletes only the duplicate local file when --delete-duplicates is used alone', async () => {
      const seedRes = await immichCli(['upload', SILVER_FIR]);
      expect(seedRes.exitCode).toBe(0);

      await stageNatureSymlinks(['silver_fir.jpg', 'el_torcal_rocks.jpg']);
      const res = await immichCli(['upload', STAGING_DIR, '--delete-duplicates']);
      expect(await inspectAndCleanStaging()).toEqual(['el_torcal_rocks.jpg']);

      expect(res.exitCode).toBe(0);
      expect(res.stderr).toContain('{message}');
      expectLines(res.stdout, ['Found 1 new files and 1 duplicate', 'Successfully uploaded 1 new asset']);
      await expectTotalAssets(2);
    });
  });

  describe('--skip-hash, --concurrency, and --ignore', () => {
    it('skips client hashing and lets the server deduplicate under --skip-hash', async () => {
      await utils.createAsset(adminAccount.accessToken, {
        assetData: { bytes: readFileSync(SILVER_FIR), filename: 'silver_fit.jpg' },
      });

      const res = await immichCli(['upload', SILVER_FIR, '--skip-hash']);
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe('');
      expectLines(res.stdout, [
        'Skipping hash check, assuming all files are new',
        'Successfully uploaded 0 new assets',
        'Skipped 1 duplicate asset',
      ]);
      await expectTotalAssets(1);
    });

    it('rejects combining --skip-hash with --dry-run', async () => {
      const res = await immichCli(['upload', NATURE_DIR, '--skip-hash', '--dry-run']);
      expect(res.exitCode).not.toBe(0);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe("error: option '-n, --dry-run' cannot be used with option '--skip-hash'");
      await expectTotalAssets(0);
    });

    it('accepts numeric --concurrency and rejects malformed values', async () => {
      const ok = await immichCli(['upload', NATURE_DIR, '--concurrency', '2']);
      expect(ok.exitCode).toBe(0);
      expect(ok.stderr).toContain('{message}');
      expectLines(ok.stdout, ['Found 9 new files and 0 duplicates', 'Successfully uploaded 9 new assets']);
      await expectTotalAssets(9);

      const badFlag = await immichCli(['upload', NATURE_DIR, '--concurrency string']);
      expect(badFlag.exitCode).not.toBe(0);
      expect(badFlag.stderr).toContain('unknown option');

      const missingValue = await immichCli(['upload', NATURE_DIR, '--concurrency']);
      expect(missingValue.exitCode).not.toBe(0);
      expect(missingValue.stderr).toContain('argument missing');
    });

    it.each([
      {
        label: 'literal filename exclusion',
        flags: ['--ignore', 'silver_fir.jpg'],
        expectedLines: ['Found 8 new files and 0 duplicates', 'Successfully uploaded 8 new assets'],
        expectedTotal: 8,
      },
      {
        label: 'glob pattern exclusion',
        flags: ['--ignore', '!(*_*_*).jpg'],
        expectedLines: ['Found 1 new files and 0 duplicates', 'Successfully uploaded 1 new asset'],
        expectedTotal: 1,
      },
      {
        label: 'exclusion with --dry-run',
        flags: ['--ignore', 'silver_fir.jpg', '--dry-run'],
        expectedLines: ['Found 8 new files and 0 duplicates', 'Would have uploaded 8 assets'],
        expectedTotal: 0,
      },
    ])('filters uploads with --ignore ($label)', async ({ flags, expectedLines, expectedTotal }) => {
      const res = await immichCli(['upload', NATURE_DIR, ...flags]);
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toContain('{message}');
      expectLines(res.stdout, expectedLines);
      await expectTotalAssets(expectedTotal);
    });
  });
});

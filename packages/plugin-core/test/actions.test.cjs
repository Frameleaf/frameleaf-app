// FL-1971 onward: the action methods, run against recorded host functions.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { transformSync } = require('esbuild');

const compile = (path) =>
  transformSync(readFileSync(require.resolve(path), 'utf8'), { loader: 'ts', format: 'cjs', target: 'es2020' }).code;
const sdkCode = compile('../../plugin-sdk/src/sdk.ts');
const coreCode = compile('../src/index.ts');

const run = (method, config, asset = {}) => {
  const calls = [];
  let output;
  const Host = {
    inputString: () =>
      JSON.stringify({
        workflow: { id: 'w1', authToken: 'fixture' },
        config,
        data: { asset: { id: 'a1', tags: [], deletedAt: null, exifInfo: {}, ...asset } },
      }),
    outputString: (text) => (output = text),
  };
  const functions = new Proxy(
    {},
    {
      get:
        (_, name) =>
        (...args) => (calls.push([name, ...args]), {}),
    },
  );
  const sdk = { exports: {} };
  runInNewContext(sdkCode, {
    module: sdk,
    exports: sdk.exports,
    Host,
    console: { error: () => {} },
    require: () => ({ hostFunctions: () => functions }),
  });
  const core = { exports: {} };
  runInNewContext(coreCode, {
    module: core,
    exports: core.exports,
    require: (name) => (name === '@frameleaf/plugin-sdk' ? sdk.exports : { AssetVisibility: {} }),
  });
  core.exports[method]();
  return { result: JSON.parse(output), calls: JSON.parse(JSON.stringify(calls)) };
};

test('remove from album takes the photo out of each album', () => {
  const { calls } = run('assetRemoveFromAlbums', { albumIds: ['x', 'y'] });
  assert.deepEqual(calls, [
    ['removeAssetsFromAlbum', 'x', ['a1']],
    ['removeAssetsFromAlbum', 'y', ['a1']],
  ]);
});

test('remove tag only calls for tags the photo has', () => {
  const { calls } = run('assetRemoveTags', { tags: ['t1', 't2'] }, { tags: [{ id: 't2' }] });
  assert.deepEqual(calls, [['removeTagFromAssets', 't2', ['a1']]]);
});

test('set rating keeps it between 0 and 5 and changes nothing when it already matches', () => {
  assert.deepEqual(run('assetSetRating', { rating: 9 }).result, { changes: { asset: { exifInfo: { rating: 5 } } } });
  assert.deepEqual(run('assetSetRating', { rating: 4 }, { exifInfo: { rating: 4 } }).result, {});
});

test('set description replaces, or adds after what is there', () => {
  assert.deepEqual(
    run('assetSetDescription', { description: 'New', mode: 'replace' }, { exifInfo: { description: 'Old' } }).result,
    {
      changes: { asset: { exifInfo: { description: 'New' } } },
    },
  );
  assert.deepEqual(
    run('assetSetDescription', { description: 'New', mode: 'append' }, { exifInfo: { description: 'Old' } }).result,
    {
      changes: { asset: { exifInfo: { description: 'Old\nNew' } } },
    },
  );
  assert.deepEqual(
    run('assetSetDescription', { description: 'Same' }, { exifInfo: { description: 'Same' } }).result,
    {},
  );
});

test('stack hands the photo and the settings to the server', () => {
  const { calls } = run('assetStack', { match: 'name', seconds: 2 });
  assert.deepEqual(calls, [['stackSimilar', { assetId: 'a1', match: 'name', seconds: 2 }]]);
});

test('trash moves the photo to the Trash, once', () => {
  assert.deepEqual(run('assetTrash', {}).calls, [['trashAssets', ['a1']]]);
  assert.deepEqual(run('assetTrash', {}, { deletedAt: '2026-01-01' }).calls, []);
});

test('share and add to space call the host once with every person or space (FL-1972)', () => {
  assert.deepEqual(run('assetShare', { userIds: ['u1', 'u2'] }).calls, [['shareAssets', ['a1'], ['u1', 'u2']]]);
  assert.deepEqual(run('assetShare', { userIds: [] }).calls, []);
  assert.deepEqual(run('assetAddToSpaces', { spaceIds: ['s1'] }).calls, [
    ['addAssetsToAlbums', { albumIds: ['s1'], assetIds: ['a1'] }],
  ]);
});

test('notify me and email me name the automation so the server can limit them (FL-1972)', () => {
  assert.deepEqual(run('notifyMe', { title: 'New', message: 'Look' }).calls, [
    ['notifyOwner', { workflowId: 'w1', title: 'New', message: 'Look' }],
  ]);
  assert.deepEqual(run('emailMe', { subject: 'New', message: 'Look' }).calls, [
    ['emailOwner', { workflowId: 'w1', title: 'New', message: 'Look' }],
  ]);
});

test('set location sets a named place, or takes a location off only when there is one (FL-1973)', () => {
  assert.deepEqual(run('assetSetLocation', { place: 'place', placeIds: ['p1'] }).calls, [['setAssetLocation', ['a1'], 'p1']]);
  assert.deepEqual(run('assetSetLocation', { place: 'place', placeIds: [] }).calls, []);
  assert.deepEqual(run('assetSetLocation', { place: 'none' }, { exifInfo: { latitude: 51, longitude: -115 } }).calls, [
    ['setAssetLocation', ['a1'], null],
  ]);
  assert.deepEqual(run('assetSetLocation', { place: 'none' }).calls, []);
});

test('fix date and time moves by hours and minutes from the time it read (FL-1973)', () => {
  const when = '2026-07-01T10:00:00.000Z';
  assert.deepEqual(run('assetShiftTime', { hours: -1, minutes: 30 }, { exifInfo: { dateTimeOriginal: when } }).calls, [
    ['shiftAssetTime', [{ id: 'a1', from: when }], -30],
  ]);
  assert.deepEqual(run('assetShiftTime', { hours: 0, minutes: 0 }, { exifInfo: { dateTimeOriginal: when } }).calls, []);
});

test('apply preset develops photos only; add to Board adds to each Board; back up starts a run (FL-1973)', () => {
  assert.deepEqual(run('assetApplyPreset', { presetIds: ['x'] }, { type: 'IMAGE' }).calls, [['applyPreset', 'a1', 'x']]);
  assert.deepEqual(run('assetApplyPreset', { presetIds: ['x'] }, { type: 'VIDEO' }).calls, []);
  assert.deepEqual(run('assetAddToBoards', { boardIds: ['b1'] }).calls, [
    ['addAssetsToAlbums', { albumIds: ['b1'], assetIds: ['a1'] }],
  ]);
  assert.deepEqual(run('backUpToCloud', {}).calls, [['backUpToCloud']]);
});

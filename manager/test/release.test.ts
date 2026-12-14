import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Releases } from '../src/releases.js';
import { Refusal } from '../src/contracts.js';
const require = createRequire(import.meta.url);
const { verifyBundle, verifyNasManifest, verifyForInstall, mirroredImages } = require('../../.github/verify-release-bundle.cjs');
const {
  createBundle,
  INSTALL_FILES,
  MANAGER_ASSETS,
  VARIANTS,
  REPOSITORY,
  ATTESTATION_TYPE,
} = require('../../.github/frameleaf-release.cjs');

test('Manager acquires exactly the v3 release assets and uses the authenticated verifier', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'manager-release-'));
  const tag = 'frameleaf-v3.2.0-1';
  const sourceCommit = 'a'.repeat(40);
  const postgres = 'ghcr.io/frameleaf/frameleaf-postgres:19beta4-pgvector0.8.7@sha256:' + 'c'.repeat(64);
  try {
    await mkdir(join(root, 'docker'));
    for (const name of INSTALL_FILES)
      await writeFile(
        join(root, 'docker', name),
        name === 'example.env'
          ? 'FRAMELEAF_VERSION=latest\n'
          : name.startsWith('docker-compose')
            ? [
                'services:',
                '  frameleaf-server:',
                '    image: ghcr.io/frameleaf/frameleaf-server:${FRAMELEAF_VERSION:-${IMMICH_VERSION:-latest}}',
                '  frameleaf-machine-learning:',
                '    image: ghcr.io/frameleaf/frameleaf-machine-learning:${FRAMELEAF_VERSION:-${IMMICH_VERSION:-latest}}',
                '  database:',
                `    image: ${postgres}`,
                '',
              ].join('\n')
            : 'services: {}\n',
      );
    const manifest = {
      schemaVersion: 3,
      repository: REPOSITORY,
      tag,
      sourceCommit,
      buildRun: 'https://github.com/Frameleaf/frameleaf-app/actions/runs/123',
      dependencies: [{ reference: postgres.split('@')[0], digest: 'sha256:' + 'c'.repeat(64) }],
      images: VARIANTS.map((spec: any) => ({
        image: `ghcr.io/frameleaf/${spec.image}`,
        suffix: spec.suffix,
        platforms: spec.platforms,
        digest: 'sha256:' + 'b'.repeat(64),
        sourceCommit,
      })),
    };
    const bundle = join(root, 'bundle');
    await createBundle(bundle, root, tag, manifest);
    await assert.rejects(
      createBundle(join(root, 'amd64-only'), root, tag, {
        ...manifest,
        images: manifest.images.map((image) => ({ ...image, platforms: ['linux/amd64'] })),
      }),
      /NAS images are missing linux\/arm64/,
    );
    const nas = JSON.parse(await readFile(join(bundle, 'nas-manifest.json'), 'utf8'));
    const authenticated: string[] = [];
    let attested: typeof manifest = manifest;
    const run = (_binary: string, args: string[]) => {
      const reference = args.at(-1)!;
      authenticated.push(args[0]);
      if (args[0] === 'verify') return '{}';
      const [name, digest] = reference.split('@');
      return JSON.stringify({
        payload: Buffer.from(
          JSON.stringify({
            predicateType: ATTESTATION_TYPE,
            predicate: attested,
            // The attestation is signed on GHCR and copied unchanged, so its subject never names Docker Hub.
            subject: [{ name: name.replace('docker.io/', 'ghcr.io/'), digest: { sha256: digest.slice(7) } }],
          }),
        ).toString('base64'),
      });
    };
    const request = async () => ({
      head_sha: sourceCommit,
      head_branch: 'main',
      head_repository: { full_name: REPOSITORY },
      event: 'push',
      status: 'completed',
      conclusion: 'success',
      path: '.github/workflows/docker.yml',
    });
    assert.equal((await verifyBundle(bundle, tag, { authenticate: true, run, request })).tag, tag);
    assert.equal(authenticated.filter((x) => x === 'verify').length, VARIANTS.length);
    assert.equal(authenticated.filter((x) => x === 'verify-attestation').length, VARIANTS.length);
    // The signature checks overlap, a few at a time, and one refusal fails the release.
    let running = 0;
    let most = 0;
    const slow = async (binary: string, args: string[]) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      if (refused && args.at(-1) === refused) throw new Error('late refusal');
      return run(binary, args);
    };
    let refused = '';
    await verifyBundle(bundle, tag, { authenticate: true, run: slow, request });
    assert.equal(most, 4);
    const last = manifest.images.at(-1)!;
    refused = `${last.image}@${last.digest}`;
    await assert.rejects(verifyBundle(bundle, tag, { authenticate: true, run: slow, request }), /late refusal/);
    // FL-1885: a release whose images all verify on Docker Hub is installed from there, the database included.
    const copy = async (name: string) => {
      await cp(bundle, join(root, name), { recursive: true });
      return join(root, name);
    };
    const seen: string[] = [];
    const recorded = (binary: string, args: string[]) => {
      seen.push(args.at(-1)!);
      return run(binary, args);
    };
    const ghcrDown = (binary: string, args: string[]) => {
      if (args.at(-1)!.startsWith('ghcr.io/')) throw new Error('connection refused');
      return run(binary, args);
    };
    const asked: string[][] = [];
    const available = async (references: string[]) => {
      asked.push(references);
      return true;
    };
    const missing = async () => false;
    const onHub = await copy('on-hub');
    const viaHub = await verifyForInstall(onHub, tag, { run: recorded, request, available });
    assert.equal(viaHub.release.tag, tag);
    // Signatures are read from GHCR only: reading them from Docker Hub used up the allowance the download needs.
    assert.equal(seen.length, 2 * VARIANTS.length);
    assert.equal(seen.every((reference) => reference.startsWith('ghcr.io/frameleaf/')), true);
    assert.equal(asked[0].length, VARIANTS.length + 1);
    assert.equal(asked[0].every((reference) => reference.startsWith('docker.io/frameleaf/')), true);
    assert.equal(asked[0].at(-1), nas.images.postgres.replace('ghcr.io/', 'docker.io/'));
    assert.deepEqual(viaHub.nas.images, mirroredImages(nas.images));
    assert.equal(viaHub.nas.images.server, nas.images.server.replace('ghcr.io/', 'docker.io/'));
    assert.equal(viaHub.nas.images.postgres, nas.images.postgres.replace('ghcr.io/', 'docker.io/'));
    assert.deepEqual(viaHub.nas.images.machineLearningVariantPlatforms, nas.images.machineLearningVariantPlatforms);
    // Checking the same download again names the same images, even while Docker Hub refuses.
    assert.deepEqual((await verifyForInstall(onHub, tag, { run, request, available: missing })).nas.images, viaHub.nas.images);
    // Not all on Docker Hub (the mirror is still copying): GHCR, and it stays GHCR for this download.
    const notYet = await copy('not-yet');
    assert.deepEqual((await verifyForInstall(notYet, tag, { run, request, available: missing })).nas.images, nas.images);
    assert.deepEqual((await verifyForInstall(notYet, tag, { run, request, available })).nas.images, nas.images);
    // GHCR unreachable: the copies on Docker Hub carry the same signatures, the database included.
    assert.deepEqual((await verifyForInstall(await copy('ghcr-down'), tag, { run: ghcrDown, request, available: missing })).nas.images, viaHub.nas.images);
    const noDatabase = (binary: string, args: string[]) => {
      if (args.at(-1)!.startsWith('docker.io/frameleaf/frameleaf-postgres@')) throw new Error('manifest unknown');
      return ghcrDown(binary, args);
    };
    await assert.rejects(verifyForInstall(await copy('no-database'), tag, { run: noDatabase, request, available }), /manifest unknown/);
    // Docker Hub is asked with HEAD requests, which its allowance does not count; a refusal means GHCR.
    let hubStatus = 200;
    const hub = t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('https://auth.docker.io/')) return Response.json({ token: 'anonymous' });
      assert.match(url, /^https:\/\/registry-1\.docker\.io\/v2\/frameleaf\/[a-z-]+\/manifests\/sha256:[a-f0-9]{64}$/);
      assert.equal(init?.method, 'HEAD');
      return new Response(null, { status: hubStatus });
    });
    assert.deepEqual((await verifyForInstall(await copy('asked'), tag, { run, request })).nas.images, viaHub.nas.images);
    hubStatus = 429;
    assert.deepEqual((await verifyForInstall(await copy('limited'), tag, { run, request })).nas.images, nas.images);
    hub.mock.restore();
    // An installation already on GHCR keeps GHCR for its own release although Docker Hub now has it; junk is ignored.
    const installed = await copy('installed');
    await writeFile(join(installed, 'registry'), 'ghcr.io');
    assert.deepEqual((await verifyForInstall(installed, tag, { run, request, available })).nas.images, nas.images);
    const junk = await copy('junk');
    await writeFile(join(junk, 'registry'), 'evil.example\n');
    assert.deepEqual((await verifyForInstall(junk, tag, { run, request, available })).nas.images, viaHub.nas.images);
    assert.equal(await readFile(join(junk, 'registry'), 'utf8'), 'docker.io');
    // On neither registry: refused.
    await assert.rejects(
      verifyForInstall(await copy('nowhere'), tag, {
        run: () => {
          throw new Error('no signature');
        },
        request,
      }),
      /no signature/,
    );
    await assert.rejects(
      verifyBundle(bundle, tag, {
        authenticate: true,
        run: () => {
          throw new Error('signature refused');
        },
        request,
      }),
      /signature refused/,
    );
    await assert.rejects(
      verifyBundle(bundle, tag, {
        authenticate: true,
        run,
        request: async () => ({ ...(await request()), head_sha: 'd'.repeat(40) }),
      }),
      /Build provenance is not trusted/,
    );
    // FL-1722: a release built on Forgejo links a run that installs cannot read (the server is private).
    // Without a Forgejo token the signature and signed attestation stand alone; with one the run is checked.
    attested = { ...manifest, buildRun: 'https://code.heroapps.ca/Frameleaf/frameleaf-app/actions/runs/945' };
    const forgejoBundle = join(root, 'forgejo-bundle');
    await createBundle(forgejoBundle, root, tag, attested);
    const savedToken = process.env.FORGEJO_TOKEN;
    const lookup = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
    try {
      delete process.env.FORGEJO_TOKEN;
      assert.equal((await verifyBundle(forgejoBundle, tag, { authenticate: true, run })).tag, tag);
      assert.equal(lookup.mock.callCount(), 0);
      await assert.rejects(
        verifyBundle(forgejoBundle, tag, {
          authenticate: true,
          run: () => {
            throw new Error('signature refused');
          },
        }),
        /signature refused/,
      );
      process.env.FORGEJO_TOKEN = 'ci';
      await assert.rejects(verifyBundle(forgejoBundle, tag, { authenticate: true, run }), /Remote request failed \(404\)/);
    } finally {
      if (savedToken === undefined) delete process.env.FORGEJO_TOKEN;
      else process.env.FORGEJO_TOKEN = savedToken;
      lookup.mock.restore();
      attested = manifest;
    }
    assert.throws(() => verifyNasManifest({ ...nas, schemaVersion: 1 }, manifest));
    for (const image of ['postgres:19', postgres.replace(':19beta4-pgvector0.8.7', ':14'), postgres.replace(':19beta4-pgvector0.8.7', ':19.0-pgvector0.8.7')])
      assert.throws(
        () => verifyNasManifest({ ...nas, images: { ...nas.images, postgres: image } }, manifest),
        /NAS database (?:image is not a digest-pinned|was not verified)/,
        image,
      );
    // Review M2: a GA build of the same major verifies once the release lists it as a verified dependency.
    const ga = postgres.replace(':19beta4-pgvector0.8.7', ':19.0-pgvector0.8.7');
    verifyNasManifest(
      { ...nas, images: { ...nas.images, postgres: ga } },
      { ...manifest, dependencies: [{ reference: ga.split('@')[0], digest: ga.split('@')[1] }] },
    );

    const names = [...INSTALL_FILES, 'nas-manifest.json', 'release-manifest.json', 'SHA256SUMS'];
    const assets = await Promise.all(
      names.map(async (name: string) => ({
        name,
        size: (await readFile(join(bundle, name))).length,
        browser_download_url: `https://github.com/Frameleaf/frameleaf-app/releases/download/${tag}/${name}`,
      })),
    );
    const downloaded: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (new URL(url).hostname === 'api.github.com')
        return new Response(JSON.stringify({ assets, draft: false, prerelease: false }));
      const name = url.split('/').at(-1)!;
      downloaded.push(name);
      return new Response(new Uint8Array(await readFile(join(bundle, name))));
    });
    const releases = new Releases(join(root, 'acquired'), 'seed');
    // The worker's process boundary remains production-only; the same shared verifier is exercised above.
    t.mock.method(releases, 'verify', async (directory: string, expectedTag: string) => ({
      directory,
      nas,
      release: await verifyBundle(directory, expectedTag, { authenticate: true, run, request }),
    }));
    assert.equal((await releases.acquire(tag)).nas.schemaVersion, 3);
    assert.deepEqual(downloaded, names);
    assert.equal(nas.migration, undefined);
    assert.equal(nas.images.valkey, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Manager lists only installable releases, newest first', async (t) => {
  const complete = MANAGER_ASSETS.map((name: string) => ({ name }));
  const release = (n: number, publishedAt: string, assets = complete) => ({
    tag_name: `frameleaf-v3.2.0-${n}`,
    published_at: publishedAt,
    draft: false,
    prerelease: false,
    body: '',
    assets,
  });
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(
      JSON.stringify([
        release(9, '2026-10-01T00:00:00Z'),
        release(13, '2026-10-03T00:00:00Z'),
        release(14, '2026-10-04T00:00:00Z', complete.filter((asset: any) => asset.name !== 'nas-manifest.json')),
        release(10, '2026-10-02T00:00:00Z'),
      ]),
    ),
  );
  const listed = await new Releases('/nonexistent', 'seed').available();
  assert.deepEqual(
    listed.map((item) => item.tag),
    ['frameleaf-v3.2.0-13', 'frameleaf-v3.2.0-10', 'frameleaf-v3.2.0-9'],
  );
});

test('Manager reads every release page: a late patch can sit past the first page', async (t) => {
  const assets = MANAGER_ASSETS.map((name: string) => ({ name }));
  const release = (n: number) => ({ tag_name: `frameleaf-v3.2.${n}`, published_at: `2026-10-01T00:00:${String(n % 60).padStart(2, '0')}Z`, draft: false, prerelease: false, body: '', assets });
  const pages = [Array.from({ length: 100 }, (_, n) => release(n + 10)), [release(1)]];
  const requested: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requested.push(new URL(url).searchParams.get('page')!);
    return new Response(JSON.stringify(pages[requested.length - 1]));
  });
  const listed = await new Releases('/nonexistent', 'seed').available();
  assert.deepEqual(requested, ['1', '2']);
  assert.equal(listed.length, 101);
  assert.ok(listed.some((item) => item.tag === 'frameleaf-v3.2.1'));
});

test('one release is asked for again after a brief GitHub failure, never after a refusal', async (t) => {
  const releases = new Releases('/nonexistent', 'seed', [1, 1]);
  const answers: (() => Response)[] = [
    () => { throw new TypeError('fetch failed'); },
    () => new Response('{}', { status: 502 }),
    () => new Response(JSON.stringify({ draft: false, prerelease: false, body: '' })),
    () => new Response('{}', { status: 403 }),
  ];
  t.mock.method(globalThis, 'fetch', async () => answers.shift()!());
  assert.equal((await releases.eligible('frameleaf-v1.1.8')).draft, false);
  assert.equal(answers.length, 1);
  await assert.rejects(releases.eligible('frameleaf-v1.1.8'), { code: 'release_service_unavailable' });
  assert.equal(answers.length, 0, 'a rate limit is not asked again');
});

test('the release list is asked of GitHub once in ten minutes, and a refusal offers the last list', async (t) => {
  const assets = MANAGER_ASSETS.map((name: string) => ({ name }));
  const one = [{ tag_name: 'frameleaf-v3.2.1', published_at: '2026-10-01T00:00:00Z', draft: false, prerelease: false, body: '', assets }];
  const limit = () => ({ status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Date.now() / 1000 + 600) } });
  let asked = 0;
  let refuse = false;
  t.mock.method(globalThis, 'fetch', async () => (asked++, refuse ? new Response('{}', limit()) : new Response(JSON.stringify(one))));
  t.mock.timers.enable({ apis: ['Date'] });
  const releases = new Releases('/nonexistent', 'seed', []);
  await releases.available();
  assert.equal((await releases.available()).length, 1);
  assert.equal(asked, 1);
  refuse = true;
  t.mock.timers.tick(600_000);
  assert.equal((await releases.available())[0].tag, 'frameleaf-v3.2.1');
  assert.equal(asked, 2);
  await assert.rejects(releases.eligible('frameleaf-v3.2.1'), (error: unknown) => {
    assert.ok(error instanceof Refusal);
    assert.match(error.detail!, /HTTP 403\. This network address has used up GitHub's hourly allowance of requests; it is available again in about 10 minutes\./);
    return true;
  });
  await assert.rejects(new Releases('/nonexistent', 'seed').available(), { code: 'release_service_unavailable' });
});

test('a missing release is ineligible, while other GitHub failures retain their HTTP status', async (t) => {
  const releases = new Releases('/nonexistent', 'seed', []);
  for (const status of [404, 403, 429, 500]) {
    t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status }));
    await assert.rejects(releases.eligible('frameleaf-v1.1.8'), (error: unknown) => {
      assert.ok(error instanceof Refusal);
      assert.equal(error.code, status === 404 ? 'release_not_eligible' : 'release_service_unavailable');
      assert.match(error.detail!, new RegExp(`HTTP ${status}`));
      return true;
    });
    if (status === 404)
      await assert.rejects(releases.available(), { code: 'release_service_unavailable' });
    t.mock.restoreAll();
  }
});

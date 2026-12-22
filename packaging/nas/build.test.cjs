const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { build } = require('./build.cjs');
const {
  createBundle,
  hash,
  INSTALL_FILES,
  VARIANTS,
  REPOSITORY,
  SOURCE,
  ATTESTATION_TYPE,
} = require('../../.github/frameleaf-release.cjs');

const digest = (n) => `sha256:${String(n).repeat(64)}`;
test('TrueNAS exposes shared memory and requires non-root IDs without a log-level field', () => {
  const { load } = createRequire(path.resolve(__dirname, '../../server/package.json'))('js-yaml');
  const questions = load(fs.readFileSync(path.join(__dirname, 'truenas/questions.yaml'), 'utf8')).questions;
  const attrs = (name) => questions.find((q) => q.variable === name).schema.attrs;
  const frameleaf = attrs('frameleaf');
  assert(!frameleaf.some((q) => q.variable === 'log_level'));
  const shm = frameleaf.find((q) => q.variable === 'shm_size_mb');
  assert.equal(shm.schema.default, 2048);
  assert.equal(shm.schema.min, 64);
  assert(!('max' in shm.schema), 'Large videos must not be capped at 2 GiB');
  for (const id of attrs('run_as')) {
    assert.equal(id.schema.min, 1);
    assert.equal(id.schema.default, 568);
  }
});
test('Docker and NAS inference workers receive no server environment or private mounts', () => {
  const { load } = createRequire(path.resolve(__dirname, '../../server/package.json'))('js-yaml');
  for (const name of ['docker-compose.yml', 'docker-compose.prod.yml', 'docker-compose.rootless.yml']) {
    const compose = load(fs.readFileSync(path.resolve(__dirname, '../../docker', name), 'utf8'));
    const ml = compose.services['frameleaf-machine-learning'];
    assert.deepEqual(ml.env_file, [{ path: '.env.ml', required: false }], name);
    // FL-408: besides the model cache, only the Studio worker's enrolment volume, read-only.
    assert(
      ml.volumes.every((mount) => mount.endsWith(':/cache') || /^\.?\/?studio-worker:\/run\/frameleaf\/studio-worker:ro$/.test(mount)),
      name,
    );
    assert.deepEqual(compose.services['frameleaf-server'].env_file, ['.env'], name);
  }
  // The development file uses Compose's !reset tag, so compare its ML service alone.
  const dev = fs.readFileSync(path.resolve(__dirname, '../../docker/docker-compose.dev.yml'), 'utf8');
  const ml = load(dev.match(/^  frameleaf-machine-learning:\n[\s\S]*?(?=^  \S|$(?![\s\S]))/m)[0]);
  assert.deepEqual(ml['frameleaf-machine-learning'].env_file, [{ path: '.env.ml', required: false }]);
  const template = fs.readFileSync(path.join(__dirname, 'unraid/frameleaf-ml.xml.in'), 'utf8');
  assert.doesNotMatch(template, /DB_PASSWORD|FRAMELEAF_IDENTITY_DIR|docker\.sock|Target="\/data"/);
  assert.match(template, /Target="\/cache"/);
  // FL-408: the ML template's only other path is the Studio worker's enrolment folder, read-only.
  const paths = [...template.matchAll(/<Config [^>]*Type="Path"[^>]*>/g)].map(([config]) => config);
  assert.deepEqual(
    paths.map((config) => [config.match(/Target="([^"]+)"/)[1], config.match(/Mode="([^"]+)"/)[1]]),
    [
      ['/cache', 'rw'],
      ['/run/frameleaf/studio-worker', 'ro'],
    ],
  );
});
test('NAS packaging shares the Studio worker enrolment: server read-write, ML read-only (FL-408)', () => {
  const folder = (name) => {
    const config = fs
      .readFileSync(path.join(__dirname, `unraid/${name}.xml.in`), 'utf8')
      .match(/<Config [^>]*Target="\/run\/frameleaf\/studio-worker"[^>]*>([^<]*)<\/Config>/);
    assert(config, `${name} must mount the Studio worker enrolment`);
    return {
      mode: config[0].match(/Mode="([^"]+)"/)[1],
      host: config[1],
      fallback: config[0].match(/Default="([^"]+)"/)[1],
    };
  };
  const server = folder('frameleaf-server');
  const ml = folder('frameleaf-ml');
  assert.deepEqual([server.mode, ml.mode], ['rw', 'ro']);
  assert.equal(server.host, ml.host);
  assert.equal(server.fallback, ml.fallback);
  const truenas = fs.readFileSync(path.join(__dirname, 'truenas/templates/docker-compose.yaml'), 'utf8');
  assert.match(truenas, /"volume_name": "studio-worker"/);
  assert.match(truenas, /server_container\.add_storage\(values\.consts\.studio_worker_path, studio_worker_config\)/);
  assert.match(
    truenas,
    /ml_container\.x\.add_storage\(values\.consts\.studio_worker_path, dict\(studio_worker_config, read_only=true\)\)/,
  );
  assert.match(truenas, /FRAMELEAF_STUDIO_WORKER_SERVER_URL/);
  assert.match(
    fs.readFileSync(path.join(__dirname, 'truenas/ix_values.yaml'), 'utf8'),
    /studio_worker_path: \/run\/frameleaf\/studio-worker/,
  );
});
test(
  'TrueNAS rendering rejects missing, empty, changed and symlinked libraries before import',
  {
    skip: process.env.FRAMELEAF_REQUIRE_TRUENAS_RENDER !== 'true',
  },
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frameleaf-truenas-trust-'));
    const app = path.join(root, 'app');
    const library = path.join(root, 'base_v2_3_18');
    const sentinel = path.join(root, 'imported');
    const reject = (message) => {
      for (const flags of [[], ['-O']]) {
        assert.throws(
          () =>
            execFileSync('python3', [...flags, path.join(__dirname, 'check-truenas.py'), app, library], {
              stdio: 'pipe',
            }),
          message,
        );
      }
    };
    try {
      fs.mkdirSync(app);
      fs.copyFileSync(path.join(__dirname, 'truenas/app.yaml'), path.join(app, 'app.yaml'));
      reject(/Missing or symlinked TrueNAS library/);
      fs.mkdirSync(library);
      reject(/Empty TrueNAS library/);
      fs.writeFileSync(
        path.join(library, 'render.py'),
        `from pathlib import Path\nPath(${JSON.stringify(sentinel)}).touch()\n`,
      );
      reject(/TrueNAS library hash mismatch/);
      assert(!fs.existsSync(sentinel), 'Unverified code must not be imported');
      fs.symlinkSync(path.join(library, 'render.py'), path.join(library, 'linked.py'));
      reject(/Symlink in TrueNAS library/);
      fs.unlinkSync(path.join(library, 'linked.py'));
      fs.renameSync(library, path.join(root, 'actual-library'));
      fs.symlinkSync(path.join(root, 'actual-library'), library);
      reject(/Missing or symlinked TrueNAS library/);
      assert(!fs.existsSync(sentinel));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
test('authenticated TrueNAS and Unraid packaging refuses untrusted releases and emits no DSM package', async () => {
  if (process.env.FRAMELEAF_REQUIRE_TRUENAS_RENDER === 'true') {
    assert(process.env.TRUENAS_LIBRARY, 'Mandatory hosted TrueNAS rendering requires TRUENAS_LIBRARY');
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frameleaf-nas-'));
  const tag = 'frameleaf-v1.0.0';
  const sha = 'a'.repeat(40);
  const database = 'ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7';
  const bundle = path.join(root, 'bundle');
  const output = path.join(root, 'output');
  const sourceRoot = path.join(root, 'source');
  const write = (name, body) => {
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, body);
  };
  try {
    for (const name of INSTALL_FILES) {
      let body = fs.readFileSync(path.join(__dirname, '../../docker', name), 'utf8');
      if (['docker-compose.yml', 'docker-compose.rootless.yml'].includes(name)) {
        const pinned = new RegExp(`${database.replaceAll('.', '\\.')}@sha256:[a-f0-9]{64}`, 'g');
        assert(pinned.test(body), `${name} must retain a pinned production PostgreSQL image`);
        body = body.replace(pinned, `${database}@${digest(8)}`);
      }
      write(path.join(sourceRoot, 'docker', name), body);
    }
    const release = {
      schemaVersion: 3,
      repository: REPOSITORY,
      tag,
      sourceCommit: sha,
      buildRun: `${SOURCE}/actions/runs/123`,
      images: VARIANTS.map((spec, i) => ({
        image: `ghcr.io/frameleaf/${spec.image}`,
        suffix: spec.suffix,
        digest: digest(i + 1),
        sourceCommit: sha,
        platforms: spec.platforms,
      })),
      dependencies: [{ reference: database, digest: digest(8) }],
    };
    await createBundle(bundle, sourceRoot, tag, release, new Map([[database, digest(8)]]));
    const nas = JSON.parse(fs.readFileSync(path.join(bundle, 'nas-manifest.json')));
    assert.equal(nas.images.postgres, `${database}@${digest(8)}`);
    const calls = [];
    const trustedKeys = new Set([
      path.resolve(__dirname, '../../cosign.pub'),
      path.resolve(__dirname, '../../cosign-previous.pub'),
    ]);
    const run = (command, args) => {
      assert.equal(command, 'cosign');
      assert(trustedKeys.has(args[2]), `Unexpected cosign key: ${args[2]}`);
      calls.push(args);
      if (args[0] === 'verify') return '[]';
      const [name, value] = args.at(-1).split('@');
      const type = args[4];
      return (
        [release]
          .map((predicate) =>
            JSON.stringify({
              payload: Buffer.from(
                JSON.stringify({
                  predicateType: type,
                  predicate,
                  subject: [{ name, digest: { sha256: value.slice(7) } }],
                }),
              ).toString('base64'),
            }),
          )
          .join('\n') + '\n'
      );
    };
    const trusted = {
      head_sha: sha,
      head_branch: 'main',
      head_repository: { full_name: REPOSITORY },
      event: 'push',
      status: 'completed',
      conclusion: 'success',
      path: '.github/workflows/docker.yml',
    };
    const request = async (endpoint) => {
      if (endpoint === 'actions/runs/123') return trusted;
      throw new Error(`Unexpected evidence request: ${endpoint}`);
    };
    let rejected = 0;
    const reject = async (pattern, verification = {}) => {
      const out = path.join(root, `rejected-${rejected++}`);
      await assert.rejects(build(bundle, tag, out, { run, request, ...verification }), pattern);
      assert(!fs.existsSync(out), 'An unverified bundle must produce no package');
    };
    await reject(/signature rejected/, {
      run: () => {
        throw new Error('signature rejected');
      },
    });
    await reject(/Signed attestation differs/, {
      run: (command, args) =>
        args[0] === 'verify'
          ? '[]'
          : JSON.stringify({
              payload: Buffer.from(
                JSON.stringify({ predicateType: ATTESTATION_TYPE, predicate: {}, subject: [] }),
              ).toString('base64'),
            }),
    });
    await reject(/Build provenance is not trusted/, {
      request: async (endpoint) =>
        endpoint === 'actions/runs/123' ? { ...trusted, head_sha: 'b'.repeat(40) } : request(endpoint),
    });
    const originalNas = fs.readFileSync(path.join(bundle, 'nas-manifest.json'));
    write(path.join(bundle, 'nas-manifest.json'), '{}');
    await reject(/checksum differs/);
    write(path.join(bundle, 'nas-manifest.json'), originalNas);
    const sums = fs.readFileSync(path.join(bundle, 'SHA256SUMS'), 'utf8');
    fs.unlinkSync(path.join(bundle, 'SHA256SUMS'));
    await reject(/ENOENT/);
    write(path.join(bundle, 'SHA256SUMS'), sums);
    // Even a rehashed checksum list cannot authenticate a modified release manifest.
    const originalRelease = fs.readFileSync(path.join(bundle, 'release-manifest.json'));
    const forgedRelease = JSON.stringify({ ...release, provenance: 'forged' });
    write(path.join(bundle, 'release-manifest.json'), forgedRelease);
    write(path.join(bundle, 'SHA256SUMS'), sums.replace(hash(originalRelease).slice(7), hash(forgedRelease).slice(7)));
    await reject(/Signed attestation differs/);
    write(path.join(bundle, 'release-manifest.json'), originalRelease);
    write(path.join(bundle, 'SHA256SUMS'), sums);
    await build(bundle, tag, output, { run, request });
    assert(calls.some((args) => args[0] === 'verify-attestation' && args.at(-1) === nas.images.server));
    const read = (name) => fs.readFileSync(path.join(output, name), 'utf8');
    const unraidServer = read('unraid/templates/frameleaf-server.xml');
    assert(unraidServer.includes('<Repository>ghcr.io/frameleaf/frameleaf-server:latest</Repository>'));
    assert(read('unraid/templates/frameleaf-ml.xml').includes('<Repository>ghcr.io/frameleaf/frameleaf-machine-learning:latest</Repository>'));
    assert.match(read('truenas/ix-dev/community/frameleaf/README.md'), /^# Frameleaf\n\n/);
    const { load } = createRequire(path.resolve(__dirname, '../../server/package.json'))('js-yaml');
    const metadata = load(read('truenas/ix-dev/community/frameleaf/app.yaml'));
    assert.deepEqual(load(read('truenas/ix-dev/community/frameleaf/item.yaml')), {
      categories: metadata.categories, icon_url: metadata.icon, screenshots: metadata.screenshots, tags: metadata.keywords,
    });
    const ixValues = read('truenas/ix-dev/community/frameleaf/ix_values.yaml');
    for (const tag of ['latest', 'latest-cuda', 'latest-rocm', 'latest-openvino']) assert(ixValues.includes(`tag: ${tag}\n`), tag);
    // FL-291: the stop timeout must exceed FRAMELEAF_SHUTDOWN_DEADLINE_SECONDS (9 s by default)
    // FL-721: and /dev/shm holds decrypted copies of encrypted Locked files (Docker's 64 MB default is too small)
    assert(unraidServer.includes('<ExtraParams>--stop-timeout=10 --shm-size=2g</ExtraParams>'));
    const truenasCompose = read('truenas/ix-dev/community/frameleaf/templates/docker-compose.yaml');
    assert(truenasCompose.includes('server_container.set_grace_period(10)'));
    assert(truenasCompose.includes('server_container.set_shm_size_mb(values.frameleaf.shm_size_mb)'));
    // FL-300: Frameleaf serves no metrics, so the app neither asks for metrics ports nor sets their variables
    for (const name of ['questions.yaml', 'templates/docker-compose.yaml', 'templates/test_values/basic-values.yaml']) {
      assert(!/metrics/i.test(read(`truenas/ix-dev/community/frameleaf/${name}`)), `${name} still mentions metrics`);
    }
    assert.match(
      unraidServer,
      /<Config Name="Machine learning" Target="FRAMELEAF_MACHINE_LEARNING_ENABLED" Default=""[^>]*><\/Config>/,
    );
    for (const name of ['frameleaf-server', 'frameleaf-ml']) {
      assert(read(`unraid/templates/${name}.xml`).includes('Target="/run/frameleaf/studio-worker"'), name);
    }
    assert.equal(read('unraid/LICENSE'), fs.readFileSync(path.join(__dirname, '../../LICENSE'), 'utf8'));
    assert(read('unraid/README.md').includes('PostgreSQL'));
    // The manual database template is fixed to the release's own PostgreSQL image, on the same network.
    const unraidPostgres = read('unraid/templates/frameleaf-postgres.xml');
    assert(unraidPostgres.includes(`<Repository>ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7@${digest(8)}</Repository>`));
    assert(unraidPostgres.includes('<Network>frameleaf</Network>'));
    assert.match(unraidPostgres, /Target="POSTGRES_PASSWORD" Default=""[^>]*Required="true" Mask="true"/);
    assert(unraidServer.includes('Default="/mnt/user/frameleaf-photos"'), 'the library belongs on the array, not appdata');
    for (const name of ['frameleaf-server', 'frameleaf-ml', 'frameleaf-postgres']) {
      assert(!read(`unraid/templates/${name}.xml`).includes('.webp'), `${name} uses the listing screenshots`);
      assert(read(`unraid/templates/${name}.xml`).includes(
        `https://raw.githubusercontent.com/Frameleaf/unraid-apps/main/templates/${name}.xml`,
      ));
    }
    const values = read('truenas/ix-dev/community/frameleaf/ix_values.yaml');
    assert(values.includes('repository: "ghcr.io/frameleaf/frameleaf-postgres"'));
    assert(values.includes(`19.0-pgvector0.8.7@${digest(8)}`));
    assert(!values.includes('immich-app'));
    if (process.env.TRUENAS_LIBRARY) {
      const rendered = execFileSync('python3', [
        path.join(__dirname, 'check-truenas.py'),
        path.join(output, 'truenas/ix-dev/community/frameleaf'),
        process.env.TRUENAS_LIBRARY,
      ]).toString();
      assert.match(rendered, /TrueNAS library render passed with ML disabled and enabled/);
      assert(
        !fs.existsSync(path.join(process.env.TRUENAS_LIBRARY, '__pycache__')),
        'Rendering must not mutate the verified library',
      );
    }
    assert(!fs.existsSync(path.join(output, 'synology')), 'DSM packages belong in the private Synology repository');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Synology source and SPK builders stay out of the public app repository', () => {
  assert(!fs.existsSync(path.join(__dirname, 'synology')));
  assert(!fs.existsSync(path.join(__dirname, 'build-spk.cjs')));
});

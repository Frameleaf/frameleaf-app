import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { changedAcceleration, configureUnraidCompose, detectAcceleration, detectNpu, detectTranscoding, mlVariant, releaseImages, renderCompose, renderedAcceleration } from '../src/compose.js';
import { checkHost, detectPlatform } from '../src/server-check.js';
import type { Installation } from '../src/contracts.js';
import type { VerifiedRelease } from '../src/releases.js';

async function sysfs(root: string, cards: Record<string, string>, kfd = false) {
  for (const [node, vendor] of Object.entries(cards)) {
    await mkdir(join(root, 'class/drm', node, 'device'), { recursive: true });
    await writeFile(join(root, 'class/drm', node, 'device/vendor'), `${vendor}\n`);
  }
  if (kfd) await mkdir(join(root, 'class/kfd'), { recursive: true });
}

test('Manager picks the ML variant from host GPUs and Docker runtimes', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'manager-accel-'));
  const none = async () => '{"runc":{}}';
  const nvidia = async () => '{"runc":{},"nvidia":{"path":"nvidia-container-runtime"}}';
  try {
    const empty = join(folder, 'empty');
    const intel = join(folder, 'intel');
    const amd = join(folder, 'amd');
    const amdNoKfd = join(folder, 'amd-no-kfd');
    await sysfs(intel, { renderD128: '0x8086', card0: '0x1af4' });
    await sysfs(amd, { renderD128: '0x8086', renderD129: '0x1002' }, true);
    await sysfs(amdNoKfd, { renderD128: '0x1002' });
    assert.deepEqual(await detectTranscoding(empty, none), {});
    assert.deepEqual(await detectTranscoding(intel, none), { devices: ['/dev/dri:/dev/dri'] });
    assert.deepEqual(await detectTranscoding(amdNoKfd, none), { devices: ['/dev/dri:/dev/dri'] });
    // An installed NVIDIA runtime alone is not evidence that this host has an NVIDIA GPU.
    assert.deepEqual(await detectTranscoding(empty, nvidia), {});
    const nv = join(folder, 'nvidia');
    await mkdir(join(nv, 'bus/pci/drivers/nvidia/0000:01:00.0'), { recursive: true });
    assert.deepEqual(await detectTranscoding(nv, none), {});
    assert.deepEqual(await detectTranscoding(nv, async () => Promise.reject(new Error('timeout'))), { nvidiaUnknown: true });
    assert.deepEqual(await detectTranscoding(nv, nvidia), {
      deploy: { resources: { reservations: { devices: [{ driver: 'nvidia', count: 1, capabilities: ['gpu', 'compute', 'video'] }] } } },
    });
    assert.equal(await detectAcceleration(empty, none, 'x64'), 'cpu');
    assert.equal(await detectAcceleration(intel, none, 'x64'), 'openvino');
    assert.equal(await detectAcceleration(amd, none, 'x64'), 'rocm');
    assert.equal(await detectAcceleration(amdNoKfd, none, 'x64'), 'cpu');
    // The runtime can outlive the card or its driver: reserving a GPU then stops the stack from starting (issue 1866).
    assert.equal(await detectAcceleration(empty, nvidia, 'x64'), 'cpu');
    assert.equal(await detectAcceleration(intel, nvidia, 'x64'), 'openvino');
    assert.equal(await detectAcceleration(amd, nvidia, 'x64'), 'rocm');
    assert.equal(await detectAcceleration(empty, nvidia, 'arm64'), 'cpu');
    const unbound = join(folder, 'unbound'); // driver loaded, no card bound to it
    await mkdir(join(unbound, 'bus/pci/drivers/nvidia/module'), { recursive: true });
    assert.equal(await detectAcceleration(unbound, nvidia, 'x64'), 'cpu');
    assert.equal(await detectAcceleration(nv, nvidia, 'x64'), 'cuda');
    assert.equal(await detectAcceleration(nv, none, 'x64'), 'cpu');
    // WSL 2 reaches the card through dxg, with no NVIDIA PCI driver in the Linux kernel.
    const wsl = join(folder, 'wsl');
    await mkdir(join(wsl, 'class/misc/dxg'), { recursive: true });
    assert.equal(await detectAcceleration(wsl, nvidia, 'x64'), 'cuda');
    assert.equal(await detectAcceleration(intel, async () => Promise.reject(new Error('no docker')), 'x64'), 'openvino');
    // FL-997: arm64 gets the CUDA image with the NVIDIA runtime; the other accelerated images are amd64 only.
    assert.equal(await detectAcceleration(nv, nvidia, 'arm64'), 'cuda');
    assert.equal(await detectAcceleration(intel, none, 'arm64'), 'cpu');
    assert.equal(await detectAcceleration(amd, none, 'arm64'), 'cpu');
    assert.equal(await detectAcceleration(nv, nvidia, 'arm'), 'cpu');
    // A Jetson's Tegra GPU needs NVIDIA's L4T base, which the CUDA image isn't.
    const jetson = join(folder, 'jetson');
    await mkdir(join(jetson, 'bus/pci/drivers/nvidia/0000:01:00.0'), { recursive: true });
    await mkdir(join(jetson, 'firmware/devicetree/base'), { recursive: true });
    await writeFile(join(jetson, 'firmware/devicetree/base/compatible'), 'nvidia,p3768-0000\0nvidia,tegra234\0');
    assert.equal(await detectAcceleration(jetson, nvidia, 'arm64'), 'cpu');
    process.env.MANAGER_ML_ACCELERATION = 'cpu';
    assert.equal(await detectAcceleration(nv, nvidia, 'x64'), 'cpu');
  } finally {
    delete process.env.MANAGER_ML_ACCELERATION;
    await rm(folder, { recursive: true, force: true });
  }
});

test('Manager finds an Intel NPU only when the kernel exposes an accel device (FL-984)', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'manager-npu-'));
  try {
    assert.equal(await detectNpu(join(folder, 'none')), false);
    await mkdir(join(folder, 'empty/class/accel'), { recursive: true });
    assert.equal(await detectNpu(join(folder, 'empty')), false);
    await mkdir(join(folder, 'npu/class/accel/accel0'), { recursive: true });
    assert.equal(await detectNpu(join(folder, 'npu')), true);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('the ML service uses the attested variant digest with its device passthrough', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'manager-accel-'));
  try {
    const bundle = join(folder, 'bundle'),
      stack = join(folder, 'stack');
    await mkdir(bundle);
    await writeFile(
      join(bundle, 'docker-compose.yml'),
      JSON.stringify({ services: { database: {}, 'frameleaf-server': {}, 'frameleaf-machine-learning': {} } }),
    );
    const digest = (c: string) => `ghcr.io/frameleaf/frameleaf-machine-learning@sha256:${c.repeat(64)}`;
    const release = {
      directory: bundle,
      nas: {
        images: {
          server: digest('a'),
          machineLearning: digest('b'),
          machineLearningVariants: { openvino: digest('c'), cuda: digest('d'), rocm: digest('e') },
          // Declared for both, so these tests pick the same variant on an arm64 or x64 test host.
          machineLearningVariantPlatforms: { openvino: ['linux/amd64', 'linux/arm64'], cuda: ['linux/amd64', 'linux/arm64'], rocm: ['linux/amd64', 'linux/arm64'] },
          postgres: digest('f'),
        },
      },
    } as unknown as VerifiedRelease;
    const installation = {
      id: 'a'.repeat(12),
      project: 'frameleaf-' + 'a'.repeat(12),
      ml: true,
      origin: 'new_import',
      databasePath: '/appdata/pg',
      mounts: [],
    } as unknown as Installation;
    const ml = async (accel: 'cpu' | 'cuda' | 'rocm' | 'openvino', r = release) => {
      await renderCompose(r, installation, 'pw', stack, undefined, accel);
      return JSON.parse(await readFile(join(stack, 'compose.json'), 'utf8')).services['frameleaf-machine-learning'];
    };

    const openvino = await ml('openvino');
    assert.equal(openvino.image, digest('c'));
    assert.deepEqual(openvino.devices, ['/dev/dri:/dev/dri']);
    assert.deepEqual(openvino.device_cgroup_rules, ['c 189:* rmw']);

    const rocm = await ml('rocm');
    assert.equal(rocm.image, digest('e'));
    assert.deepEqual(rocm.devices, ['/dev/dri:/dev/dri', '/dev/kfd:/dev/kfd']);
    assert.deepEqual(rocm.group_add, ['video']);

    const cuda = await ml('cuda');
    assert.equal(cuda.image, digest('d'));
    assert.deepEqual(cuda.deploy.resources.reservations.devices, [{ driver: 'nvidia', count: 1, capabilities: ['gpu'] }]);

    const cpu = await ml('cpu');
    assert.equal(cpu.image, digest('b'));
    assert.equal(cpu.devices, undefined);

    // An older release without variants keeps the CPU image and passes no devices.
    const older = { ...release, nas: { images: { ...release.nas.images, machineLearningVariants: undefined } } };
    const fallback = await ml('openvino', older as unknown as VerifiedRelease);
    assert.equal(fallback.image, digest('b'));
    assert.equal(fallback.devices, undefined);
    process.env.MANAGER_PLATFORM = 'unraid';
    await ml('openvino');
    const unraid = JSON.parse(await readFile(join(stack, 'compose.json'), 'utf8'));
    for (const service of Object.values(unraid.services) as any[]) {
      assert.equal(service.labels['net.unraid.docker.managed'], 'dockerman');
      assert.ok(service.labels['net.unraid.docker.icon'].endsWith('/mark.png'));
      assert.equal(service.labels['app.frameleaf.manager'], installation.id);
    }
    assert.equal(unraid.services['frameleaf-server'].labels['net.unraid.docker.webui'], 'http://[IP]:[PORT:2283]');
    const transcoding = await detectTranscoding();
    assert.deepEqual(unraid.services['frameleaf-server'].devices, transcoding.devices ?? []);
    assert.deepEqual(unraid.services['frameleaf-server'].deploy, transcoding.deploy);
    // FL-1318: Unraid found from docker.cfg, without MANAGER_PLATFORM, gets the same Unraid stack as Check this server.
    delete process.env.MANAGER_PLATFORM;
    await ml('openvino');
    const plain = JSON.parse(await readFile(join(stack, 'compose.json'), 'utf8'));
    assert.equal(plain.services['frameleaf-server'].labels['net.unraid.docker.managed'], undefined);
    detectPlatform('unraid');
    assert.equal(checkHost(), 'unraid');
    await ml('openvino');
    const detected = JSON.parse(await readFile(join(stack, 'compose.json'), 'utf8'));
    assert.equal(detected.services['frameleaf-server'].labels['net.unraid.docker.managed'], 'dockerman');
  } finally {
    detectPlatform(undefined);
    delete process.env.MANAGER_PLATFORM;
    await rm(folder, { recursive: true, force: true });
  }
});

test('existing Unraid stacks refresh video devices without changing storage or ML configuration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'manager-existing-gpu-'));
  const server = { labels: { 'app.frameleaf.manager': 'a'.repeat(12) },
    devices: ['/dev/dri:/dev/dri', '/dev/custom:/dev/custom'], volumes: [{ source: '/appdata/media', target: '/data' }],
    environment: { DB_PASSWORD: 'literal$$password' }, deploy: { resources: { limits: { cpus: '2' },
      reservations: { devices: [{ driver: 'nvidia', count: 1, capabilities: ['gpu'] }] } } } };
  try {
    const path = join(directory, 'compose.json');
    const ml = { labels: { 'app.frameleaf.manager': 'a'.repeat(12) }, devices: ['/dev/kfd:/dev/kfd'], image: 'fixture/rocm' };
    await writeFile(path, JSON.stringify({ name: 'frameleaf-' + 'a'.repeat(12), services: { 'frameleaf-server': server, 'frameleaf-machine-learning': ml,
      'frameleaf-lan-discovery': { labels: { 'app.frameleaf.manager': 'a'.repeat(12) }, healthcheck: { disable: true } } } }));
    for (const hardware of [{}, { devices: ['/dev/dri:/dev/dri'] }, {
      deploy: { resources: { reservations: { devices: [{ driver: 'nvidia', count: 1, capabilities: ['gpu', 'compute', 'video'] }] } } },
    }]) {
      await configureUnraidCompose(directory, hardware);
      const compose = JSON.parse(await readFile(path, 'utf8'));
      const actual = compose.services['frameleaf-server'];
      assert.deepEqual(actual.devices, ['/dev/custom:/dev/custom', ...((hardware as any).devices ?? [])]);
      assert.deepEqual(actual.deploy.resources.reservations.devices, (hardware as any).deploy?.resources.reservations.devices ?? []);
      assert.equal(actual.deploy.resources.limits.cpus, '2');
      assert.deepEqual(actual.volumes, server.volumes);
      assert.deepEqual(actual.environment, server.environment);
      assert.deepEqual(compose.services['frameleaf-machine-learning'].devices, ml.devices);
      assert.deepEqual(compose.services['frameleaf-lan-discovery'].healthcheck,
        { test: ['CMD', 'node', '-e', ''], interval: '30s', timeout: '10s', retries: 3 });
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('an Unraid start drops a saved NVIDIA reservation from machine learning when the card is gone (issue 1866)', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'manager-stale-gpu-'));
  const labels = { 'app.frameleaf.manager': 'a'.repeat(12) };
  const gpu = { driver: 'nvidia', count: 1, capabilities: ['gpu'] };
  const present = { deploy: { resources: { reservations: { devices: [gpu] } } } };
  const path = join(directory, 'compose.json');
  const devices = async (hardware: Record<string, unknown>) => {
    const ml = { labels, image: 'fixture/cuda', deploy: { resources: { limits: { cpus: '12' }, reservations: { devices: [gpu] } } } };
    await writeFile(path, JSON.stringify({ name: 'frameleaf-' + 'a'.repeat(12), services: { 'frameleaf-machine-learning': ml } }));
    await configureUnraidCompose(directory, hardware);
    const { resources } = JSON.parse(await readFile(path, 'utf8')).services['frameleaf-machine-learning'].deploy;
    assert.equal(resources.limits.cpus, '12');
    return resources.reservations.devices;
  };
  try {
    assert.deepEqual(await devices({}), []);
    assert.deepEqual(await devices(present), [gpu]);
    // #1954: a failed docker info is not a missing card; the reservation stays.
    assert.deepEqual(await devices({ nvidiaUnknown: true }), [gpu]);
    // The administrator's explicit choice stands.
    process.env.MANAGER_ML_ACCELERATION = 'cuda';
    assert.deepEqual(await devices({}), [gpu]);
  } finally {
    delete process.env.MANAGER_ML_ACCELERATION;
    await rm(directory, { recursive: true, force: true });
  }
});

test('the download step pulls exactly the images the compose file runs', async () => {
  const digest = (c: string) => `ghcr.io/frameleaf/frameleaf-machine-learning@sha256:${c.repeat(64)}`;
  const images = {
    server: digest('a'),
    machineLearning: digest('b'),
    machineLearningVariants: { openvino: digest('c') },
    machineLearningVariantPlatforms: { openvino: ['linux/amd64', 'linux/arm64'] },
    postgres: digest('f'),
  };
  // FL-475: a GPU variant replaces the CPU image rather than being pulled beside it.
  assert.deepEqual(await releaseImages(images, { ml: true }, 'openvino'), [digest('a'), digest('f'), digest('c')]);
  assert.deepEqual(await releaseImages(images, { ml: true }, 'cpu'), [digest('a'), digest('f'), digest('b')]);
  // No attested CUDA digest: compose keeps the CPU image, so that is what is pulled.
  assert.deepEqual(await releaseImages(images, { ml: true }, 'cuda'), [digest('a'), digest('f'), digest('b')]);
  // FL-475: machine learning off pulls no ML image at all, whatever the host could accelerate.
  for (const accel of ['cpu', 'openvino', 'cuda'] as const)
    assert.deepEqual(await releaseImages(images, { ml: false }, accel), [digest('a'), digest('f')]);
});

test('the pull list matches the images in the rendered compose file, with ML on or off', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'manager-pull-list-'));
  try {
    const bundle = join(folder, 'bundle'),
      stack = join(folder, 'stack');
    await mkdir(bundle);
    await writeFile(
      join(bundle, 'docker-compose.yml'),
      JSON.stringify({ services: { database: {}, 'frameleaf-server': {}, 'frameleaf-machine-learning': {} } }),
    );
    const digest = (c: string) => `ghcr.io/frameleaf/frameleaf-machine-learning@sha256:${c.repeat(64)}`;
    const release = {
      directory: bundle,
      nas: {
        images: {
          server: digest('a'),
          machineLearning: digest('b'),
          machineLearningVariants: { cuda: digest('d') },
          machineLearningVariantPlatforms: { cuda: ['linux/amd64', 'linux/arm64'] },
          postgres: digest('f'),
        },
      },
    } as unknown as VerifiedRelease;
    for (const ml of [true, false])
      for (const accel of ['cpu', 'cuda'] as const) {
        const installation = {
          id: 'a'.repeat(12),
          project: 'frameleaf-' + 'a'.repeat(12),
          ml,
          origin: 'new_library',
          databasePath: '/appdata/pg',
          mounts: [],
        } as unknown as Installation;
        await renderCompose(release, installation, 'pw', stack, undefined, accel);
        const compose = JSON.parse(await readFile(join(stack, 'compose.json'), 'utf8'));
        const referenced = new Set(Object.values(compose.services).map((service: any) => service.image));
        const pulled = new Set(await releaseImages(release.nas.images, installation, accel));
        assert.deepEqual(pulled, referenced, `ml=${ml} ${accel}`);
        // #1954: Start compares this with detection, so it re-renders once after the host or override changes.
        assert.equal(await renderedAcceleration(stack), ml ? accel : null);
      }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('a stack saved before the acceleration label is read from its passthrough (#1954)', async () => {
  const stack = await mkdtemp(join(tmpdir(), 'manager-rendered-accel-'));
  const saved = (ml: unknown) => writeFile(join(stack, 'compose.json'), JSON.stringify({ services: { 'frameleaf-machine-learning': ml } }));
  try {
    assert.equal(await renderedAcceleration(stack), null);
    await saved({ deploy: { resources: { reservations: { devices: [{ driver: 'nvidia', count: 1, capabilities: ['gpu'] }] } } } });
    assert.equal(await renderedAcceleration(stack), 'cuda');
    await saved({ device_cgroup_rules: ['c 189:* rmw'], devices: ['/dev/dri:/dev/dri'] });
    assert.equal(await renderedAcceleration(stack), 'openvino');
    await saved({ group_add: ['video'], devices: ['/dev/dri:/dev/dri', '/dev/kfd:/dev/kfd'] });
    assert.equal(await renderedAcceleration(stack), 'rocm');
    await saved({ image: 'cpu' });
    assert.equal(await renderedAcceleration(stack), 'cpu');
  } finally {
    await rm(stack, { recursive: true, force: true });
  }
});

test('Start renders the stack again only for a real change of graphics (#1954)', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'manager-accel-changed-'));
  const nv = join(folder, 'sys'), stack = join(folder, 'stack');
  await mkdir(join(nv, 'bus/pci/drivers/nvidia/0000:01:00.0'), { recursive: true });
  await mkdir(stack);
  await writeFile(join(stack, 'compose.json'), JSON.stringify({ services: { 'frameleaf-machine-learning': { labels: { 'app.frameleaf.ml-acceleration': 'cuda' } } } }));
  const nvidia = async () => JSON.stringify({ nvidia: {} });
  try {
    assert.equal(await changedAcceleration(stack, nv, nvidia), null);
    // A failed docker info is not "no NVIDIA runtime".
    assert.equal(await changedAcceleration(stack, nv, async () => Promise.reject(new Error('timeout'))), null);
    assert.equal(await changedAcceleration(stack, nv, async () => '{}'), 'cpu');
    process.env.MANAGER_ML_ACCELERATION = 'openvino';
    assert.equal(await changedAcceleration(stack, nv, nvidia), 'openvino');
    // Start renders with this value; the pull-list test shows renderCompose keeps a passed acceleration.
  } finally {
    delete process.env.MANAGER_ML_ACCELERATION;
    await rm(folder, { recursive: true, force: true });
  }
});

test('an arm64 host gets a GPU variant only when the release built it for arm64 (FL-997)', () => {
  const cuda = 'ghcr.io/frameleaf/frameleaf-machine-learning@sha256:' + 'd'.repeat(64);
  const older = { server: 's', machineLearning: 'm', postgres: 'p', machineLearningVariants: { cuda } };
  const amd64Only = { ...older, machineLearningVariantPlatforms: { cuda: ['linux/amd64'] } };
  const both = { ...older, machineLearningVariantPlatforms: { cuda: ['linux/amd64', 'linux/arm64'] } };
  assert.equal(mlVariant(older, 'cuda', 'x64'), cuda);
  assert.equal(mlVariant(older, 'cuda', 'arm64'), undefined);
  assert.equal(mlVariant(amd64Only, 'cuda', 'arm64'), undefined);
  assert.equal(mlVariant(both, 'cuda', 'arm64'), cuda);
  assert.equal(mlVariant(both, 'cpu', 'arm64'), undefined);
});

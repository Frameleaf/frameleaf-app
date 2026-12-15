import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import sharp from 'sharp';
import { MlWorkload } from 'src/enum.js';
import { PhotographySelfieService } from 'src/services/photography-selfie.service.js';
import { localPinnedIdentity } from 'src/utils/cloud-model-identity.js';
import * as cloudGateway from 'src/utils/frameleaf-cloud-gateway.js';

vi.mock('src/services/base.service.js', () => ({
  BaseService: class {
    getConfig() {
      return Promise.resolve({
        machineLearning: {
          enabled: true,
          facialRecognition: { enabled: true, modelName: 'buffalo_l', minScore: 0.7, maxDistance: 0.5 },
        },
      });
    }
  },
}));

const id = randomUUID();
const ownerId = randomUUID();
const token = 'a'.repeat(64);
const cloud = { source: 'cloud', destinationId: 'cloud', available: true };
const embedding = JSON.stringify([1, ...Array.from({ length: 511 }, () => 0)]);
const first = { captureId: randomUUID(), assetId: randomUUID() };
const second = { captureId: randomUUID(), assetId: randomUUID() };

async function setup() {
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  const workflow = { selfieSource: vi.fn().mockResolvedValue({ ownerId, captures: [first, second] }) };
  const findGalleryFaces = vi.fn().mockResolvedValue([second.assetId, first.assetId]);
  const rate = { hit: vi.fn().mockResolvedValue({ count: 1, resetSeconds: 3600 }) };
  const detectFaces = vi
    .fn<(_selection: unknown, path: string) => Promise<{ faces: { embedding: string }[] }>>()
    .mockResolvedValue({ faces: [{ embedding }] });
  const resolveRoute = vi.fn().mockResolvedValue([{ source: 'local', destinationId: 'local', available: true }]);
  const service = Object.assign(Object.create(PhotographySelfieService.prototype) as PhotographySelfieService, {
    keepsPhotosHome: vi.fn().mockResolvedValue(false),
    mlDestinationRepository: { resolveRoute },
    selectMlDestination: vi.fn().mockResolvedValue({ endpoint: {} }),
    searchRepository: { findGalleryFaces },
    machineLearningRepository: { detectFaces },
  });
  return { image, workflow, rate, detectFaces, findGalleryFaces, service, resolveRoute };
}

it('returns only current gallery capture ids in distance order and deletes the temporary selfie', async () => {
  const { image, workflow, rate, detectFaces, findGalleryFaces, service } = await setup();
  workflow.selfieSource
    .mockResolvedValueOnce({ ownerId, captures: [first, second] })
    .mockResolvedValueOnce({ ownerId, captures: [second] });
  await expect(service.search(workflow as never, rate as never, id, token, image)).resolves.toEqual({
    captureIds: [second.captureId],
  });
  expect(findGalleryFaces).toHaveBeenCalledExactlyOnceWith(ownerId, [first.assetId, second.assetId], embedding, 0.5);
  expect(rate.hit).toHaveBeenCalledWith(
    `gallery-selfie:${id}:${createHash('sha256').update(token).digest('hex')}`,
    3600,
  );
  await expect(access(detectFaces.mock.calls[0]![1])).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not process disabled, unauthorized, or over-limit searches', async () => {
  const { image, workflow, rate, detectFaces, service } = await setup();
  workflow.selfieSource.mockRejectedValueOnce(new NotFoundException()).mockRejectedValueOnce(new ForbiddenException());
  await expect(service.search(workflow as never, rate as never, id, token, image)).rejects.toBeInstanceOf(
    NotFoundException,
  );
  await expect(service.search(workflow as never, rate as never, id, token, image)).rejects.toBeInstanceOf(
    ForbiddenException,
  );
  rate.hit.mockResolvedValueOnce({ count: 11, resetSeconds: 12 });
  await expect(service.search(workflow as never, rate as never, id, token, image)).rejects.toMatchObject({
    status: 429,
    response: expect.objectContaining({ code: 'rate_limited', retryAfter: 12 }),
  });
  expect(detectFaces).not.toHaveBeenCalled();
});

it('rejects multiple faces and removes temporary input even if inference fails', async () => {
  const { image, workflow, rate, detectFaces, service } = await setup();
  detectFaces.mockResolvedValueOnce({ faces: [{ embedding: 'a' }, { embedding: 'b' }] });
  await expect(service.search(workflow as never, rate as never, id, token, image)).rejects.toBeInstanceOf(
    BadRequestException,
  );
  detectFaces.mockRejectedValueOnce(new Error('transport failure'));
  await expect(service.search(workflow as never, rate as never, id, token, image)).rejects.toMatchObject({
    status: 503,
  });
  for (const [, path] of detectFaces.mock.calls) {
    await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

it('never sends a selfie to Frameleaf Cloud for a photographer who keeps photos at home (FL-1605)', async () => {
  const { image, workflow, rate, detectFaces, service, resolveRoute } = await setup();
  const detectSelfieFaces = vi.fn();
  Object.assign(service, {
    keepsPhotosHome: vi.fn().mockResolvedValue(true),
    frameleafCloudMlRepository: { detectSelfieFaces },
  });
  resolveRoute.mockResolvedValueOnce([cloud, { source: 'local', destinationId: 'local', available: true }]);
  await expect(service.search(workflow as never, rate as never, id, token, image)).resolves.toBeDefined();
  expect(detectSelfieFaces).not.toHaveBeenCalled();
  expect(detectFaces).toHaveBeenCalledOnce();
  resolveRoute.mockResolvedValueOnce([cloud]);
  await expect(service.search(workflow as never, rate as never, id, token, image)).rejects.toMatchObject({
    status: 503,
    response: expect.objectContaining({ code: 'selfie_unavailable' }),
  });
  expect(detectSelfieFaces).not.toHaveBeenCalled();
});

it('sends the selfie to the photographer desktop helpers when the Face route reaches them', async () => {
  const { image, workflow, rate, detectFaces, service, resolveRoute } = await setup();
  resolveRoute.mockResolvedValueOnce([
    { source: 'desktops', destinationId: 'nas', available: true, desktopPool: true },
  ]);
  await expect(service.search(workflow as never, rate as never, id, token, image)).resolves.toBeDefined();
  expect(
    (service as unknown as { selectMlDestination: ReturnType<typeof vi.fn> }).selectMlDestination,
  ).toHaveBeenCalledWith(
    expect.objectContaining({ destinationId: 'nas', ownerId, desktopPool: 'only', guestFace: true }),
  );
  expect(detectFaces).toHaveBeenCalledOnce();
});

it('asks Frameleaf Cloud for the selfie faces by default when the Face route reaches it (FC-277, FL-1605)', async () => {
  const { image, workflow, rate, detectFaces, service, resolveRoute, findGalleryFaces } = await setup();
  resolveRoute.mockResolvedValueOnce([cloud]);
  const values = [1, ...Array.from({ length: 511 }, () => 0)];
  const floats = new Float32Array(values);
  const data = Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength).toString('base64');
  const detectSelfieFaces = vi.fn().mockResolvedValue({
    image: { width: 8, height: 8 },
    faces: [
      {
        boundingBox: { x1: 1, y1: 1, x2: 7, y2: 7 },
        score: 0.9,
        embedding: { dim: 512, encoding: 'f32le-base64', data },
      },
    ],
    warnings: [],
  });
  const gateway = { url: 'https://ml.na.frameleaf.cloud', token: {} };
  vi.spyOn(cloudGateway, 'resolveCloudGateway').mockResolvedValue({ state: 'ready', gateway } as never);
  Object.assign(service, { frameleafCloudMlRepository: { detectSelfieFaces } });
  await expect(service.search(workflow as never, rate as never, id, token, image)).resolves.toBeDefined();
  expect(detectSelfieFaces).toHaveBeenCalledWith(gateway, expect.any(Uint8Array), 0.7);
  expect(findGalleryFaces).toHaveBeenCalledWith(ownerId, expect.any(Array), embedding, 0.5);
  expect(detectFaces).not.toHaveBeenCalled();
});

it('refuses a Frameleaf Cloud selfie answer made by another face model than the pinned one', async () => {
  const { image, workflow, rate, service, resolveRoute, findGalleryFaces } = await setup();
  const floats = new Float32Array([1, ...Array.from({ length: 511 }, () => 0)]);
  const data = Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength).toString('base64');
  const answer = (identity: unknown) => ({
    image: { width: 8, height: 8 },
    faces: [
      {
        boundingBox: { x1: 1, y1: 1, x2: 7, y2: 7 },
        score: 0.9,
        embedding: { dim: 512, encoding: 'f32le-base64', data },
      },
    ],
    warnings: [],
    identity,
  });
  const pinned = localPinnedIdentity(MlWorkload.Face, 'buffalo_l')!;
  const detectSelfieFaces = vi
    .fn()
    .mockResolvedValueOnce(answer(pinned))
    .mockResolvedValueOnce(answer({ ...pinned, revision: 'f'.repeat(40) }));
  resolveRoute.mockResolvedValue([cloud]);
  vi.spyOn(cloudGateway, 'resolveCloudGateway').mockResolvedValue({ state: 'ready', gateway: {} } as never);
  Object.assign(service, { frameleafCloudMlRepository: { detectSelfieFaces }, logger: { warn: vi.fn() } });

  await expect(service.search(workflow as never, rate as never, id, token, image)).resolves.toBeDefined();
  expect(findGalleryFaces).toHaveBeenCalledOnce();
  await expect(service.search(workflow as never, rate as never, id, token, image)).rejects.toMatchObject({
    response: { code: 'selfie_unavailable' },
  });
  expect(findGalleryFaces).toHaveBeenCalledOnce();
});

it('turns the selfie upright and frames it with a margin so a close-up face stays detectable (FL-2059)', async () => {
  const { workflow, rate, detectFaces, service } = await setup();
  // A 600×800 photo whose EXIF says "rotate 90°": upright it is 800×600 and, like a selfie, all face.
  const image = await sharp({ create: { width: 600, height: 800, channels: 3, background: 'white' } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();
  let sent: { width?: number; height?: number; corner?: number; centre?: number } = {};
  detectFaces.mockImplementationOnce(async (_selection, path) => {
    const { data, info } = await sharp(path).raw().toBuffer({ resolveWithObject: true });
    const pixel = (x: number, y: number) => data[(y * info.width + x) * info.channels];
    sent = {
      width: info.width,
      height: info.height,
      corner: pixel(5, 5),
      centre: pixel(info.width / 2, info.height / 2),
    };
    return { faces: [{ embedding }] };
  });
  await expect(service.search(workflow as never, rate as never, id, token, image)).resolves.toBeDefined();
  expect(sent.width).toBe(800 + 2 * 400);
  expect(sent.height).toBe(600 + 2 * 400);
  expect(sent.corner).toBeLessThan(20);
  expect(sent.centre).toBeGreaterThan(235);
});

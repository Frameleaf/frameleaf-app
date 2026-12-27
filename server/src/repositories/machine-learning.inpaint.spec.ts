import { defaults } from 'src/config.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  FRAMELEAF_CLOUD_ENDPOINT,
  INPAINT_MODEL_NAME,
  InpaintUnavailableError,
  MachineLearningRepository,
} from 'src/repositories/machine-learning.repository.js';

const local = 'http://frameleaf-machine-learning:3003';
const repo = (url = local) => {
  const sut = new MachineLearningRepository(LoggingRepository.create());
  sut.setup({ ...defaults.machineLearning, urls: [url] });
  return sut;
};
afterEach(() => vi.unstubAllGlobals());

describe('inpaintLocal (Clean Up Remove fills)', () => {
  it('sends the image and its mask to one local worker as the inpaint task', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ inpaint: { png: Buffer.from('png').toString('base64'), width: 4, height: 3 } }),
      );
    vi.stubGlobal('fetch', fetch);
    expect(await repo().inpaintLocal(Buffer.from('image'), Buffer.from('mask'))).toEqual(Buffer.from('png'));
    expect(String(fetch.mock.calls[0][0])).toBe(`${local}/predict`);
    const request = fetch.mock.calls[0][1];
    expect(request.redirect).toBe('error');
    expect(JSON.parse(request.body.get('entries'))).toEqual({
      inpaint: { visual: { modelName: INPAINT_MODEL_NAME, options: {} } },
    });
    expect(Buffer.from(await request.body.get('mask').arrayBuffer()).toString()).toBe('mask');
  });

  it.each([404, 422, 503])('reports a worker without an inpainting model (%s) as unavailable', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('no', { status })));
    await expect(repo().inpaintLocal(Buffer.alloc(1), Buffer.alloc(1))).rejects.toBeInstanceOf(InpaintUnavailableError);
  });

  it('never sends media to Frameleaf Cloud or a frameleaf host', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(repo(FRAMELEAF_CLOUD_ENDPOINT.url).inpaintLocal(Buffer.alloc(1), Buffer.alloc(1))).rejects.toThrow();
    await expect(repo('https://ml.frameleaf.cloud').inpaintLocal(Buffer.alloc(1), Buffer.alloc(1))).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a malformed answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ inpaint: { png: '!!', width: 0, height: 1 } })));
    await expect(repo().inpaintLocal(Buffer.alloc(1), Buffer.alloc(1))).rejects.toThrow();
  });
});

describe('isInpaintHighReady', () => {
  const answering = (task: object | undefined) => {
    const fetch = vi
      .fn()
      .mockImplementation((url: URL) =>
        Promise.resolve(
          url.href.endsWith('/capabilities')
            ? Response.json({ tasks: { ...(task && { objectclear: task }), other: { shape: 1 } } })
            : Response.json({ inpaint: { png: 'AAAA', width: 64, height: 64 } }),
        ),
      );
    vi.stubGlobal('fetch', fetch);
    return () => fetch.mock.calls.filter(([url]) => url.href.endsWith('/predict')).length;
  };

  it('is ready only with the graphics card and the files', async () => {
    const warmUps = answering({ available: true, ready: true, reason: null });
    expect(await repo().isInpaintHighReady()).toBe(true);
    expect(warmUps()).toBe(0);
  });

  it('starts one download, and is not ready meanwhile', async () => {
    const warmUps = answering({ available: true, ready: false, reason: null });
    const sut = repo();
    expect(await Promise.all([sut.isInpaintHighReady(), sut.isInpaintHighReady()])).toEqual([false, false]);
    await vi.waitFor(() => expect(warmUps()).toBe(1));
  });

  it('waits an hour after a failed load, even when the files are there by then', async () => {
    let ready = false;
    const fetch = vi
      .fn()
      .mockImplementation((url: URL) =>
        Promise.resolve(
          url.href.endsWith('/capabilities')
            ? Response.json({ tasks: { objectclear: { available: true, ready, reason: null } } })
            : new Response('load failed', { status: 500 }),
        ),
      );
    vi.stubGlobal('fetch', fetch);
    const warmUps = () => fetch.mock.calls.filter(([url]) => url.href.endsWith('/predict')).length;
    const sut = repo();
    const internals = sut as unknown as { inpaintHighWarmUp?: Promise<void> };
    await sut.isInpaintHighReady();
    await internals.inpaintHighWarmUp;
    ready = true;
    expect(await sut.isInpaintHighReady()).toBe(false);
    ready = false;
    expect(internals.inpaintHighWarmUp).toBeUndefined();
    expect(warmUps()).toBe(1);
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60 * 1000);
    await sut.isInpaintHighReady();
    await internals.inpaintHighWarmUp;
    later.mockRestore();
    expect(warmUps()).toBe(2);
  });

  it.each([undefined, { available: false, ready: false, reason: 'no-gpu' }])(
    'leaves a worker without it alone (%j)',
    async (task) => {
      const warmUps = answering(task);
      expect(await repo().isInpaintHighReady()).toBe(false);
      expect(warmUps()).toBe(0);
    },
  );
});

import { defaults } from 'src/config.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  FRAMELEAF_CLOUD_ENDPOINT,
  GenerativeEditUnavailableError,
  MachineLearningRepository,
} from 'src/repositories/machine-learning.repository.js';

const local = 'http://frameleaf-machine-learning:3003';
const repo = (url = local) => {
  const sut = new MachineLearningRepository(LoggingRepository.create());
  sut.setup({ ...defaults.machineLearning, urls: [url] });
  return sut;
};
const request = { params: { mode: 'instruct', prompt: 'Remove the cars', seed: 1 }, image: Buffer.from('image') };
afterEach(() => vi.unstubAllGlobals());

describe('generativeEditLocal (FL-871)', () => {
  it('sends the photo and the params to the local worker and reads its PNG back', async () => {
    const fetch = vi.fn().mockResolvedValue(
      Response.json({
        png: Buffer.from('png').toString('base64'),
        width: 4,
        height: 3,
        seed: 1,
        model: 'qwen-image-2.1',
      }),
    );
    vi.stubGlobal('fetch', fetch);

    const result = await repo().generativeEditLocal({ ...request, mask: Buffer.from('mask') });

    expect(result).toEqual({ png: Buffer.from('png'), width: 4, height: 3, seed: 1, model: 'qwen-image-2.1' });
    expect(String(fetch.mock.calls[0][0])).toBe(`${local}/generative-edit`);
    const sent = fetch.mock.calls[0][1];
    expect(sent.redirect).toBe('error');
    expect(JSON.parse(sent.body.get('params'))).toEqual(request.params);
    expect(Buffer.from(await sent.body.get('mask').arrayBuffer()).toString()).toBe('mask');
    expect(sent.body.has('reference')).toBe(false);
  });

  it.each([404, 422, 503])('reports a worker that cannot make generative edits (%s) as unavailable', async (status) => {
    const body = { detail: 'generative_edit_unavailable', reason: 'below-vram-floor' };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status })));
    const error = await repo()
      .generativeEditLocal(request)
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(GenerativeEditUnavailableError);
    expect((error as GenerativeEditUnavailableError).reason).toBe('below-vram-floor');
  });

  it('never sends a photo to Frameleaf Cloud or a frameleaf host', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(repo(FRAMELEAF_CLOUD_ENDPOINT.url).generativeEditLocal(request)).rejects.toThrow();
    await expect(repo('https://ml.frameleaf.cloud').generativeEditLocal(request)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('says plainly when the worker does not answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    const error = await repo()
      .generativeEditLocal(request)
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(GenerativeEditUnavailableError);
    expect((error as GenerativeEditUnavailableError).reason).toBe('unreachable');
  });

  it('refuses a malformed answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ png: '', width: 0, height: 1 })));
    await expect(repo().generativeEditLocal(request)).rejects.toThrow();
  });
});

describe('generativeEditStatusLocal (FL-871)', () => {
  it("reads the worker's own report of the generative-edit task", async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ tasks: { 'generative-edit': { available: false, reason: 'below-vram-floor' } } }),
        ),
    );
    expect(await repo().generativeEditStatusLocal()).toEqual({ available: false, reason: 'below-vram-floor' });
  });

  it('says an older worker without the task does not support it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ workloads: ['face'] })));
    expect(await repo().generativeEditStatusLocal()).toEqual({ available: false, reason: 'not-supported' });
  });

  it('says a worker that does not answer is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    expect(await repo().generativeEditStatusLocal()).toEqual({ available: false, reason: 'unreachable' });
  });

  it('never asks Frameleaf Cloud', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await repo(FRAMELEAF_CLOUD_ENDPOINT.url).generativeEditStatusLocal()).toEqual({
      available: false,
      reason: 'no-local-worker',
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

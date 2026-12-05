import { toastManager } from '@frameleaf/ui';
import {
  addToLibrary,
  addToLibraryWithFeedback,
  linkAddOffer,
  linkSource,
  outcomeMessage,
  signInToAddHref,
} from '$lib/frameleaf/add-to-library';

const response = (added: number, already = 0, notAdded = 0) => ({
  added: Array.from({ length: added }, (_, index) => ({ sourceId: `s${index}`, assetId: `c${index}` })),
  alreadyInLibrary: Array.from({ length: already }, (_, index) => `a${index}`),
  notAdded: Array.from({ length: notAdded }, (_, index) => `n${index}`),
});

/** What the SDK throws for a refusal: the status and the server's message. */
const refusal = (status: number, message: string) => Object.assign(new Error(message), { status, data: { message } });

/** Echoes the key and its count, so a test reads which messages were put together. */
const echo = ((key: string, options?: { values?: { count?: number } }) =>
  options?.values?.count === undefined ? key : `${key}:${options.values.count}`) as never;

describe('linkAddOffer', () => {
  const link = { allowDownload: true, password: null, webSizeOnly: false, userId: 'owner' };

  it('offers the button to a signed-in visitor and sign-in to anyone else', () => {
    expect(linkAddOffer(link, 'me')).toBe('add');
    expect(linkAddOffer(link, undefined)).toBe('sign-in');
  });

  it('says why to a signed-in visitor when downloads are off, and nothing to a stranger', () => {
    expect(linkAddOffer({ ...link, allowDownload: false }, 'me')).toBe('downloads-off');
    expect(linkAddOffer({ ...link, allowDownload: false }, undefined)).toBe('none');
  });

  it('offers nothing to the owner, or on a link the server never copies from', () => {
    expect(linkAddOffer(link, 'owner')).toBe('none');
    expect(linkAddOffer({ ...link, password: '********' }, 'me')).toBe('none');
    expect(linkAddOffer({ ...link, webSizeOnly: true }, 'me')).toBe('none');
  });
});

describe('linkSource', () => {
  it('names a link by its slug when it has one, otherwise by its key', () => {
    expect(linkSource({ key: 'k', slug: 'trip' })).toEqual({ sharedLinkSlug: 'trip' });
    expect(linkSource({ key: 'k', slug: null })).toEqual({ sharedLinkKey: 'k' });
  });
});

describe('signInToAddHref', () => {
  it('comes back to the link after signing in', () => {
    expect(signInToAddHref(new URL('https://photos.test/s/trip?x=1'))).toBe(
      `/auth/login?continue=${encodeURIComponent('/s/trip?x=1')}`,
    );
  });
});

describe('addToLibrary', () => {
  it('sends the items with the link they were seen through', async () => {
    const copy = vi.fn().mockResolvedValue(response(2, 1));
    await expect(addToLibrary(['a', 'b', 'c'], { sharedLinkSlug: 'trip' }, copy)).resolves.toEqual({
      kind: 'done',
      added: 2,
      already: 1,
      notAdded: 0,
    });
    expect(copy).toHaveBeenCalledWith({ assetCopyToLibraryDto: { assetIds: ['a', 'b', 'c'], sharedLinkSlug: 'trip' } });
  });

  it('tells a full library apart from any other refusal', async () => {
    const full = vi.fn().mockRejectedValue(refusal(400, 'There is not enough space in your library for these items'));
    await expect(addToLibrary(['a'], {}, full)).resolves.toEqual({ kind: 'no-space' });
    const forbidden = vi.fn().mockRejectedValue(refusal(403, 'This link does not allow saving its items'));
    await expect(addToLibrary(['a'], {}, forbidden)).resolves.toEqual({ kind: 'failed' });
    const offline = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(addToLibrary(['a'], {}, offline)).resolves.toEqual({ kind: 'failed' });
  });
});

describe('outcomeMessage', () => {
  it('puts together what was added, what was there already and what was left out', () => {
    expect(outcomeMessage({ kind: 'done', added: 3, already: 0, notAdded: 0 }, echo)).toBe(
      'frameleaf_add_to_library_added:3',
    );
    expect(outcomeMessage({ kind: 'done', added: 2, already: 1, notAdded: 0 }, echo)).toBe(
      'frameleaf_add_to_library_added:2 frameleaf_add_to_library_already_some:1',
    );
    expect(outcomeMessage({ kind: 'done', added: 0, already: 2, notAdded: 0 }, echo)).toBe(
      'frameleaf_add_to_library_already_all:2',
    );
    expect(outcomeMessage({ kind: 'done', added: 1, already: 0, notAdded: 1 }, echo)).toBe(
      'frameleaf_add_to_library_added:1 frameleaf_add_to_library_not_added:1',
    );
    expect(outcomeMessage({ kind: 'no-space' }, echo)).toBe('frameleaf_add_to_library_no_space');
    expect(outcomeMessage({ kind: 'failed' }, echo)).toBe('frameleaf_add_to_library_failed');
  });
});

describe('addToLibraryWithFeedback', () => {
  beforeEach(() => vi.spyOn(toastManager, 'open').mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it('offers Show in my library once something was added', async () => {
    const show = vi.spyOn(toastManager, 'show').mockImplementation(() => {});
    const copy = vi.fn().mockResolvedValue(response(2));
    const open = vi.fn();
    await addToLibraryWithFeedback(['a', 'b', 'a'], {}, { copy, show: open });
    expect(copy).toHaveBeenCalledWith({ assetCopyToLibraryDto: { assetIds: ['a', 'b'] } });
    // the progress toast, then the result with its button
    const result = show.mock.calls.at(-1)?.[0] as { button?: { onclick: () => void } };
    expect(result.button).toBeDefined();
    result.button?.onclick();
    expect(open).toHaveBeenCalledOnce();
  });

  it('only informs when everything was already there', async () => {
    vi.spyOn(toastManager, 'show').mockImplementation(() => {});
    const info = vi.spyOn(toastManager, 'info').mockImplementation(() => {});
    await addToLibraryWithFeedback(['a'], {}, { copy: vi.fn().mockResolvedValue(response(0, 1)) });
    expect(info).toHaveBeenCalledOnce();
  });

  it('offers Try again after a failure, which sends the same items again', async () => {
    const show = vi.spyOn(toastManager, 'show').mockImplementation(() => {});
    const copy = vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValue(response(1));
    await expect(addToLibraryWithFeedback(['a'], { sharedLinkKey: 'k' }, { copy })).resolves.toEqual({
      kind: 'failed',
    });
    const failure = show.mock.calls.at(-1)?.[0] as { button?: { onclick: () => unknown } };
    await failure.button?.onclick();
    expect(copy).toHaveBeenCalledTimes(2);
    expect(copy).toHaveBeenLastCalledWith({ assetCopyToLibraryDto: { assetIds: ['a'], sharedLinkKey: 'k' } });
  });

  it('warns when the library is full', async () => {
    vi.spyOn(toastManager, 'show').mockImplementation(() => {});
    const warning = vi.spyOn(toastManager, 'warning').mockImplementation(() => {});
    const copy = vi.fn().mockRejectedValue(refusal(400, 'There is not enough space in your library for these items'));
    await expect(addToLibraryWithFeedback(['a'], {}, { copy })).resolves.toEqual({ kind: 'no-space' });
    expect(warning).toHaveBeenCalledOnce();
  });

  it('sends nothing for an empty selection', async () => {
    const copy = vi.fn();
    await expect(addToLibraryWithFeedback([], {}, { copy })).resolves.toBeUndefined();
    expect(copy).not.toHaveBeenCalled();
  });
});

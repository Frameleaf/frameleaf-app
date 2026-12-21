import { fireEvent, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sharedLinkFactory } from '$lib/../test-data/factories/shared-link-factory';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { uploadThroughLink } from '$lib/frameleaf/upload-link';
import en from '../../../../../i18n/en.json';
import UploadLinkVisitor from './UploadLinkVisitor.svelte';

vi.mock('$lib/frameleaf/upload-link', () => ({ uploadThroughLink: vi.fn() }));

const copy = en.frameleaf_upload_link;
const DAY = 24 * 60 * 60 * 1000;

const link = (overrides: Record<string, unknown> = {}) =>
  sharedLinkFactory.build({
    assets: [],
    album: undefined,
    albumName: 'Grandpa’s 80th',
    owner: { name: 'Taylor' },
    uploadOnly: true,
    askUploaderName: true,
    uploadLimit: 200,
    uploadCount: 3,
    expiresAt: new Date(Date.now() + 7 * DAY).toISOString(),
    ...overrides,
  });

const fill = (text: string, values: Record<string, string | number>) => {
  let result = text;
  for (const [key, value] of Object.entries(values)) {
    result = result.replaceAll(`{${key}}`, () => String(value));
  }
  return result;
};

const pick = async (files: File[]) => {
  const input = document.querySelector('input[type=file]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  await fireEvent.change(input);
};

const photo = (name = 'a.jpg') => new File(['x'], name, { type: 'image/jpeg' });

beforeEach(() => {
  vi.clearAllMocks();
  addMessages('dev', en);
  void sdkMock;
});

describe('UploadLinkVisitor (FL-887)', () => {
  it('shows only the album name and who asked, with the name prompt and the picker', () => {
    render(UploadLinkVisitor, { props: { sharedLink: link(), key: 'k' } });

    expect(screen.getByRole('heading', { name: fill(copy.visitor_title, { album: 'Grandpa’s 80th' }) })).toBeVisible();
    expect(screen.getByText(fill(copy.visitor_by, { owner: 'Taylor' }))).toBeVisible();
    expect(screen.getByLabelText(copy.visitor_name)).toBeVisible();
    expect(screen.getByRole('button', { name: copy.visitor_choose })).toBeVisible();
    // FL-2251: the people the album is shared with see the upload too, so the page never says only the owner does.
    expect(screen.getByText(fill(copy.visitor_audience, { owner: 'Taylor', album: 'Grandpa’s 80th' }))).toBeVisible();
    expect(screen.getByText(/Taylor and the people Taylor shares Grandpa’s 80th with/)).toBeVisible();
    expect(screen.queryByText(/^Only Taylor/)).toBeNull();
    // nothing from the album: the brand in the header is the only picture on the page
    expect(document.querySelectorAll('.ul-card img')).toHaveLength(0);
  });

  it('asks for the name before sending when the link wants one', async () => {
    render(UploadLinkVisitor, { props: { sharedLink: link(), key: 'k' } });
    await pick([photo()]);

    expect(screen.getByText(copy.visitor_name_needed)).toBeVisible();
    expect(uploadThroughLink).not.toHaveBeenCalled();
  });

  it('sends with the name and thanks the visitor', async () => {
    vi.mocked(uploadThroughLink).mockResolvedValue({ sent: 2, failed: [], full: false, expired: false });
    render(UploadLinkVisitor, { props: { sharedLink: link(), key: 'k' } });

    await fireEvent.input(screen.getByLabelText(copy.visitor_name), { target: { value: ' Ruth ' } });
    await pick([photo('a.jpg'), photo('b.jpg')]);

    expect(uploadThroughLink).toHaveBeenCalledWith(
      [expect.any(File), expect.any(File)],
      expect.objectContaining({ key: 'k', uploaderName: 'Ruth' }),
    );
    expect(await screen.findByRole('heading', { name: fill(copy.visitor_done, { name: 'Ruth' }) })).toBeVisible();
    expect(screen.getByRole('button', { name: copy.visitor_more })).toBeVisible();
  });

  it('sends no name when the link does not ask for one', async () => {
    vi.mocked(uploadThroughLink).mockResolvedValue({ sent: 1, failed: [], full: false, expired: false });
    render(UploadLinkVisitor, { props: { sharedLink: link({ askUploaderName: false }), key: 'k' } });

    expect(screen.queryByLabelText(copy.visitor_name)).toBeNull();
    await pick([photo()]);

    expect(uploadThroughLink).toHaveBeenCalledWith(
      [expect.any(File)],
      expect.objectContaining({ uploaderName: undefined }),
    );
    expect(await screen.findByRole('heading', { name: copy.visitor_done_no_name })).toBeVisible();
  });

  it('says which did not send and tries those again', async () => {
    const failed = photo('b.jpg');
    vi.mocked(uploadThroughLink).mockResolvedValueOnce({ sent: 1, failed: [failed], full: false, expired: false });
    render(UploadLinkVisitor, { props: { sharedLink: link({ askUploaderName: false }), key: 'k' } });
    await pick([photo('a.jpg'), failed]);

    expect(await screen.findByText(copy.visitor_error)).toBeVisible();
    vi.mocked(uploadThroughLink).mockResolvedValueOnce({ sent: 1, failed: [], full: false, expired: false });
    await fireEvent.click(screen.getByRole('button', { name: copy.retry }));
    expect(uploadThroughLink).toHaveBeenLastCalledWith([failed], expect.anything());
  });

  it('says when the link is full, on arrival and once it fills up', async () => {
    const full = render(UploadLinkVisitor, { props: { sharedLink: link({ uploadCount: 200 }), key: 'k' } });
    expect(screen.getByRole('heading', { name: copy.visitor_full })).toBeVisible();
    expect(screen.queryByRole('button', { name: copy.visitor_choose })).toBeNull();
    full.unmount();

    vi.mocked(uploadThroughLink).mockResolvedValue({ sent: 0, failed: [], full: true, expired: false });
    render(UploadLinkVisitor, { props: { sharedLink: link({ askUploaderName: false }), key: 'k' } });
    await pick([photo()]);
    expect(await screen.findByRole('heading', { name: copy.visitor_full })).toBeVisible();
  });

  it('says when the link has ended', async () => {
    render(UploadLinkVisitor, {
      props: { sharedLink: link({ expiresAt: new Date(Date.now() - DAY).toISOString() }), key: 'k' },
    });
    expect(screen.getByRole('heading', { name: copy.visitor_expired })).toBeVisible();
    expect(screen.getByText(/Ask Taylor for a new link/)).toBeVisible();
  });
});

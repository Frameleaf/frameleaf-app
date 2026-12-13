import { fireEvent, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import en from '../../../../../../../i18n/en.json';
import AfterUpdate from './AfterUpdate.svelte';
import { afterUpdateDismissalId, afterUpdateState, checkedRecently } from './after-update';

const finding = (reason: string, patch = {}) => ({
  reason,
  path: null,
  name: null,
  before: null,
  after: null,
  beforeAt: null,
  afterAt: null,
  ...patch,
});
const drive = finding('drive-missing', { path: '/mnt/usb', name: 'Family archive', before: 3648 });
const check = (patch = {}) =>
  ({
    state: 'ok',
    checking: false,
    reason: null,
    checkedAt: '2026-12-12T10:00:00.000Z',
    fromVersion: '1.3.11',
    toVersion: '1.3.12',
    findings: [],
    assetsBefore: 600,
    assetsAfter: 600,
    checked: { photos: 590, videos: 10, newestAt: '2026-12-11T10:00:00.000Z', folders: ['Family archive'] },
    counts: [],
    ...patch,
  }) as never;

describe('After the update (FL-2032)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => vi.resetAllMocks());

  it('says everything is where it was, and what was checked', async () => {
    sdkMock.getUpgradeCheck.mockResolvedValue(check());
    render(AfterUpdate);
    expect(
      await screen.findByRole('heading', { name: 'Everything is where it was before Frameleaf 1.3.12' }),
    ).toBeInTheDocument();
    expect(screen.getByText('590')).toBeInTheDocument();
    expect(screen.getByText('Family archive')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument();
  });

  it('names the one drive that is missing, and checks again once it is back', async () => {
    sdkMock.getUpgradeCheck.mockResolvedValue(check({ state: 'attention', findings: [drive] }));
    sdkMock.repeatUpgradeCheck.mockResolvedValue(check());
    render(AfterUpdate);
    expect(
      await screen.findByRole('heading', { name: '“Family archive” can’t be reached since Frameleaf 1.3.12' }),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(
      await screen.findByRole('heading', { name: 'Everything is where it was before Frameleaf 1.3.12' }),
    ).toBeInTheDocument();
  });

  it('lists several differences, each in words', async () => {
    sdkMock.getUpgradeCheck.mockResolvedValue(
      check({
        state: 'attention',
        findings: [
          drive,
          finding('photos-fewer', { before: 600, after: 500 }),
          finding('folder-empty', { path: '/mnt/usb/2023', before: 250, after: 0 }),
          finding('newest-earlier', { beforeAt: '2026-12-11T10:00:00.000Z' }),
        ],
      }),
    );
    render(AfterUpdate);
    expect(
      await screen.findByRole('heading', { name: 'Some things look different since Frameleaf 1.3.12' }),
    ).toBeInTheDocument();
    expect(screen.getByText('100 photos and videos aren’t showing')).toBeInTheDocument();
    expect(screen.getByText('600 before the update, 500 now.')).toBeInTheDocument();
    expect(screen.getByText('“2023” looks empty')).toBeInTheDocument();
    expect(screen.getByText(/Now there are no photos or videos\.$/)).toBeInTheDocument();
  });

  it('works out what to say, for how long, and the id a dismissal is kept under', () => {
    const state = (patch: object) => afterUpdateState(check(patch));
    expect(state({ checking: true })).toBe('checking');
    expect(state({ state: 'none' })).toBe('none');
    expect(state({ state: 'attention', findings: [drive] })).toBe('drive');
    expect(state({ state: 'attention', findings: [drive, drive] })).toBe('different');
    const now = Date.parse('2026-12-12T00:00:00Z');
    expect(checkedRecently('2026-12-06T00:00:00Z', now)).toBe(true);
    expect(checkedRecently('2026-12-01T00:00:00Z', now)).toBe(false);
    expect(checkedRecently(null, now)).toBe(false);
    expect(afterUpdateDismissalId('v1.3.12')).toMatch(/^[a-z0-9:-]{1,64}$/);
  });
});

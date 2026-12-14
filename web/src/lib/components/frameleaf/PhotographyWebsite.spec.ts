import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeNavigate, goto } from '$app/navigation';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { loadBrand } from '$lib/frameleaf/photography/api';
import { siteRequest } from '$lib/frameleaf/photography/workflow-api';
import PhotographyWebsite from './PhotographyWebsite.svelte';

vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn() }));
vi.mock('$lib/frameleaf/photography/api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/photography/api')>()),
  loadBrand: vi.fn(),
}));
vi.mock('$lib/frameleaf/photography/workflow-api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/photography/workflow-api')>()),
  siteRequest: vi.fn(),
  workflowRequest: vi.fn(),
}));

const site = {
  enabled: false,
  template: 'editorial',
  colours: 'brand',
  coverFocal: 50,
  cover: null,
  sections: [{ id: 'cover', on: true }],
  title: 'Cedar & Light',
  about: '',
  contact: '',
  collections: [],
  packages: [],
  testimonials: [],
  faq: [],
  trustedBy: [],
  booking: true,
  bookingAfter: 'services',
  slug: 'cedar-and-light',
  domain: '',
  seoTitle: '',
  seoDescription: '',
};

beforeAll(() => addMessages('dev', en));
beforeEach(() => {
  vi.mocked(siteRequest).mockResolvedValue({
    revision: 's1',
    site,
    url: 'https://x/studio/cedar',
    inquiries: [],
  } as never);
  vi.mocked(loadBrand).mockResolvedValue({ revision: 'b1', brand: { name: 'Cedar & Light' } } as never);
  sdkMock.photographyBookingTypes.mockResolvedValue({ types: [] });
});

it('lists Booking after Services, moves it, and says when it stays hidden (FL-1606)', async () => {
  vi.mocked(siteRequest).mockResolvedValue({
    revision: 's1',
    site: { ...site, sections: ['cover', 'services', 'inquiry'].map((id) => ({ id, on: true })) },
    url: 'https://x/studio/cedar',
    inquiries: [],
  } as never);
  render(PhotographyWebsite, { shoots: [] });
  await fireEvent.click(await screen.findByRole('tab', { name: 'Sections' }));
  const rows = screen.getAllByRole('switch', { name: /^Show / }).map((item) => item.getAttribute('aria-label'));
  expect(rows).toEqual(['Show Cover', 'Show Services and packages', 'Show Booking', 'Show Inquiry form']);
  expect(screen.getByText('Booking stays hidden until you add a booking type in Bookings.')).toBeInTheDocument();
  await fireEvent.click(screen.getByRole('button', { name: 'Move Booking up' }));
  expect(screen.getAllByRole('switch', { name: /^Show / }).map((item) => item.getAttribute('aria-label'))).toEqual([
    'Show Cover',
    'Show Booking',
    'Show Services and packages',
    'Show Inquiry form',
  ]);
  await fireEvent.click(screen.getByRole('switch', { name: 'Show Booking' }));
  expect(screen.queryByText(/Booking stays hidden/)).not.toBeInTheDocument();
});

it('puts Publish, the save state and Save website in the page header when there is one', async () => {
  const header = document.createElement('div');
  document.body.append(header);
  render(PhotographyWebsite, { shoots: [], headerActions: header });
  expect(await within(header).findByRole('switch', { name: 'Publish studio website' })).toBeInTheDocument();
  expect(within(header).getByRole('button', { name: 'Save website' })).toBeInTheDocument();
  header.remove();
});

it('keeps them on the page without a header', async () => {
  render(PhotographyWebsite, { shoots: [] });
  expect(await screen.findByRole('switch', { name: 'Publish studio website' })).toBeInTheDocument();
});

it('asks before a notification or another page takes unsaved edits with it (FL-2116)', async () => {
  vi.mocked(beforeNavigate).mockClear();
  vi.mocked(siteRequest).mockResolvedValue({
    revision: 's1',
    site: { ...site, sections: ['cover', 'services'].map((id) => ({ id, on: true })) },
    url: 'https://x/studio/cedar',
    inquiries: [],
  } as never);
  render(PhotographyWebsite, { shoots: [] });
  const to = { url: new URL('https://x/photography?section=inquiries') };
  const leave = () => {
    const cancel = vi.fn();
    vi.mocked(beforeNavigate).mock.lastCall![0]({ cancel, to, type: 'goto' } as never);
    return cancel;
  };
  await fireEvent.click(await screen.findByRole('tab', { name: 'Sections' }));
  expect(leave()).not.toHaveBeenCalled();
  const close = () => fireEvent(window, new Event('beforeunload', { cancelable: true }));
  expect(await close()).toBe(true);

  await fireEvent.click(screen.getByRole('switch', { name: 'Show Booking' }));
  expect(await close()).toBe(false);
  vi.mocked(confirmFrameleaf).mockResolvedValueOnce(false);
  expect(leave()).toHaveBeenCalled();
  await waitFor(() => expect(confirmFrameleaf).toHaveBeenCalledTimes(1));
  expect(goto).not.toHaveBeenCalled();

  vi.mocked(confirmFrameleaf).mockResolvedValueOnce(true);
  expect(leave()).toHaveBeenCalled();
  await waitFor(() => expect(goto).toHaveBeenCalledWith(to.url));
});

import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import { siteRequest, type SiteInquiry } from '$lib/frameleaf/photography/workflow-api';
import PhotographyInquiries from './PhotographyInquiries.svelte';

const events = vi.hoisted(() => ({ arrive: undefined as undefined | (() => void), off: vi.fn() }));
vi.mock('$lib/stores/websocket', () => ({
  websocketEvents: {
    on: (_: string, callback: () => void) => {
      events.arrive = callback;
      return events.off;
    },
  },
}));
vi.mock('$lib/frameleaf/photography/workflow-api', async (original) => ({
  ...(await original<typeof import('$lib/frameleaf/photography/workflow-api')>()),
  siteRequest: vi.fn(),
}));

const inquiry = (patch: Partial<SiteInquiry> = {}): SiteInquiry => ({
  id: 'one',
  createdAt: '2026-12-10T18:00:00.000Z',
  kind: 'inquiry',
  name: 'Sam Rivera',
  email: 'sam@example.com',
  date: '2027-06-05',
  type: 'Wedding',
  message: 'Are you free in June?',
  ...patch,
});
const answer = (inquiries: SiteInquiry[]) => vi.mocked(siteRequest).mockResolvedValue({ inquiries } as never);

describe('PhotographyInquiries (FL-2116)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => vi.clearAllMocks());

  it('lists messages and gallery link requests with a way to answer each', async () => {
    const request = inquiry({ id: 'two', kind: 'gallery-link', name: '', email: 'ana@example.com', message: '' });
    answer([request, inquiry()]);
    render(PhotographyInquiries);
    const [link, message] = await screen.findAllByRole('listitem');
    expect(within(link).getByText('Gallery link requested')).toBeInTheDocument();
    expect(within(link).getByRole('link', { name: 'ana@example.com' })).toHaveAttribute(
      'href',
      'mailto:ana@example.com',
    );
    expect(within(link).getByText(en.frameleaf_clients_inquiries_gallery_link_hint)).toBeInTheDocument();
    expect(within(message).getByText('Sam Rivera')).toBeInTheDocument();
    expect(within(message).getByText('Wedding · Jun 5, 2027')).toBeInTheDocument();
    expect(within(message).getByText('Are you free in June?')).toBeInTheDocument();
  });

  it('says when there are none, and shows a new one when its notification arrives', async () => {
    answer([]);
    const { unmount } = render(PhotographyInquiries);
    expect(await screen.findByText('Nothing here yet')).toBeInTheDocument();
    answer([inquiry()]);
    events.arrive?.();
    expect(await screen.findByText('Are you free in June?')).toBeInTheDocument();
    unmount();
    expect(events.off).toHaveBeenCalled();
  });

  it('offers to try again when they did not load', async () => {
    vi.mocked(siteRequest).mockRejectedValueOnce(new Error('offline'));
    render(PhotographyInquiries);
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load this just now.');
    answer([inquiry()]);
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Sam Rivera')).toBeInTheDocument();
  });
});

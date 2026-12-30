import { render, waitFor } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { publicStudio } from '$lib/frameleaf/photography/workflow-api';
import PhotographyStudio from './PhotographyStudio.svelte';

vi.mock('$lib/frameleaf/photography/workflow-api', async (original) => ({
  ...(await original<object>()),
  publicStudio: vi.fn(),
}));
vi.mock('$lib/components/frameleaf/StudioSite.svelte', async () => ({
  default: (await import('@test-data/frameleaf/EmptyStub.svelte')).default,
}));

it('names the browser tab after the studio, not the app (FL-2512)', async () => {
  sdkMock.photographyPublicBookingTypes.mockResolvedValue({ types: [] });
  vi.mocked(publicStudio).mockResolvedValue({ brand: { name: 'Cedar & Light' } } as never);
  render(PhotographyStudio, { site: 'cedar' });
  await waitFor(() => expect(document.title).toBe('Cedar & Light'));
});

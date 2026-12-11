import { fireEvent, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import DevicesSection from './DevicesSection.svelte';

// FL-1906: while the list is read, or when it could not be, the page never says "No signed-in devices".
describe('DevicesSection list states (FL-1906)', () => {
  beforeAll(() => addMessages('dev', en));

  it('shows rows in the list’s shape while the devices load', () => {
    render(DevicesSection, { sessions: [], loading: true });
    expect(screen.getByTestId('frameleaf-list-skeleton')).toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_access_devices_empty)).toBeNull();
  });

  it('says the devices could not be loaded and reads them again from Try again', async () => {
    const onRetry = vi.fn();
    render(DevicesSection, { sessions: [], failed: true, onRetry });
    expect(screen.getByRole('alert')).toHaveTextContent(en.frameleaf_access_devices_load_failed);
    expect(screen.queryByText(en.frameleaf_access_devices_empty)).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_error_retry }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('says there are none only once the list was read', () => {
    render(DevicesSection, { sessions: [] });
    expect(screen.getByTestId('frameleaf-empty-row')).toHaveTextContent(en.frameleaf_access_devices_empty);
  });
});

import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import BulkLocationDialog from './BulkLocationDialog.svelte';

const map = vi.hoisted(() => ({ addClipMapMarker: vi.fn(), centerOn: vi.fn() }));
vi.mock('$lib/components/shared-components/map/Map.svelte', () => ({ default: () => map }));

const banff = { name: 'Banff', admin1name: 'Alberta', latitude: 51.1784, longitude: -115.5708 };
const submit = () => screen.getByRole('button', { name: 'frameleaf_bulk_apply_to' });

describe('BulkLocationDialog (FL-2126)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sdkMock.searchPlaces.mockResolvedValue([banff]);
  });

  it('sets the location of several photos from a place name', async () => {
    const onSubmit = vi.fn();
    render(BulkLocationDialog, { count: 3, onSubmit });

    await fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'banff' } });
    await fireEvent.click(await screen.findByRole('button', { name: /Banff.*Alberta/ }));
    expect(sdkMock.searchPlaces).toHaveBeenCalledWith({ name: 'banff' }, expect.anything());
    expect(screen.getByLabelText('latitude')).toHaveValue('51.1784');
    // the map shows the place up close, not a pin on the whole world
    expect(map.addClipMapMarker).toHaveBeenCalledWith(-115.5708, 51.1784);
    await waitFor(() => expect(map.centerOn).toHaveBeenCalledWith(-115.5708, 51.1784, expect.any(Number)));

    await fireEvent.click(submit());
    expect(onSubmit).toHaveBeenCalledWith({ latitude: 51.1784, longitude: -115.5708 });
  });

  it('takes a point from the map', async () => {
    const onSubmit = vi.fn();
    render(BulkLocationDialog, { count: 3, initialLatitude: 10, initialLongitude: 20, onSubmit });
    await fireEvent.keyDown(screen.getByRole('application'), { key: 'ArrowUp' });
    await fireEvent.click(submit());
    expect(onSubmit).toHaveBeenCalledWith({ latitude: 10.005, longitude: 20 });
  });

  it('says nothing is wrong until something wrong is typed', async () => {
    render(BulkLocationDialog, { count: 3, onSubmit: vi.fn() });
    expect(screen.getByText('frameleaf_bulk_location_hint')).toBeInTheDocument();
    expect(submit()).toBeDisabled();
    expect(screen.getByLabelText('latitude')).toHaveAttribute('aria-invalid', 'false');

    await fireEvent.input(screen.getByLabelText('latitude'), { target: { value: '95' } });
    expect(screen.getByText('frameleaf_bulk_location_latitude_range')).toBeInTheDocument();
    expect(screen.getByLabelText('latitude')).toHaveAttribute('aria-invalid', 'true');
  });

  it('says so when no place has that name, or the search fails', async () => {
    sdkMock.searchPlaces.mockResolvedValueOnce([]);
    render(BulkLocationDialog, { count: 3, onSubmit: vi.fn() });
    await fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'zzz' } });
    await waitFor(() => expect(screen.getByText('frameleaf_map_search_none_title')).toBeInTheDocument());

    sdkMock.searchPlaces.mockRejectedValueOnce(new Error('offline'));
    await fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'banff' } });
    await waitFor(() => expect(screen.getByText('frameleaf_map_search_failed')).toBeInTheDocument());
  });
});

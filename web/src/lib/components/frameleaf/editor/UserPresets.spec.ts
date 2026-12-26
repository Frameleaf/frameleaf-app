import { AssetDevelopPreset, createDevelopPreset, getDevelopPresets, updateDevelopPreset } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { presetSettingsFrom, toPresetDto } from '$lib/frameleaf/photo-tools';
import UserPresets from './UserPresets.svelte';

vi.mock('@frameleaf/sdk', async () => {
  const sdk = await vi.importActual<typeof import('@frameleaf/sdk')>('@frameleaf/sdk');
  return {
    ...sdk,
    getDevelopPresets: vi.fn(),
    createDevelopPreset: vi.fn(),
    updateDevelopPreset: vi.fn(),
    deleteDevelopPreset: vi.fn(),
  };
});

vi.mock('@frameleaf/ui', async () => {
  const actual = await vi.importActual<typeof import('@frameleaf/ui')>('@frameleaf/ui');
  const { default: Icon } = await import('@test-data/components/MockIcon.svelte');
  return {
    ...actual,
    Icon,
    modalManager: { show: vi.fn() },
    toastManager: { primary: vi.fn(), danger: vi.fn() },
  };
});

/** "Your presets" (FL-64): save the current settings, then reapply them to another photo. */
describe('UserPresets', () => {
  const warm = presetSettingsFrom({ temperature: 30, preset: AssetDevelopPreset.Warm });
  const stored = {
    id: '5b1f0c3e-7a2d-4c11-8e0f-2b3c4d5e6f70',
    name: 'Golden hour',
    settings: toPresetDto(warm),
    createdAt: '2026-09-23T08:00:00.000Z',
    updatedAt: '2026-09-23T08:00:00.000Z',
  };

  afterEach(() => vi.clearAllMocks());

  it('says in place that the presets could not be read, without a toast, and tries again (FL-1810)', async () => {
    vi.mocked(getDevelopPresets).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([stored]);
    render(UserPresets, { current: warm, onApply: vi.fn() });
    expect(screen.getByTestId('frameleaf-list-skeleton')).toBeInTheDocument();

    expect(await screen.findByTestId('frameleaf-inline-error')).toHaveTextContent(
      'frameleaf_editor_presets_load_error',
    );
    expect(toastManager.danger).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_error_retry' }));
    expect(await screen.findByText('Golden hour')).toBeInTheDocument();
    expect(screen.queryByTestId('frameleaf-inline-error')).toBeNull();
  });

  it('saves the current settings under a name', async () => {
    vi.mocked(getDevelopPresets).mockResolvedValue([]);
    vi.mocked(createDevelopPreset).mockResolvedValue(stored);
    render(UserPresets, { current: warm, onApply: vi.fn() });
    await waitFor(() => expect(screen.getByText('frameleaf_editor_your_presets_empty')).toBeInTheDocument());

    await fireEvent.input(screen.getByLabelText('frameleaf_editor_preset_name'), {
      target: { value: ' Golden hour ' },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_editor_preset_save' }));

    await waitFor(() =>
      expect(createDevelopPreset).toHaveBeenCalledWith({
        developPresetCreateDto: { name: 'Golden hour', settings: { ...toPresetDto(warm), imported: {} } },
      }),
    );
    expect(await screen.findByRole('button', { name: 'Golden hour' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('reapplies a saved preset to the draft and shows which one is applied', async () => {
    vi.mocked(getDevelopPresets).mockResolvedValue([stored]);
    const onApply = vi.fn();
    render(UserPresets, { current: presetSettingsFrom({}), onApply });

    const button = await screen.findByRole('button', { name: 'Golden hour' });
    expect(button).toHaveAttribute('aria-pressed', 'false');
    await fireEvent.click(button);
    expect(onApply).toHaveBeenCalledWith(warm, {});
  });

  it('applies the settings this editor has no control for, such as Brilliance (FL-304)', async () => {
    const native = { ...stored, settings: { ...toPresetDto(warm), brilliance: 40 } };
    vi.mocked(getDevelopPresets).mockResolvedValue([native]);
    const onApply = vi.fn();
    const { rerender } = render(UserPresets, { current: warm, onApply });

    // the sliders match, the photo's Brilliance does not: the preset is not the one applied
    const button = await screen.findByRole('button', { name: 'Golden hour' });
    expect(button).toHaveAttribute('aria-pressed', 'false');
    await fireEvent.click(button);
    expect(onApply).toHaveBeenCalledWith(warm, { brilliance: 40 });

    await rerender({ current: warm, carried: { version: 1, brilliance: 40 }, onApply });
    expect(button).toHaveAttribute('aria-pressed', 'true');
  });

  it('saves and applies the curve and colours, and leaves the sidecar settings with their photo', async () => {
    const curve = [
      { x: 0, y: 0.1 },
      { x: 1, y: 0.9 },
    ];
    const curved = { ...stored, settings: { ...toPresetDto(warm), imported: { curve } } };
    const lightroom = { Exposure2012: 1 };
    vi.mocked(getDevelopPresets).mockResolvedValue([curved]);
    vi.mocked(updateDevelopPreset).mockResolvedValue(curved);
    const onApply = vi.fn();
    const { rerender } = render(UserPresets, { current: warm, carried: { imported: { lightroom } }, onApply });

    const button = await screen.findByRole('button', { name: 'Golden hour' });
    expect(button).toHaveAttribute('aria-pressed', 'false');
    await fireEvent.click(button);
    expect(onApply).toHaveBeenCalledWith(warm, { imported: { lightroom, curve } });

    // the server may hand the points back with their keys in another order
    const reordered = curve.map(({ x, y }) => ({ y, x }));
    await rerender({ current: warm, carried: { imported: { lightroom, curve: reordered } }, onApply });
    expect(button).toHaveAttribute('aria-pressed', 'true');
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_editor_preset_update' }));
    await waitFor(() =>
      expect(updateDevelopPreset).toHaveBeenCalledWith({
        id: stored.id,
        developPresetUpdateDto: { settings: { ...toPresetDto(warm), imported: { curve: reordered } } },
      }),
    );
  });

  it('replaces a preset with the current settings', async () => {
    vi.mocked(getDevelopPresets).mockResolvedValue([stored]);
    const cooler = presetSettingsFrom({ temperature: -20 });
    vi.mocked(updateDevelopPreset).mockResolvedValue({ ...stored, settings: toPresetDto(cooler) });
    render(UserPresets, { current: cooler, onApply: vi.fn() });

    await fireEvent.click(await screen.findByRole('button', { name: 'frameleaf_editor_preset_update' }));
    await waitFor(() =>
      expect(updateDevelopPreset).toHaveBeenCalledWith({
        id: stored.id,
        developPresetUpdateDto: { settings: { ...toPresetDto(cooler), imported: {} } },
      }),
    );
  });

  it('shows why a save was refused', async () => {
    vi.mocked(getDevelopPresets).mockResolvedValue([]);
    vi.mocked(createDevelopPreset).mockRejectedValue(new Error('A preset with this name already exists'));
    render(UserPresets, { current: warm, onApply: vi.fn() });
    await fireEvent.input(screen.getByLabelText('frameleaf_editor_preset_name'), { target: { value: 'Golden hour' } });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_editor_preset_save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('frameleaf_editor_preset_save_error');
  });
});

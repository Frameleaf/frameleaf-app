import {
  AssetDevelopRevisionKind,
  AssetDevelopRevisionStatus,
  AssetTypeEnum,
  getAssetDevelop,
  LookDesign,
  LookView,
  previewAssetDevelop,
  saveAssetDevelop,
  type AssetDevelopRevisionResponseDto,
  type LookResponse,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { assetFactory } from '@test-data/factories/asset-factory';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import QuickEditor from './QuickEditor.svelte';

// A wide window, read when the editor opens.
vi.hoisted(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('min-width'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { imageCapabilities: { export: [] } } },
}));
vi.mock('@frameleaf/sdk', async () => ({
  ...(await vi.importActual<typeof import('@frameleaf/sdk')>('@frameleaf/sdk')),
  getAssetDevelop: vi.fn(),
  saveAssetDevelop: vi.fn(),
  previewAssetDevelop: vi.fn(),
  getDevelopPresets: vi.fn().mockResolvedValue([]),
  getAssetDevelopExports: vi.fn().mockResolvedValue([]),
}));

const photo = assetFactory.build({
  type: AssetTypeEnum.Image,
  originalFileName: 'IMG_0001.jpg',
  width: 4000,
  height: 3000,
});
const revision = {
  id: 'rev-1',
  assetId: photo.id,
  revision: 1,
  status: AssetDevelopRevisionStatus.Queued,
  kind: AssetDevelopRevisionKind.Recipe,
  progress: 0,
  recipe: { version: 1 },
  createdAt: '2026-12-01T10:00:00.000Z',
} as unknown as AssetDevelopRevisionResponseDto;

const open = async (view: LookView) => {
  authManager.setUser(userAdminFactory.build());
  authManager.setPreferences({
    ...preferencesFactory.build(),
    look: { design: LookDesign.V2, view, used: [] } as unknown as LookResponse,
  });
  const onClose = vi.fn();
  render(QuickEditor, { asset: photo, onClose, onRendered });
  await waitFor(() => expect(getAssetDevelop).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 0));
  return onClose;
};
const button = (name: string) => screen.getByRole('button', { name });
const onRendered = vi.fn();
const tools = () => screen.getAllByRole('tab').map((tab) => tab.dataset.tool);
const saved = () => vi.mocked(saveAssetDevelop).mock.calls[0][0].assetDevelopSaveDto.recipe;

describe('QuickEditor in Frameleaf 2.0', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.mocked(getAssetDevelop).mockResolvedValue({ assetId: photo.id, currentRevisionId: null, revisions: [] });
    vi.mocked(previewAssetDevelop).mockResolvedValue(new Blob(['jpeg']));
    vi.mocked(saveAssetDevelop).mockImplementation(({ assetDevelopSaveDto }) => {
      const made = { ...revision, recipe: assetDevelopSaveDto.recipe };
      vi.mocked(getAssetDevelop).mockResolvedValue({ assetId: photo.id, currentRevisionId: null, revisions: [made] });
      return Promise.resolve(made);
    });
    URL.createObjectURL = vi.fn(() => 'blob:preview');
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => {
    vi.clearAllMocks();
    authManager.reset();
  });

  it('starts Everyday with four sliders, and says how many hidden settings are changed', async () => {
    const onClose = await open(LookView.Everyday);
    expect(tools()).toEqual(['adjust', 'presets', 'crop', 'enhance', 'generate']);
    expect(document.querySelectorAll('.ed-panel .ed-slider')).toHaveLength(4);

    await fireEvent.click(button('frameleaf_edit2_more'));
    await fireEvent.input(screen.getByRole('slider', { name: 'frameleaf_editor_param_highlights' }), {
      target: { value: '20' },
    });
    await fireEvent.click(button('frameleaf_edit2_fewer'));
    expect(button('frameleaf_edit2_more_changed')).toBeInTheDocument();

    await fireEvent.click(button('save'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(saved()).toMatchObject({ highlights: 20 });
  });

  it('keeps every tool in Advanced, with presets and versions beside the photo', async () => {
    await open(LookView.Advanced);
    expect(tools()).toEqual(['adjust', 'crop', 'masks', 'enhance', 'generate']);
    const left = screen.getByRole('complementary', { name: 'frameleaf_edit2_left' });
    expect(left).toHaveTextContent('frameleaf_editor_tool_presets');
    expect(left).toHaveTextContent('frameleaf_editor_tool_versions');
    await fireEvent.click(button('frameleaf_editor_more_actions'));
    for (const name of ['copy_settings', 'paste_settings', 'reset_all', 'open_in_studio']) {
      expect(await screen.findByRole('menuitem', { name: `frameleaf_editor_${name}` })).toBeInTheDocument();
    }
  });

  it('previews and saves a curve and a color mix, and Advanced stays open after saving', async () => {
    const onClose = await open(LookView.Advanced);
    await fireEvent.click(button('frameleaf_edit2_tone_curve'));
    await fireEvent.keyDown(await screen.findByRole('slider', { name: 'frameleaf_develop_curve_midtones' }), {
      key: 'ArrowUp',
      shiftKey: true,
    });
    await fireEvent.click(button('frameleaf_edit2_color_mixer'));
    await fireEvent.click(screen.getByRole('radio', { name: 'frameleaf_edit2_aqua' }));
    await fireEvent.input(screen.getByRole('slider', { name: 'frameleaf_edit2_luminance' }), {
      target: { value: '-30' },
    });
    await waitFor(() => expect(previewAssetDevelop).toHaveBeenCalled(), { timeout: 3000 });
    const { imported } = vi.mocked(previewAssetDevelop).mock.calls.at(-1)![0].assetDevelopPreviewDto.recipe;
    expect(imported?.curve?.find(({ x }) => x === 0.5)?.y).toBe(0.55);
    expect(imported?.hsl?.[4]).toEqual({ hue: 0, saturation: 0, luminance: -30 });

    await fireEvent.click(button('frameleaf_editor_save_version'));
    await waitFor(() => expect(saveAssetDevelop).toHaveBeenCalled());
    expect(saved().imported).toEqual(imported);
    await waitFor(() => expect(button('frameleaf_editor_save_version')).toBeDisabled());
    expect(onClose).not.toHaveBeenCalled();

    // closed before the version is made: the photo still changes in the viewer when it is
    vi.mocked(getAssetDevelop).mockResolvedValue({
      assetId: photo.id,
      currentRevisionId: revision.id,
      revisions: [{ ...revision, status: AssetDevelopRevisionStatus.Rendered, isCurrent: true }],
    });
    await fireEvent.click(button('done'));
    expect(onClose).toHaveBeenCalled();
    await waitFor(() => expect(onRendered).toHaveBeenCalledWith(photo.id), { timeout: 5000 });
  }, 10_000);

  it('resets the curve and color mix with the sliders', async () => {
    await open(LookView.Advanced);
    await fireEvent.click(button('frameleaf_edit2_tone_curve'));
    await fireEvent.click(await screen.findByRole('button', { name: 'frameleaf_develop_curve_soft' }));
    expect(button('frameleaf_editor_save_version')).toBeEnabled();
    await fireEvent.click(button('frameleaf_editor_reset_adjustments'));
    expect(button('frameleaf_editor_save_version')).toBeDisabled();
  });
});

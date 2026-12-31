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
  type AssetDevelopRecipeDto,
  type LookResponse,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { goto } from '$app/navigation';
import { readEditorContinuity, saveEditorContinuity } from '$lib/frameleaf/editor-continuity';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { languageManager } from '$lib/managers/language-manager.svelte';
import EditorViewerHost from '@test-data/components/EditorViewerHost.svelte';
import { deferredPromise } from '@test-data/deferred';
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
  getAssetRotationSuggestion: vi.fn().mockResolvedValue({ suggestion: null }),
  dismissRotationSuggestions: vi.fn().mockResolvedValue({ dismissed: 1 }),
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

const open = async (view: LookView, asset = photo, props: object = {}) => {
  authManager.setUser(userAdminFactory.build());
  authManager.setPreferences({
    ...preferencesFactory.build(),
    look: { design: LookDesign.V2, view, used: [] } as unknown as LookResponse,
  });
  const onClose = vi.fn();
  const onReopen = vi.fn();
  const shown = render(QuickEditor, { asset, onClose, onRendered, onReopen, ...props });
  unmount = shown.unmount;
  await waitFor(() => expect(getAssetDevelop).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 0));
  return onClose;
};
let unmount: () => void;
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
    expect(imported?.curve).toContainEqual({ x: 0.5, y: 0.55 });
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
    await fireEvent.click(screen.getByTitle('frameleaf_editor_cancel_title'));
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

  /** The server writes fields in its own order, and fills in what was left out. */
  const asWritten = (recipe: AssetDevelopRecipeDto) =>
    ({
      ...Object.fromEntries(Object.entries(recipe).reverse()),
      lens: { enabled: false },
    }) as unknown as AssetDevelopRecipeDto;
  const slide = (name: string, value: string) =>
    fireEvent.input(screen.getByRole('slider', { name: `frameleaf_editor_param_${name}` }), { target: { value } });
  const slider = (name: string) =>
    screen.getByRole<HTMLInputElement>('slider', { name: `frameleaf_editor_param_${name}` });
  const save = async (times = 1) => {
    await fireEvent.click(button('frameleaf_editor_save_version'));
    await waitFor(() => expect(saveAssetDevelop).toHaveBeenCalledTimes(times));
    await waitFor(() => expect(button('frameleaf_editor_save_version')).toBeDisabled());
  };
  /** The server's own refusal, as the SDK hands it over. */
  const conflict = async () => {
    const sdk = await vi.importActual<typeof import('@frameleaf/sdk')>('@frameleaf/sdk');
    const refuse = () => Promise.resolve(Response.json({ code: 'develop_current_revision_changed' }, { status: 409 }));
    return sdk
      .saveAssetDevelop({ id: photo.id, assetDevelopSaveDto: { recipe: { version: 1 } } }, { fetch: refuse })
      .catch((error: unknown) => error);
  };
  const external = {
    ...revision,
    id: 'rev-made',
    kind: AssetDevelopRevisionKind.External,
    status: AssetDevelopRevisionStatus.Rendered,
    isCurrent: true,
    hasPreview: true,
    width: 4000,
    height: 3000,
  } as AssetDevelopRevisionResponseDto;

  it.each([
    ['is still being made', AssetDevelopRevisionStatus.Queued, null],
    ['is on show', AssetDevelopRevisionStatus.Rendered, 'rev-1'],
  ])('brings back edits made after a save while that version %s', async (_, status, currentRevisionId) => {
    vi.mocked(saveAssetDevelop).mockImplementation(({ assetDevelopSaveDto }) => {
      const made = { ...revision, recipe: asWritten(assetDevelopSaveDto.recipe) };
      vi.mocked(getAssetDevelop).mockResolvedValue({
        assetId: photo.id,
        currentRevisionId,
        revisions: [{ ...made, status, isCurrent: !!currentRevisionId }],
      });
      return Promise.resolve(made);
    });
    await open(LookView.Advanced);
    await slide('exposure', '1');
    await save();
    await slide('contrast', '25');
    expect(readEditorContinuity(photo.id)).not.toBeNull();
    unmount();

    vi.mocked(getAssetDevelop).mockClear();
    await open(LookView.Advanced);
    expect(slider('exposure')).toHaveValue('1');
    expect(slider('contrast')).toHaveValue('25');
    // one step back is the version that was saved, not the photo before it
    await fireEvent.click(button('undo'));
    expect(slider('exposure')).toHaveValue('1');
    expect(button('frameleaf_editor_save_version')).toBeDisabled();
  });

  it('turns the before and after view off again from More', async () => {
    await open(LookView.Everyday);
    const choose = async () => {
      await fireEvent.click(button('frameleaf_editor_more_actions'));
      await fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'frameleaf_editor_split_view' }));
    };
    await choose();
    expect(screen.getByText('frameleaf_editor_after')).toBeInTheDocument();
    await choose();
    expect(screen.queryByText('frameleaf_editor_after')).not.toBeInTheDocument();
  });

  it('waits for the version just saved before opening Studio', async () => {
    const onClose = await open(LookView.Advanced);
    await slide('exposure', '1');
    await save();
    await fireEvent.click(button('frameleaf_editor_more_actions'));
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'frameleaf_editor_open_in_studio' }));
    expect(goto).not.toHaveBeenCalled();
    vi.mocked(getAssetDevelop).mockResolvedValue({
      assetId: photo.id,
      currentRevisionId: revision.id,
      revisions: [{ ...revision, status: AssetDevelopRevisionStatus.Rendered, isCurrent: true }],
    });
    await waitFor(() => expect(goto).toHaveBeenCalled(), { timeout: 5000 });
    expect(onClose).toHaveBeenCalledWith(true);
  }, 10_000);

  it('gives the stage back when a tool is chosen, or an edit is undone or redone', async () => {
    vi.mocked(getAssetDevelop).mockResolvedValue({
      assetId: photo.id,
      currentRevisionId: revision.id,
      revisions: [{ ...revision, status: AssetDevelopRevisionStatus.Rendered, isCurrent: true, hasPreview: true }],
    });
    await open(LookView.Advanced);
    await slide('exposure', '1');
    const compare = async () => {
      await fireEvent.click(button('frameleaf_editor_compare_with_original'));
      expect(document.querySelector('.ed-restore-stage')).not.toBeNull();
    };
    for (const leave of [
      () => fireEvent.click(document.querySelector('[data-tool="crop"]')!),
      () => fireEvent.click(button('undo')),
      () => fireEvent.click(button('frameleaf_editor_redo')),
    ]) {
      await compare();
      await leave();
      expect(document.querySelector('.ed-restore-stage')).toBeNull();
    }
  });

  it('saves again when its own version came on show between two looks at the server', async () => {
    await open(LookView.Advanced);
    await slide('exposure', '1');
    await save();
    vi.mocked(getAssetDevelop).mockResolvedValue({
      assetId: photo.id,
      currentRevisionId: revision.id,
      revisions: [{ ...revision, status: AssetDevelopRevisionStatus.Rendered, isCurrent: true }],
    });
    await slide('contrast', '25');
    vi.mocked(saveAssetDevelop).mockRejectedValueOnce(await conflict());
    await save(3);
    expect(vi.mocked(saveAssetDevelop).mock.calls[2][0].assetDevelopSaveDto).toMatchObject({
      expectedCurrentRevisionId: revision.id,
      recipe: { contrast: 25 },
    });
  });

  it('has nothing more to save after saving over a version made by Generate', async () => {
    vi.mocked(getAssetDevelop).mockResolvedValue({
      assetId: photo.id,
      currentRevisionId: external.id,
      revisions: [external],
    });
    vi.mocked(saveAssetDevelop).mockImplementation(({ assetDevelopSaveDto }) => {
      const made = { ...revision, revision: 2, recipe: assetDevelopSaveDto.recipe };
      vi.mocked(getAssetDevelop).mockResolvedValue({
        assetId: photo.id,
        currentRevisionId: external.id,
        revisions: [made, external],
      });
      return Promise.resolve(made);
    });
    await open(LookView.Advanced);
    await slide('exposure', '1');
    await save();
    await slide('exposure', '2');
    expect(button('frameleaf_editor_save_version')).toBeEnabled();
  });

  it('only offers to take a curve away from an HDR version, which is made without it', async () => {
    const curve = [
      { x: 0, y: 0 },
      { x: 1, y: 0.8 },
    ];
    vi.mocked(getAssetDevelop).mockResolvedValue({
      assetId: photo.id,
      currentRevisionId: revision.id,
      revisions: [
        {
          ...revision,
          status: AssetDevelopRevisionStatus.Rendered,
          isCurrent: true,
          recipe: { version: 6, imported: { curve } } as unknown as AssetDevelopRecipeDto,
        },
      ],
    });
    await open(LookView.Advanced);
    expect(await screen.findByText('frameleaf_editor_hdr_color_note')).toBeInTheDocument();
    expect(screen.getByText('frameleaf_edit2_tone_curve')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'frameleaf_edit2_tone_curve' })).not.toBeInTheDocument();
    expect(screen.queryByText('frameleaf_edit2_color_mixer')).not.toBeInTheDocument();
    const resets = screen.getAllByRole('button', { name: 'frameleaf_editor_reset_group' });
    await fireEvent.click(resets.at(-1)!);
    expect(screen.queryByText('frameleaf_edit2_tone_curve')).not.toBeInTheDocument();
  });

  it('keeps waiting for a saved version when RAW development closes', async () => {
    const raw = { ...photo, originalFileName: 'IMG_0001.CR3' };
    const onClose = await open(LookView.Advanced, raw);
    await fireEvent.click(button('frameleaf_raw_quick_edits'));
    await slide('exposure', '1');
    await save();
    await fireEvent.click(button('frameleaf_editor_more_actions'));
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'frameleaf_editor_raw_development' }));
    vi.mocked(getAssetDevelop).mockResolvedValue({
      assetId: photo.id,
      currentRevisionId: revision.id,
      revisions: [{ ...revision, status: AssetDevelopRevisionStatus.Rendered, isCurrent: true }],
    });
    await fireEvent.click(document.querySelector('.rde-back')!);
    expect(onClose).toHaveBeenCalled();
    await waitFor(() => expect(onRendered).toHaveBeenCalledWith(photo.id), { timeout: 5000 });
  }, 10_000);

  it('says a failed preview is the one before, not an approximation', async () => {
    // the stage draws a picture once it has a size
    const box = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
    await open(LookView.Advanced);
    await fireEvent.click(button('frameleaf_edit2_tone_curve'));
    await fireEvent.click(await screen.findByRole('button', { name: 'frameleaf_develop_curve_soft' }));
    await waitFor(() => expect(document.querySelector('img[src="blob:preview"]')).toBeInTheDocument(), {
      timeout: 3000,
    });
    vi.mocked(previewAssetDevelop).mockRejectedValue(new Error('offline'));
    await slide('exposure', '1');
    await waitFor(
      () => expect(document.querySelector('.ed-badge.centre')).toHaveTextContent('frameleaf_editor_preview_error'),
      { timeout: 3000 },
    );
    box.mockRestore();
  });

  describe('with the photos around it', () => {
    const others = [
      { ...photo, id: 'left', originalFileName: 'LEFT.jpg' },
      photo,
      { ...photo, id: 'clip', originalFileName: 'CLIP.mp4', isVideo: true },
    ].map((item) => ({ isVideo: false, ratio: 1.5, ...item }));
    const editorOf = () => document.querySelector('.fl-editor')!;

    it('goes to the next and the previous photo and leaves the edits here waiting', async () => {
      const onOpen = vi.fn();
      await open(LookView.Advanced, photo, { photos: others, onOpen });
      await slide('exposure', '1');
      await fireEvent.keyDown(editorOf(), { key: 'ArrowRight' });
      expect(onOpen).toHaveBeenLastCalledWith('clip', false);
      expect(readEditorContinuity(photo.id)).not.toBeNull();
      await fireEvent.keyDown(editorOf(), { key: 'ArrowLeft' });
      expect(onOpen).toHaveBeenLastCalledWith('left', false);
      // an arrow on a slider moves the slider
      onOpen.mockClear();
      await fireEvent.keyDown(screen.getByRole('slider', { name: 'frameleaf_editor_param_contrast' }), {
        key: 'ArrowRight',
      });
      expect(onOpen).not.toHaveBeenCalled();
    });

    /** The editor in a viewer that goes to the photo asked for. */
    const inViewer = async () => {
      authManager.setUser(userAdminFactory.build());
      authManager.setPreferences({
        ...preferencesFactory.build(),
        look: { design: LookDesign.V2, view: LookView.Advanced, used: [] } as unknown as LookResponse,
      });
      const onClose = vi.fn();
      let rerender: (props: never) => Promise<void> = () => Promise.resolve();
      const onOpen = vi.fn((id: string) => void rerender({ asset: { ...photo, id } } as never));
      const shown = render(EditorViewerHost, {
        Editor: QuickEditor,
        asset: photo,
        onClose,
        onRendered,
        photos: others.filter(({ isVideo }) => !isVideo),
        onOpen,
      } as never);
      rerender = shown.rerender as typeof rerender;
      await waitFor(() => expect(document.querySelector('.fl2-strip')).not.toBeNull());
      return { onClose, onOpen };
    };
    const draftAt = (id: string) => readEditorContinuity<{ recipe: { exposure: number; contrast: number } }>(id);

    it.each([
      ['nothing is left to save', false],
      ['a change made after Save waits on the new version', true],
    ])('settles the photo it left when the save lands: %s', async (_, again) => {
      const saving = deferredPromise<AssetDevelopRevisionResponseDto>();
      vi.mocked(saveAssetDevelop).mockReturnValueOnce(saving.promise);
      const { onClose } = await inViewer();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await slide('exposure', '1');
      await fireEvent.click(button('frameleaf_editor_save_version'));
      const sent = saved();
      if (again) {
        await slide('contrast', '20');
      }
      await fireEvent.keyDown(editorOf(), { key: 'ArrowLeft' });
      saving.resolve({ ...revision, recipe: asWritten(sent) });
      await waitFor(() => expect(draftAt(photo.id)?.sourceRevisionId).toBe(again ? revision.id : undefined));
      expect(draftAt(photo.id)?.draft.recipe.contrast).toBe(again ? 20 : undefined);
      expect(onClose).not.toHaveBeenCalled();

      if (again) {
        // back on the photo, before the version is finished
        vi.mocked(getAssetDevelop).mockResolvedValue({
          assetId: photo.id,
          currentRevisionId: null,
          revisions: [{ ...revision, recipe: asWritten(sent) }],
        });
        await fireEvent.keyDown(editorOf(), { key: 'ArrowRight' });
        await waitFor(() => expect(slider('contrast').value).toBe('20'));
        expect(slider('exposure').value).toBe('1');
      }
    });

    it.each([
      ['nothing is left to save', false],
      ['a change made after Save is set aside', true],
    ])('settles the photo when the save lands before the next one is here: %s', async (_, again) => {
      const saving = deferredPromise<AssetDevelopRevisionResponseDto>();
      vi.mocked(saveAssetDevelop).mockReturnValueOnce(saving.promise);
      await open(LookView.Advanced, photo, { photos: others, onOpen: vi.fn() });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await slide('exposure', '1');
      await fireEvent.click(button('frameleaf_editor_save_version'));
      const sent = saved();
      if (again) {
        await slide('contrast', '20');
      }
      await fireEvent.keyDown(editorOf(), { key: 'ArrowLeft' });
      saving.resolve({ ...revision, recipe: asWritten(sent) });
      await waitFor(() => expect(draftAt(photo.id)?.sourceRevisionId).toBe(again ? revision.id : undefined));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(draftAt(photo.id)?.setAside).toBe(again || undefined);
      expect(draftAt(photo.id)?.draft.recipe.contrast).toBe(again ? 20 : undefined);
    });

    it.each([
      ['are on their way', () => new Promise<never>(() => {})],
      ['could not be loaded', () => Promise.reject(new Error('offline'))],
    ])('keeps a waiting draft when it is closed while the versions %s', async (_, answer) => {
      saveEditorContinuity({
        assetId: photo.id,
        kind: 'photo',
        draft: { recipe: { exposure: 1 }, undo: [], redo: [] },
        base: 'b',
        tool: 'adjust',
        playhead: { num: 0, den: 1 },
      });
      vi.mocked(getAssetDevelop).mockImplementationOnce(answer);
      const { onClose } = await inViewer();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await fireEvent.click(screen.getByTitle('frameleaf_editor_cancel_title'));
      expect(onClose).toHaveBeenCalled();
      expect(draftAt(photo.id)).toMatchObject({ setAside: true, draft: { recipe: { exposure: 1 } } });
    });

    it('leaves nothing behind on a photo without unsaved edits, and sets unsaved ones aside', async () => {
      await inViewer();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await slide('exposure', '1');
      await fireEvent.click(button('undo'));
      await fireEvent.keyDown(editorOf(), { key: 'ArrowLeft' });
      expect(draftAt(photo.id)).toBeNull();

      await waitFor(() => expect(document.querySelector('.fl2-strip')).not.toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 0));
      await slide('exposure', '2');
      await fireEvent.keyDown(editorOf(), { key: 'ArrowRight' });
      expect(draftAt('left')).toMatchObject({ setAside: true, draft: { recipe: { exposure: 2 } } });
    });

    it('keeps an edit made before the versions came, on top of what they hold', async () => {
      vi.mocked(getAssetDevelop).mockReturnValueOnce(new Promise(() => {}));
      await inViewer();
      await slide('exposure', '1');
      await fireEvent.keyDown(editorOf(), { key: 'ArrowLeft' });
      vi.mocked(getAssetDevelop).mockResolvedValue({
        assetId: photo.id,
        currentRevisionId: revision.id,
        revisions: [
          {
            ...revision,
            status: AssetDevelopRevisionStatus.Rendered,
            isCurrent: true,
            recipe: { version: 1, contrast: 20 } as unknown as AssetDevelopRecipeDto,
          },
        ],
      });
      await waitFor(() => expect(document.querySelector('.fl2-strip')).not.toBeNull());
      await fireEvent.keyDown(editorOf(), { key: 'ArrowRight' });
      await waitFor(() => expect(slider('contrast').value).toBe('20'));
      expect(slider('exposure').value).toBe('1');
    });

    it('goes the way the page reads', async () => {
      const onOpen = vi.fn();
      await open(LookView.Advanced, photo, { photos: others, onOpen });
      languageManager.rtl = true;
      await fireEvent.keyDown(editorOf(), { key: 'ArrowLeft' });
      languageManager.rtl = false;
      expect(onOpen).toHaveBeenLastCalledWith('clip', false);
    });

    it('puts focus on the photo chosen in the strip, and leaves used arrows alone', async () => {
      const { onOpen } = await inViewer();
      const used = new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true });
      used.preventDefault();
      editorOf().dispatchEvent(used);
      expect(onOpen).not.toHaveBeenCalled();
      const left = document.querySelector<HTMLElement>('.fl2-strip nav button:not([aria-current])')!;
      await fireEvent.click(left);
      await waitFor(() => expect(document.activeElement).toHaveAttribute('aria-current', 'true'));
      expect(document.activeElement?.closest('.fl2-strip')).not.toBeNull();
    });

    it('offers photos for Sync, never clips or this one', async () => {
      await open(LookView.Advanced, photo, { photos: others, onOpen: vi.fn() });
      const ticks = await screen.findAllByRole('checkbox', { name: 'frameleaf_photography_select_photo' });
      expect(ticks).toHaveLength(1);
      await fireEvent.click(ticks[0]);
      await fireEvent.click(button('frameleaf_develop_sync_to'));
      expect(await screen.findByRole('checkbox', { name: 'frameleaf_edit2_sync_light' })).toBeChecked();
      expect(screen.getByRole('checkbox', { name: 'frameleaf_edit2_sync_crop' })).not.toBeChecked();
    });

    it('has no strip in Everyday', async () => {
      await open(LookView.Everyday, photo, { photos: others, onOpen: vi.fn() });
      expect(document.querySelector('.fl2-strip')).toBeNull();
    });
  });

  it('zooms in Advanced, and opens the More menu with a right-click', async () => {
    await open(LookView.Advanced);
    const zoom = screen.getByRole('combobox', { name: 'frameleaf_raw_zoom' });
    const stage = document.querySelector('.ed-stage')!;
    expect(stage).not.toHaveClass('near');
    await fireEvent.change(zoom, { target: { value: '2' } });
    expect(stage).toHaveClass('near');
    // cropping shows the whole photo
    await fireEvent.click(screen.getAllByRole('tab').find((tab) => tab.dataset.tool === 'crop')!);
    expect(stage).not.toHaveClass('near');
    await fireEvent.contextMenu(stage);
    expect(await screen.findByRole('menuitem', { name: 'frameleaf_editor_copy_settings' })).toBeInTheDocument();
  });
});

it('leaves an imported curve out of the classic stage, as before', async () => {
  sessionStorage.clear();
  const imported = {
    curve: [
      { x: 0, y: 0 },
      { x: 1, y: 0.5 },
    ],
  };
  vi.mocked(getAssetDevelop).mockResolvedValue({
    assetId: photo.id,
    currentRevisionId: revision.id,
    revisions: [
      {
        ...revision,
        status: AssetDevelopRevisionStatus.Rendered,
        isCurrent: true,
        recipe: { version: 1, imported } as unknown as AssetDevelopRecipeDto,
      },
    ],
  });
  vi.mocked(previewAssetDevelop).mockClear();
  authManager.setUser(userAdminFactory.build());
  authManager.setPreferences(preferencesFactory.build());
  render(QuickEditor, { asset: photo, onClose: vi.fn() });
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(previewAssetDevelop).not.toHaveBeenCalled();
});

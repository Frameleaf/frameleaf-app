import {
  CloudMlConnection,
  CloudMlModelGroup,
  MediaOperationDestination,
  MlDestinationKind,
  MlWorkload,
  StudioExportColor,
  StudioExportFormat,
  StudioExportResolution,
  StudioExportQuality,
  StudioExportShape,
  StudioExportSubtitleMode,
  StudioReframeShotType,
  StudioReframeSubject,
  getCloudMlCatalog,
  getCloudMlModelChoices,
  getCloudMlStatus,
  getMlCapabilities,
  getStudioFraming,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import MemoryHighlightDialog from '$lib/components/frameleaf/MemoryHighlightDialog.svelte';
import StudioExportDialog from '$lib/components/frameleaf/StudioExportDialog.svelte';
import type { StudioRenderEvidence } from '$lib/frameleaf/studio/host-contract';

const { auth } = vi.hoisted(() => ({ auth: { user: { isAdmin: false } } }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: auth }));

vi.mock('@frameleaf/sdk', async () => ({
  ...(await vi.importActual<typeof import('@frameleaf/sdk')>('@frameleaf/sdk')),
  getCloudMlCatalog: vi.fn(),
  getCloudMlModelChoices: vi.fn(),
  getCloudMlStatus: vi.fn(),
  getMlCapabilities: vi.fn(),
  getStudioFraming: vi.fn(),
}));

/** The Studio video export dialog (FL-88 header, `Studio.jsx` ExportDialog). */
describe('Studio export dialog', () => {
  const exportButton = () => screen.getByRole('button', { name: 'frameleaf_studio_export_start' });

  const evidence = (overrides: Partial<StudioRenderEvidence> = {}): StudioRenderEvidence => {
    const row = {
      destination: MediaOperationDestination.Local,
      sessions: 1,
      gpuMemoryBytes: 16 * 1024 ** 3,
      codecs: ['hevc_nvenc', 'h264_nvenc'],
      maxBitDepth: 10,
      hdr10: true,
      dolbyVision: false,
      ...overrides,
    };
    return {
      ...row,
      candidates: [
        {
          gpuMemoryBytes: row.gpuMemoryBytes,
          outputFormats: [StudioExportFormat.Mp4HevcMain10, StudioExportFormat.Mp4H264],
          maxBitDepth: row.maxBitDepth,
          hdr10: row.hdr10,
          dolbyVision: row.dolbyVision,
          // FL-674: this worker writes its 10-bit formats for an SDR picture too.
          sdrTenBit: true,
        },
      ],
      ...overrides,
    };
  };

  describe('a worker too old to draw the film without a graphics card (FL-2511)', () => {
    const film = (item: object, transitions: object[] = []) => ({ timeline: { items: [item], transitions } });
    const look = film({ effects: [{ enabled: true }] });
    const old = () => {
      const row = evidence();
      row.candidates![0].limitedDrawing = true;
      return row;
    };
    const show = (graph: object, row = old()) =>
      render(StudioExportDialog, { open: true, sequenceName: 'Trip', renderEvidence: [row], graph, onExport: vi.fn() });
    const note = () => screen.queryByTestId('studio-export-outdated-worker');

    it('says so before the export and holds it, with who can fix it', () => {
      show(look);
      expect(note()).toHaveTextContent('frameleaf_studio_export_outdated_worker');
      expect(exportButton()).toBeDisabled();
    });

    it('counts only a current computer that can make the chosen output', () => {
      const row = old();
      const current = { ...row.candidates![0], limitedDrawing: undefined, outputFormats: [] };
      show(look, { ...row, candidates: [...row.candidates!, current] });
      expect(note()).toBeInTheDocument();
      expect(exportButton()).toBeDisabled();
    });

    it('holds a transition it would draw black, also inside a compound clip', () => {
      show({ timeline: { items: [], compositions: [film({}, [{ presentation: 'dissolve' }]).timeline] } });
      expect(note()).toBeInTheDocument();
    });

    it.each([
      ['a film without effects', film({ effects: [] }), true],
      ['an effect that is switched off', film({ effects: [{ enabled: false }] }), true],
      ['a current worker', look, false],
    ])('exports %s', (_name, graph, outdated) => {
      show(graph, outdated ? old() : evidence());
      expect(note()).not.toBeInTheDocument();
      expect(exportButton()).toBeEnabled();
    });
  });

  it('keeps HDR still choices unavailable without HDR document intent', () => {
    const row = evidence();
    row.candidates![0].outputFormats.push(StudioExportFormat.HdrJpeg, StudioExportFormat.HdrHeic);
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      outputIntent: 'sdr',
      renderEvidence: [row],
      onExport: vi.fn(),
    });
    expect(screen.getByRole('option', { name: 'frameleaf_studio_export_format_hdr_jpeg' })).toBeDisabled();
    expect(screen.getByRole('option', { name: 'frameleaf_studio_export_format_hdr_heic' })).toBeDisabled();
  });

  it.each([StudioExportFormat.SdrJpeg, StudioExportFormat.HdrJpeg, StudioExportFormat.HdrHeic])(
    'exports %s as one still without video or motion settings',
    async (format) => {
      const onExport = vi.fn();
      const row = evidence();
      row.candidates![0].outputFormats.push(format);
      render(StudioExportDialog, {
        open: true,
        sequenceName: 'Lake trip',
        outputIntent: 'hdr',
        renderEvidence: [row],
        onExport,
      });
      await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_format'), { target: { value: format } });
      expect(screen.getByLabelText('frameleaf_studio_export_resolution')).toHaveValue(StudioExportResolution.Original);
      expect(screen.queryByTestId('studio-export-smooth-motion')).not.toBeInTheDocument();
      await fireEvent.click(exportButton());
      expect(onExport).toHaveBeenCalledWith(
        expect.objectContaining({
          format,
          resolution: StudioExportResolution.Original,
          color: StudioExportColor.Preserve,
          quality: StudioExportQuality.High,
        }),
      );
      const choice = onExport.mock.calls[0][0];
      expect(choice).not.toHaveProperty('subtitleMode');
      expect(choice).not.toHaveProperty('smoothMotion');
      expect(choice).not.toHaveProperty('mastering');
    },
  );

  it("starts from the prototype's defaults and renders on the network", async () => {
    const onExport = vi.fn();
    render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', renderEvidence: [evidence()], onExport });

    expect(screen.getByText('frameleaf_studio_export_on_network')).toBeInTheDocument();
    await fireEvent.click(exportButton());
    expect(onExport).toHaveBeenCalledWith({
      format: StudioExportFormat.Mp4HevcMain10,
      color: StudioExportColor.Preserve,
      resolution: StudioExportResolution.$2160P,
      quality: StudioExportQuality.High,
      subtitleMode: StudioExportSubtitleMode.Burn,
      destination: MediaOperationDestination.Local,
    });
  });

  it("opens at the project's own size with the matching preset highlighted (FL-2117)", async () => {
    const onExport = vi.fn();
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      projectSize: { width: 1920, height: 1080 },
      renderEvidence: [evidence()],
      onExport,
    });

    const resolution = screen.getByLabelText('frameleaf_studio_export_resolution');
    expect(resolution).toHaveValue(StudioExportResolution.$1080P);
    expect(screen.getByRole('radio', { name: 'frameleaf_studio_export_preset_best' })).toBeChecked();
    // A larger size is still there to pick.
    await fireEvent.change(resolution, { target: { value: StudioExportResolution.$2160P } });
    expect(resolution).toHaveValue(StudioExportResolution.$2160P);
    await fireEvent.click(screen.getByRole('radio', { name: 'frameleaf_studio_export_preset_best' }));
    await fireEvent.click(exportButton());
    expect(onExport).toHaveBeenCalledWith(expect.objectContaining({ resolution: StudioExportResolution.$1080P }));
  });

  it.each([
    ['a vertical 1080p project', { width: 1080, height: 1920 }, StudioExportResolution.$1080P],
    ['a small project', { width: 640, height: 480 }, StudioExportResolution.$720P],
    ['a project between two sizes', { width: 2000, height: 1200 }, StudioExportResolution.$1440P],
    ['an 8K project', { width: 7680, height: 4320 }, StudioExportResolution.$2160P],
  ])('opens %s at the size that holds it (FL-2117)', (_, projectSize, expected) => {
    const onExport = vi.fn();
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      projectSize,
      renderEvidence: [evidence()],
      onExport,
    });
    expect(screen.getByLabelText('frameleaf_studio_export_resolution')).toHaveValue(expected);
  });

  it('says a still needs more memory where a worker can write one, without offering a smaller size (FL-2117)', () => {
    const row = evidence({ gpuMemoryBytes: 4 * 1024 ** 3 });
    row.candidates![0].outputFormats.push(StudioExportFormat.SdrJpeg);
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      renderEvidence: [row],
      onExport: vi.fn(),
    });
    const format = screen.getByLabelText('frameleaf_studio_export_format');
    const title = (name: string) => within(format).getByRole('option', { name }).getAttribute('title');
    expect(title('frameleaf_studio_export_format_sdr_jpeg')).toBe('frameleaf_studio_render_refusal_still_memory');
    // some stills can be written here, so this one is an ordinary missing format
    expect(title('frameleaf_studio_export_format_hdr_heic')).toBe('frameleaf_studio_render_refusal_codec_unavailable');
  });

  it('says a still needs a render worker that writes one, not a bigger graphics card (FL-2117)', () => {
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      renderEvidence: [evidence({ gpuMemoryBytes: 4 * 1024 ** 3 })],
      onExport: vi.fn(),
    });
    const format = screen.getByLabelText('frameleaf_studio_export_format');
    const still = within(format).getByRole('option', { name: 'frameleaf_studio_export_format_sdr_jpeg' });
    expect(still).toBeDisabled();
    expect(still).toHaveAttribute('title', 'frameleaf_studio_render_refusal_still');
  });

  it('lists video formats first, keeps stills in their own group, and never offers a video its "original" size', () => {
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      renderEvidence: [evidence()],
      onExport: vi.fn(),
    });

    const format = screen.getByLabelText('frameleaf_studio_export_format');
    const groups = within(format).getAllByRole('group');
    expect(groups.map((group) => group.getAttribute('label'))).toEqual([
      'frameleaf_studio_export_video_group',
      'frameleaf_studio_export_more_video_group',
      'frameleaf_studio_export_audio_group',
      'frameleaf_studio_export_stills_group',
    ]);
    expect(within(groups[0]).getAllByRole('option')[0]).toHaveValue(StudioExportFormat.Mp4HevcMain10);
    // FL-105: every other container and codec, and the sound alone; each unverified one says why.
    expect(within(groups[1]).getAllByRole('option')).toHaveLength(13);
    expect(within(groups[2]).getAllByRole('option')).toHaveLength(3);
    expect(within(groups[3]).getAllByRole('option')).toHaveLength(3);
    const mkv = within(groups[1]).getByRole('option', { name: 'frameleaf_studio_export_format_mkv_vp9' });
    expect(mkv).toBeDisabled();
    expect(mkv).toHaveAttribute('title', 'frameleaf_studio_render_refusal_codec_unavailable');

    const sizes = within(screen.getByLabelText('frameleaf_studio_export_resolution')).getAllByRole('option');
    expect(sizes.map((option) => (option as HTMLOptionElement).value)).not.toContain(StudioExportResolution.Original);
    expect(screen.getByTestId('studio-export-summary')).toHaveTextContent('frameleaf_studio_export_summary');
  });

  it('returns to the chosen video size after trying sound alone', async () => {
    const row = evidence();
    row.candidates![0].outputFormats = [...row.candidates![0].outputFormats, StudioExportFormat.AudioWav];
    render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', renderEvidence: [row], onExport: vi.fn() });
    const format = screen.getByLabelText<HTMLSelectElement>('frameleaf_studio_export_format');
    const resolution = screen.getByLabelText<HTMLSelectElement>('frameleaf_studio_export_resolution');
    const video = format.value;
    const size = resolution.value;
    expect(size).not.toBe(StudioExportResolution.$720P);
    await fireEvent.change(format, { target: { value: StudioExportFormat.AudioWav } });
    await fireEvent.change(format, { target: { value: video } });
    expect(resolution.value).toBe(size);
  });

  it('exports sound alone without picture settings or captions (FL-105)', async () => {
    const onExport = vi.fn();
    const row = evidence();
    row.candidates![0].outputFormats = [...row.candidates![0].outputFormats, StudioExportFormat.AudioWav];
    render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', renderEvidence: [row], onExport });
    await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_format'), {
      target: { value: StudioExportFormat.AudioWav },
    });
    expect(screen.getByLabelText('frameleaf_studio_export_resolution')).toBeDisabled();
    expect(screen.queryByLabelText('frameleaf_studio_export_subtitles')).toBeNull();
    expect(screen.queryByTestId('studio-export-smooth-motion')).toBeNull();
    await fireEvent.click(exportButton());
    expect(onExport).toHaveBeenCalledWith(
      expect.objectContaining({ format: StudioExportFormat.AudioWav, color: StudioExportColor.Preserve }),
    );
    expect(onExport.mock.calls[0][0]).not.toHaveProperty('subtitleMode');
  });

  it('starts from a preset, leaves unsupported ones disabled, and keeps the rare choices under Advanced', async () => {
    const onExport = vi.fn();
    const { container } = render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      renderEvidence: [evidence()],
      onExport,
    });

    const advanced = container.querySelector('details.advanced') as HTMLDetailsElement;
    expect(advanced.open).toBe(false);
    expect(advanced).toContainElement(screen.getByLabelText('frameleaf_studio_export_color'));
    expect(advanced).toContainElement(screen.getByLabelText('frameleaf_studio_export_range'));
    expect(advanced).not.toContainElement(screen.getByLabelText('frameleaf_studio_export_format'));

    // The defaults are the Best quality preset; no worker here has a ProRes encoder for Archive.
    expect(screen.getByRole('radio', { name: 'frameleaf_studio_export_preset_best' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'frameleaf_studio_export_preset_archive' })).toBeDisabled();

    await fireEvent.click(screen.getByRole('radio', { name: 'frameleaf_studio_export_preset_share' }));
    await fireEvent.click(exportButton());
    expect(onExport).toHaveBeenCalledWith(
      expect.objectContaining({
        format: StudioExportFormat.Mp4H264,
        resolution: StudioExportResolution.$1080P,
        quality: StudioExportQuality.High,
      }),
    );

    // A partial range that cannot be exported opens Advanced, so the reason is never folded away.
    await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_range'), { target: { value: 'frames' } });
    await fireEvent.input(screen.getByLabelText('frameleaf_studio_export_range_end'), { target: { value: '0' } });
    await waitFor(() => expect(advanced.open).toBe(true));
    expect(screen.getByText('frameleaf_studio_export_range_invalid')).toBeInTheDocument();
  });

  it.each([StudioExportColor.Hdr10, StudioExportColor.Preserve])(
    'requires chosen display limits for %s PQ export (FL-107)',
    async (color) => {
      const onExport = vi.fn();
      const dialog = render(StudioExportDialog, {
        open: true,
        sequenceName: 'Lake trip',
        renderEvidence: [evidence()],
        onExport,
      });
      await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_color'), { target: { value: color } });
      if (color === StudioExportColor.Preserve) {
        await fireEvent.click(screen.getByLabelText('frameleaf_studio_export_mastering_preserve'));
      }
      const max = screen.getByLabelText('frameleaf_studio_export_mastering_max');
      const min = screen.getByLabelText('frameleaf_studio_export_mastering_min');
      expect(max).toHaveValue(null);
      expect(min).toHaveValue(null);
      for (const [high, low] of [
        ['1000', '1000'],
        ['10001', '0'],
        ['1000', '-1'],
        ['1000', '0.00001'],
        ['1000.00001', '0'],
        ['', '0'],
      ]) {
        await fireEvent.input(max, { target: { value: high } });
        await fireEvent.input(min, { target: { value: low } });
        await fireEvent.click(exportButton());
        expect(onExport).not.toHaveBeenCalled();
        // FL-2511: the button goes to what is wrong instead of being off without a word.
        expect([max, min]).toContain(document.activeElement);
        expect(document.activeElement).toHaveAttribute('aria-invalid', 'true');
      }
      await fireEvent.input(max, { target: { value: '4000' } });
      await fireEvent.input(min, { target: { value: '0.005' } });
      await fireEvent.click(exportButton());
      expect(onExport).toHaveBeenLastCalledWith(
        expect.objectContaining({ mastering: { primaries: 'bt2020', maxNits: 4000, minNits: 0.005 } }),
      );
      await fireEvent.input(min, { target: { value: '0.0011' } });
      expect(exportButton()).toBeEnabled();
      await dialog.rerender({ renderEvidence: [] });
      expect(exportButton()).toBeDisabled();
      await dialog.rerender({ renderEvidence: [evidence()] });
      if (color === StudioExportColor.Preserve) {
        await fireEvent.click(screen.getByLabelText('frameleaf_studio_export_mastering_preserve'));
        await fireEvent.click(exportButton());
        expect(onExport.mock.calls.at(-1)![0]).not.toHaveProperty('mastering');
      }
      await dialog.rerender({ open: false });
      await dialog.rerender({ open: true });
      await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_color'), {
        target: { value: StudioExportColor.Hdr10 },
      });
      const again = screen.getByLabelText('frameleaf_studio_export_mastering_max');
      expect(again).toHaveValue(null);
      expect(again).toHaveAttribute('aria-invalid', 'false');
      const sent = onExport.mock.calls.length;
      await fireEvent.click(exportButton());
      expect(onExport).toHaveBeenCalledTimes(sent);
      expect(again).toHaveFocus();
    },
  );

  it('submits each chosen quality preset', async () => {
    const onExport = vi.fn();
    render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', renderEvidence: [evidence()], onExport });
    const control = screen.getByLabelText('frameleaf_studio_export_quality');
    for (const quality of Object.values(StudioExportQuality)) {
      await fireEvent.change(control, { target: { value: quality } });
      await fireEvent.click(exportButton());
      expect(onExport).toHaveBeenLastCalledWith(expect.objectContaining({ quality }));
    }
  });

  it('preserves Burn-in and Off choices and refuses Sidecar and Embedded without paired writer evidence', async () => {
    const onExport = vi.fn();
    render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', renderEvidence: [evidence()], onExport });
    const control = screen.getByLabelText('frameleaf_studio_export_subtitles');
    expect(
      within(control)
        .getAllByRole('option')
        .map((option) => (option as HTMLOptionElement).value),
    ).toEqual([
      StudioExportSubtitleMode.Burn,
      StudioExportSubtitleMode.Off,
      StudioExportSubtitleMode.Embedded,
      StudioExportSubtitleMode.Sidecar,
    ]);
    expect(within(control).getByRole('option', { name: 'frameleaf_studio_export_subtitles_sidecar' })).toBeDisabled();
    expect(within(control).getByRole('option', { name: 'frameleaf_studio_export_subtitles_embedded' })).toBeDisabled();
    for (const subtitleMode of [StudioExportSubtitleMode.Burn, StudioExportSubtitleMode.Off]) {
      await fireEvent.change(control, { target: { value: subtitleMode } });
      await fireEvent.click(exportButton());
      expect(onExport).toHaveBeenLastCalledWith(expect.objectContaining({ subtitleMode }));
    }
  });

  it('names the other caption languages saved as subtitle files, unless captions are off (FL-641)', async () => {
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      renderEvidence: [evidence()],
      captionLanguages: ['French', 'German'],
      onExport: vi.fn(),
    });
    expect(screen.getByTestId('studio-export-caption-languages')).toHaveTextContent(
      'frameleaf_studio_export_caption_languages',
    );
    await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_subtitles'), {
      target: { value: StudioExportSubtitleMode.Off },
    });
    expect(screen.queryByTestId('studio-export-caption-languages')).toBeNull();
  });

  it('shows no caption languages note without translations (FL-641)', () => {
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      renderEvidence: [evidence()],
      onExport: vi.fn(),
    });
    expect(screen.queryByTestId('studio-export-caption-languages')).toBeNull();
  });

  it('requires Embedded paired writer proof on the same candidate and refuses withdrawal before submission', async () => {
    const onExport = vi.fn();
    const row = evidence();
    row.candidates = [
      ...row.candidates!,
      {
        ...row.candidates![0],
        outputFormats: [],
        embeddedOutputFormats: [StudioExportFormat.Mp4H264],
      },
    ];
    const view = render(StudioExportDialog, {
      open: true,
      sequenceName: 'Explicit embedded choice',
      renderEvidence: [row],
      onExport,
    });
    await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_format'), {
      target: { value: StudioExportFormat.Mp4H264 },
    });
    await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_resolution'), {
      target: { value: StudioExportResolution.$720P },
    });
    const control = screen.getByLabelText('frameleaf_studio_export_subtitles');
    expect(within(control).getByRole('option', { name: 'frameleaf_studio_export_subtitles_embedded' })).toBeDisabled();
    await fireEvent.change(control, { target: { value: StudioExportSubtitleMode.Embedded } });
    expect(exportButton()).toBeDisabled();
    await fireEvent.click(exportButton());
    expect(onExport).not.toHaveBeenCalled();
    const paired = evidence();
    paired.candidates![0].embeddedOutputFormats = [StudioExportFormat.Mp4H264];
    await view.rerender({ renderEvidence: [paired] });
    expect(within(control).getByRole('option', { name: 'frameleaf_studio_export_subtitles_embedded' })).toBeEnabled();
    await fireEvent.click(exportButton());
    expect(onExport).toHaveBeenCalledTimes(1);
    expect(onExport).toHaveBeenLastCalledWith(
      expect.objectContaining({ subtitleMode: StudioExportSubtitleMode.Embedded }),
    );
    await view.rerender({ renderEvidence: [row] });
    expect(exportButton()).toBeDisabled();
    await fireEvent.click(exportButton());
    expect(onExport).toHaveBeenCalledTimes(1);
  });

  it('submits Sidecar only with the exact paired writer tuple and disables it on profile withdrawal', async () => {
    const onExport = vi.fn();
    const row = evidence();
    row.candidates![0].sidecarOutputFormats = [StudioExportFormat.Mp4H264];
    const view = render(StudioExportDialog, {
      open: true,
      sequenceName: 'Actual paired choice',
      renderEvidence: [row],
      onExport,
    });
    await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_format'), {
      target: { value: StudioExportFormat.Mp4H264 },
    });
    await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_resolution'), {
      target: { value: StudioExportResolution.$720P },
    });
    const subtitles = screen.getByLabelText('frameleaf_studio_export_subtitles');
    expect(within(subtitles).getByRole('option', { name: 'frameleaf_studio_export_subtitles_sidecar' })).toBeEnabled();
    await fireEvent.change(subtitles, { target: { value: StudioExportSubtitleMode.Sidecar } });
    await fireEvent.click(exportButton());
    expect(onExport).toHaveBeenCalledTimes(1);
    expect(onExport).toHaveBeenCalledWith(
      expect.objectContaining({
        destination: MediaOperationDestination.Local,
        format: StudioExportFormat.Mp4H264,
        color: StudioExportColor.Preserve,
        resolution: StudioExportResolution.$720P,
        quality: StudioExportQuality.High,
        subtitleMode: StudioExportSubtitleMode.Sidecar,
      }),
    );
    expect(onExport.mock.calls[0][0]).not.toHaveProperty('subtitleSeal');
    await view.rerender({ renderEvidence: [evidence()] });
    expect(exportButton()).toBeDisabled();
    await fireEvent.click(exportButton());
    expect(onExport).toHaveBeenCalledTimes(1);
  });

  it('submits included/excluded integer frame boundaries and refuses invalid ranges', async () => {
    const onExport = vi.fn();
    render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', renderEvidence: [evidence()], onExport });
    await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_range'), { target: { value: 'frames' } });
    const start = screen.getByLabelText('frameleaf_studio_export_range_start');
    const end = screen.getByLabelText('frameleaf_studio_export_range_end');
    await fireEvent.input(start, { target: { value: '4' } });
    await fireEvent.input(end, { target: { value: '4' } });
    await fireEvent.click(exportButton());
    expect(onExport).not.toHaveBeenCalled();
    expect(end).toHaveFocus();
    expect(end).toHaveAccessibleDescription('frameleaf_studio_export_range_invalid');
    await fireEvent.input(end, { target: { value: '12' } });
    await fireEvent.click(exportButton());
    expect(onExport).toHaveBeenLastCalledWith(expect.objectContaining({ range: { inPoint: 4, outPoint: 12 } }));
    await fireEvent.input(start, { target: { value: '4.5' } });
    await fireEvent.click(exportButton());
    expect(onExport).toHaveBeenCalledTimes(1);
    expect(start).toHaveFocus();
    await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_range'), { target: { value: 'all' } });
    await fireEvent.click(exportButton());
    expect(onExport.mock.calls.at(-1)![0]).not.toHaveProperty('range');
  });

  it('exports the still at any start frame, with no end to set', async () => {
    const onExport = vi.fn();
    const row = evidence();
    row.candidates![0].outputFormats.push(StudioExportFormat.SdrJpeg);
    render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', renderEvidence: [row], onExport });
    await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_format'), {
      target: { value: StudioExportFormat.SdrJpeg },
    });
    await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_range'), { target: { value: 'frames' } });
    expect(screen.queryByLabelText('frameleaf_studio_export_range_end')).toBeNull();
    await fireEvent.input(screen.getByLabelText('frameleaf_studio_export_range_start'), { target: { value: '120' } });
    expect(screen.queryByText('frameleaf_studio_export_range_invalid')).toBeNull();
    await fireEvent.click(exportButton());
    expect(onExport).toHaveBeenLastCalledWith(expect.objectContaining({ range: { inPoint: 120, outPoint: 121 } }));
  });

  it('renders at home only: this server or the home network, never Frameleaf Cloud (FL-159 §2.7)', () => {
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      renderEvidence: [evidence()],
      onExport: vi.fn(),
    });
    const destinations = within(screen.getByLabelText('frameleaf_studio_export_destination')).getAllByRole('option');
    expect(destinations.map((option) => (option as HTMLOptionElement).value)).toEqual([
      MediaOperationDestination.Local,
      MediaOperationDestination.Lan,
    ]);
  });

  it('disables what the render workers cannot produce and names why the chosen export would be refused (FL-42)', async () => {
    const onExport = vi.fn();
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      renderEvidence: [evidence({ gpuMemoryBytes: 4 * 1024 ** 3 })],
      onExport,
    });

    // FL-674: 2160p needs 8 GB, so the dialog opens on the largest resolution this worker can render.
    const resolution = screen.getByLabelText('frameleaf_studio_export_resolution');
    expect(resolution).toHaveValue(StudioExportResolution.$1080P);
    expect(screen.queryByText('frameleaf_studio_render_refusal_insufficient_memory')).not.toBeInTheDocument();
    const option = (value: string) =>
      within(resolution)
        .getAllByRole('option')
        .find((item) => (item as HTMLOptionElement).value === value) as HTMLOptionElement;
    expect(option(StudioExportResolution.$2160P).disabled).toBe(true);
    expect(option(StudioExportResolution.$1080P).disabled).toBe(false);
    // No AV1 or ProRes encoder was verified.
    const format = screen.getByLabelText('frameleaf_studio_export_format');
    const formats = within(format).getAllByRole('option') as HTMLOptionElement[];
    expect(formats.filter((item) => item.disabled).map((item) => item.value)).toEqual(
      expect.arrayContaining([StudioExportFormat.WebmAv1, StudioExportFormat.Prores422Hq]),
    );

    // Asking for 2160p anyway is refused before anything is submitted, with the reason.
    await fireEvent.change(resolution, { target: { value: StudioExportResolution.$2160P } });
    expect(screen.getByText('frameleaf_studio_render_refusal_insufficient_memory')).toBeInTheDocument();
    expect(exportButton()).toBeDisabled();

    await fireEvent.change(resolution, { target: { value: StudioExportResolution.$1080P } });
    await fireEvent.click(exportButton());
    expect(onExport).toHaveBeenCalledWith(
      expect.objectContaining({ format: StudioExportFormat.Mp4HevcMain10, resolution: StudioExportResolution.$1080P }),
    );
  });

  it('opens on what the bundled CPU worker can render and offers Main10 for an SDR project only as HDR10 (FL-674, FL-2511)', async () => {
    const onExport = vi.fn();
    // The bundled worker: a software renderer admitted with 7 GiB, 10-bit only as HDR masters.
    const bundled = evidence({ gpuMemoryBytes: 7 * 1024 ** 3 });
    const { sdrTenBit: _, ...candidate } = bundled.candidates![0];
    const renderEvidence = [{ ...bundled, candidates: [candidate] }];
    render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', renderEvidence, onExport });

    const format = screen.getByLabelText('frameleaf_studio_export_format');
    const resolution = screen.getByLabelText('frameleaf_studio_export_resolution');
    expect(format).toHaveValue(StudioExportFormat.Mp4H264);
    expect(resolution).toHaveValue(StudioExportResolution.$1440P);
    expect(exportButton()).not.toBeDisabled();
    const main10 = within(format)
      .getAllByRole('option')
      .find((item) => (item as HTMLOptionElement).value === StudioExportFormat.Mp4HevcMain10) as HTMLOptionElement;
    expect(main10).toBeEnabled();
    expect(screen.getByRole('radio', { name: 'frameleaf_studio_export_preset_best' })).toBeEnabled();
    // What no combination makes keeps a reason, as visible text too.
    const note = screen.getByTestId('studio-export-unavailable');
    expect(note).toHaveTextContent('frameleaf_studio_export_unavailable_title');
    expect(note).toHaveTextContent('frameleaf_studio_render_refusal_codec_unavailable');
    expect(note).not.toHaveTextContent('frameleaf_studio_render_refusal_sdr_source');

    await fireEvent.click(exportButton());
    expect(onExport).toHaveBeenCalledWith(
      expect.objectContaining({ format: StudioExportFormat.Mp4H264, resolution: StudioExportResolution.$1440P }),
    );
  });

  describe('no choice is a dead end on a worker without a graphics card (FL-2511)', () => {
    /** What the server publishes for the bundled worker of the test server (24 formats, HDR as HEVC only). */
    const cpu = (gibibytes = 8, overrides = {}) => {
      const row = evidence({ gpuMemoryBytes: gibibytes * 1024 ** 3 });
      const { sdrTenBit: _, ...candidate } = row.candidates![0];
      const every = Object.values(StudioExportFormat).filter(
        (format) => ![StudioExportFormat.HdrJpeg, StudioExportFormat.HdrHeic].includes(format),
      );
      return [
        {
          ...row,
          candidates: [
            { ...candidate, outputFormats: every, hdrOutputFormats: [StudioExportFormat.Mp4HevcMain10], ...overrides },
          ],
        },
      ];
    };
    const HD = { width: 1920, height: 1080 };
    const show = (props: object = {}) => {
      const onExport = vi.fn();
      const view = render(StudioExportDialog, {
        open: true,
        sequenceName: 'Lake trip',
        projectSize: HD,
        renderEvidence: cpu(),
        onExport,
        ...props,
      });
      return { onExport, ...view };
    };
    const field = (name: string) => screen.getByLabelText<HTMLSelectElement>(`frameleaf_studio_export_${name}`);
    const pick = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
    const option = (name: string, value: string) => [...field(name).options].find((item) => item.value === value)!;
    const preset = (name: string) => screen.getByRole('radio', { name: `frameleaf_studio_export_preset_${name}` });
    const fillIn = async () => {
      await fireEvent.input(field('mastering_max'), { target: { value: '1000' } });
      await fireEvent.input(field('mastering_min'), { target: { value: '0.005' } });
    };
    const hdr10 = {
      format: StudioExportFormat.Mp4HevcMain10,
      color: StudioExportColor.Hdr10,
      resolution: StudioExportResolution.$1080P,
      mastering: { primaries: 'bt2020', maxNits: 1000, minNits: 0.005 },
    };

    it.each([
      ['standard colour', {}],
      ['mixed', { mixedHdr: true }],
    ])('reaches HDR10 with the format first in a film that is %s', async (_, props) => {
      const { onExport } = show(props);
      expect(field('format')).toHaveValue(StudioExportFormat.Mp4H264);
      expect(option('format', StudioExportFormat.Mp4HevcMain10)).toBeEnabled();
      await pick('format', StudioExportFormat.Mp4HevcMain10);
      expect(field('color')).toHaveValue(StudioExportColor.Hdr10);
      expect(screen.getByTestId('studio-export-adjusted')).toBeInTheDocument();
      await fillIn();
      await fireEvent.click(exportButton());
      expect(onExport).toHaveBeenCalledWith(expect.objectContaining(hdr10));
      // And back: a format that goes with standard colour is still one choice away.
      await pick('format', StudioExportFormat.MovProres422);
      expect(field('format')).toHaveValue(StudioExportFormat.MovProres422);
      expect(field('color')).toHaveValue(StudioExportColor.Preserve);
    });

    it('reaches HDR10 with the colour first, also from a smaller size, and leaves it again', async () => {
      const { onExport } = show();
      await pick('resolution', StudioExportResolution.$720P);
      await pick('color', StudioExportColor.Hdr10);
      expect(field('format')).toHaveValue(StudioExportFormat.Mp4HevcMain10);
      expect(field('resolution')).toHaveValue(StudioExportResolution.$1080P);
      await fillIn();
      await fireEvent.click(exportButton());
      expect(onExport).toHaveBeenCalledWith(expect.objectContaining(hdr10));
      await pick('color', StudioExportColor.Preserve);
      expect(field('format')).toHaveValue(StudioExportFormat.Mp4H264);
      expect(exportButton()).toBeEnabled();
    });

    it('starts Best quality as HDR10, and keeps Archive off for a format this worker never makes', async () => {
      const { onExport } = show();
      expect(preset('best')).toBeEnabled();
      await fireEvent.click(preset('best'));
      expect(preset('best')).toBeChecked();
      await fillIn();
      await fireEvent.click(exportButton());
      expect(onExport).toHaveBeenCalledWith(expect.objectContaining({ ...hdr10, quality: StudioExportQuality.High }));
      expect(preset('archive')).toBeDisabled();
      // ProRes 422 HQ needs ten bits, which this worker writes in HDR only, and HDR only as HEVC.
      expect(option('format', StudioExportFormat.Prores422Hq)).toBeDisabled();
      expect(option('format', StudioExportFormat.Prores422Hq).title).toBe(
        'frameleaf_studio_render_refusal_codec_unavailable',
      );
    });

    it('starts Archive as HDR10 on a worker that writes ProRes in HDR', async () => {
      show({ renderEvidence: cpu(8, { hdrOutputFormats: undefined }) });
      await fireEvent.click(preset('archive'));
      expect(field('format')).toHaveValue(StudioExportFormat.Prores422Hq);
      expect(field('color')).toHaveValue(StudioExportColor.Hdr10);
    });

    it('makes HDR at the project size only, and says why the smaller ones are off', async () => {
      show();
      expect(option('resolution', StudioExportResolution.$720P)).toBeEnabled();
      expect(screen.queryByTestId('studio-export-hdr-size')).toBeNull();
      await pick('color', StudioExportColor.Hdr10);
      expect(option('resolution', StudioExportResolution.$720P)).toBeDisabled();
      expect(screen.getByTestId('studio-export-hdr-size')).toBeInTheDocument();
      // Chosen anyway: the reason beside the button, and nothing is sent.
      await pick('resolution', StudioExportResolution.$720P);
      expect(exportButton()).toBeDisabled();
    });

    it('keeps an HDR film HDR at its own size, or makes it HDR10, in the one format there is', async () => {
      show({ hdrPicture: true });
      expect(field('format')).toHaveValue(StudioExportFormat.Mp4HevcMain10);
      expect(field('resolution')).toHaveValue(StudioExportResolution.$1080P);
      expect(option('resolution', StudioExportResolution.$720P)).toBeDisabled();
      expect(option('format', StudioExportFormat.Mp4H264)).toBeDisabled();
      expect(exportButton()).toBeEnabled();
      await pick('color', StudioExportColor.Hdr10);
      expect(field('format')).toHaveValue(StudioExportFormat.Mp4HevcMain10);
    });

    it('names the memory when the project itself is too large for HDR here', () => {
      show({ projectSize: { width: 3840, height: 2160 }, renderEvidence: cpu(4) });
      expect(option('color', StudioExportColor.Hdr10)).toBeDisabled();
      expect(option('format', StudioExportFormat.Mp4HevcMain10)).toBeDisabled();
      expect(option('format', StudioExportFormat.Mp4HevcMain10).title).toBe(
        'frameleaf_studio_render_refusal_hdr_memory',
      );
      expect(exportButton()).toBeEnabled();
    });

    it('goes to a photo or sound alone from HDR10 and back without a dead end', async () => {
      show();
      await pick('color', StudioExportColor.Hdr10);
      for (const value of [StudioExportFormat.SdrJpeg, StudioExportFormat.AudioMp3]) {
        expect(option('format', value)).toBeEnabled();
        await pick('format', value);
        expect(field('color')).toHaveValue(StudioExportColor.Preserve);
        expect(exportButton()).toBeEnabled();
      }
      await pick('format', StudioExportFormat.Mp4HevcMain10);
      expect(field('color')).toHaveValue(StudioExportColor.Hdr10);
      expect(field('resolution')).toHaveValue(StudioExportResolution.$1080P);
    });

    it('explains Dolby Vision, which no worker makes', () => {
      show();
      expect(option('color', StudioExportColor.DolbyVision)).toBeDisabled();
      expect(screen.getByTestId('studio-export-unavailable')).toHaveTextContent('frameleaf_studio_export_dolby_note');
    });

    it('asks for the two brightness numbers only once Export is pressed, one field at a time', async () => {
      const { onExport } = show();
      await pick('color', StudioExportColor.Hdr10);
      expect(screen.queryByText('frameleaf_studio_export_mastering_missing')).toBeNull();
      expect(screen.getByText('frameleaf_studio_export_mastering_usual')).toBeInTheDocument();
      await fireEvent.click(exportButton());
      expect(field('mastering_max')).toHaveFocus();
      expect(field('mastering_max')).toHaveAccessibleDescription(/mastering_missing/);
      expect(field('mastering_min')).toHaveAttribute('aria-invalid', 'true');
      await fireEvent.input(field('mastering_max'), { target: { value: '1000' } });
      expect(field('mastering_max')).toHaveAttribute('aria-invalid', 'false');
      await fireEvent.click(exportButton());
      expect(field('mastering_min')).toHaveFocus();
      expect(onExport).not.toHaveBeenCalled();
    });

    it('says that HDR takes long without a graphics card, and only then', async () => {
      const slow = () => screen.queryByTestId('studio-export-slow-hdr');
      const onProcessor = cpu(8, { softwareRenderer: true });
      const { rerender } = show({ renderEvidence: onProcessor });
      expect(slow()).toBeNull();
      await pick('color', StudioExportColor.Hdr10);
      expect(slow()).toHaveTextContent('frameleaf_studio_export_slow_hdr');
      expect(exportButton()).toBeEnabled();
      // A computer with a graphics card takes it as well.
      const both = [{ ...onProcessor[0], candidates: [...onProcessor[0].candidates, ...cpu()[0].candidates] }];
      await rerender({ renderEvidence: both });
      expect(slow()).toBeNull();
      await rerender({ renderEvidence: onProcessor });
      await pick('format', StudioExportFormat.AudioMp3);
      expect(slow()).toBeNull();
    });

    it('keeps the buttons outside the part that scrolls', () => {
      show();
      expect(exportButton().closest('footer')).not.toBeNull();
      expect(field('format').closest('form, div')!.contains(exportButton())).toBe(false);
    });
  });

  it('keeps Main10 when every placed video is HDR on the bundled worker, where it is an HDR master (FL-674)', () => {
    const bundled = evidence({ gpuMemoryBytes: 7 * 1024 ** 3 });
    const { sdrTenBit: _, ...candidate } = bundled.candidates![0];
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      outputIntent: 'hdr',
      hdrPicture: true,
      renderEvidence: [{ ...bundled, candidates: [candidate] }],
      onExport: vi.fn(),
    });
    expect(screen.getByLabelText('frameleaf_studio_export_format')).toHaveValue(StudioExportFormat.Mp4HevcMain10);
    expect(screen.getByLabelText('frameleaf_studio_export_resolution')).toHaveValue(StudioExportResolution.$1440P);
    expect(exportButton()).not.toBeDisabled();
  });

  it('judges an HDR working range with SDR sources as SDR, as the server seals it (FL-674)', () => {
    const bundled = evidence({ gpuMemoryBytes: 7 * 1024 ** 3 });
    const { sdrTenBit: _, ...candidate } = bundled.candidates![0];
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      outputIntent: 'hdr',
      hdrPicture: false,
      renderEvidence: [{ ...bundled, candidates: [candidate] }],
      onExport: vi.fn(),
    });
    expect(screen.getByLabelText('frameleaf_studio_export_format')).toHaveValue(StudioExportFormat.Mp4H264);
  });

  it('follows render evidence that arrives after opening, until the person picks something (FL-674)', async () => {
    const bundled = evidence({ gpuMemoryBytes: 7 * 1024 ** 3 });
    const { sdrTenBit: _, ...candidate } = bundled.candidates![0];
    const arrived = [{ ...bundled, candidates: [candidate] }];
    const view = render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      renderEvidence: [],
      onExport: vi.fn(),
    });
    const format = screen.getByLabelText('frameleaf_studio_export_format');
    const resolution = screen.getByLabelText('frameleaf_studio_export_resolution');
    // Nothing known yet: the prototype's defaults, explained.
    expect(format).toHaveValue(StudioExportFormat.Mp4HevcMain10);
    expect(screen.getByText('frameleaf_studio_render_refusal_no_qualified_worker')).toBeInTheDocument();

    await view.rerender({ renderEvidence: arrived });
    expect(format).toHaveValue(StudioExportFormat.Mp4H264);
    expect(resolution).toHaveValue(StudioExportResolution.$1440P);
    expect(exportButton()).not.toBeDisabled();

    // A choice the person made stays put when the evidence changes again.
    await fireEvent.change(resolution, { target: { value: StudioExportResolution.$720P } });
    await view.rerender({ renderEvidence: [...arrived] });
    expect(resolution).toHaveValue(StudioExportResolution.$720P);
  });

  it('refuses an empty timeline before anything is queued, and says why (FL-677)', () => {
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      renderEvidence: [evidence()],
      empty: true,
      onExport: vi.fn(),
    });
    expect(screen.getByTestId('studio-export-empty')).toHaveTextContent('frameleaf_studio_export_empty');
    expect(exportButton()).toBeDisabled();
  });

  it('keeps Studio export and Memory highlight in agreement for split-worker and supported evidence (FL-342)', async () => {
    const [candidate] = evidence().candidates!;
    for (const candidates of [
      [
        { ...candidate, outputFormats: [StudioExportFormat.Mp4H264] },
        { ...candidate, gpuMemoryBytes: 2 * 1024 ** 3 },
      ],
      [candidate],
    ]) {
      const renderEvidence = [evidence({ candidates })];
      const studio = render(StudioExportDialog, {
        open: true,
        sequenceName: 'Lake trip',
        renderEvidence,
        onExport: vi.fn(),
      });
      // A highlight renders with the Best quality settings; compare the export at the same settings.
      await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_format'), {
        target: { value: StudioExportFormat.Mp4HevcMain10 },
      });
      await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_resolution'), {
        target: { value: StudioExportResolution.$2160P },
      });
      const exportDisabled = (exportButton() as HTMLButtonElement).disabled;
      studio.unmount();
      const memory = render(MemoryHighlightDialog, {
        open: true,
        memoryTitle: 'Lake trip',
        renderEvidence,
        onStart: vi.fn(),
      });
      expect(
        (screen.getByRole('button', { name: 'frameleaf_memories_highlight_start' }) as HTMLButtonElement).disabled,
      ).toBe(exportDisabled);
      expect(exportDisabled).toBe(candidates.length > 1);
      memory.unmount();
    }
  });

  it('opens on H264/720p when qualified export proof cannot support either default (FL-342, FL-674)', async () => {
    const onExport = vi.fn();
    const [candidate] = evidence().candidates!;
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      onExport,
      renderEvidence: [
        evidence({
          // The summary also includes a preview-only 8 GiB HEVC session; it grants no export proof.
          candidates: [
            {
              ...candidate,
              gpuMemoryBytes: 2 * 1024 ** 3,
              outputFormats: [StudioExportFormat.Mp4H264],
              maxBitDepth: 8,
              hdr10: false,
            },
          ],
        }),
      ],
    });
    expect(screen.getByLabelText('frameleaf_studio_export_format')).toHaveValue(StudioExportFormat.Mp4H264);
    expect(screen.getByLabelText('frameleaf_studio_export_resolution')).toHaveValue(StudioExportResolution.$720P);
    expect(exportButton()).not.toBeDisabled();
    await fireEvent.click(exportButton());
    expect(onExport).toHaveBeenCalledWith({
      format: StudioExportFormat.Mp4H264,
      color: StudioExportColor.Preserve,
      resolution: StudioExportResolution.$720P,
      quality: StudioExportQuality.High,
      subtitleMode: StudioExportSubtitleMode.Burn,
      destination: MediaOperationDestination.Local,
    });
  });

  it('refuses every export when no qualified render worker is online', () => {
    render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', onExport: vi.fn() });
    expect(screen.getByText('frameleaf_studio_render_refusal_no_qualified_worker')).toBeInTheDocument();
    expect(exportButton()).toBeDisabled();
  });

  it('explains what Dolby Vision needs', async () => {
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      renderEvidence: [evidence()],
      onExport: vi.fn(),
    });
    await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_color'), {
      target: { value: StudioExportColor.DolbyVision },
    });
    expect(screen.getByText('frameleaf_studio_export_dolby_note').closest('footer')).not.toBeNull();
    expect(exportButton()).toBeDisabled();
  });

  describe('Smooth motion after export (FL-162, FL-159)', () => {
    const interpolation = (destinations: object[], cloudOnly = false) =>
      vi.mocked(getMlCapabilities).mockResolvedValue({
        probedAt: '2026-09-27T00:00:00.000Z',
        studio: {},
        workloads: [
          { workload: MlWorkload.Interpolation, available: true, routedDestinationId: null, cloudOnly, destinations },
        ],
      } as never);
    const home = {
      id: 'lan-1',
      kind: MlDestinationKind.Lan,
      name: 'Garage GPU',
      available: true,
      gpuMemoryBytes: null,
    };
    const cloud = { id: 'cloud-1', kind: MlDestinationKind.FrameleafCloud, name: 'Frameleaf Cloud', available: true };
    const smoothGroup = () =>
      within(screen.getByTestId('studio-export-smooth-motion')).getByRole('radiogroup', {
        name: 'frameleaf_studio_export_smooth_motion',
      });

    it('asks for it with the model slider, and sends it as its own job next to a home render', async () => {
      interpolation([home]);
      const onExport = vi.fn();
      render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', renderEvidence: [evidence()], onExport });

      await fireEvent.click(within(smoothGroup()).getAllByRole('radio')[2]);
      expect(
        await screen.findByRole('group', { name: 'frameleaf_restoration_smooth_motion_model' }),
      ).toBeInTheDocument();
      await waitFor(() => expect(screen.getByText('frameleaf_studio_export_smooth_motion_local')).toBeInTheDocument());
      await fireEvent.click(exportButton());

      expect(onExport).toHaveBeenCalledWith(
        expect.objectContaining({
          destination: MediaOperationDestination.Local,
          smoothMotion: { factor: 4, destinationId: 'lan-1' },
        }),
      );
    });

    it('keeps the export at home even when Smooth motion runs on Frameleaf Cloud, confirmed separately', async () => {
      interpolation([cloud]);
      const onExport = vi.fn();
      render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', renderEvidence: [evidence()], onExport });

      await fireEvent.click(within(smoothGroup()).getAllByRole('radio')[1]);
      await waitFor(() => expect(screen.getByText('frameleaf_studio_export_smooth_motion_cloud')).toBeInTheDocument());
      await fireEvent.click(exportButton());

      expect(onExport).toHaveBeenCalledWith(
        expect.objectContaining({
          destination: MediaOperationDestination.Local,
          smoothMotion: { factor: 2, destinationId: 'cloud-1' },
        }),
      );
    });

    it('offers one Cloud destination and leaves named catalogue choices for the Library estimate', async () => {
      auth.user.isAdmin = true;
      try {
        interpolation([cloud]);
        vi.mocked(getCloudMlStatus).mockResolvedValue({ connection: CloudMlConnection.Ready } as never);
        vi.mocked(getCloudMlModelChoices).mockResolvedValue({ choices: [] });
        vi.mocked(getCloudMlCatalog).mockResolvedValue({
          models: ['Smooth motion standard', 'Smooth motion high quality'].map((name, rank) => ({
            id: `ms_RIFE${rank}`,
            name,
            group: CloudMlModelGroup.Interpolation,
            rank,
          })),
        } as never);
        const onExport = vi.fn();
        render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', renderEvidence: [evidence()], onExport });

        await fireEvent.click(within(smoothGroup()).getAllByRole('radio')[1]);
        await waitFor(() =>
          expect(screen.getByText('frameleaf_studio_export_smooth_motion_cloud')).toBeInTheDocument(),
        );
        expect(getCloudMlCatalog).toHaveBeenCalledOnce();
        const slider = within(screen.getByRole('group', { name: 'frameleaf_restoration_smooth_motion_model' }));
        const usable = (slider.getAllByRole('radio') as HTMLInputElement[]).filter((radio) => !radio.disabled);
        expect(usable).toHaveLength(1);
        expect(usable[0]).toHaveAccessibleName(/frameleaf_enhance_model_cloud/);
        expect(slider.queryByText('Smooth motion high quality')).not.toBeInTheDocument();
        await fireEvent.click(exportButton());
        expect(onExport.mock.calls[0][0].smoothMotion).toEqual({ factor: 2, destinationId: 'cloud-1' });
      } finally {
        auth.user.isAdmin = false;
      }
    });

    it('crosses out home stops when Where work runs says Frameleaf Cloud only', async () => {
      interpolation([home, cloud], true);
      const onExport = vi.fn();
      render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', renderEvidence: [evidence()], onExport });

      await fireEvent.click(within(smoothGroup()).getAllByRole('radio')[1]);
      const slider = await screen.findByRole('group', { name: 'frameleaf_restoration_smooth_motion_model' });
      await waitFor(() => expect(screen.getByText('frameleaf_studio_export_smooth_motion_cloud')).toBeInTheDocument());

      const usable = (within(slider).getAllByRole('radio') as HTMLInputElement[]).filter((radio) => !radio.disabled);
      expect(usable).toHaveLength(1);
      expect(usable[0]).toBeChecked();
      await fireEvent.click(exportButton());
      expect(onExport).toHaveBeenCalledWith(
        expect.objectContaining({ smoothMotion: { factor: 2, destinationId: 'cloud-1' } }),
      );
    });

    it('will not export with Smooth motion nothing can run, and says so', async () => {
      interpolation([]);
      const onExport = vi.fn();
      render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', renderEvidence: [evidence()], onExport });

      await fireEvent.click(within(smoothGroup()).getAllByRole('radio')[1]);
      await waitFor(() =>
        expect(screen.getByTestId('studio-export-smooth-blocker')).toHaveTextContent(
          'frameleaf_studio_export_smooth_motion_unavailable',
        ),
      );
      expect(exportButton()).toBeDisabled();
    });
  });
});

/** FL-563: Shape, with the framing of each shot following its subject (prototype `ReframePreview`). */
describe('Studio export dialog: vertical and square', () => {
  const PROJECT = '0195e2a0-0000-7000-8000-000000000001';
  const exportButton = () => screen.getByRole('button', { name: 'frameleaf_studio_export_start' });
  const framing = {
    revision: 3,
    width: 1920,
    height: 1080,
    shots: [
      {
        clipId: 'lake',
        type: StudioReframeShotType.Video,
        assetId: '0195e2a0-0000-4000-8000-000000000002',
        from: 0,
        durationInFrames: 120,
        subject: StudioReframeSubject.Face,
        path: [
          { t: 0.15, x: 0.3 },
          { t: 0.85, x: 0.7 },
        ],
      },
      {
        clipId: 'dock',
        type: StudioReframeShotType.Image,
        assetId: null,
        from: 120,
        durationInFrames: 90,
        subject: StudioReframeSubject.None,
        path: [{ t: 0.5, x: 0.5 }],
      },
    ],
  };
  const evidence = (reframe = true): StudioRenderEvidence => ({
    destination: MediaOperationDestination.Local,
    sessions: 1,
    gpuMemoryBytes: 16 * 1024 ** 3,
    codecs: ['webcodecs-avc'],
    maxBitDepth: 8,
    hdr10: false,
    dolbyVision: false,
    candidates: [
      {
        gpuMemoryBytes: 16 * 1024 ** 3,
        outputFormats: [StudioExportFormat.Mp4H264, StudioExportFormat.Mp4HevcMain10],
        maxBitDepth: 8,
        hdr10: false,
        dolbyVision: false,
        ...(reframe && { reframe: true }),
      },
    ],
  });
  const open = (props: Record<string, unknown> = {}) => {
    const onExport = vi.fn();
    vi.mocked(getStudioFraming).mockResolvedValue(framing);
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      projectId: PROJECT,
      renderEvidence: [evidence()],
      onExport,
      ...props,
    });
    return onExport;
  };
  const shapeButton = (name: string) => screen.getByRole('radio', { name });

  it('offers Original, Vertical 9:16 and Square 1:1, starting from the original shape', async () => {
    const onExport = open();
    expect(shapeButton('frameleaf_studio_export_shape_original')).toHaveAttribute('aria-checked', 'true');
    expect(shapeButton('frameleaf_studio_export_shape_vertical')).toHaveAttribute('aria-checked', 'false');
    expect(shapeButton('frameleaf_studio_export_shape_square')).toBeInTheDocument();
    expect(getStudioFraming).not.toHaveBeenCalled();
    await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_format'), {
      target: { value: StudioExportFormat.Mp4H264 },
    });
    await fireEvent.click(exportButton());
    expect(onExport.mock.calls[0][0]).not.toHaveProperty('shape');
  });

  it('is not offered without a saved project', () => {
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      renderEvidence: [evidence()],
      onExport: vi.fn(),
    });
    expect(screen.queryByRole('radio', { name: 'frameleaf_studio_export_shape_vertical' })).not.toBeInTheDocument();
  });

  it('frames every shot automatically and exports the shape with each crop path', async () => {
    const onExport = open();
    await fireEvent.click(shapeButton('frameleaf_studio_export_shape_vertical'));
    expect(getStudioFraming).toHaveBeenCalledWith({ id: PROJECT });
    expect(await screen.findByTestId('studio-export-reframe')).toBeInTheDocument();
    // a 10-bit master cannot be reshaped: the export switches to MP4 · H.264
    expect(screen.getByLabelText('frameleaf_studio_export_format')).toHaveValue(StudioExportFormat.Mp4H264);
    // the resolution options say the shaped size
    expect(screen.getByRole('option', { name: '2160 × 3840' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '1080 × 1920' })).toBeInTheDocument();
    expect(screen.getByText(/frameleaf_studio_reframe_titles/)).toBeInTheDocument();
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(2);

    await fireEvent.click(exportButton());
    const choice = onExport.mock.calls[0][0];
    expect(choice).toMatchObject({ shape: StudioExportShape.Vertical, format: StudioExportFormat.Mp4H264 });
    expect(choice.framing).toEqual([
      {
        clipId: 'lake',
        path: [
          { t: 0.15, x: 0.3 },
          { t: 0.85, x: 0.7 },
        ],
      },
      { clipId: 'dock', path: [{ t: 0.5, x: 0.5 }] },
    ]);
  });

  it('moves a whole shot with the arrow keys, and Back to automatic undoes it', async () => {
    const onExport = open();
    await fireEvent.click(shapeButton('frameleaf_studio_export_shape_square'));
    const box = await screen.findByRole('slider', { name: 'frameleaf_studio_reframe_box' });
    const automatic = screen.getByRole('button', { name: /frameleaf_studio_reframe_automatic/ });
    expect(automatic).toBeDisabled();
    await fireEvent.keyDown(box, { key: 'ArrowRight' });
    await fireEvent.keyDown(box, { key: 'ArrowRight', shiftKey: true });
    expect(screen.getByText('frameleaf_studio_reframe_note_moved')).toBeInTheDocument();
    expect(screen.getByText(/frameleaf_studio_reframe_moved/)).toBeInTheDocument();
    await fireEvent.click(exportButton());
    // +0.06 on the whole shot, and the square crop (0.5625 of the width) is kept inside the frame
    expect(onExport.mock.calls[0][0].framing[0].path).toEqual([
      { t: 0.15, x: 0.36 },
      { t: 0.85, x: 0.7188 },
    ]);
    expect(automatic).toBeEnabled();
    await fireEvent.click(automatic);
    expect(screen.getByText('frameleaf_studio_reframe_note_auto')).toBeInTheDocument();
    await fireEvent.click(exportButton());
    expect(onExport.mock.calls[1][0].framing[0].path[0]).toEqual({ t: 0.15, x: 0.3 });
  });

  it('moves a shot by dragging its box', async () => {
    const onExport = open();
    await fireEvent.click(shapeButton('frameleaf_studio_export_shape_vertical'));
    const frame = await screen.findByTestId('studio-reframe-frame');
    frame.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 500,
      height: 281,
      right: 500,
      bottom: 281,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const box = screen.getByTestId('studio-reframe-box');
    await fireEvent.pointerDown(box, { clientX: 200, pointerId: 1 });
    await fireEvent.pointerMove(globalThis as unknown as Window, { clientX: 150, pointerId: 1 });
    await fireEvent.pointerUp(globalThis as unknown as Window, { pointerId: 1 });
    await fireEvent.click(exportButton());
    // 50 px of a 500 px frame to the left: a tenth of the width
    expect(onExport.mock.calls[0][0].framing[0].path[0].x).toBe(0.2);
  });

  it('keeps the export possible, centred, when the framing cannot be worked out', async () => {
    const onExport = vi.fn();
    vi.mocked(getStudioFraming).mockRejectedValue(new Error('offline'));
    render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      projectId: PROJECT,
      renderEvidence: [evidence()],
      onExport,
    });
    await fireEvent.click(shapeButton('frameleaf_studio_export_shape_vertical'));
    expect(await screen.findByText('frameleaf_studio_reframe_failed')).toBeInTheDocument();
    await fireEvent.click(exportButton());
    expect(onExport.mock.calls[0][0]).toMatchObject({ shape: StudioExportShape.Vertical });
    expect(onExport.mock.calls[0][0]).not.toHaveProperty('framing');
  });

  it('explains when no render worker can reframe', async () => {
    open({ renderEvidence: [evidence(false)] });
    await fireEvent.click(shapeButton('frameleaf_studio_export_shape_vertical'));
    await screen.findByTestId('studio-export-reframe');
    expect(exportButton()).toBeDisabled();
    expect(screen.getByText('frameleaf_studio_render_refusal_codec_unavailable')).toBeInTheDocument();
  });
  const include = (shape: string) => fireEvent.click(screen.getByRole('checkbox', { name: shape }));
  const checkFraming = async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_studio_export_review_shape' }));
    await screen.findByTestId('studio-export-reframe');
  };
  const confirm = () => screen.getByRole('checkbox', { name: 'frameleaf_studio_export_review_confirm' });

  it('keeps Original in a multi-shape export, with no framing check and no second shape picker', async () => {
    const onExport = open({ revision: 3 });
    await fireEvent.click(screen.getByRole('checkbox', { name: 'frameleaf_studio_export_multiple' }));
    expect(screen.getByRole('checkbox', { name: 'frameleaf_studio_export_shape_original' })).toBeChecked();
    expect(screen.queryByRole('checkbox', { name: 'frameleaf_studio_export_shape_landscape' })).toBeNull();
    expect(screen.queryByRole('radio', { name: 'frameleaf_studio_export_shape_vertical' })).toBeNull();
    expect(screen.getByTestId('studio-export-delivery-original')).toHaveTextContent(
      'frameleaf_studio_export_shape_ready',
    );
    expect(exportButton()).toBeEnabled();
    await fireEvent.click(exportButton());
    expect(onExport.mock.calls[0]![0].deliveries).toEqual([expect.objectContaining({ shape: 'original' })]);
    expect(onExport.mock.calls[0]![0].deliveries[0]).not.toHaveProperty('framing');
  });

  it('preserves a pending batch and its reviewed crop across reopen, then resets for a new export', async () => {
    vi.mocked(getStudioFraming).mockResolvedValue(framing);
    const onExport = vi.fn();
    const ui = render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      projectId: PROJECT,
      revision: 3,
      renderEvidence: [evidence()],
      onExport,
    });
    const multiple = () => screen.getByRole('checkbox', { name: 'frameleaf_studio_export_multiple' });
    await fireEvent.click(multiple());
    await include('frameleaf_studio_export_shape_vertical');
    await checkFraming();
    await fireEvent.keyDown(screen.getByTestId('studio-reframe-box'), { key: 'ArrowRight' });
    await fireEvent.click(confirm());
    await fireEvent.click(exportButton());
    const reviewed = onExport.mock.calls[0]![0];
    expect(reviewed.deliveries).toHaveLength(2);
    await ui.rerender({ open: false, retryPending: true });
    await ui.rerender({ open: true, retryPending: true });
    expect(multiple()).toBeChecked();
    expect(exportButton()).toBeEnabled();
    await fireEvent.click(exportButton());
    expect(onExport.mock.calls[1]![0]).toEqual(reviewed);
    // Clearing a refused changed batch must not erase the deliberate next choice while open.
    await ui.rerender({ retryPending: false });
    expect(multiple()).toBeChecked();
    await ui.rerender({ open: false });
    await ui.rerender({ open: true });
    expect(multiple()).not.toBeChecked();
  });

  it('queues multiple checked shapes with independent crop adjustments and asks again when settings change', async () => {
    const onExport = open({ revision: 3 });
    await fireEvent.click(screen.getByRole('checkbox', { name: 'frameleaf_studio_export_multiple' }));
    await include('frameleaf_studio_export_shape_vertical');
    expect(exportButton()).toBeDisabled();
    expect(screen.getByTestId('studio-export-blocker')).toHaveTextContent('frameleaf_studio_export_check_before');
    await checkFraming();
    const crop = screen.getByTestId('studio-reframe-box');
    await fireEvent.keyDown(crop, { key: 'ArrowRight', shiftKey: true });
    await fireEvent.click(confirm());
    expect(exportButton()).toBeEnabled();
    expect(screen.queryByTestId('studio-export-blocker')).toBeNull();
    await fireEvent.click(exportButton());
    const choice = onExport.mock.calls[0]![0];
    expect(choice.reviewedRevision).toBe(3);
    expect(choice.deliveries.map((item: { shape: string }) => item.shape)).toEqual(['original', 'vertical']);
    expect(choice.deliveries[1].framing[0].path[0].x).toBe(0.35);
    await fireEvent.change(screen.getByLabelText('frameleaf_studio_export_resolution'), {
      target: { value: StudioExportResolution.$1080P },
    });
    expect(exportButton()).toBeDisabled();
    expect(screen.getByTestId('studio-export-delivery-vertical')).toHaveTextContent(
      'frameleaf_studio_export_review_again',
    );
  });

  it('moves the framing check off a shape that is no longer chosen', async () => {
    open({ revision: 3 });
    await fireEvent.click(screen.getByRole('checkbox', { name: 'frameleaf_studio_export_multiple' }));
    await include('frameleaf_studio_export_shape_vertical');
    await checkFraming();
    await include('frameleaf_studio_export_shape_vertical');
    expect(screen.queryByRole('checkbox', { name: 'frameleaf_studio_export_review_confirm' })).toBeNull();
    expect(screen.queryByTestId('studio-export-reframe')).toBeNull();
  });

  it('says why Export is off when no shape is chosen', async () => {
    open({ revision: 3 });
    await fireEvent.click(screen.getByRole('checkbox', { name: 'frameleaf_studio_export_multiple' }));
    await include('frameleaf_studio_export_shape_original');
    expect(exportButton()).toBeDisabled();
    expect(screen.getByTestId('studio-export-blocker')).toHaveTextContent('frameleaf_studio_export_choose_shape');
  });

  it('blocks a batch if the framing came from another saved revision', async () => {
    open({ revision: 4 });
    await fireEvent.click(screen.getByRole('checkbox', { name: 'frameleaf_studio_export_multiple' }));
    await include('frameleaf_studio_export_shape_vertical');
    await checkFraming();
    expect(confirm()).toBeDisabled();
    expect(exportButton()).toBeDisabled();
    expect(screen.getByText('frameleaf_studio_export_revision_changed')).toBeInTheDocument();
  });

  it('invalidates previously checked framing when the saved project revision changes', async () => {
    vi.mocked(getStudioFraming).mockResolvedValue(framing);
    const ui = render(StudioExportDialog, {
      open: true,
      sequenceName: 'Lake trip',
      projectId: PROJECT,
      revision: 3,
      renderEvidence: [evidence()],
      onExport: vi.fn(),
    });
    await fireEvent.click(screen.getByRole('checkbox', { name: 'frameleaf_studio_export_multiple' }));
    await include('frameleaf_studio_export_shape_vertical');
    await checkFraming();
    await fireEvent.click(confirm());
    expect(exportButton()).toBeEnabled();
    await ui.rerender({ revision: 4 });
    expect(exportButton()).toBeDisabled();
    expect(screen.getByText('frameleaf_studio_export_revision_changed')).toBeInTheDocument();
  });

  it('shows a failed shape with its reason and a named Try again', () => {
    open({
      revision: 3,
      retryPending: true,
      deliveryResults: [
        { shape: 'original', queued: true, error: null },
        { shape: 'square', queued: false, error: 'No computer can make this shape.' },
      ],
    });
    const failed = screen.getByTestId('studio-export-result-square');
    expect(failed).toHaveClass('failed');
    expect(failed).toHaveTextContent('frameleaf_studio_export_shape_square');
    expect(failed).toHaveTextContent('No computer can make this shape.');
    expect(screen.getByTestId('studio-export-result-original')).not.toHaveClass('failed');
    expect(screen.getByRole('button', { name: /frameleaf_studio_export_retry/ })).toBeInTheDocument();
  });

  it('offers Send to another editor only when the route can open it, and closes for it (FL-1566)', async () => {
    const onSendBack = vi.fn();
    const { unmount } = render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', onExport: vi.fn() });
    expect(screen.queryByRole('button', { name: 'frameleaf_studio_send_back_action' })).toBeNull();
    unmount();

    render(StudioExportDialog, { open: true, sequenceName: 'Lake trip', onExport: vi.fn(), onSendBack });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_studio_send_back_action' }));
    expect(onSendBack).toHaveBeenCalledOnce();
  });
});

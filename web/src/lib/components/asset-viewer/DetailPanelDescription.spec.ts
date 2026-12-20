import { updateAsset } from '@frameleaf/sdk';
import '@testing-library/jest-dom/vitest';
import { render, screen, waitFor } from '@testing-library/svelte';
import userEventLib from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DescriptionReview } from '$lib/frameleaf/info-panel';
import { assetFactory as buildAsset } from '@test-data/factories/asset-factory';
import DescriptionPanel from './DetailPanelDescription.svelte';

// Aliases for shared specs below
const userEvent = userEventLib;
const assetFactory = buildAsset;
const DetailPanelDescription = DescriptionPanel;
// Mock SDK mutations while keeping types and utilities intact
vi.mock('@frameleaf/sdk', async () => {
  const sdk = await vi.importActual<typeof import('@frameleaf/sdk')>('@frameleaf/sdk');
  return { ...sdk, updateAsset: vi.fn(), getAssetInfo: vi.fn() };
});

function detailPanelDescriptionSuite() {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('connects the Description heading to its box (FL-2123)', async () => {
    const user = userEvent.setup();
    render(DetailPanelDescription, { asset: assetFactory.build({ exifInfo: { description: '' } }), isOwner: true });
    // The specs run without messages, so the name is the key.
    const box = screen.getByRole('textbox', { name: 'frameleaf_info_description' });
    await user.click(screen.getByText('frameleaf_info_description'));
    expect(box).toHaveFocus();
  });

  function assetSwitchingSuite() {
    async function verifyUnsavedDraftCleared() {
      const actor = userEvent.setup();
      const firstAsset = buildDescribedAsset('asset-alpha', '');
      const secondAsset = buildDescribedAsset('asset-beta', '');
      const view = render(DetailPanelDescription, { props: { asset: firstAsset, isOwner: true } });
      const input = screen.getByTestId('autogrow-textarea') as HTMLTextAreaElement;
      await actor.type(input, 'unsaved draft');
      expect(input).toHaveValue('unsaved draft');
      await view.rerender({ asset: secondAsset, isOwner: true });
      expect(screen.getByTestId('autogrow-textarea')).toHaveValue('');
    }
    async function verifyDescriptionSynced() {
      const firstAsset = buildDescribedAsset('asset-alpha', 'first description');
      const secondAsset = buildDescribedAsset('asset-beta', 'second description');
      const view = render(DetailPanelDescription, { props: { asset: firstAsset, isOwner: true } });
      expect(screen.getByTestId('autogrow-textarea')).toHaveValue('first description');
      await view.rerender({ asset: secondAsset, isOwner: true });
      expect(screen.getByTestId('autogrow-textarea')).toHaveValue('second description');
    }
    it('discards an unsaved draft when switching to another asset', verifyUnsavedDraftCleared);
    it('synchronizes the textarea value with the newly selected asset description', verifyDescriptionSynced);
  }
  describe('asset switching behavior', assetSwitchingSuite);

  // FL-36: an inline edit reports its own failure and offers only the recovery that can work.
  const typeAndBlur = async (value: string) => {
    const user = userEvent.setup();
    const textarea = screen.getByTestId('autogrow-textarea');
    await user.type(textarea, value);
    await user.tab();
  };

  it('hands the saved description to the viewer', async () => {
    vi.mocked(updateAsset).mockResolvedValue(undefined as never);
    const onAssetRefresh = vi.fn();
    const asset = assetFactory.build({ exifInfo: { description: '' } });
    render(DetailPanelDescription, { props: { asset, isOwner: true, onAssetRefresh } });

    await typeAndBlur('a lake at dusk');

    await waitFor(() =>
      expect(onAssetRefresh).toHaveBeenCalledWith(
        expect.objectContaining({ id: asset.id, exifInfo: expect.objectContaining({ description: 'a lake at dusk' }) }),
      ),
    );
  });

  it('offers a retry when the save never reached a verdict', async () => {
    vi.mocked(updateAsset).mockRejectedValue({ status: 503, data: { statusCode: 503, message: 'unavailable' } });

    render(DetailPanelDescription, {
      props: { asset: assetFactory.build({ exifInfo: { description: '' } }), isOwner: true },
    });

    await typeAndBlur('a lake at dusk');

    await waitFor(() => expect(screen.getByText('frameleaf_info_error_network')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'frameleaf_info_retry' })).toBeInTheDocument();
    // The typed value is kept so the retry replays it rather than an empty description.
    expect(screen.getByTestId('autogrow-textarea')).toHaveValue('a lake at dusk');
  });

  it('does not offer a retry for a change the user is not allowed to make', async () => {
    vi.mocked(updateAsset).mockRejectedValue({ status: 403, data: { statusCode: 403, message: 'forbidden' } });

    render(DetailPanelDescription, {
      props: { asset: assetFactory.build({ exifInfo: { description: '' } }), isOwner: true },
    });

    await typeAndBlur('a lake at dusk');

    await waitFor(() => expect(screen.getByText('frameleaf_info_error_forbidden')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'frameleaf_info_retry' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'frameleaf_info_reload' })).not.toBeInTheDocument();
  });

  it('offers a reload, and not a retry, when the asset changed somewhere else', async () => {
    vi.mocked(updateAsset).mockRejectedValue({ status: 404, data: { statusCode: 404, message: 'gone' } });

    render(DetailPanelDescription, {
      props: { asset: assetFactory.build({ exifInfo: { description: '' } }), isOwner: true },
    });

    await typeAndBlur('a lake at dusk');

    await waitFor(() => expect(screen.getByText('frameleaf_info_error_stale')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'frameleaf_info_reload' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'frameleaf_info_retry' })).not.toBeInTheDocument();
  });

  // FL-36 AI provenance (MediaViewer.jsx:2574-2592): the sparkle "AI" badge, or "Yours".
  describe('provenance badge', () => {
    const review = (overrides: Partial<DescriptionReview>): DescriptionReview => ({
      source: 'generated',
      status: 'success',
      modelName: 'vision-model',
      confidencePercent: 87,
      suggestion: null,
      canAccept: false,
      canClear: true,
      error: null,
      ...overrides,
    });
    const asset = assetFactory.build({ exifInfo: { description: 'A lake at dusk' } });

    it('marks an AI-written description with the model and confidence', () => {
      render(DetailPanelDescription, { props: { asset, isOwner: true, review: review({}) } });
      const badge = screen.getByTestId('frameleaf-description-provenance');
      expect(badge).toHaveClass('fl-provenance-ai');
      expect(badge).toHaveTextContent('frameleaf_info_description_ai');
      expect(badge).toHaveAttribute('title', 'frameleaf_info_written_by_ai · vision-model · frameleaf_info_confidence');
    });

    it('drops the confidence when none was reported', () => {
      render(DetailPanelDescription, {
        props: { asset, isOwner: true, review: review({ confidencePercent: null }) },
      });
      expect(screen.getByTestId('frameleaf-description-provenance')).toHaveAttribute(
        'title',
        'frameleaf_info_written_by_ai · vision-model',
      );
    });

    it('says "Yours" for a description the owner wrote, and nothing without one', async () => {
      const { rerender } = render(DetailPanelDescription, {
        props: { asset, isOwner: true, review: review({ source: 'manual' }) },
      });
      const badge = screen.getByTestId('frameleaf-description-provenance');
      expect(badge).not.toHaveClass('fl-provenance-ai');
      expect(badge).toHaveTextContent('frameleaf_info_description_yours');

      await rerender({ asset, isOwner: true, review: review({ source: 'none' }) });
      expect(screen.queryByTestId('frameleaf-description-provenance')).toBeNull();
    });
  });
}

describe('DetailPanelDescription suite', detailPanelDescriptionSuite);

function buildDescribedAsset(id: string, description: string) {
  return assetFactory.build({ id, exifInfo: { description } });
}

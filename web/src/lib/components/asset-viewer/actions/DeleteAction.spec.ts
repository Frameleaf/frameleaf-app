import type { AssetResponseDto } from '@frameleaf/sdk';
import { AssetVisibility } from '@frameleaf/sdk';
import '@testing-library/jest-dom/vitest';
import * as testingLibrary from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithTooltips as mountWithTooltips } from '$tests/helpers';
import { assetFactory as buildAsset } from '@test-data/factories/asset-factory';
import DeleteActionControl from './DeleteAction.svelte';

const { fireEvent } = testingLibrary;

vi.mock(import('$lib/managers/feature-flags-manager.svelte'), () => ({
  featureFlagsManager: {
    init: vi.fn(),
    loadFeatureFlags: vi.fn(),
    value: { trash: true },
  } as never,
}));

function renderDeleteControl(target: AssetResponseDto) {
  const props = { asset: target, onAction: vi.fn(), preAction: vi.fn() };

  return mountWithTooltips(DeleteActionControl, props);
}

function buildActiveAsset() {
  return buildAsset.build({ isTrashed: false });
}

function buildTrashedAsset() {
  return buildAsset.build({ isTrashed: true, visibility: AssetVisibility.Timeline });
}

function deleteKeysSuite() {
  let asset: AssetResponseDto;

  beforeEach(() => (asset = buildActiveAsset()));

  afterEach(() => document.body.replaceChildren());

  const renderAction = () => {
    const preAction = vi.fn(() => Promise.reject(new Error('stop before the request')));
    mountWithTooltips(DeleteActionControl, { asset, onAction: vi.fn(), preAction });
    return preAction;
  };

  async function verifyBackspaceMovesToTrash() {
    const preAction = renderAction();
    await fireEvent.keyDown(document.body, { key: 'Backspace' });
    expect(preAction).toHaveBeenCalledTimes(1);
  }

  async function verifyBackspaceIgnoredOnFocusedControl() {
    const preAction = renderAction();
    const button = document.createElement('button');
    document.body.append(button);
    await fireEvent.keyDown(button, { key: 'Backspace' });
    expect(preAction).not.toHaveBeenCalled();
  }

  async function verifyDeleteKeysIgnoredWhileDialogOpen() {
    const preAction = renderAction();
    const dialog = document.createElement('dialog');
    dialog.setAttribute('open', '');
    document.body.append(dialog);
    await fireEvent.keyDown(document.body, { key: 'Backspace' });
    await fireEvent.keyDown(document.body, { key: 'Delete' });
    expect(preAction).not.toHaveBeenCalled();
  }

  it('moves the item to the trash on Backspace from the viewer itself', verifyBackspaceMovesToTrash);

  it('leaves Backspace to a focused control', verifyBackspaceIgnoredOnFocusedControl);

  it('does nothing while a dialog is open over the viewer', verifyDeleteKeysIgnoredWhileDialogOpen);
}

function activeAssetSuite() {
  let asset: AssetResponseDto;

  beforeEach(() => (asset = buildActiveAsset()));

  function verifyMoveToTrashControl() {
    const view = renderDeleteControl(asset);
    expect(view.getByLabelText('frameleaf_viewer_move_to_trash')).toBeInTheDocument();
    expect(view.queryByTitle('frameleaf_viewer_delete_permanently')).toBeNull();
  }

  it('renders a move-to-trash control without a permanent delete tooltip', verifyMoveToTrashControl);
}

function trashedAssetSuite() {
  let asset: AssetResponseDto;

  beforeEach(() => (asset = buildTrashedAsset()));

  function verifyRestoreAndDeletePermanently() {
    const view = renderDeleteControl(asset);
    expect(view.getByLabelText('restore')).toBeInTheDocument();
    expect(view.getByLabelText('frameleaf_viewer_delete_permanently')).toBeInTheDocument();
    expect(view.queryByLabelText('frameleaf_viewer_move_to_trash')).toBeNull();
  }

  function verifyNoRestoreForLocked() {
    const view = renderDeleteControl({ ...asset, visibility: AssetVisibility.Locked });
    expect(view.queryByLabelText('restore')).toBeNull();
  }

  it('displays Restore and Delete permanently in place of Move to trash (V-4)', verifyRestoreAndDeletePermanently);

  it('never offers Restore for a Locked item', verifyNoRestoreForLocked);
}

function deleteActionSuite() {
  describe('active (non-trashed) assets', activeAssetSuite);

  describe('the delete keys', deleteKeysSuite);

  describe('trashed assets', trashedAssetSuite);
}

describe('DeleteAction', deleteActionSuite);

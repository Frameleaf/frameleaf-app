import type { AssistantActionResponseDto, AssistantAskResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import en from '../../../../../i18n/en.json';
import AssistantActions from './AssistantActions.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const action = (overrides: Partial<AssistantActionResponseDto> = {}) =>
  ({
    id: '0195e2a0-0000-7000-8000-000000000001',
    kind: 'create_album',
    status: 'proposed',
    question: 'Make an album of these called Lake 2026',
    total: 14,
    sampleAssetIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
    skipped: [],
    albumId: null,
    albumName: 'Lake 2026',
    tags: [],
    bursts: null,
    keptAssetIds: [],
    mediaOperationId: null,
    createdAt: '2026-12-10T16:41:00.000Z',
    appliedAt: null,
    undoneAt: null,
    undoExpiresAt: null,
    canUndo: false,
    undo: null,
    ...overrides,
  }) as AssistantActionResponseDto;

const applied = (overrides: Partial<AssistantActionResponseDto> = {}) =>
  action({ status: 'applied', appliedAt: '2026-12-10T16:41:00.000Z', canUndo: true, albumId: 'album-1', ...overrides });

const answer = (request: AssistantAskResponseDto['request'], ids: string[] = []): AssistantAskResponseDto =>
  ({
    query: 'Make an album of these called Lake 2026',
    summary: '',
    answeredBy: 'rules',
    plan: {},
    results: {
      assets: { items: ids.map((id) => ({ id })), total: ids.length, count: ids.length, facets: [], nextPage: null },
      albums: { items: [], total: 0, count: 0, facets: [] },
    },
    reasons: [],
    warnings: [],
    request,
  }) as unknown as AssistantAskResponseDto;

const album = { tool: 'create_album', arguments: { name: 'Lake 2026' }, about: null };

describe('AssistantActions (FL-986)', () => {
  beforeAll(() => {
    addMessages('dev', en);
  });
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('proposes a change for the items on screen and changes nothing before Confirm', async () => {
    sdkMock.proposeAssistantAction.mockResolvedValue(
      action({ skipped: [{ reason: 'locked', count: 2, sampleAssetIds: [] }] }),
    );
    render(AssistantActions, { response: answer(album), shownIds: ['a', 'b'] });

    expect(await screen.findByRole('heading', { name: 'Create album “Lake 2026” with 14 photos' })).toBeInTheDocument();
    expect(sdkMock.proposeAssistantAction).toHaveBeenCalledWith({
      assistantActionProposeDto: {
        question: 'Make an album of these called Lake 2026',
        tool: 'create_album',
        arguments: { name: 'Lake 2026' },
        assetIds: ['a', 'b'],
      },
    });
    expect(screen.getByText('Here’s what I’ll do. Nothing changes until you confirm.')).toBeInTheDocument();
    expect(screen.getByText('Create a new album, “Lake 2026”')).toBeInTheDocument();
    expect(screen.getByText('Add 14 photos to it')).toBeInTheDocument();
    expect(screen.getByText('The original files are not moved, changed or deleted.')).toBeInTheDocument();
    expect(screen.getByText(/2 photos are left out/)).toBeInTheDocument();
    // six thumbnails and the rest as a count, as the mock draws it
    expect(screen.getByText('+8')).toBeInTheDocument();
    expect(sdkMock.applyAssistantAction).not.toHaveBeenCalled();
  });

  it('proposes for the results when the request searched for them', async () => {
    sdkMock.proposeAssistantAction.mockResolvedValue(action());
    render(AssistantActions, {
      response: answer({ ...album, about: 'the lake trip' }, ['x', 'y', 'z']),
      shownIds: ['a'],
    });

    await screen.findByRole('heading', { name: /Create album/ });
    expect(sdkMock.proposeAssistantAction.mock.calls[0][0].assistantActionProposeDto.assetIds).toEqual(['x', 'y', 'z']);
  });

  it('asks for a search first when there is nothing on screen', async () => {
    render(AssistantActions, { response: answer(album) });

    expect(await screen.findByText('Search for the photos first, then ask for the change.')).toBeInTheDocument();
    expect(sdkMock.proposeAssistantAction).not.toHaveBeenCalled();
  });

  it('says nothing was changed on Cancel', async () => {
    sdkMock.proposeAssistantAction.mockResolvedValue(action());
    render(AssistantActions, { response: answer(album), shownIds: ['a'] });

    await fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

    expect(screen.getByText('Okay, nothing was changed.')).toBeInTheDocument();
    expect(sdkMock.applyAssistantAction).not.toHaveBeenCalled();
  });

  it('applies on Confirm, then offers Undo and the album', async () => {
    sdkMock.proposeAssistantAction.mockResolvedValue(action());
    sdkMock.applyAssistantAction.mockResolvedValue(applied());
    sdkMock.undoAssistantAction.mockResolvedValue(
      applied({ status: 'undone', canUndo: false, undo: { restored: 14, skipped: [] } as never }),
    );
    render(AssistantActions, { response: answer(album), shownIds: ['a'] });

    await fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));

    expect(await screen.findByText('Done: album “Lake 2026” has 14 photos')).toBeInTheDocument();
    expect(sdkMock.applyAssistantAction).toHaveBeenCalledWith({
      id: '0195e2a0-0000-7000-8000-000000000001',
      assistantActionApplyDto: { confirm: true },
    });
    expect(screen.getByText('Undo it here, or for 30 days from Assistant history.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open the album' })).toBeInTheDocument();

    // the card's Undo comes first; the toast, rendered after it, offers one too
    await fireEvent.click(screen.getAllByRole('button', { name: 'Undo' })[0]);

    // the card and the toast both say so
    await waitFor(() => expect(screen.getAllByText('Undone.')).toHaveLength(2));
    expect(sdkMock.undoAssistantAction).toHaveBeenCalledWith({ id: '0195e2a0-0000-7000-8000-000000000001' });
  });

  it('asks for the PIN before a move to Locked is confirmed', async () => {
    sdkMock.proposeAssistantAction.mockResolvedValue(
      action({ kind: 'move_to_locked', albumName: null, needsUnlock: true, sampleAssetIds: [] }),
    );
    render(AssistantActions, {
      response: answer({ tool: 'move_to_locked', arguments: {}, about: null }),
      shownIds: ['a'],
    });

    expect(await screen.findByRole('heading', { name: 'Move 14 photos to Locked' })).toBeInTheDocument();
    expect(screen.getByText('Nothing is deleted.')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    expect(sdkMock.applyAssistantAction).not.toHaveBeenCalled();
  });

  it('says why when the server refuses a proposal', async () => {
    sdkMock.proposeAssistantAction.mockRejectedValue({ data: { message: 'No partner of yours has that name' } });
    render(AssistantActions, {
      response: answer({ tool: 'share_with', arguments: { person: 'Sam' }, about: null }),
      shownIds: ['a'],
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(/No partner of yours has that name|couldn’t be made/);
  });

  it('lists confirmed changes in Assistant history with Undo, Undone and older than 30 days', async () => {
    sdkMock.getAssistantActions.mockResolvedValue({
      hasMore: false,
      actions: [
        applied(),
        applied({ id: 'a2', kind: 'tag', total: 36, tags: ['receipts'], albumName: null }),
        applied({ id: 'a3', kind: 'add_to_album', total: 9, albumName: 'Summer', status: 'undone', canUndo: false }),
        applied({ id: 'a4', kind: 'favourite', total: 12, albumName: null, status: 'expired', canUndo: false }),
        action({ id: 'a5' }),
      ],
    });
    sdkMock.undoAssistantAction.mockResolvedValue(
      applied({ id: 'a2', kind: 'tag', total: 36, tags: ['receipts'], status: 'undone', canUndo: false }),
    );
    render(AssistantActions, { historyOpen: true });

    const list = await screen.findByRole('list');
    const rows = within(list).getAllByRole('listitem');
    // the unconfirmed proposal changed nothing and is not history
    expect(rows).toHaveLength(4);
    expect(rows[0]).toHaveTextContent('Created album “Lake 2026” with 14 photos');
    expect(rows[1]).toHaveTextContent('Tagged 36 photos “receipts”');
    expect(rows[2]).toHaveTextContent('Undone');
    expect(rows[3]).toHaveTextContent('Older than 30 days');
    expect(within(rows[2]).queryByRole('button')).toBeNull();
    expect(within(rows[3]).queryByRole('button')).toBeNull();

    await fireEvent.click(within(rows[1]).getByRole('button', { name: 'Undo: Tagged 36 photos “receipts”' }));

    await waitFor(() => expect(within(list).getAllByRole('listitem')[1]).toHaveTextContent('Undone'));
    expect(sdkMock.undoAssistantAction).toHaveBeenCalledWith({ id: 'a2' });
  });

  it('drops an older page when history is reopened while it loads, so no row appears twice', async () => {
    let older: (page: { hasMore: boolean; actions: AssistantActionResponseDto[] }) => void = () => {};
    sdkMock.getAssistantActions
      .mockResolvedValueOnce({ hasMore: true, actions: [applied()] })
      .mockReturnValueOnce(new Promise((resolve) => (older = resolve)) as never)
      .mockResolvedValueOnce({ hasMore: true, actions: [applied()] });
    const { rerender } = render(AssistantActions, { historyOpen: true });

    await fireEvent.click(await screen.findByRole('button', { name: 'Load More' }));
    await rerender({ historyOpen: false });
    await rerender({ historyOpen: true });
    await waitFor(() => expect(sdkMock.getAssistantActions).toHaveBeenCalledTimes(3));
    older({ hasMore: false, actions: [applied({ id: 'a2', kind: 'tag', total: 36, tags: ['receipts'] })] });

    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1));
    expect(screen.queryByText('Tagged 36 photos “receipts”')).toBeNull();
  });
});

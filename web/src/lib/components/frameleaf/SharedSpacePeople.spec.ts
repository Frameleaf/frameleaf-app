import {
  getSharedSpaceChanges,
  linkSharedSpacePerson,
  renameSharedSpacePerson,
  undoSharedSpaceChange,
  unlinkSharedSpacePerson,
  updatePerson,
  AlbumKind,
  type SharedSpacePersonResponseDto,
  type UserResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { albumFactory } from '@test-data/factories/album-factory';
import { personFactory } from '@test-data/factories/person-factory';
import en from '../../../../../i18n/en.json';
import SharedSpacePeople from './SharedSpacePeople.svelte';

vi.mock('$lib/utils');
vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  getSharedSpaceChanges: vi.fn(),
  linkSharedSpacePerson: vi.fn(),
  renameSharedSpacePerson: vi.fn(),
  undoSharedSpaceChange: vi.fn(),
  unlinkSharedSpacePerson: vi.fn(),
  updatePerson: vi.fn(),
}));

const bo = { id: 'bo', name: 'Bo', email: 'bo@example.com' } as unknown as UserResponseDto;

const space = albumFactory.build({ id: 'space-1', albumName: 'Family Space', kind: AlbumKind.Space });

const link = (overrides: Partial<SharedSpacePersonResponseDto>): SharedSpacePersonResponseDto => ({
  id: 'link-1',
  name: 'Grandma',
  assetCount: 12,
  coverAssetId: null,
  linkedAt: '2026-09-20T00:00:00.000Z',
  linkedBy: bo,
  canUnlink: false,
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  addMessages('dev', en);
  vi.mocked(getSharedSpaceChanges).mockResolvedValue({ changes: [] });
});

describe('SharedSpacePeople', () => {
  it("shows the space's own name for someone and who added them", () => {
    render(SharedSpacePeople, { space, linked: [link({})], candidates: [], onChanged: vi.fn() });

    expect(screen.getByText('Grandma')).toBeInTheDocument();
    expect(screen.getByText(/12 items/)).toBeInTheDocument();
    expect(screen.getByText(/Added by Bo/)).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_spaces_people_seen_empty)).toBeInTheDocument();
  });

  it('never offers a person the member has hidden', () => {
    const shown = personFactory.build({ id: 'p-shown', name: 'Nan', isHidden: false });
    const hidden = personFactory.build({ id: 'p-hidden', name: 'Secret', isHidden: true });
    render(SharedSpacePeople, { space, linked: [], candidates: [shown, hidden], onChanged: vi.fn() });

    const options = [...screen.getByRole('combobox').querySelectorAll('option')].map((option) => option.value);
    expect(options).toEqual(['', 'p-shown']);
  });

  it('publishes under a name the space keeps, without renaming anyone in the library', async () => {
    const onChanged = vi.fn();
    const person = personFactory.build({ id: 'p-1', name: 'Mum', isHidden: false });
    render(SharedSpacePeople, { space, linked: [], candidates: [person], onChanged });

    await fireEvent.change(screen.getByRole('combobox'), {
      target: { value: 'p-1' },
    });
    const name = screen.getByRole('textbox');
    await waitFor(() => expect(name).toHaveValue('Mum'));
    await fireEvent.input(name, { target: { value: 'Grandma' } });
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_spaces_person_link }));

    await waitFor(() =>
      expect(linkSharedSpacePerson).toHaveBeenCalledWith({
        id: 'space-1',
        sharedSpacePersonLinkDto: { personId: 'p-1', name: 'Grandma' },
      }),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(updatePerson).not.toHaveBeenCalled();
  });

  it('removes a link by its link id, only where the server allows it', async () => {
    render(SharedSpacePeople, {
      space,
      linked: [link({ canUnlink: true }), link({ id: 'link-2', name: 'Uncle', canUnlink: false })],
      candidates: [],
      onChanged: vi.fn(),
    });

    expect(screen.queryByRole('button', { name: "Remove Uncle from this shared space's people" })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: "Remove Grandma from this shared space's people" }));

    await waitFor(() => expect(unlinkSharedSpacePerson).toHaveBeenCalledWith({ id: 'space-1', linkId: 'link-1' }));
    expect(updatePerson).not.toHaveBeenCalled();
  });
  describe('naming people for everyone (FL-794)', () => {
    it('offers Correct and Name only to someone who may change details', () => {
      const people = [link({}), link({ id: 'link-2', name: '' })];
      const { unmount } = render(SharedSpacePeople, { space, linked: people, candidates: [], onChanged: vi.fn() });
      expect(screen.queryByRole('button', { name: en.frameleaf_spaces_person_correct })).not.toBeInTheDocument();
      unmount();

      render(SharedSpacePeople, { space, linked: people, candidates: [], canEditDetails: true, onChanged: vi.fn() });
      expect(screen.getByRole('button', { name: en.frameleaf_spaces_person_correct })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: en.frameleaf_spaces_person_name_action })).toBeInTheDocument();
    });

    it("saves the space's name for everyone, never the member's own person", async () => {
      const onChanged = vi.fn();
      vi.mocked(renameSharedSpacePerson).mockResolvedValue({ linked: [], candidates: [] });
      render(SharedSpacePeople, { space, linked: [link({})], candidates: [], canEditDetails: true, onChanged });

      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_spaces_person_correct }));
      await fireEvent.input(screen.getByRole('textbox'), { target: { value: 'Aunt Rosa ' } });
      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_spaces_save_for_everyone }));

      await waitFor(() => expect(onChanged).toHaveBeenCalled());
      expect(renameSharedSpacePerson).toHaveBeenCalledWith({
        id: 'space-1',
        linkId: 'link-1',
        sharedSpacePersonRenameDto: { name: 'Aunt Rosa' },
      });
      expect(updatePerson).not.toHaveBeenCalled();
    });

    it('lists the changes made in the space, with Undo where the server allows it', async () => {
      vi.mocked(getSharedSpaceChanges).mockResolvedValue({
        changes: [
          {
            id: 'change-1',
            createdAt: new Date().toISOString(),
            actor: bo,
            assetId: null,
            personLinkId: 'link-1',
            before: { name: 'Emma' },
            after: { name: 'Aunt Rosa' },
            undoOfId: null,
            undone: false,
            canUndo: true,
          },
        ],
      });
      vi.mocked(undoSharedSpaceChange).mockResolvedValue({} as never);
      const onChanged = vi.fn();
      render(SharedSpacePeople, { space, linked: [link({})], candidates: [], canEditDetails: true, onChanged });

      expect(await screen.findByText('Bo named a face Aunt Rosa')).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_space_change_undo }));
      await waitFor(() => expect(undoSharedSpaceChange).toHaveBeenCalledWith({ id: 'space-1', changeId: 'change-1' }));
      await waitFor(() => expect(onChanged).toHaveBeenCalled());
    });
  });
});

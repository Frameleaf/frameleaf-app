import type { PersonResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, locale, register, waitLocale } from 'svelte-i18n';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { goto } from '$app/navigation';
import { deferredPromise } from '@test-data/deferred';
import { personFactory } from '@test-data/factories/person-factory';
import FamilySection from './FamilySection.svelte';

// The three relationship calls are not in the generated SDK until it is next regenerated, so they are added here.
const api = vi.hoisted(() => ({
  createPersonRelationship: vi.fn(),
  deletePersonRelationship: vi.fn(),
  getPersonRelationships: vi.fn(),
  getPeoplePicker: vi.fn(),
  isHttpError: vi.fn(),
}));
vi.mock('@frameleaf/sdk', async (original) => ({ ...(await original<object>()), ...api }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const relative = (id: string, name: string) => ({
  id,
  name,
  birthDate: null,
  thumbnailPath: '',
  isHidden: false,
});
const none = { parents: [], children: [], partners: [], siblings: [], inferredSiblingIds: [] };
const personWith = (relationships: unknown) =>
  ({ ...personFactory.build({ name: 'Taylor' }), relationships }) as PersonResponseDto;

describe('FamilySection (FL-842)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.open = false;
    };
  });

  beforeEach(() => {
    vi.resetAllMocks();
    api.getPeoplePicker.mockResolvedValue({
      people: [{ id: 'emma', name: 'Emma', assetCount: 3, updatedAt: '2026-11-01T00:00:00Z' }],
      hasNextPage: false,
    });
  });

  it('shows each group with its people and a count', () => {
    render(FamilySection, {
      person: personWith({
        ...none,
        parents: [{ person: relative('m', 'Margaret'), parentRole: 'mother' }],
        children: [{ person: relative('e', 'Emma'), parentRole: 'parent' }],
        partners: [relative('j', 'Jamie')],
      }),
    });

    expect(screen.getByRole('heading', { name: 'Family' })).toBeTruthy();
    expect(screen.getByText('3 relationships')).toBeTruthy();
    expect(screen.getByRole('link', { name: "Open Margaret, Taylor's mother" })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Partner' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Siblings' })).toBeNull();
  });

  it('opens the family tree starting from this person (FL-981)', async () => {
    const person = personWith({ ...none, partners: [relative('j', 'Jamie')] });
    render(FamilySection, { person });

    await fireEvent.click(screen.getByRole('button', { name: 'Family tree' }));

    expect(goto).toHaveBeenCalledWith(`/people/family-tree?root=${person.id}`);
  });

  it('shows the empty state', () => {
    render(FamilySection, { person: personWith(none) });

    expect(screen.getByText('No family added yet')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add relationship' })).toBeTruthy();
    expect(
      screen.getByText("Add Taylor's parents, children, partner or siblings to see them here and on the family tree."),
    ).toBeTruthy();
    // as the mock: the tree is offered once there is a family to draw
    expect(screen.queryByRole('button', { name: 'Family tree' })).toBeNull();
  });

  it('asks for the family when the person read did not carry it', async () => {
    api.getPersonRelationships.mockResolvedValue({ ...none, partners: [relative('j', 'Jamie')] });
    const person = personWith(undefined);
    render(FamilySection, { person });

    await waitFor(() => expect(screen.getByText('Jamie')).toBeTruthy());
    expect(api.getPersonRelationships).toHaveBeenCalledWith({ id: person.id });
  });

  it('removes a relationship and says so', async () => {
    const person = personWith({ ...none, siblings: [relative('a', 'Alex')] });
    api.deletePersonRelationship.mockResolvedValue(undefined);
    api.getPersonRelationships.mockResolvedValue(none);
    const onFamilyRead = vi.fn();
    render(FamilySection, { person, onFamilyRead });

    await fireEvent.click(screen.getByRole('button', { name: "Remove Alex as Taylor's sibling" }));

    await waitFor(() =>
      expect(screen.getByTestId('frameleaf-status-line').textContent?.trim()).toBe(
        "Alex is no longer listed as Taylor's sibling. Their photos are not changed.",
      ),
    );
    expect(api.deletePersonRelationship).toHaveBeenCalledWith({ id: person.id, relatedPersonId: 'a' });
    // FL-2486: the page keeps it, for when this section is opened again
    expect(onFamilyRead).toHaveBeenCalledWith(person.id, none);
  });

  it('offers no remove for a sibling who only shares a parent', () => {
    render(FamilySection, {
      person: personWith({ ...none, siblings: [relative('a', 'Alex')], inferredSiblingIds: ['a'] }),
    });

    expect(screen.getByText('Alex')).toBeTruthy();
    expect(screen.queryByRole('button', { name: "Remove Alex as Taylor's sibling" })).toBeNull();
  });

  const chooseEmmaAsParent = async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'Add relationship' }));
    await fireEvent.click(await screen.findByRole('button', { name: /Emma/ }));
    await fireEvent.click(screen.getByRole('radio', { name: 'Parent' }));
    const buttons = screen.getAllByRole('button', { name: 'Add relationship' });
    await fireEvent.click(buttons.at(-1)!);
  };

  it('adds a relationship from the dialog', async () => {
    const person = personWith(none);
    api.createPersonRelationship.mockResolvedValue({
      ...none,
      parents: [{ person: relative('emma', 'Emma'), parentRole: 'parent' }],
    });
    render(FamilySection, { person });

    await chooseEmmaAsParent();

    await waitFor(() =>
      expect(screen.getByTestId('frameleaf-status-line').textContent?.trim()).toBe("Emma added as Taylor's parent."),
    );
    expect(api.createPersonRelationship).toHaveBeenCalledWith({
      id: person.id,
      personRelationshipCreateDto: { relatedPersonId: 'emma', relation: 'parent' },
    });
  });

  it('gives a late answer to the person it was asked for', async () => {
    const person = personWith(none);
    const family = { ...none, parents: [{ person: relative('emma', 'Emma'), parentRole: 'parent' }] };
    const added = deferredPromise<typeof family>();
    api.createPersonRelationship.mockReturnValue(added.promise);
    const onFamilyRead = vi.fn();
    const view = render(FamilySection, { person, onFamilyRead });
    await chooseEmmaAsParent();

    await view.rerender({ person: { ...personWith(none), id: 'somebody-else' }, onFamilyRead });
    added.resolve(family);
    await waitFor(() => expect(onFamilyRead).toHaveBeenCalledWith(person.id, family));
    expect(screen.queryByTestId('frameleaf-status-line')).toBeNull();
  });

  describe('in German, where nouns keep their capital', () => {
    beforeAll(async () => {
      register('de', () => import('$i18n/de.json'));
      await locale.set('de');
    });

    afterAll(async () => {
      await locale.set('en-US');
    });

    it('keeps the capital in the link, remove and removed sentences', async () => {
      const person = personWith({
        ...none,
        parents: [{ person: relative('m', 'Margaret'), parentRole: 'mother' }],
      });
      api.deletePersonRelationship.mockResolvedValue(undefined);
      api.getPersonRelationships.mockResolvedValue(none);
      render(FamilySection, { person });

      expect(screen.getByRole('link', { name: 'Margaret öffnen (Mutter von Taylor)' })).toBeTruthy();
      await fireEvent.click(screen.getByRole('button', { name: 'Margaret entfernen (Mutter von Taylor)' }));

      await waitFor(() =>
        expect(screen.getByTestId('frameleaf-status-line').textContent?.trim()).toContain('Margaret (Mutter)'),
      );
    });

    it('keeps the capital in the added sentence', async () => {
      api.createPersonRelationship.mockResolvedValue({
        ...none,
        parents: [{ person: relative('emma', 'Emma'), parentRole: 'parent' }],
      });
      render(FamilySection, { person: personWith(none) });

      await fireEvent.click(screen.getByRole('button', { name: 'Verwandtschaft hinzufügen' }));
      await fireEvent.click(await screen.findByRole('button', { name: /Emma/ }));
      await fireEvent.click(screen.getByRole('radio', { name: 'Elternteil' }));
      await fireEvent.click(screen.getAllByRole('button', { name: 'Verwandtschaft hinzufügen' }).at(-1)!);

      await waitFor(() =>
        expect(screen.getByTestId('frameleaf-status-line').textContent?.trim()).toBe(
          'Verwandtschaft für Taylor hinzugefügt: Emma (Elternteil).',
        ),
      );
    });
  });

  it('shows placeholders while the family is read, and a failed read in place with Try again (FL-1810)', async () => {
    api.getPersonRelationships.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(none);
    render(FamilySection, { person: personWith(undefined) });

    expect(screen.getByTestId('frameleaf-list-skeleton')).toBeTruthy();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain("Unable to load this person's family");
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByText('No family added yet')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a refusal in the dialog and changes nothing', async () => {
    const message = "Taylor is already Emma's parent, so Taylor can't also be Emma's child.";
    api.isHttpError.mockReturnValue(true);
    api.createPersonRelationship.mockRejectedValue(
      Object.assign(new Error('Bad Request'), { status: 400, data: { message } }),
    );
    render(FamilySection, { person: personWith(none) });

    await chooseEmmaAsParent();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain("That relationship can't be added");
    expect(alert.textContent).toContain(message);
    expect(screen.getByText('No family added yet')).toBeTruthy();
  });
});

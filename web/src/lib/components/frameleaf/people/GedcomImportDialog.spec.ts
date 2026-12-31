import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import GedcomImportDialog from '$lib/components/frameleaf/people/GedcomImportDialog.svelte';
import type { GedcomImportPreview } from '$lib/frameleaf/gedcom';

const id = (digit: number) => `00000000-0000-4000-a000-00000000000${digit}`;
const [margaretId, robertId] = [id(1), id(2)];

const samplePreview: GedcomImportPreview = {
  importId: id(9),
  fileName: 'taylor-family.ged',
  peopleCount: 3,
  relationshipCount: 2,
  individuals: [
    {
      gedcomId: '@I1@',
      name: 'Margaret Morgan',
      birthDate: '1942-03-12',
      birthDatePrecision: null,
      deathDate: '2020-01-01',
      deathDatePrecision: 'year',
      suggestedPersonId: margaretId,
      suggestedPersonName: 'Margaret',
      suggestedPersonUpdatedAt: '2026-12-01T00:00:00.000Z',
      suggestedPersonHasThumbnail: true,
      matchConfidence: 'high',
      existingTreePersonId: null,
    },
    {
      gedcomId: '@I2@',
      name: 'Bob Morgan',
      birthDate: '1939-01-01',
      birthDatePrecision: 'year',
      deathDate: null,
      deathDatePrecision: null,
      suggestedPersonId: robertId,
      suggestedPersonName: 'Robert',
      suggestedPersonUpdatedAt: '2026-12-01T00:00:00.000Z',
      suggestedPersonHasThumbnail: true,
      matchConfidence: 'low',
      existingTreePersonId: null,
    },
    {
      gedcomId: '@I3@',
      name: 'Edith Hale',
      birthDate: '1915-01-01',
      birthDatePrecision: 'year',
      deathDate: '1998-01-01',
      deathDatePrecision: 'year',
      suggestedPersonId: null,
      suggestedPersonName: null,
      suggestedPersonUpdatedAt: null,
      suggestedPersonHasThumbnail: false,
      matchConfidence: 'none',
      existingTreePersonId: null,
    },
  ],
};

describe('GedcomImportDialog (FL-985)', () => {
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
    sdkMock.getPeoplePicker.mockResolvedValue({
      hasNextPage: false,
      people: [
        { id: margaretId, name: 'Margaret', updatedAt: '2026-12-01T00:00:00.000Z', assetCount: 12 },
        { id: robertId, name: 'Robert', updatedAt: '2026-12-01T00:00:00.000Z', assetCount: 8 },
      ],
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the choose-a-file step and surfaces line-numbered parse errors', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ message: 'Line 8: Unexpected level jump from 1 to 3', line: 8 }),
    });
    vi.stubGlobal('fetch', fetchMock);

    render(GedcomImportDialog, { onImported: vi.fn(), onClosed: vi.fn() });
    expect(screen.getByText('Choose a .ged file')).toBeTruthy();

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const badFile = new File(['0 HEAD\n3 BAD'], 'broken.ged', { type: 'text/plain' });
    await fireEvent.change(input, { target: { files: [badFile] } });

    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(screen.getByText(/Line 8: Unexpected level jump/)).toBeTruthy();
    });
  });

  it('renders proposed matches and new people, and applies only confirmed selections', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        matchedCount: 2,
        createdTreePeopleCount: 0,
        reusedTreePeopleCount: 0,
        relationshipsAddedCount: 1,
        skippedCount: 1,
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const onImported = vi.fn();

    render(GedcomImportDialog, {
      initialPreview: samplePreview,
      initialPeople: [
        { id: margaretId, name: 'Margaret', updatedAt: '2026-12-01T00:00:00.000Z', assetCount: 12 },
        { id: robertId, name: 'Robert', updatedAt: '2026-12-01T00:00:00.000Z', assetCount: 8 },
      ],
      onImported,
      onClosed: vi.fn(),
    });

    expect(screen.getByText('Already in Frameleaf')).toBeTruthy();
    expect(screen.getByText('Different name. Check this match')).toBeTruthy();
    expect(screen.getByText('Edith Hale')).toBeTruthy();

    // Uncheck Edith Hale so she is skipped
    const checkbox = screen.getByRole('checkbox');
    await fireEvent.click(checkbox);

    await fireEvent.click(screen.getByRole('button', { name: 'Import' }));

    await waitFor(() => expect(onImported).toHaveBeenCalledTimes(1));
    const [, initReq] = fetchMock.mock.calls[0];
    const body = JSON.parse(initReq.body as string);
    expect(body.decisions).toEqual([
      { gedcomId: '@I1@', action: 'match', personId: margaretId },
      { gedcomId: '@I2@', action: 'match', personId: robertId },
      { gedcomId: '@I3@', action: 'skip' },
    ]);
  });
});

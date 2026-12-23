import { PersonResetMode, PersonResetStatus, type PersonResetDto } from '@frameleaf/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { personResets } from '$lib/frameleaf/person-resets.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

// closed ones are remembered for as long as the server may list them
const createdAt = new Date().toISOString();
const reset = (id: string): PersonResetDto => ({
  id,
  personId: `person-${id}`,
  mode: PersonResetMode.Merges,
  status: PersonResetStatus.Done,
  total: 1,
  done: 1,
  skipped: 0,
  createdAt,
});
const ids = Array.from({ length: 1001 }, (_, index) => `p${index}`);
const dto = { ids, mode: PersonResetMode.Merges, keepTagged: true };

describe('person resets (FL-2385)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sdkMock.getPersonResets.mockRejectedValue(new Error('offline'));
    sdkMock.isHttpError.mockReturnValue(true);
  });

  it('goes on past a thousand people who are all being reset already', async () => {
    const busy = Object.assign(new Error('busy'), { status: 409 });
    sdkMock.resetPeople.mockRejectedValueOnce(busy).mockResolvedValueOnce([reset('later')]);
    await expect(personResets.start(dto)).resolves.toEqual([reset('later')]);

    sdkMock.resetPeople.mockRejectedValue(busy);
    await expect(personResets.start(dto)).rejects.toThrow('busy');
  });

  it('reports what stopped a later part, and keeps the part that started', async () => {
    const off = Object.assign(new Error('recognition is off'), { status: 400 });
    sdkMock.resetPeople.mockResolvedValueOnce([reset('first')]).mockRejectedValueOnce(off);
    await expect(personResets.start(dto)).rejects.toThrow('recognition is off');
    expect(personResets.shown.map(({ id }) => id)).toContain('first');

    const nothing = Object.assign(new Error('nothing'), { status: 400, data: { reason: 'nothing-to-reset' } });
    sdkMock.resetPeople.mockRejectedValueOnce(nothing).mockResolvedValueOnce([reset('second')]);
    await expect(personResets.start(dto)).resolves.toEqual([reset('second')]);
  });

  it.each([{ seen: [PersonResetStatus.Undoing, PersonResetStatus.Undone] }, { seen: [PersonResetStatus.Undone] }])(
    'announces an undo once when its answer comes after polls saw $seen',
    async ({ seen }) => {
      const overview = (status: PersonResetStatus) => ({
        mergeLimit: 20,
        merged: [],
        resets: [{ ...reset('late'), status }],
      });
      const finished = vi.fn();
      const stop = eventManager.on({ PersonResetFinish: finished });
      let answer!: (reset: PersonResetDto) => void;
      sdkMock.undoPersonReset.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const undone = personResets.undo([reset('late')]);
      for (const status of seen) {
        sdkMock.getPersonResets.mockResolvedValue(overview(status));
        await personResets.refresh();
      }
      answer({ ...reset('late'), status: PersonResetStatus.Undoing });
      await undone;
      expect(personResets.isActive('person-late')).toBe(false);
      await personResets.refresh();
      expect(finished).toHaveBeenCalledOnce();
      stop();
    },
  );

  it('closes every reset of a large group', async () => {
    const many = Array.from({ length: 12_000 }, (_, index) => reset(`many-${index}`));
    sdkMock.resetPeople.mockResolvedValue(many);
    await personResets.start({ ...dto, ids: ['one'] });
    const shown = () => personResets.shown.filter(({ id }) => id.startsWith('many-'));
    expect(shown()).toHaveLength(12_000);
    personResets.close(many);
    expect(shown()).toHaveLength(0);
  });

  it('keeps an old reset closed for as long as the server lists it', async () => {
    const old = { ...reset('old'), createdAt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString() };
    sdkMock.getPersonResets.mockResolvedValue({ mergeLimit: 20, merged: [], resets: [old, reset('new')] });
    await personResets.refresh();
    personResets.close([old]);
    personResets.close([reset('new')]);
    await personResets.refresh();
    expect(personResets.shown).toHaveLength(0);
  });

  it('drops an answer that comes after this session lost access', async () => {
    const stop = personResets.watch();
    let answer!: (resets: PersonResetDto[]) => void;
    sdkMock.resetPeople.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const started = personResets.start({ ...dto, ids: ['one'] });
    eventManager.emit('SessionLocked');
    answer([reset('private')]);
    await started;
    expect(personResets.shown).toHaveLength(0);
    stop();
  });
});

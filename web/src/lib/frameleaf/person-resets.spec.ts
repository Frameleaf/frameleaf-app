import { PersonResetMode, PersonResetStatus, type PersonResetDto } from '@frameleaf/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { personResets } from '$lib/frameleaf/person-resets.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

const reset = (id: string): PersonResetDto => ({
  id,
  personId: `person-${id}`,
  mode: PersonResetMode.Merges,
  status: PersonResetStatus.Done,
  total: 1,
  done: 1,
  skipped: 0,
  createdAt: '2026-12-23T00:00:00.000Z',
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

  it('closes every reset of a large group', async () => {
    const many = Array.from({ length: 600 }, (_, index) => reset(`many-${index}`));
    sdkMock.resetPeople.mockResolvedValue(many);
    await personResets.start({ ...dto, ids: ['one'] });
    const shown = () => personResets.shown.filter(({ id }) => id.startsWith('many-'));
    expect(shown()).toHaveLength(600);
    personResets.close(many);
    expect(shown()).toHaveLength(0);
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

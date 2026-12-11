import { afterEach, describe, expect, it } from 'vitest';
import { createStudioLeasePresence, type StudioLeasePresence } from './lease-presence';

const FUTURE = new Date(Date.now() + 60_000).toISOString();
const open: StudioLeasePresence[] = [];
const make = (clientId: string) => {
  const presence = createStudioLeasePresence(clientId, 50)!;
  open.push(presence);
  return presence;
};

afterEach(() => {
  for (const presence of open.splice(0)) {
    presence.close();
  }
  localStorage.clear();
});

describe('studio lease presence (FL-2060)', () => {
  it('reports a holder that is gone without releasing', async () => {
    const holder = make('tab-a');
    holder.hold('p-1', FUTURE);
    holder.close();

    await expect(make('tab-b').holderGone('p-1')).resolves.toBe(true);
  });

  it('does not report a live holder as gone', async () => {
    make('tab-a').hold('p-1', FUTURE);

    await expect(make('tab-b').holderGone('p-1')).resolves.toBe(false);
  });

  it('never reports a lease this browser did not record, or one that lapsed', async () => {
    const asker = make('tab-b');
    await expect(asker.holderGone('p-1')).resolves.toBe(false);

    const holder = make('tab-a');
    holder.hold('p-2', new Date(Date.now() - 1000).toISOString());
    holder.close();
    await expect(asker.holderGone('p-2')).resolves.toBe(false);
  });

  it('announces a release to the other windows and forgets the record', async () => {
    const holder = make('tab-a');
    const waiter = make('tab-b');
    const heard = new Promise<string>((resolve) => waiter.listen(resolve));
    holder.hold('p-1', FUTURE);
    holder.drop('p-1', true);

    await expect(heard).resolves.toBe('p-1');
    await expect(waiter.holderGone('p-1')).resolves.toBe(false);
  });

  it('keeps the record of a window that took the lease over', async () => {
    const first = make('tab-a');
    const second = make('tab-b');
    first.hold('p-1', FUTURE);
    second.hold('p-1', FUTURE);
    first.drop('p-1', false);
    second.close();

    await expect(make('tab-c').holderGone('p-1')).resolves.toBe(true);
  });
});

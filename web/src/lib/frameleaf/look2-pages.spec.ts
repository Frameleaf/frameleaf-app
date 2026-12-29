import { LookDesign, LookView } from '@frameleaf/sdk';
import { expect, it, vi } from 'vitest';
import { look2Pages } from '$lib/frameleaf/look2-pages.svelte';
import { look } from '$lib/frameleaf/look.svelte';

const file = vi.hoisted(() => {
  let arrive!: () => void;
  const late = new Promise<void>((resolve) => (arrive = resolve));
  return { late, arrive };
});
vi.mock('$lib/frameleaf/look2-setup', async () => {
  await file.late;
  return new Proxy({ SetupTop: {} } as Record<PropertyKey, unknown>, { has: () => true });
});

it('leaves a setup page that is already drawn alone when its 2.0 file comes late, and uses it on the next one', async () => {
  void look.set({ design: LookDesign.V2, view: LookView.Everyday });
  await look2Pages.loadSetup();
  expect(look2Pages.setup).toBeUndefined();

  file.arrive();
  await import('$lib/frameleaf/look2-setup');
  expect(look2Pages.setup).toBeUndefined();

  await look2Pages.loadSetup();
  expect(look2Pages.setup).toBeDefined();
});

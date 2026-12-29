import { fireEvent, render, screen } from '@testing-library/svelte';
import PersonTabs, { PANEL, tabId } from './PersonTabs.svelte';

const tabs = [
  { id: 'photos', label: 'Photos' },
  { id: 'family', label: 'Family' },
  { id: 'about', label: 'About' },
];
const tab = (name: string) => screen.getByRole('tab', { name });

afterEach(() => (document.documentElement.dir = ''));

it('names the panel it shows and moves with the arrow keys, the focus along', async () => {
  render(PersonTabs, { tabs, tab: 'photos', panel: PANEL });
  expect(tab('Photos')).toHaveAttribute('id', tabId('photos'));
  expect(tab('Photos')).toHaveAttribute('aria-controls', PANEL);
  expect(tab('Family')).not.toHaveAttribute('aria-controls');

  await fireEvent.keyDown(tab('Photos'), { key: 'ArrowRight' });
  await vi.waitFor(() => expect(tab('Family')).toHaveFocus());
  expect(tab('Family')).toHaveAttribute('aria-selected', 'true');
});

it('goes the way the arrow points when read from right to left', async () => {
  render(PersonTabs, { tabs, tab: 'photos' });
  document.querySelector<HTMLElement>('[role=tablist]')!.style.direction = 'rtl';
  await fireEvent.keyDown(tab('Photos'), { key: 'ArrowLeft' });
  await vi.waitFor(() => expect(tab('Family')).toHaveFocus());
});

it('takes the focus back when the page draws the row anew around the chosen tab', async () => {
  const first = render(PersonTabs, { tabs, tab: 'photos' });
  // the page replaces the row in the very change that chooses the tab
  const gone = fireEvent.keyDown(tab('Photos'), { key: 'ArrowRight' });
  first.unmount();
  render(PersonTabs, { tabs, tab: 'family' });
  await gone;
  expect(tab('Family')).toHaveFocus();
});

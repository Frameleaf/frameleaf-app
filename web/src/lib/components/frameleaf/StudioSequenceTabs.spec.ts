import { fireEvent, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { StudioSequenceTab } from '$lib/frameleaf/studio/sequences';
import en from '../../../../../i18n/en.json';
import StudioSequenceTabs from './StudioSequenceTabs.svelte';

beforeAll(() => addMessages('dev', en));

const sequences: StudioSequenceTab[] = [
  { id: 'main', name: 'Main Cut', isMain: true, width: 1920, height: 1080, fps: 30, clipCount: 4 },
  { id: 'seq-trailer', name: 'Vertical Trailer', isMain: false, width: 1080, height: 1920, fps: 24, clipCount: 2 },
];

describe('StudioSequenceTabs (FL-1622)', () => {
  it('renders sequence tabs and switches active sequence on click', async () => {
    const onSelect = vi.fn();
    const onAdd = vi.fn();
    render(StudioSequenceTabs, {
      sequences,
      activeSequenceId: 'main',
      mode: 'advanced',
      onSelect,
      onAdd,
    });

    const mainTab = screen.getByRole('tab', { name: /Main Cut/ });
    const trailerTab = screen.getByRole('tab', { name: /Vertical Trailer/ });
    expect(mainTab).toHaveAttribute('aria-selected', 'true');
    expect(trailerTab).toHaveAttribute('aria-selected', 'false');
    expect(mainTab.textContent).toContain('1920×1080 · 30 fps');

    await fireEvent.click(trailerTab);
    expect(onSelect).toHaveBeenCalledWith('seq-trailer');

    await fireEvent.click(screen.getByRole('button', { name: 'New sequence' }));
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it('supports inline rename on double click', async () => {
    const onRename = vi.fn();
    render(StudioSequenceTabs, {
      sequences,
      activeSequenceId: 'main',
      onSelect: vi.fn(),
      onRename,
    });

    await fireEvent.dblClick(screen.getByRole('tab', { name: /Main Cut/ }));
    const input = screen.getByLabelText('Sequence name') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: 'Director Cut' } });
    await fireEvent.keyDown(input, { key: 'Enter' });

    expect(onRename).toHaveBeenCalledWith('main', 'Director Cut');
  });
});

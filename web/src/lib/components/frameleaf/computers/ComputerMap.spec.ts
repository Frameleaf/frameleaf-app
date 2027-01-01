import { fireEvent, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '../../../../../../i18n/en.json';
import ComputerMap, { type MapLane } from './ComputerMap.svelte';

const lane = (key: MapLane['key'], name: string, work: MapLane['work'] = []): MapLane => ({
  key,
  drawn: 'tower',
  lamp: 'good',
  name,
  about: 'At home',
  work,
});
const search = { id: 'search', name: 'Visual search', icon: 'M0 0' };
const draw = () => {
  const onMove = vi.fn();
  const onMenu = vi.fn();
  render(ComputerMap, {
    home: [
      lane('server', 'This server', [search, { ...search, id: 'upkeep', name: 'Upkeep', fixed: true }]),
      lane('computer:mac', 'Studio Mac'),
      lane('computer:nuc', 'NUC'),
    ],
    away: [],
    shared: [],
    full: 0,
    open: {},
    answer: (_, to) => (to === 'computer:nuc' ? { can: false, words: 'Not answering' } : { can: true, words: 'Fast' }),
    onLane: vi.fn(),
    onWork: vi.fn(),
    onMenu,
    onMove,
    onAdd: vi.fn(),
  });
  return { onMove, onMenu };
};
const row = (name: string) => screen.getByText(name).closest('li')!;
const chip = () => screen.getByRole('button', { name: 'Visual search' });

describe('the picture of computers and their work', () => {
  beforeAll(() => addMessages('dev', en));

  it('asks every computer while work is dragged, and moves it where it is dropped', async () => {
    const { onMove } = draw();
    await fireEvent.dragStart(chip());
    expect(row('This server')).toHaveTextContent('Runs here now');
    expect(row('Studio Mac')).toHaveTextContent('Fast');
    expect(row('NUC')).toHaveTextContent('Not answering');
    await fireEvent.dragOver(row('Studio Mac'));
    await fireEvent.drop(row('Studio Mac'));
    expect(onMove).toHaveBeenCalledExactlyOnceWith('search', 'computer:mac');
    expect(row('Studio Mac')).not.toHaveTextContent('Fast');
  });

  it('moves nothing to where it is already, or to a computer that can’t take it', async () => {
    const { onMove } = draw();
    for (const name of ['This server', 'NUC']) {
      await fireEvent.dragStart(chip());
      await fireEvent.drop(row(name));
    }
    expect(onMove).not.toHaveBeenCalled();
  });

  it('opens the menu from the keyboard at the work itself, and keeps fixed work where it is', async () => {
    const { onMenu } = draw();
    await fireEvent.contextMenu(chip(), { clientX: 0, clientY: 0 });
    expect(onMenu).toHaveBeenCalledWith('search', expect.objectContaining({ x: 0 }));
    expect(screen.getByRole('button', { name: 'Upkeep' })).toHaveAttribute('draggable', 'false');
  });
});

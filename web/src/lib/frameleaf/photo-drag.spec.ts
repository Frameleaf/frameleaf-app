import {
  draggedPhotos,
  endPhotoDrag,
  heldPhotos,
  holdsPhotos,
  providePhotoSelection,
  startPeriodDrag,
  startPhotoDrag,
} from './photo-drag';

describe('photos dragged onto a sidebar album', () => {
  const drag = () => new Event('dragstart') as DragEvent;

  it('takes the whole selection with a selected photo, and any other photo alone', () => {
    const stop = providePhotoSelection(() => ['a', 'b']);
    startPhotoDrag(drag(), 'a');
    expect(draggedPhotos()).toEqual(['a', 'b']);
    startPhotoDrag(drag(), 'c');
    expect(draggedPhotos()).toEqual(['c']);
    endPhotoDrag();
    expect(draggedPhotos()).toBeNull();
    stop();
    // every match selected, not all loaded: nothing is dragged, so a part of it is never added
    const said = vi.fn();
    const stopAll = providePhotoSelection(() => undefined, said);
    const refused = drag();
    const prevented = vi.spyOn(refused, 'preventDefault');
    startPhotoDrag(refused, 'a');
    expect(prevented).toHaveBeenCalled();
    expect(said).toHaveBeenCalledOnce();
    expect(draggedPhotos()).toBeNull();
    stopAll();
    startPhotoDrag(drag(), 'a');
    expect(draggedPhotos()).toEqual(['a']);
    endPhotoDrag();
  });

  it('reads what is in a month only when it lands (FL-2481)', async () => {
    const load = vi.fn().mockResolvedValue(['a', 'b', 'c']);
    startPeriodDrag(drag(), 3, load);
    expect(holdsPhotos()).toBe(true);
    expect(load).not.toHaveBeenCalled();
    const held = heldPhotos();
    endPhotoDrag();
    await expect(held).resolves.toEqual(['a', 'b', 'c']);
    expect(holdsPhotos()).toBe(false);
  });
});

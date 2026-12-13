import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import AlbumTextCardPage from './AlbumTextCardPage.svelte';

describe('AlbumTextCardPage (FL-1936)', () => {
  const card = { id: 'card-1', heading: 'Day 3 · Rain in Banff', body: 'We stayed in.\nThen it cleared.' };
  const props = () => ({ card, position: { index: 9, total: 20 }, onStep: vi.fn(), onClose: vi.fn() });

  it('is an article with the card heading, titled Text, with its place and the footer', async () => {
    render(AlbumTextCardPage, props());

    const article = screen.getByRole('article', { name: card.heading });
    expect(article).toContainElement(screen.getByRole('heading', { level: 2, name: card.heading }));
    expect(article).toHaveTextContent('We stayed in.');
    expect(screen.getByText('frameleaf_album_text_card_body')).toBeInTheDocument();
    expect(screen.getByTestId('text-card-page-position')).toHaveTextContent('frameleaf_viewer_position');
    expect(screen.getByText('frameleaf_album_text_card_page_hint')).toBeInTheDocument();
    expect(screen.getByText('frameleaf_album_text_card_page_keys')).toBeInTheDocument();
    // the page takes focus, so a screen reader starts on the card
    await waitFor(() => expect(article).toHaveFocus());
  });

  it('shows the text as plain text, never as markup', () => {
    const { container } = render(AlbumTextCardPage, {
      ...props(),
      card: { id: 'x', heading: '<img src=x onerror=alert(1)>', body: '<b>bold</b>' },
    });
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(container.querySelector(':scope article img, :scope article b')).toBeNull();
  });

  it('names a card without a heading after the page', () => {
    render(AlbumTextCardPage, { ...props(), card: { id: 'x', heading: '', body: 'Only text' } });
    expect(screen.getByRole('article', { name: 'frameleaf_album_text_card_body' })).toHaveTextContent('Only text');
  });

  it('steps and closes with its own buttons, and has no photo tools', async () => {
    const page = props();
    render(AlbumTextCardPage, page);

    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_memories_next_item' }));
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_memories_previous_item' }));
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_viewer_close_label' }));

    expect(page.onStep.mock.calls).toEqual([['next'], ['previous']]);
    expect(page.onClose).toHaveBeenCalledOnce();
    // Close and the two arrows: nothing to download, favourite, edit or delete
    expect(screen.getAllByRole('button')).toHaveLength(3);
  });

  it('has no arrow past an end of the album', () => {
    render(AlbumTextCardPage, { ...props(), hasPrevious: false });
    expect(screen.queryByRole('button', { name: 'frameleaf_memories_previous_item' })).toBeNull();
    expect(screen.getByRole('button', { name: 'frameleaf_memories_next_item' })).toBeInTheDocument();
  });

  it('gives Edit only to someone who may edit the card', async () => {
    const onEdit = vi.fn();
    const view = render(AlbumTextCardPage, props());
    expect(screen.queryByRole('button', { name: 'frameleaf_album_text_card_edit' })).toBeNull();

    await view.rerender({ onEdit });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_album_text_card_edit' }));
    expect(onEdit).toHaveBeenCalledOnce();
  });

  it('keeps the photo shortcuts from the photo underneath, and lets browsing and Escape through', async () => {
    const seen: string[] = [];
    const listener = (event: KeyboardEvent) => {
      seen.push(event.key);
    };
    document.addEventListener('keydown', listener);
    onTestFinished(() => document.removeEventListener('keydown', listener));
    const view = render(AlbumTextCardPage, props());

    for (const key of ['f', 'i', 'Delete', 'D', ' ', 's', 'ArrowRight', 'ArrowLeft', 'Escape', 'Tab']) {
      await fireEvent.keyDown(document.body, { key });
    }
    expect(seen).toEqual(['ArrowRight', 'ArrowLeft', 'Escape', 'Tab']);

    // a slideshow keeps its pause keys
    seen.length = 0;
    await view.rerender({ slideshow: true });
    for (const key of ['f', ' ', 's']) {
      await fireEvent.keyDown(document.body, { key });
    }
    expect(seen).toEqual([' ', 's']);

    // copy and the command palette would act on the photo under the card
    seen.length = 0;
    await fireEvent.keyDown(document.body, { key: 'c', metaKey: true });
    await fireEvent.keyDown(document.body, { key: 'c', ctrlKey: true });
    await fireEvent.keyDown(document.body, { key: 'p', ctrlKey: true, shiftKey: true });
    expect(seen).toEqual([]);
  });
});

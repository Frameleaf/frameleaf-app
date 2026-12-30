import { readFileSync } from 'node:fs';

/** FL-2499: app.html puts the look on the page before anything is drawn, signed in or not. */
describe('the look of the first paint', () => {
  const html = readFileSync('src/app.html', 'utf8');
  const root = document.documentElement;
  const run = (marker: string) => {
    const [, ...scripts] = html.split('<script>');
    const script = scripts.find((code) => code.includes(marker));
    new Function(script!.split('</script', 1)[0])();
  };
  const paint = (copy: string | null) => {
    // the attributes the document arrives with
    for (const [, name, value] of /<html([^>]*)>/.exec(html)![1].matchAll(/data-(\w+)="(\w+)"/g)) {
      root.dataset[name] = value;
    }
    if (copy === null) {
      localStorage.removeItem('frameleaf-look');
    } else {
      localStorage.setItem('frameleaf-look', copy);
    }
    run("'frameleaf-look'");
    return { look: root.dataset.look, view: root.dataset.view };
  };

  afterEach(() => {
    vi.restoreAllMocks();
    delete root.dataset.look;
    delete root.dataset.view;
    document.head.querySelector('link[rel="preload"]')?.remove();
  });

  it.each([
    [null, '2', 'everyday'],
    ['classic everyday', '2', 'everyday'],
    ['v2 everyday', '2', 'everyday'],
    ['v2 advanced', '2', 'advanced'],
    ['nonsense', '2', 'everyday'],
    ['original advanced', undefined, undefined],
  ])('with the copy %s', (copy, look, view) => {
    expect(paint(copy)).toEqual({ look, view });
  });

  it('is 2.0 where the browser blocks storage', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(paint(null)).toEqual({ look: '2', view: 'everyday' });
  });

  it.each([
    [null, '%app.font2%', 'font/woff2'],
    ['original everyday', '%app.font%', 'font/ttf'],
  ])("fetches only its own look's font (%s)", (copy, href, type) => {
    paint(copy);
    run("'frameleaf-system-font'");
    const link = document.head.querySelector('link[rel="preload"]');
    expect(link?.getAttribute('href')).toBe(href);
    expect(link?.getAttribute('type')).toBe(type);
  });
});

/**
 * FL-1015: the photo grid card Frameleaf draws inside a chat app (MCP Apps). The host renders this
 * page in a sandboxed iframe and posts the `search_library` result to it; the card reads its
 * thumbnails from the result's `_meta`, so the model never sees the signed URLs. The page holds no
 * credentials: each thumbnail URL is a short-lived signed URL for one photo of that result.
 * Design: prototype `?screen=assistant&view=recap&state=chat` (FL-799, `23-chat-card.png`).
 */
export const GRID_URI = 'ui://frameleaf/grid';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
/** Where the card's data sits in a tool result's `_meta`. */
export const GRID_META_KEY = 'frameleaf/grid';
/** The approved card shows six photos and how many there are. */
export const GRID_SIZE = 6;

export type GridMeta = {
  serverName: string;
  /** How many items the result holds; the card shows at most GRID_SIZE of them. */
  total: number;
  items: { url: string; alt: string }[];
  openUrl?: string;
};

// ponytail: English only and the system font. The chat host's CSP blocks web fonts, and the card has
// four words of copy; localise it from the host's `locale` when a second language is asked for.
export const GRID_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Frameleaf</title>
<style>
:root{--border:#d6dde1;--strong:#64727d;--muted:#4c5b65;--panel:#fff;--raised:#eef1f3;--text:#142026;color-scheme:light}
:root[data-theme=dark]{--border:#2c353b;--strong:#687682;--muted:#a2adb5;--panel:#171d21;--raised:#21282d;--text:#e8ecee;color-scheme:dark}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--border:#2c353b;--strong:#687682;--muted:#a2adb5;--panel:#171d21;--raised:#21282d;--text:#e8ecee;color-scheme:dark}}
body{margin:0;font:14px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--text);background:transparent}
.card{overflow:hidden;border:1px solid var(--border);border-radius:12px;background:var(--panel)}
.card[hidden]{display:none}
header,footer{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;padding:12px 16px;color:var(--muted);font-size:13px}
.logo{height:18px}
.dark-logo{display:none}
:root[data-theme=dark] .dark-logo{display:inline}
:root[data-theme=dark] .light-logo{display:none}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]) .dark-logo{display:inline}:root:not([data-theme=light]) .light-logo{display:none}}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;padding:0 16px}
.grid:empty{display:none}
.grid img{display:block;width:100%;aspect-ratio:1;object-fit:cover;border-radius:6px;background:var(--raised)}
button{display:inline-flex;align-items:center;gap:8px;padding:6px 12px;border:1px solid var(--border);border-radius:9px;background:var(--panel);color:var(--text);font:inherit;cursor:pointer}
button:hover{background:var(--raised)}
button:focus-visible{outline:2px solid var(--strong);outline-offset:2px}
button svg{width:18px;height:18px;fill:currentColor}
</style>
</head>
<body>
<div class="card" hidden>
<header><span><img class="logo light-logo" alt="Frameleaf"><img class="logo dark-logo" alt="Frameleaf"></span><span id="server"></span></header>
<div class="grid"></div>
<footer><span id="count"></span><button type="button" id="open" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14,3V5H17.59L7.76,14.83L9.17,16.24L19,6.41V10H21V3M19,19H5V5H12V3H5C3.89,3 3,3.9 3,5V19A2,2 0 0,0 5,21H19A2,2 0 0,0 21,19V12H19V19Z"/></svg>Open in Frameleaf</button></footer>
</div>
<script>
(() => {
  const pending = new Map();
  let nextId = 1;
  let openUrl;
  const post = (message) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      post({ id, method, params });
    });
  const setTheme = (context) => {
    if (context && (context.theme === 'light' || context.theme === 'dark')) {
      document.documentElement.dataset.theme = context.theme;
    }
  };
  const render = (result) => {
    const grid = result && result._meta && result._meta['${GRID_META_KEY}'];
    if (!grid || !Array.isArray(grid.items)) {
      return;
    }
    const card = document.querySelector('.card');
    if (grid.openUrl) {
      const origin = new URL(grid.openUrl).origin;
      document.querySelector('.light-logo').src = origin + '/frameleaf/frameleaf-logo-on-light.svg';
      document.querySelector('.dark-logo').src = origin + '/frameleaf/frameleaf-logo-dark.svg';
    }
    document.getElementById('server').textContent = grid.serverName ? 'Frameleaf · ' + grid.serverName : 'Frameleaf';
    const images = grid.items.map((item) => {
      const image = document.createElement('img');
      image.src = item.url;
      image.alt = item.alt || '';
      image.referrerPolicy = 'no-referrer';
      return image;
    });
    document.querySelector('.grid').replaceChildren(...images);
    const shown = images.length;
    const noun = grid.total === 1 ? 'photo' : 'photos';
    document.getElementById('count').textContent =
      shown === grid.total ? grid.total + ' ' + noun : shown + ' of ' + grid.total + ' ' + noun;
    openUrl = grid.openUrl;
    document.getElementById('open').hidden = !openUrl;
    card.hidden = false;
    post({ method: 'ui/notifications/size-changed', params: { height: document.documentElement.scrollHeight } });
  };
  window.addEventListener('message', (event) => {
    const message = event.data;
    if (event.source !== window.parent || !message || message.jsonrpc !== '2.0') {
      return;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message.result);
      pending.delete(message.id);
    } else if (message.method === 'ui/notifications/tool-result') {
      render(message.params);
    } else if (message.method === 'ui/notifications/host-context-changed') {
      setTheme(message.params);
    }
  });
  document.getElementById('open').addEventListener('click', () => openUrl && request('ui/open-link', { url: openUrl }));
  request('ui/initialize', {
    protocolVersion: '2026-01-26',
    appInfo: { name: 'Frameleaf', version: '1.0.0' },
    appCapabilities: {},
  }).then((result) => {
    setTheme(result && result.hostContext);
    post({ method: 'ui/notifications/initialized' });
  });
})();
</script>
</body>
</html>
`;

/**
 * The browser and installed-app chrome colour (`<meta name="theme-color">`). It follows the
 * theme the app is actually showing, not the OS colour scheme, and matches that theme's canvas
 * so the chrome and the page meet without a seam (template/src/App.jsx:2193-2203, index.html:9;
 * design/frameleaf/tokens.json `color.dark.canvas` / `color.light.canvas`).
 */
export const FRAMELEAF_THEME_COLORS = { dark: '#101416', light: '#f3f5f6' } as const;

/** The Frameleaf 2.0 canvases (look2.css). */
export const LOOK2_THEME_COLORS = { dark: '#0b1115', light: '#f5f2ec' } as const;

export const themeColor = (theme: 'dark' | 'light', isV2 = false): string =>
  (isV2 ? LOOK2_THEME_COLORS : FRAMELEAF_THEME_COLORS)[theme];

/**
 * Points the page's `<meta name="theme-color">` (the static default in app.html) at the active
 * theme's canvas, creating it if a page has none (App.jsx:2193-2203).
 */
export const applyThemeColor = (theme: 'dark' | 'light', isV2 = false, target: Document = document): void => {
  let meta = target.querySelector<HTMLMetaElement>('meta[name="theme-color"]:not([media])');
  if (!meta) {
    meta = target.createElement('meta');
    meta.name = 'theme-color';
    target.head.append(meta);
  }
  meta.content = themeColor(theme, isV2);
};

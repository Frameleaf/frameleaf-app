/** A gallery's palette decides the dialog's look: charcoal, or a studio background that is dark. */
export function galleryTheme(palette: string, background?: string | null): 'light' | 'dark' {
  if (palette === 'charcoal') {
    return 'dark';
  }
  if (palette !== 'studio' || !background) {
    return 'light';
  }
  const hex = background.trim().replace(/^#/, '');
  const full = hex.length === 3 ? [...hex].map((digit) => digit + digit).join('') : hex;
  if (!/^[\da-f]{6}$/i.test(full)) {
    return 'light';
  }
  const [r, g, b] = [0, 2, 4].map((at) => {
    const channel = Number.parseInt(full.slice(at, at + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.18 ? 'dark' : 'light';
}

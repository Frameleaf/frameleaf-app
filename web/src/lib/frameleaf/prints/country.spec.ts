import type { MessageFormatter } from 'svelte-i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatSizeForRegion, resolveInitialPrintCountry, savePrintCountry } from './country';

describe('print country helpers', () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('prefers saved localStorage country over browser locale', () => {
    savePrintCountry('DE');
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
    expect(resolveInitialPrintCountry()).toBe('DE');
  });

  it('infers country from browser locale region or language fallback', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['fr-CA']);
    expect(resolveInitialPrintCountry()).toBe('CA');

    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['de']);
    expect(resolveInitialPrintCountry()).toBe('DE');

    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['nb-NO']);
    expect(resolveInitialPrintCountry()).toBe('NO');
  });

  it('formats print sizes using imperial/dual or metric primary units', () => {
    const t = ((_id: string, opts?: { values?: Record<string, unknown> }) =>
      `${opts?.values?.short} × ${opts?.values?.long} in`) as unknown as MessageFormatter;
    const size = { short: 10.16, long: 15.24, label: '10 × 15 cm' };

    expect(formatSizeForRegion(size, 'imperial', t)).toEqual({ primary: '4 × 6 in', secondary: '10 × 15 cm' });
    expect(formatSizeForRegion(size, 'dual', t)).toEqual({ primary: '4 × 6 in', secondary: '10 × 15 cm' });
    expect(formatSizeForRegion(size, 'metric', t)).toEqual({ primary: '10 × 15 cm', secondary: '4 × 6 in' });
  });
});

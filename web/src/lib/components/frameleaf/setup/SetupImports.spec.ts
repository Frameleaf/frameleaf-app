import { render, screen } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, describe, expect, it } from 'vitest';
import SetupImports from './SetupImports.svelte';

describe('SetupImports', () => {
  beforeAll(async () => {
    register('en-US', () => import('$i18n/en.json'));
    await init({ fallbackLocale: 'en-US' });
    await waitLocale('en-US');
  });

  it('says to import iCloud Photos on the server before backing up from the phone (FL-2384)', () => {
    render(SetupImports);

    const tip = screen.getByRole('complementary', { name: /Import on this server first/ });
    expect(tip).toHaveTextContent('iCloud Photos tip');
    expect(tip).toHaveTextContent('your phone picks up from there');
  });
});

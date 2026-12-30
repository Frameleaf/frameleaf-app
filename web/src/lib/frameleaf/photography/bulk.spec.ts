import { describe, expect, it } from 'vitest';
import { folderChoices, parseBulkClients } from './bulk';

describe('bulk client paste', () => {
  it('handles quoted names and identifies invalid lines without dropping their row numbers', () => {
    expect(parseBulkClients('"Ellis, Morgan", "morgan@example.test"\r\n\r\nTaylor, invalid')).toEqual([
      { index: 0, clientName: 'Ellis, Morgan', clientEmail: 'morgan@example.test', valid: true },
      { index: 1, clientName: 'Taylor', clientEmail: 'invalid', valid: false },
    ]);
  });
});

describe('folder choices (FL-2512)', () => {
  it('names folders without the part of the server path they share', () => {
    expect(folderChoices(['/data/library/admin/2026/Smith', '/data/library/admin/2027/Ellis/Day 1'])).toEqual([
      { path: '/data/library/admin/2026/Smith', label: '2026 / Smith' },
      { path: '/data/library/admin/2027/Ellis/Day 1', label: '2027 / Ellis / Day 1' },
    ]);
  });

  it('keeps the name of an only folder, and of one that holds the others', () => {
    expect(folderChoices(['/data/Smith'])).toEqual([{ path: '/data/Smith', label: 'Smith' }]);
    expect(folderChoices(['/data/Smith', '/data/Smith/Day 1']).map(({ label }) => label)).toEqual([
      'Smith',
      'Smith / Day 1',
    ]);
    expect(folderChoices([])).toEqual([]);
  });
});

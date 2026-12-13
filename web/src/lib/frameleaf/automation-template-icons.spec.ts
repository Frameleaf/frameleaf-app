import * as mdi from '@mdi/js';
import * as icons from '$lib/frameleaf/automation-template-icons';

it('draws each template icon exactly as @mdi/js does', () => {
  expect(Object.keys(icons).length).toBeGreaterThan(0);
  expect({ ...mdi }).toMatchObject({ ...icons });
});

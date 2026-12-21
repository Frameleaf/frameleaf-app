import { faker } from '@faker-js/faker';
import { expect, Locator, test } from '@playwright/test';
import { setupBaseMockApiRoutes } from 'src/ui/mock-network/base-network.js';

/**
 * FL-2071: a picker's list is `position: fixed`, so a dialog that keeps a transform after its entrance
 * becomes the list's containing block, which moves it and clips it. Only a real browser lays this out.
 */
const json = (body: unknown) => ({ status: 200, contentType: 'application/json', json: body });
const PARTNER = { id: faker.string.uuid(), name: 'Sam Rivers', email: 'sam@example.com' };

const expectUnderField = async (list: Locator, field: Locator) => {
  await expect(async () => {
    const [listBox, fieldBox] = [await list.boundingBox(), await field.boundingBox()];
    expect(Math.abs(listBox!.x - fieldBox!.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(listBox!.y - (fieldBox!.y + fieldBox!.height))).toBeLessThanOrEqual(1);
  }).toPass({ timeout: 5000 });
};

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test.describe(`Picker in a dialog, prefers-reduced-motion: ${reducedMotion}`, () => {
    test.use({ viewport: { width: 1920, height: 1080 }, contextOptions: { reducedMotion } });

    test.beforeEach(async ({ context, page }) => {
      await setupBaseMockApiRoutes(context, faker.string.uuid());
      await context.route('**/api/workflows', (route) => route.fulfill(json([])));
      await context.route('**/api/plugins/methods*', (route) =>
        route.fulfill(
          json([
            {
              key: 'frameleaf-plugin-core#assetShare',
              name: 'assetShare',
              title: 'Share with people',
              description: '',
              types: ['AssetV1'],
              hostFunctions: true,
              uiHints: [],
            },
          ]),
        ),
      );
      await context.route('**/api/users', (route) => route.fulfill(json([PARTNER])));
      await context.route('**/api/workflows/automation/discovery', (route) =>
        route.fulfill(
          json({
            triggers: [{ trigger: 'AssetFavorited', types: ['AssetV1'] }],
            eventTriggers: [],
            unavailableMethods: [],
            templates: [
              {
                key: 'frameleaf-plugin-core#partner-favs',
                title: 'Share my favourites with my partner',
                description: 'Shares each photo you mark favourite with someone you choose',
                trigger: 'AssetFavorited',
                uiHints: [],
                categories: ['sharing'],
                steps: [{ method: 'frameleaf-plugin-core#assetShare', config: { userIds: [] } }],
                blanks: [{ key: 'with', kind: 'user', label: 'Who to share with', path: 'steps.0.config.userIds' }],
              },
            ],
          }),
        ),
      );
      await page.goto('/automations');
      await page.getByRole('button', { name: /Share my favou?rites with my partner/ }).click();
    });

    test('a list opened while the dialog arrives ends up under its field', async ({ page }) => {
      const dialog = page.getByRole('dialog');
      const field = dialog.getByRole('combobox');
      // The dialog focuses its first field, which opens the list at once.
      await expect(field).toBeFocused();
      await expect(dialog.getByRole('option', { name: PARTNER.name })).toBeVisible();
      await expectUnderField(dialog.getByRole('listbox'), field);
    });

    test('a list opened afterwards is under its field and an option can be clicked', async ({ page }) => {
      const dialog = page.getByRole('dialog');
      const field = dialog.getByRole('combobox');
      const option = dialog.getByRole('option', { name: PARTNER.name });
      await expect(option).toBeVisible();
      await dialog.evaluate((node) => Promise.all(node.getAnimations().map((animation) => animation.finished)));
      await dialog.getByRole('heading').click();
      await expect(option).toBeHidden();

      await field.click();
      await expectUnderField(dialog.getByRole('listbox'), field);
      await option.click();
      await expect(field).toHaveValue(PARTNER.name);
      await expect(dialog.getByRole('button', { name: 'Continue' })).toBeEnabled();
    });
  });
}

import { expect, type Locator, type Page, test } from '@playwright/test';
import { SeededRandom, selectRandom, type TimelineAssetConfig } from 'src/ui/generators/timeline.js';
import {
  createFaceTaggerMockState,
  createMockDetectedFace,
  createMockPeople,
  type FaceCreateCapture,
  type FaceTaggerMockState,
  type MockPerson,
  setupFaceTaggerMockApiRoutes,
} from 'src/ui/mock-network/face-editor-network';
import { assetViewerUtils } from '../timeline/utils';
import { setupAssetViewerFixture } from './utils';

const launchFaceTagger = async (page: Page, target: TimelineAssetConfig) => {
  await page.goto(`/photos/${target.id}`);
  await assetViewerUtils.waitForViewerLoad(page, target);
  await page.keyboard.press('i');
  await page.locator('#detail-panel').waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Add person' }).click();

  const sheet = page.getByRole('dialog', { name: 'Tag people' });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Add face' })).toBeEnabled();
  return sheet;
};

const createNewPersonInDialog = async (sheet: Locator, name: string) => {
  await sheet.getByRole('button', { name: 'Create person' }).click();
  await sheet.getByRole('textbox', { name: "New person's name" }).fill(name);
  await sheet.getByRole('button', { name: 'Create and assign' }).click();
};

const insertDefaultRegion = (sheet: Locator) => sheet.getByRole('button', { name: 'Add face' }).click();
const commitFaceTags = (sheet: Locator) => sheet.getByRole('button', { name: 'Save face tags' }).click();
const faceListRegion = (sheet: Locator) => sheet.getByRole('group', { name: 'Faces in this image' });

test.describe.configure({ mode: 'parallel' });

test.describe('Face tagger dialog', () => {
  const viewerFixture = setupAssetViewerFixture(777);
  const random = new SeededRandom(777);
  let directory: MockPerson[];
  let createCapture: FaceCreateCapture;
  let mockState: FaceTaggerMockState;

  const chooseAsset = () => selectRandom(viewerFixture.assets, random);

  test.beforeAll(() => {
    directory = createMockPeople(8);
  });

  test.beforeEach(async ({ context }) => {
    createCapture = { requests: [], people: [] };
    mockState = createFaceTaggerMockState();
    await setupFaceTaggerMockApiRoutes(context, directory, createCapture, mockState);
  });

  test('starts in draw mode with empty-state guidance', async ({ page }) => {
    const sheet = await launchFaceTagger(page, chooseAsset());

    await expect(sheet.getByRole('heading', { name: 'Tag people' })).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Draw face', pressed: true })).toBeVisible();
    await expect(sheet.getByText('0 faces')).toBeVisible();
    await expect(sheet.getByText('Add a missing face')).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Save face tags' })).toBeEnabled();
  });

  test('adding a face selects the region and presents all people', async ({ page }) => {
    const sheet = await launchFaceTagger(page, chooseAsset());
    await insertDefaultRegion(sheet);

    await expect(sheet.getByText('1 face', { exact: true })).toBeVisible();
    await expect(sheet.getByText('Choose a person for every face.')).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Save face tags' })).toBeDisabled();
    for (const entry of directory) {
      await expect(sheet.getByRole('button', { name: entry.name })).toBeVisible();
    }
  });

  test('filters the people list as the search query changes', async ({ page }) => {
    const sheet = await launchFaceTagger(page, chooseAsset());
    await insertDefaultRegion(sheet);

    const queryBox = sheet.getByRole('searchbox', { name: 'Find a person' });
    await queryBox.fill('Alice');
    await expect(sheet.getByRole('button', { name: 'Alice Johnson' })).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Bob Smith' })).toBeHidden();

    await queryBox.fill('Nonexistent Person XYZ');
    await expect(sheet.getByText('No matching people.')).toBeVisible();
  });

  test('creates a face region by pointer drag on the stage', async ({ page }) => {
    const sheet = await launchFaceTagger(page, chooseAsset());
    const stage = sheet.getByRole('application', { name: 'Photo face regions' });
    const rect = await stage.boundingBox();
    expect(rect).not.toBeNull();

    const midX = rect!.x + rect!.width / 2;
    const midY = rect!.y + rect!.height / 2;
    await page.mouse.move(midX - 40, midY - 40);
    await page.mouse.down();
    await page.mouse.move(midX + 40, midY + 40, { steps: 5 });
    await page.mouse.up();

    await expect(sheet.getByText('1 face', { exact: true })).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Draw face', pressed: false })).toBeVisible();
    await expect(sheet.getByRole('button', { name: /^Face 1: Choose a person$/ })).toBeVisible();
  });

  test('nudges region coordinates via numeric inputs and keyboard with Undo', async ({ page }) => {
    const sheet = await launchFaceTagger(page, chooseAsset());
    await insertDefaultRegion(sheet);

    await sheet.getByText('Adjust position', { exact: true }).click();
    const leftField = sheet.getByRole('spinbutton', { name: 'Left (%)' });
    await expect(leftField).toHaveValue('35');

    await leftField.fill('10');
    await expect(leftField).toHaveValue('10');

    await sheet.getByRole('application', { name: 'Photo face regions' }).focus();
    await page.keyboard.press('Shift+ArrowRight');
    await expect(leftField).toHaveValue('12');

    await sheet.getByRole('button', { name: 'Undo' }).click();
    await expect(leftField).toHaveValue('10');
  });

  test('submits createFace payload and closes on save', async ({ page }) => {
    const target = chooseAsset();
    const sheet = await launchFaceTagger(page, target);
    await insertDefaultRegion(sheet);

    const chosen = directory[0];
    await sheet.getByRole('button', { name: chosen.name }).click();
    await expect(sheet.getByText('Changes are ready to save.')).toBeVisible();
    await commitFaceTags(sheet);

    await expect(sheet).toBeHidden();
    expect(createCapture.requests).toHaveLength(1);
    const [submitted] = createCapture.requests;
    expect(submitted.assetId).toBe(target.id);
    expect(submitted.personId).toBe(chosen.id);
    expect(submitted.width).toBeGreaterThan(0);
    expect(submitted.imageWidth).toBeGreaterThan(0);
  });

  test('saves multiple tagged regions together including a newly created person', async ({ page }) => {
    const sheet = await launchFaceTagger(page, chooseAsset());
    await insertDefaultRegion(sheet);
    await sheet.getByRole('button', { name: directory[1].name }).click();

    await insertDefaultRegion(sheet);
    await createNewPersonInDialog(sheet, 'Zoe Quinn');
    await expect(sheet.getByText('2 faces')).toBeVisible();
    expect(createCapture.people).toHaveLength(0);

    await commitFaceTags(sheet);
    await expect(sheet).toBeHidden();
    expect(createCapture.people).toEqual([{ name: 'Zoe Quinn' }]);

    const taggedIds = createCapture.requests.map((req) => req.personId);
    expect(taggedIds).toHaveLength(2);
    expect(taggedIds).toEqual(expect.arrayContaining(['created-person-1', directory[1].id]));
  });

  test('removes the active face region', async ({ page }) => {
    const sheet = await launchFaceTagger(page, chooseAsset());
    await insertDefaultRegion(sheet);
    await expect(sheet.getByText('1 face', { exact: true })).toBeVisible();

    await sheet.getByRole('button', { name: 'Remove face' }).click();
    await expect(sheet.getByText('0 faces')).toBeVisible();
  });

  test('dismisses cleanly on Cancel and Escape without persisting changes', async ({ page }) => {
    let sheet = await launchFaceTagger(page, chooseAsset());
    await insertDefaultRegion(sheet);
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await expect(sheet).toBeHidden();

    await page.getByRole('button', { name: 'Add person' }).click();
    sheet = page.getByRole('dialog', { name: 'Tag people' });
    await expect(sheet).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(page.locator('#frameleaf-asset-viewer')).toBeVisible();
    expect(createCapture.requests).toHaveLength(0);
  });

  test.describe('Existing detected faces', () => {
    test.beforeEach(() => {
      mockState.faces = [createMockDetectedFace(directory[0])];
    });

    test('displays provenance and saves reassignment with expected revision', async ({ page }) => {
      const sheet = await launchFaceTagger(page, chooseAsset());
      const list = faceListRegion(sheet);
      await expect(list).toContainText(directory[0].name);
      await expect(list).toContainText('Detected');

      await sheet.getByText('Adjust position', { exact: true }).click();
      await expect(sheet.getByRole('spinbutton', { name: 'Left (%)' })).toBeEnabled();

      await sheet.getByRole('button', { name: directory[1].name }).click();
      await commitFaceTags(sheet);

      await expect(sheet).toBeHidden();
      expect(mockState.corrections).toEqual([
        {
          id: 'detected-face-1',
          body: { expectedRevision: 'detected-face-1-rev-1', personId: directory[1].id },
        },
      ]);
    });

    test('assigns a newly created person to a detected face', async ({ page }) => {
      const sheet = await launchFaceTagger(page, chooseAsset());
      await createNewPersonInDialog(sheet, 'Zoe Quinn');
      await commitFaceTags(sheet);

      await expect(sheet).toBeHidden();
      expect(createCapture.people).toEqual([{ name: 'Zoe Quinn' }]);
      expect(mockState.corrections).toEqual([
        { id: 'detected-face-1', body: { expectedRevision: 'detected-face-1-rev-1', personId: 'created-person-1' } },
      ]);
    });

    test('records a box correction when a detected face is moved via keyboard', async ({ page }) => {
      const sheet = await launchFaceTagger(page, chooseAsset());
      await sheet.getByRole('application', { name: 'Photo face regions' }).focus();
      await page.keyboard.press('Shift+ArrowDown');

      await expect(faceListRegion(sheet)).toContainText('Corrected by you');
      await commitFaceTags(sheet);

      await expect(sheet).toBeHidden();
      expect(mockState.corrections).toHaveLength(1);
      expect(mockState.corrections[0].body).toEqual(
        expect.objectContaining({
          expectedRevision: 'detected-face-1-rev-1',
          expectedSourceRevision: 'source-rev-1',
          box: expect.objectContaining({ imageWidth: expect.any(Number), imageHeight: expect.any(Number) }),
        }),
      );
    });

    test('preserves draft behind conflict banner until latest faces are reloaded', async ({ page }) => {
      mockState.conflictOnCorrect = true;
      const sheet = await launchFaceTagger(page, chooseAsset());
      await sheet.getByRole('button', { name: directory[2].name }).click();
      await commitFaceTags(sheet);

      await expect(sheet.getByText('Face tags changed in another view.')).toBeVisible();
      await expect(sheet.getByRole('button', { name: 'Save face tags' })).toBeDisabled();
      await expect(sheet.getByRole('button', { name: directory[2].name, exact: true, pressed: true })).toBeVisible();
      await expect(sheet.getByRole('button', { name: `Face 1: ${directory[2].name}` })).toBeVisible();

      mockState.faces = [{ ...createMockDetectedFace(directory[3]), revision: 'detected-face-1-rev-9' }];
      const priorReads = mockState.faceReads;
      await sheet.getByRole('button', { name: 'Discard changes and load latest' }).click();

      await expect(sheet.getByText('Face tags changed in another view.')).toBeHidden();
      expect(mockState.faceReads).toBeGreaterThan(priorReads);
      await expect(faceListRegion(sheet)).toContainText(directory[3].name);
    });

    test('rejects a new region drawn against a stale source revision and keeps draft', async ({ page }) => {
      mockState.conflictOnCreate = true;
      mockState.sourceRevisionAfterConflict = 'source-rev-2';
      const sheet = await launchFaceTagger(page, chooseAsset());
      await insertDefaultRegion(sheet);
      await sheet.getByRole('button', { name: directory[1].name }).click();
      await commitFaceTags(sheet);

      await expect(sheet.getByText(/This image changed since you opened it/)).toBeVisible();
      await expect(sheet.getByText('2 faces')).toBeVisible();
      expect(createCapture.requests[0]).toEqual(
        expect.objectContaining({ expectedSourceRevision: 'source-rev-1', personId: directory[1].id }),
      );
    });
  });

  test('closes automatically when an elevated session relocks on tab hide', async ({ context, page }) => {
    await context.route('**/api/auth/status', (route) =>
      route.fulfill({
        headers: { date: new Date().toUTCString() },
        json: {
          isElevated: true,
          password: true,
          pinCode: true,
          pinExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      }),
    );

    const sheet = await launchFaceTagger(page, chooseAsset());
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await expect(sheet).toBeHidden();
    expect(createCapture.requests).toHaveLength(0);
  });
});

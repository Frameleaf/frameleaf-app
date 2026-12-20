import {
  type AdminConfigDto,
  type AssetMediaResponseDto,
  AssetTypeEnum,
  DuplicateDecisionKind,
  DuplicateGroupKind,
  getDuplicateDecisions,
  getDuplicateReview,
  type LoginResponseDto,
  updateAssets,
  updateConfig,
  VideoCodec,
} from '@frameleaf/sdk';
import { expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { app, asBearerAuth, baseUrl, utils } from 'src/utils.js';
import { test } from 'src/web-test.js';

const IDENTICAL_TIMESTAMP = '2025-08-12T06:42:10.000Z';

const sortLex = (values: string[]) => values.toSorted((a, b) => a.localeCompare(b));
const comparePairs = (left: string[], right: string[]) => left[0].localeCompare(right[0]);
const captureTimeDto = (iso: string) => ({ fileCreatedAt: iso, fileModifiedAt: iso });

const selectReviewLane = (page: Page, label: 'Same photo' | 'Look-alikes') =>
  page.getByRole('tab', { name: new RegExp(`^${label}`) }).click();

const runWithVp9Codec = async (token: string, action: () => Promise<void>) => {
  const originalCfg = await utils.getSystemConfig(token);
  const vp9Cfg: AdminConfigDto = {
    ...originalCfg,
    ffmpeg: { ...originalCfg.ffmpeg, targetVideoCodec: VideoCodec.Vp9, acceptedVideoCodecs: [VideoCodec.Vp9] },
  };
  await updateConfig({ adminConfigDto: vp9Cfg }, { headers: asBearerAuth(token) });
  const updatedCfg = await utils.getSystemConfig(token);
  expect(updatedCfg.ffmpeg.targetVideoCodec).toBe(VideoCodec.Vp9);

  try {
    await action();
  } finally {
    await updateConfig({ adminConfigDto: originalCfg }, { headers: asBearerAuth(token) });
  }
};

const verifyVp9Stream = async (page: Page, assetId: string) => {
  const jar = await page.context().cookies(baseUrl);
  const res = await page.request.get(`${app}/assets/${assetId}/video/playback`, {
    headers: { Cookie: jar.map((entry) => `${entry.name}=${entry.value}`).join('; ') },
  });
  expect(res.ok()).toBe(true);
  const payload = await res.body();
  expect(payload.includes(Buffer.from('vp09'))).toBe(true);
  expect(payload.includes(Buffer.from('avc1'))).toBe(false);
  expect(payload.includes(Buffer.from('avc3'))).toBe(false);
};

test.describe('Duplicate review workflow', () => {
  let owner: LoginResponseDto;
  let itemA: AssetMediaResponseDto;
  let itemB: AssetMediaResponseDto;

  const listGroups = () => getDuplicateReview({}, { headers: asBearerAuth(owner.accessToken) });

  const seedIdenticalPair = async (prefix?: string) => {
    const [first, second] = await Promise.all([
      utils.createAsset(owner.accessToken, {
        ...captureTimeDto(IDENTICAL_TIMESTAMP),
        ...(prefix && { assetData: { filename: `${prefix}-1.png` } }),
      }),
      utils.createAsset(owner.accessToken, {
        ...captureTimeDto(IDENTICAL_TIMESTAMP),
        ...(prefix && { assetData: { filename: `${prefix}-2.png` } }),
      }),
    ]);
    const groupId = randomUUID();
    await updateAssets(
      { assetBulkUpdateDto: { ids: [first.id, second.id], duplicateId: groupId } },
      { headers: asBearerAuth(owner.accessToken) },
    );
    return { first, second, groupId };
  };

  const fetchAppliedDecision = async (duplicateId: string) => {
    const log = await getDuplicateDecisions({ headers: asBearerAuth(owner.accessToken) });
    const found = log.recent.flatMap((batch) => batch.groups).find((entry) => entry.duplicateId === duplicateId);
    return found?.applied ? { kind: found.decision, keepAssetIds: sortLex(found.keepAssetIds) } : null;
  };

  test.beforeAll(async () => {
    utils.initSdk();
    await utils.resetDatabase();
    owner = await utils.adminSetup();
  });

  test.beforeEach(async ({ context }) => {
    await utils.setAuthCookies(context, owner.accessToken);
  });

  test('opens a duplicate in the viewer and steps between copies via arrow keys', async ({ page }) => {
    const seeded = await seedIdenticalPair();
    itemA = seeded.first;
    itemB = seeded.second;

    await page.goto('/utilities/duplicates');
    await page
      .getByRole('button', { name: /^Open / })
      .first()
      .click();

    const viewer = page.locator('#frameleaf-asset-viewer');
    await viewer.waitFor();
    const readActiveId = async () => (await viewer.getAttribute('data-asset-id')) ?? '';

    const startId = await readActiveId();
    expect([itemA.id, itemB.id]).toContain(startId);

    await page.keyboard.press('ArrowRight');
    await expect.poll(readActiveId).not.toBe(startId);

    await page.keyboard.press('ArrowLeft');
    await expect.poll(readActiveId).toBe(startId);
  });

  test('keeps all copies with key A without confirmation and supports Undo after reload', async ({ page }) => {
    await seedIdenticalPair();
    const initialGroups = await listGroups();
    const initialCount = initialGroups.length;

    await page.goto('/utilities/duplicates');
    const workspace = page.getByTestId('frameleaf-duplicate-review');
    await expect(workspace.getByRole('heading', { level: 2 })).toBeVisible();

    await page.keyboard.press('a');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect
      .poll(
        async () => {
          const groups = await listGroups();
          return groups.length;
        },
        { timeout: 30_000 },
      )
      .toBe(initialCount - 1);

    await page.reload();
    const undoBtn = page.getByRole('button', { name: /^Undo/ }).first();
    await expect(undoBtn).toBeEnabled();
    await undoBtn.click();
    await expect
      .poll(
        async () => {
          const groups = await listGroups();
          return groups.length;
        },
        { timeout: 30_000 },
      )
      .toBe(initialCount);
  });

  test('picks two keepers on the Look-alikes contact sheet using shortcuts and undoes after reload', async ({
    page,
  }) => {
    const shots = await Promise.all(
      ['06:40', '06:43', '06:46'].map((hhmm) =>
        utils.createAsset(owner.accessToken, captureTimeDto(`2025-08-12T${hhmm}:10.000Z`)),
      ),
    );
    const groupId = randomUUID();
    await updateAssets(
      { assetBulkUpdateDto: { ids: shots.map((item) => item.id), duplicateId: groupId } },
      { headers: asBearerAuth(owner.accessToken) },
    );

    const reviewGroups = await listGroups();
    const group = reviewGroups.find((candidate) => candidate.duplicateId === groupId);
    if (!group || group.assets.length !== 3 || !group.lookAlike) {
      throw new Error('Expected a three-photo look-alike group');
    }

    await page.goto('/utilities/duplicates');
    const workspace = page.getByTestId('frameleaf-duplicate-review');
    await selectReviewLane(page, 'Look-alikes');
    await workspace.locator('input[type="search"]').fill(groupId);
    await workspace.getByRole('heading', { level: 2 }).focus();

    await page.keyboard.press('1');
    await page.keyboard.press('2');

    const contactSheet = workspace.getByRole('group', { name: 'Group contact sheet' });
    await expect(contactSheet.getByRole('button', { name: 'Keep frame 1' })).toHaveAttribute('aria-pressed', 'true');
    await expect(contactSheet.getByRole('button', { name: 'Keep frame 2' })).toHaveAttribute('aria-pressed', 'true');
    await expect(contactSheet.getByRole('button', { name: 'Keep frame 3' })).toHaveAttribute('aria-pressed', 'false');

    const chosenKeepers = await Promise.all(
      ['Keep frame 1', 'Keep frame 2'].map(
        async (label) => (await contactSheet.getByRole('button', { name: label }).getAttribute('data-asset-id')) ?? '',
      ),
    );
    await page.keyboard.press('e');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await expect
      .poll(() => fetchAppliedDecision(groupId), { timeout: 30_000 })
      .toEqual({ kind: DuplicateDecisionKind.Keepers, keepAssetIds: sortLex(chosenKeepers) });

    await page.reload();
    const undoBtn = workspace.getByRole('button', { name: /^Undo/ }).first();
    await expect(undoBtn).toBeEnabled();
    await undoBtn.click();

    await expect
      .poll(
        async () => {
          const currentGroups = await listGroups();
          const restored = currentGroups.find((candidate) => candidate.duplicateId === groupId);
          return restored ? sortLex(restored.assets.map((entry) => entry.id)) : undefined;
        },
        { timeout: 30_000 },
      )
      .toEqual(sortLex(group.assets.map((entry) => entry.id)));
  });

  test('keeps the Keep button stationary across Same photo triage and accepts number + Enter', async ({ page }) => {
    const pairA = await seedIdenticalPair('triage-a');
    const pairB = await seedIdenticalPair('triage-b');
    const seededIds: Set<string> = new Set([pairA.groupId, pairB.groupId]);

    const currentGroups = await listGroups();
    const matchedGroups = currentGroups.filter((entry) => seededIds.has(entry.duplicateId));
    expect(matchedGroups.map((entry) => entry.kind)).toEqual([
      DuplicateGroupKind.Duplicates,
      DuplicateGroupKind.Duplicates,
    ]);

    await page.goto('/utilities/duplicates');
    const workspace = page.getByTestId('frameleaf-duplicate-review');
    await selectReviewLane(page, 'Same photo');
    await workspace.locator('input[type="search"]').fill('triage-');

    const titleHeading = workspace.getByRole('heading', { level: 2 });
    const keepBtn = workspace.getByTestId('frameleaf-duplicate-keep');
    const displayedCopyId = async (idx: number) =>
      (await workspace
        .locator('[data-testid="frameleaf-duplicate-compare"] [data-asset-id]')
        .nth(idx)
        .getAttribute('data-asset-id')) ?? '';

    const knownAssetIds = new Set(matchedGroups.flatMap((entry) => entry.assets.map((a) => a.id)));
    await expect.poll(async () => knownAssetIds.has(await displayedCopyId(0)), { timeout: 30_000 }).toBe(true);

    const firstHeadingText = ((await titleHeading.textContent()) ?? '').trim();
    const firstSelectedId = await displayedCopyId(0);
    await workspace.getByRole('radio').first().click();
    await expect(keepBtn).toBeEnabled();
    const buttonBoxBefore = await keepBtn.boundingBox();

    await keepBtn.click();
    await expect(titleHeading).not.toHaveText(firstHeadingText);
    await expect(keepBtn).toBeEnabled();
    expect(await keepBtn.boundingBox()).toEqual(buttonBoxBefore);

    const resolvedGroup = matchedGroups.find((entry) => entry.assets.some((a) => a.id === firstSelectedId));
    const remainingGroup = matchedGroups.find((entry) => entry !== resolvedGroup);
    if (!resolvedGroup || !remainingGroup) {
      throw new Error('Expected both seeded groups in the review');
    }
    await expect
      .poll(() => fetchAppliedDecision(resolvedGroup.duplicateId), { timeout: 30_000 })
      .toEqual({ kind: DuplicateDecisionKind.Keepers, keepAssetIds: [firstSelectedId] });

    const secondSelectedId = await displayedCopyId(1);
    await titleHeading.focus();
    await page.keyboard.press('2');
    await page.keyboard.press('Enter');
    await expect
      .poll(() => fetchAppliedDecision(remainingGroup.duplicateId), { timeout: 30_000 })
      .toEqual({ kind: DuplicateDecisionKind.Keepers, keepAssetIds: [secondSelectedId] });
  });

  test('plays two VP9-transcoded duplicate videos in sync without losing button focus', async ({
    assetReady,
    page,
  }) => {
    test.setTimeout(300_000);
    await runWithVp9Codec(owner.accessToken, async () => {
      const [clipABytes, clipBBytes] = await Promise.all([
        readFile(new URL('../../fixtures/frameleaf-media/kayak-demo.mp4', import.meta.url)),
        readFile(new URL('../../fixtures/frameleaf-media/forest-demo.mp4', import.meta.url)),
      ]);
      const [clipA, clipB] = await Promise.all([
        utils.createAsset(owner.accessToken, { assetData: { filename: 'duplicate-kayak.mp4', bytes: clipABytes } }),
        utils.createAsset(owner.accessToken, { assetData: { filename: 'duplicate-forest.mp4', bytes: clipBBytes } }),
      ]);

      const budgetSignal = AbortSignal.any([assetReady.signal, AbortSignal.timeout(200_000)]);
      assetReady.onCleanup(() => utils.settlePendingWaits(budgetSignal));
      await utils.waitForAssetReady(owner.accessToken, clipA.id, {
        video: true,
        timeout: 200_000,
        signal: budgetSignal,
      });
      await utils.waitForAssetReady(owner.accessToken, clipB.id, {
        video: true,
        timeout: 200_000,
        signal: budgetSignal,
      });
      await verifyVp9Stream(page, clipA.id);
      await verifyVp9Stream(page, clipB.id);

      const groupId = randomUUID();
      await updateAssets(
        { assetBulkUpdateDto: { ids: [clipA.id, clipB.id], duplicateId: groupId } },
        { headers: asBearerAuth(owner.accessToken) },
      );

      const groups = await listGroups();
      const group = groups.find((candidate) => candidate.duplicateId === groupId);
      expect(group?.assets.map((entry) => [entry.id, entry.type]).toSorted(comparePairs)).toEqual(
        [
          [clipA.id, AssetTypeEnum.Video],
          [clipB.id, AssetTypeEnum.Video],
        ].toSorted(comparePairs),
      );

      await page.goto('/utilities/duplicates');
      const workspace = page.getByTestId('frameleaf-duplicate-review');
      await workspace.locator('input[type="search"]').fill(groupId);

      const players = workspace.getByTestId('frameleaf-duplicate-compare').locator('video');
      await expect(players).toHaveCount(2);
      await expect
        .poll(() => players.evaluateAll((nodes) => nodes.every((node) => (node as HTMLVideoElement).readyState >= 1)), {
          timeout: 15_000,
        })
        .toBe(true);

      const syncPlayBtn = workspace.getByRole('button', { name: 'Play both from the start' });
      await syncPlayBtn.focus();
      await page.keyboard.press('Enter');

      await expect
        .poll(
          () =>
            players.evaluateAll((nodes) =>
              nodes.every((node) => {
                const video = node as HTMLVideoElement;
                return !video.paused && video.currentTime > 0.25;
              }),
            ),
          { timeout: 15_000 },
        )
        .toBe(true);
      await expect(syncPlayBtn).toBeFocused();
    });
  });

  test('preserves keyboard focus across a virtualized duplicate queue and resolves an offscreen group', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const createdGroupIds = new Set<string>();

    for (let batchStart = 0; batchStart < 24; batchStart += 4) {
      const batchResults = await Promise.all(
        Array.from({ length: 4 }, (_, offset) => seedIdenticalPair(`queue-${batchStart + offset}`)),
      );
      for (const entry of batchResults) {
        createdGroupIds.add(entry.groupId);
      }
    }

    const allGroups = await listGroups();
    const seededGroups = allGroups.filter((entry) => createdGroupIds.has(entry.duplicateId));
    expect(seededGroups).toHaveLength(24);

    const lookupByStem = new Map(
      seededGroups.flatMap((entry) =>
        entry.assets.map((asset) => [asset.originalFileName.replace(/\.[^.]+$/, ''), entry] as const),
      ),
    );

    await page.goto('/utilities/duplicates');
    const workspace = page.getByTestId('frameleaf-duplicate-review');
    await selectReviewLane(page, 'Same photo');

    const titleHeading = workspace.getByRole('heading', { level: 2 });
    const queueScroller = workspace.locator('.fl-dr-queue-scroll');
    await expect(titleHeading).toBeVisible();

    const visibleRows = await queueScroller.locator('.fl-dr-queue-row').count();
    const rawStems = await queueScroller.locator('.fl-dr-queue-row strong').allTextContents();
    const initialStems = new Set(rawStems.map((text) => text.trim()));
    expect(visibleRows).toBeGreaterThan(0);
    expect(visibleRows).toBeLessThan(allGroups.length);

    await titleHeading.focus();
    let offscreenGroup: (typeof seededGroups)[number] | undefined;
    let offscreenStem = '';

    for (let step = 0; step < allGroups.length; step++) {
      await page.keyboard.press('ArrowRight');
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      offscreenStem = ((await titleHeading.textContent()) ?? '').trim();
      const hit = lookupByStem.get(offscreenStem);
      if (hit && !initialStems.has(offscreenStem)) {
        offscreenGroup = hit;
        break;
      }
    }

    if (!offscreenGroup) {
      throw new Error('Keyboard navigation did not reach a seeded group outside the initial virtual window');
    }

    const resolvedTarget = offscreenGroup;
    expect(resolvedTarget.editable).toBe(true);
    await expect(titleHeading).toBeFocused();
    await expect(queueScroller.locator('.fl-dr-queue-row button[aria-current="true"]')).toContainText(offscreenStem);

    await page.keyboard.press('a');
    await expect(titleHeading).not.toHaveText(offscreenStem);
    await expect(titleHeading).toBeFocused();

    await expect
      .poll(
        async () => {
          const log = await getDuplicateDecisions({ headers: asBearerAuth(owner.accessToken) });
          const entry = log.recent
            .flatMap((batch) => batch.groups)
            .find((candidate) => candidate.duplicateId === resolvedTarget.duplicateId);
          return entry?.applied ? { kind: entry.decision, memberIds: sortLex(entry.memberIds) } : null;
        },
        { timeout: 30_000 },
      )
      .toEqual({
        kind: DuplicateDecisionKind.KeepAll,
        memberIds: sortLex(resolvedTarget.assets.map((asset) => asset.id)),
      });
  });

  test('returns complete editable duplicate groups scoped to the signed-in owner', async () => {
    const seeded = await seedIdenticalPair();
    const groups = await listGroups();
    const allAssetIds = groups.flatMap((entry) => entry.assets.map((asset) => asset.id));

    expect(allAssetIds).toEqual(expect.arrayContaining([seeded.first.id, seeded.second.id]));
    for (const entry of groups) {
      expect(entry.hiddenMemberCount).toBe(0);
      expect(entry.editable).toBe(true);
    }
  });
});

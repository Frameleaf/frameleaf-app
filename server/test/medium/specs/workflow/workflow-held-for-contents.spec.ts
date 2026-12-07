import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { WorkflowRepository } from 'src/repositories/workflow.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { addedByContentsChainId, heldForContentsChainId } from 'src/services/workflow-execution.service.js';
import { toDefinition } from 'src/utils/workflow-definition.js';
import { newMediumService } from 'test/medium.factory.js';
import { newEmbedding } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
});
const setup = () => newMediumService(BaseService, { database, real: [WorkflowRepository], mock: [LoggingRepository] });

describe('a photo held until it has been looked at (FL-1970)', () => {
  it('is held, run once by the first claim, refused to a second claim, and released', async () => {
    const { ctx } = setup();
    const repository = ctx.get(WorkflowRepository);
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const definition = toDefinition({ trigger: 'AssetCreate', source: { filter: {} }, steps: [] });
    const workflow = await repository.create(
      { ownerId: user.id, trigger: WorkflowTrigger.AssetCreate, enabled: true },
      definition,
      [],
    );
    const held = heldForContentsChainId(asset.id);
    const added = addedByContentsChainId(asset.id);

    await repository.holdForContents(held, asset.id, [workflow.id]);
    // holding twice (a replayed "added" event) keeps one hold
    await repository.holdForContents(held, asset.id, [workflow.id]);
    expect(await repository.getHeldForContents(held, asset.id)).toEqual([workflow.id]);

    const firstRun = randomUUID();
    const secondRun = randomUUID();
    await expect(repository.claimCausation(added, workflow.id, asset.id, firstRun)).resolves.toBe(true);
    await expect(repository.claimCausation(added, workflow.id, asset.id, secondRun)).resolves.toBe(false);
    // the run that holds the claim may claim again (a replay of the same job)
    await expect(repository.claimCausation(added, workflow.id, asset.id, firstRun)).resolves.toBe(true);

    await repository.releaseHeldForContents(held, asset.id, [workflow.id]);
    expect(await repository.getHeldForContents(held, asset.id)).toEqual([]);
    // releasing the hold leaves the claim: the photo still runs only once
    await expect(repository.claimCausation(added, workflow.id, asset.id, secondRun)).resolves.toBe(false);
  });

  it('lists photos still holding automations once they have been looked at, oldest first, bounded', async () => {
    const { ctx } = setup();
    const repository = ctx.get(WorkflowRepository);
    const { user } = await ctx.newUser();
    const definition = toDefinition({ trigger: 'AssetCreate', source: { filter: {} }, steps: [] });
    const workflow = await repository.create(
      { ownerId: user.id, trigger: WorkflowTrigger.AssetCreate, enabled: true },
      definition,
      [],
    );
    const lookedAt = async () => {
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await database
        .insertInto('smart_search')
        .values({ assetId: asset.id, embedding: newEmbedding(), producerModelKey: `clip:${'b'.repeat(64)}` })
        .execute();
      return asset.id;
    };
    const first = await lookedAt();
    const second = await lookedAt();
    const { asset: notLookedAt } = await ctx.newAsset({ ownerId: user.id });
    const claimed = await lookedAt();
    for (const assetId of [first, second, notLookedAt.id]) {
      await repository.holdForContents(heldForContentsChainId(assetId), assetId, [workflow.id]);
    }
    // a run that claimed its chain is not a hold
    await repository.claimCausation(addedByContentsChainId(claimed), workflow.id, claimed, randomUUID());

    expect(await repository.getReadyHeldForContents(10)).toEqual([first, second]);
    expect(await repository.getReadyHeldForContents(1)).toEqual([first]);
  });
});

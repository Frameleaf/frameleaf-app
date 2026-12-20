import { getPerson, LoginResponseDto, ManualJobName, PeopleListItemDto, PersonResponseDto } from '@frameleaf/sdk';
import { createUserDto, uuidDto } from 'src/fixtures.js';
import { errorDto } from 'src/responses.js';
import { app, asBearerAuth, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

// FL-1870: PersonCleanup shares backgroundTask with initial whole-library startup work.
const CLEANUP_QUEUE_BUDGET_MS = 150_000;
const SUGGESTION_SUITE_OPTS = { timeout: 180_000 };

// FL-1790: merge suggestions are computed asynchronously by PersonCleanup rather than on read.
const computeMergeSuggestions = async (token: string) => {
  await utils.createJob(token, { name: ManualJobName.PersonCleanup });
  await utils.waitForQueueFinish(token, 'backgroundTask', CLEANUP_QUEUE_BUDGET_MS);
};

const bearer = (session: LoginResponseDto) => ({ Authorization: `Bearer ${session.accessToken}` });

const pairKey = (a: string, b: string) => [a, b].toSorted((x, y) => x.localeCompare(y)).join('|');

const containsPair = (
  suggestions: { person: { id: string }; suggestion: { id: string } }[],
  idA: string,
  idB: string,
) => {
  const target = pairKey(idA, idB);
  return suggestions.some(({ person, suggestion }) => pairKey(person.id, suggestion.id) === target);
};

describe('/people API', () => {
  let adminSession: LoginResponseDto;

  let visible: PersonResponseDto;
  let hidden: PersonResponseDto;
  let multiAsset: PersonResponseDto;
  let alice: PersonResponseDto;
  let bob: PersonResponseDto;
  let charlie: PersonResponseDto;
  let unnamedFour: PersonResponseDto;
  let unnamedThree: PersonResponseDto;
  let unnamedOne: PersonResponseDto;
  let favBill: PersonResponseDto;
  let favFreddy: PersonResponseDto;

  beforeAll(async () => {
    await utils.resetDatabase();
    adminSession = await utils.adminSetup();

    [visible, hidden, multiAsset, charlie, bob, alice, unnamedFour, unnamedThree, unnamedOne, favBill, favFreddy] =
      await Promise.all([
        utils.createPerson(adminSession.accessToken, { name: 'visible_person' }),
        utils.createPerson(adminSession.accessToken, { name: 'hidden_person', isHidden: true }),
        utils.createPerson(adminSession.accessToken, { name: 'multiple_assets_person' }),
        utils.createPerson(adminSession.accessToken, { name: 'Charlie' }),
        utils.createPerson(adminSession.accessToken, { name: 'Bob' }),
        utils.createPerson(adminSession.accessToken, { name: 'Alice' }),
        utils.createPerson(adminSession.accessToken, { name: '' }),
        utils.createPerson(adminSession.accessToken, { name: '' }),
        utils.createPerson(adminSession.accessToken, { name: '' }),
        utils.createPerson(adminSession.accessToken, { name: 'Bill', isFavorite: true }),
        utils.createPerson(adminSession.accessToken, { name: 'Freddy', isFavorite: true }),
      ]);

    const photos = [
      await utils.createAsset(adminSession.accessToken),
      await utils.createAsset(adminSession.accessToken),
      await utils.createAsset(adminSession.accessToken),
      await utils.createAsset(adminSession.accessToken),
    ];

    const faceAssignments: Array<[number, string]> = [
      [0, visible.id],
      [0, hidden.id],
      [0, multiAsset.id],
      [0, multiAsset.id],
      [1, multiAsset.id],
      [2, multiAsset.id],
      [0, charlie.id],
      [0, bob.id],
      [1, bob.id],
      [0, alice.id],
      [0, unnamedFour.id],
      [1, unnamedFour.id],
      [2, unnamedFour.id],
      [3, unnamedFour.id],
      [0, unnamedThree.id],
      [1, unnamedThree.id],
      [2, unnamedThree.id],
      [2, unnamedOne.id],
      [0, favFreddy.id],
      [1, favFreddy.id],
      [0, favBill.id],
    ];

    await Promise.all(
      faceAssignments.map(([photoIdx, personGroupId]) =>
        utils.createFace({ assetId: photos[photoIdx].id, personGroupId }),
      ),
    );
  });

  describe('listing, sorting, and pagination (GET /people)', () => {
    it('lists all people including hidden entries in ranked order', async () => {
      const res = await request(app).get('/people').set(bearer(adminSession)).query({ withHidden: true });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        hasNextPage: false,
        total: 11,
        hidden: 1,
        people: [
          expect.objectContaining({ name: 'Freddy' }),
          expect.objectContaining({ name: 'Bill' }),
          expect.objectContaining({ name: 'multiple_assets_person' }),
          expect.objectContaining({ name: 'Bob' }),
          expect.objectContaining({ name: 'Alice' }),
          expect.objectContaining({ name: 'Charlie' }),
          expect.objectContaining({ name: 'visible_person' }),
          expect.objectContaining({ id: unnamedFour.id, name: '' }),
          expect.objectContaining({ id: unnamedThree.id, name: '' }),
          expect.objectContaining({ name: 'hidden_person' }),
        ],
      });
    });

    it('sorts visible people by favorite, asset count, name, and unnamed last while exposing asset counts', async () => {
      const res = await request(app).get('/people').set(bearer(adminSession));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ hasNextPage: false, total: 11, hidden: 1 });

      const items = res.body.people as PeopleListItemDto[];
      expect(items.map((p) => p.id)).toEqual([
        favFreddy.id,
        favBill.id,
        multiAsset.id,
        bob.id,
        alice.id,
        charlie.id,
        visible.id,
        unnamedFour.id,
        unnamedThree.id,
      ]);
      expect(items.some((p) => p.id === hidden.id)).toBe(false);

      expect(items.find((p) => p.id === multiAsset.id)).toEqual(
        expect.objectContaining({ assetCount: 3, lastSeenAt: expect.any(String) }),
      );
      expect(items.find((p) => p.id === unnamedFour.id)).toEqual(expect.objectContaining({ assetCount: 4 }));
    });

    it('paginates results with page and size parameters', async () => {
      const res = await request(app)
        .get('/people')
        .set(bearer(adminSession))
        .query({ withHidden: true, page: 5, size: 1 });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        hasNextPage: true,
        total: 11,
        hidden: 1,
        people: [expect.objectContaining({ name: 'Alice' })],
      });
    });
  });

  describe('single person retrieval, statistics, creation, and updates', () => {
    it('returns 404 for unknown IDs and details/statistics for existing people', async () => {
      const missingInfo = await request(app).get(`/people/${uuidDto.notFound}`).set(bearer(adminSession));
      expect(missingInfo.status).toBe(404);
      expect(missingInfo.body).toEqual(errorDto.notFound('Person not found'));

      const foundInfo = await request(app).get(`/people/${visible.id}`).set(bearer(adminSession));
      expect(foundInfo.status).toBe(200);
      expect(foundInfo.body).toEqual(expect.objectContaining({ id: visible.id }));

      const missingStats = await request(app).get(`/people/${uuidDto.notFound}/statistics`).set(bearer(adminSession));
      expect(missingStats.status).toBe(404);
      expect(missingStats.body).toEqual(errorDto.notFound('Person not found'));

      const statsRes = await request(app).get(`/people/${multiAsset.id}/statistics`).set(bearer(adminSession));
      expect(statsRes.status).toBe(200);
      expect(statsRes.body).toEqual(expect.objectContaining({ assets: 3 }));
    });

    it('creates standard and favorite people (POST /people)', async () => {
      const standard = await request(app)
        .post('/people')
        .set(bearer(adminSession))
        .send({ name: 'New Person', birthDate: '1990-01-01', color: '#333' });
      expect(standard.status).toBe(201);
      expect(standard.body).toMatchObject({ id: expect.any(String), name: 'New Person', birthDate: '1990-01-01' });

      const starred = await request(app)
        .post('/people')
        .set(bearer(adminSession))
        .send({ name: 'New Favorite Person', isFavorite: true });
      expect(starred.status).toBe(201);
      expect(starred.body).toMatchObject({ id: expect.any(String), name: 'New Favorite Person', isFavorite: true });
    });

    it('updates and clears birthDate, color, and favorite state (PUT /people/:id)', async () => {
      const setDob = await request(app)
        .put(`/people/${visible.id}`)
        .set(bearer(adminSession))
        .send({ birthDate: '1990-01-01' });
      expect(setDob.status).toBe(200);
      expect(setDob.body).toMatchObject({ birthDate: '1990-01-01' });

      const clearDob = await request(app)
        .put(`/people/${visible.id}`)
        .set(bearer(adminSession))
        .send({ birthDate: null });
      expect(clearDob.status).toBe(200);
      expect(clearDob.body).toMatchObject({ birthDate: null });

      const setColor = await request(app)
        .put(`/people/${visible.id}`)
        .set(bearer(adminSession))
        .send({ color: '#555' });
      expect(setColor.status).toBe(200);
      expect(setColor.body).toMatchObject({ color: '#555' });

      const clearColor = await request(app)
        .put(`/people/${visible.id}`)
        .set(bearer(adminSession))
        .send({ color: null });
      expect(clearColor.status).toBe(200);
      expect(clearColor.body.color).toBeUndefined();

      const candidate = await utils.createPerson(adminSession.accessToken, { name: 'star_candidate' });
      expect(candidate.isFavorite).toBe(false);

      const favRes = await request(app)
        .put(`/people/${candidate.id}`)
        .set(bearer(adminSession))
        .send({ isFavorite: true });
      expect(favRes.status).toBe(200);
      expect(favRes.body).toMatchObject({ isFavorite: true });

      const reloaded = await getPerson({ id: candidate.id }, { headers: asBearerAuth(adminSession.accessToken) });
      expect(reloaded).toMatchObject({ id: candidate.id, isFavorite: true });
    });

    it('rejects future birth dates on both update and creation', async () => {
      const nextWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

      const updateRes = await request(app)
        .put(`/people/${visible.id}`)
        .set(bearer(adminSession))
        .send({ birthDate: nextWeek });
      expect(updateRes.status).toBe(400);
      expect(updateRes.body).toEqual({
        ...errorDto.badRequest('Validation failed'),
        displayError: { ...errorDto.badRequest().displayError, code: 'request_validation_failed' },
        errors: [expect.objectContaining({ path: ['birthDate'], message: 'Birth date cannot be in the future' })],
      });

      const createRes = await request(app)
        .post('/people')
        .set(bearer(adminSession))
        .send({ name: 'Future Person', birthDate: nextWeek });
      expect(createRes.status).toBe(400);
    });
  });

  describe('bulk visibility updates (PUT /people, FL-37)', () => {
    it('hides and restores named and unnamed people together', async () => {
      const [named, unnamed] = await Promise.all([
        utils.createPerson(adminSession.accessToken, { name: 'Bulk named' }),
        utils.createPerson(adminSession.accessToken, { name: '' }),
      ]);
      // Unnamed people appear in the list once they have at least three faces.
      const assets = await Promise.all([0, 1, 2].map(() => utils.createAsset(adminSession.accessToken)));
      await utils.createFace({ assetId: assets[0].id, personGroupId: named.id });
      for (const { id } of assets) {
        await utils.createFace({ assetId: id, personGroupId: unnamed.id });
      }

      const hideRes = await request(app)
        .put('/people')
        .set(bearer(adminSession))
        .send({
          people: [
            { id: named.id, isHidden: true },
            { id: unnamed.id, isHidden: true },
          ],
        });
      expect(hideRes.status).toBe(200);
      expect(hideRes.body).toEqual([
        { id: named.id, success: true },
        { id: unnamed.id, success: true },
      ]);

      const visibleRes = await request(app).get('/people').query({ withHidden: false }).set(bearer(adminSession));
      const visibleIds = (visibleRes.body.people as PeopleListItemDto[]).map(({ id }) => id);
      expect(visibleIds).not.toContain(named.id);
      expect(visibleIds).not.toContain(unnamed.id);

      const allRes = await request(app).get('/people').query({ withHidden: true }).set(bearer(adminSession));
      expect(allRes.body.people).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: named.id, isHidden: true }),
          expect.objectContaining({ id: unnamed.id, name: '', isHidden: true }),
        ]),
      );
      expect(allRes.body.hidden).toBeGreaterThanOrEqual(2);

      const showRes = await request(app)
        .put('/people')
        .set(bearer(adminSession))
        .send({
          people: [
            { id: named.id, isHidden: false },
            { id: unnamed.id, isHidden: false },
          ],
        });
      expect(showRes.body).toEqual([
        { id: named.id, success: true },
        { id: unnamed.id, success: true },
      ]);

      const restored = await request(app).get('/people').query({ withHidden: false }).set(bearer(adminSession));
      expect((restored.body.people as PeopleListItemDto[]).map(({ id }) => id)).toEqual(
        expect.arrayContaining([named.id, unnamed.id]),
      );
    });
  });

  describe('merge suggestion verdicts (PUT/DELETE /people/merge-suggestions/verdicts)', () => {
    it('enforces authentication and records/undoes suggestion verdicts', async () => {
      const unauth = await request(app)
        .put('/people/merge-suggestions/verdicts')
        .send({ personId: visible.id, suggestionId: hidden.id, verdict: 'different' });
      expect(unauth.status).toBe(401);

      const saved = await request(app)
        .put('/people/merge-suggestions/verdicts')
        .set(bearer(adminSession))
        .send({ personId: visible.id, suggestionId: alice.id, verdict: 'later' });
      expect(saved.status).toBe(200);
      expect(saved.body).toEqual(
        expect.objectContaining({
          personId: [visible.id, alice.id].toSorted((a, b) => a.localeCompare(b))[0],
          verdict: 'later',
        }),
      );

      const undo = await request(app)
        .delete('/people/merge-suggestions/verdicts')
        .set(bearer(adminSession))
        .send({ personId: alice.id, suggestionId: visible.id });
      expect(undo.status).toBe(204);

      const missingUndo = await request(app)
        .delete('/people/merge-suggestions/verdicts')
        .set(bearer(adminSession))
        .send({ personId: alice.id, suggestionId: visible.id });
      expect(missingUndo.status).toBe(404);
    });
  });

  describe('merge suggestion generation and rejection', SUGGESTION_SUITE_OPTS, () => {
    it('suppresses pairs marked different and restores them when the verdict is undone', async () => {
      const [first, second] = await Promise.all([
        utils.createPerson(adminSession.accessToken, { name: 'Twin one' }),
        utils.createPerson(adminSession.accessToken, { name: 'Twin two' }),
      ]);
      const [photoA, photoB] = await Promise.all([
        utils.createAsset(adminSession.accessToken),
        utils.createAsset(adminSession.accessToken),
      ]);
      await utils.createFeaturedFaceWithEmbedding({ assetId: photoA.id, personGroupId: first.id, seed: 7 });
      await utils.createFeaturedFaceWithEmbedding({ assetId: photoB.id, personGroupId: second.id, seed: 7 });
      await computeMergeSuggestions(adminSession.accessToken);

      const initial = await request(app).get('/people/merge-suggestions').set(bearer(adminSession));
      expect(initial.status).toBe(200);
      expect(containsPair(initial.body.suggestions, first.id, second.id)).toBe(true);

      const rejectRes = await request(app)
        .put('/people/merge-suggestions/verdicts')
        .set(bearer(adminSession))
        .send({ personId: first.id, suggestionId: second.id, verdict: 'different' });
      expect(rejectRes.status).toBe(200);

      const filtered = await request(app).get('/people/merge-suggestions').set(bearer(adminSession));
      expect(containsPair(filtered.body.suggestions, first.id, second.id)).toBe(false);

      await expect(getPerson({ id: first.id }, { headers: asBearerAuth(adminSession.accessToken) })).resolves.toEqual(
        expect.objectContaining({ id: first.id }),
      );
      await expect(getPerson({ id: second.id }, { headers: asBearerAuth(adminSession.accessToken) })).resolves.toEqual(
        expect.objectContaining({ id: second.id }),
      );

      await request(app)
        .delete('/people/merge-suggestions/verdicts')
        .set(bearer(adminSession))
        .send({ personId: second.id, suggestionId: first.id })
        .expect(204);

      const restored = await request(app).get('/people/merge-suggestions').set(bearer(adminSession));
      expect(containsPair(restored.body.suggestions, first.id, second.id)).toBe(true);
    });

    it('omits pairs whose face embeddings are dissimilar', async () => {
      const [first, second] = await Promise.all([
        utils.createPerson(adminSession.accessToken, { name: 'Unalike one' }),
        utils.createPerson(adminSession.accessToken, { name: 'Unalike two' }),
      ]);
      const photo = await utils.createAsset(adminSession.accessToken);
      await utils.createFeaturedFaceWithEmbedding({ assetId: photo.id, personGroupId: first.id, seed: 11 });
      await utils.createFeaturedFaceWithEmbedding({ assetId: photo.id, personGroupId: second.id, seed: 300 });
      await computeMergeSuggestions(adminSession.accessToken);

      const res = await request(app).get('/people/merge-suggestions').set(bearer(adminSession));
      const suggestedIds = (res.body.suggestions as { person: { id: string }; suggestion: { id: string } }[]).flatMap(
        ({ person, suggestion }) => [person.id, suggestion.id],
      );
      expect(suggestedIds).not.toContain(first.id);
      expect(suggestedIds).not.toContain(second.id);
    });
  });

  describe('merging people and reassigning faces', () => {
    it('merges source people into the survivor via POST /people/merge', async () => {
      const [survivor, absorbed] = await Promise.all([
        utils.createPerson(adminSession.accessToken, { name: 'Survivor' }),
        utils.createPerson(adminSession.accessToken, { name: '', birthDate: '1990-01-01' }),
      ]);
      const [photoA, photoB] = await Promise.all([
        utils.createAsset(adminSession.accessToken),
        utils.createAsset(adminSession.accessToken),
      ]);
      await utils.createFace({ assetId: photoA.id, personGroupId: survivor.id });
      await utils.createFace({ assetId: photoB.id, personGroupId: absorbed.id });

      const mergeRes = await request(app)
        .post('/people/merge')
        .set(bearer(adminSession))
        .send({ ids: [survivor.id, absorbed.id] });
      expect(mergeRes.status).toBe(200);
      expect(mergeRes.body).toEqual([{ id: absorbed.id, success: true }]);

      const absorbedRes = await request(app).get(`/people/${absorbed.id}`).set(bearer(adminSession));
      expect(absorbedRes.status).toBe(404);

      const keptRes = await request(app).get(`/people/${survivor.id}`).set(bearer(adminSession));
      expect(keptRes.body).toEqual(expect.objectContaining({ name: 'Survivor', birthDate: '1990-01-01' }));

      const statsRes = await request(app).get(`/people/${survivor.id}/statistics`).set(bearer(adminSession));
      expect(statsRes.body).toEqual(expect.objectContaining({ assets: 2 }));
    });

    it('reassigns faces by asset or face ID and deletes faces', async () => {
      const [sourcePerson, targetPerson] = await Promise.all([
        utils.createPerson(adminSession.accessToken, { name: 'Wrongly matched' }),
        utils.createPerson(adminSession.accessToken, { name: 'Right person' }),
      ]);
      const [photoA, photoB] = await Promise.all([
        utils.createAsset(adminSession.accessToken),
        utils.createAsset(adminSession.accessToken),
      ]);
      await utils.createFace({ assetId: photoA.id, personGroupId: sourcePerson.id });
      await utils.createFace({ assetId: photoB.id, personGroupId: sourcePerson.id });

      const byAsset = await request(app)
        .put(`/people/${targetPerson.id}/reassign`)
        .set(bearer(adminSession))
        .send({ data: [{ personId: sourcePerson.id, assetId: photoA.id }] });
      expect(byAsset.status).toBe(200);
      expect(byAsset.body).toEqual([expect.objectContaining({ id: targetPerson.id })]);

      const faceList = await request(app).get('/faces').query({ id: photoB.id }).set(bearer(adminSession));
      expect(faceList.status).toBe(200);
      const faceEntry = (faceList.body as { id: string; person: { id: string } | null }[]).find(
        (item) => item.person?.id === sourcePerson.id,
      )!;

      const byFace = await request(app)
        .put(`/faces/${targetPerson.id}`)
        .set(bearer(adminSession))
        .send({ id: faceEntry.id });
      expect(byFace.status).toBe(200);
      expect(byFace.body).toEqual(expect.objectContaining({ id: targetPerson.id }));

      const statsRes = await request(app).get(`/people/${targetPerson.id}/statistics`).set(bearer(adminSession));
      expect(statsRes.body).toEqual(expect.objectContaining({ assets: 2 }));

      const deleteRes = await request(app)
        .delete(`/faces/${faceEntry.id}`)
        .set(bearer(adminSession))
        .send({ force: false });
      expect(deleteRes.status).toBe(204);

      const remaining = await request(app).get('/faces').query({ id: photoB.id }).set(bearer(adminSession));
      expect((remaining.body as { id: string }[]).map(({ id }) => id)).not.toContain(faceEntry.id);
    });
  });

  describe('cross-account isolation even with partner sharing (FL-37)', () => {
    let otherAccount: LoginResponseDto;
    let otherOwnPerson: PersonResponseDto;
    let adminFaceId: string;
    let adminPhotoId: string;

    beforeAll(async () => {
      otherAccount = await utils.userSetup(adminSession.accessToken, createUserDto.create('fl37-people'));
      otherOwnPerson = await utils.createPerson(otherAccount.accessToken, { name: 'Own person' });
      const photo = await utils.createAsset(adminSession.accessToken);
      adminPhotoId = photo.id;
      adminFaceId = (await utils.createFeaturedFaceWithEmbedding({
        assetId: photo.id,
        personGroupId: visible.id,
        seed: 42,
      }))!;
      await utils.createPartner(adminSession.accessToken, otherAccount.userId);
    });

    it('returns 404 across all single-person endpoints for another user person', async () => {
      const headers = bearer(otherAccount);
      const notFoundBody = errorDto.notFound('Person not found');

      const getRes = await request(app).get(`/people/${visible.id}`).set(headers);
      expect(getRes.status).toBe(404);
      expect(getRes.body).toEqual(notFoundBody);

      const foreignStatsRes = await request(app).get(`/people/${visible.id}/statistics`).set(headers);
      expect(foreignStatsRes.status).toBe(404);
      const foreignThumbRes = await request(app).get(`/people/${visible.id}/thumbnail`).set(headers);
      expect(foreignThumbRes.status).toBe(404);

      const putRes = await request(app)
        .put(`/people/${visible.id}`)
        .set(headers)
        .send({ name: 'Taken over', isHidden: true });
      expect(putRes.status).toBe(404);
      expect(putRes.body).toEqual(notFoundBody);

      const mergeInto = await request(app)
        .post('/people/merge')
        .set(headers)
        .send({ ids: [visible.id, otherOwnPerson.id] });
      expect(mergeInto.status).toBe(200);
      expect(mergeInto.body).toEqual([
        expect.objectContaining({ id: visible.id, success: false, error: 'no_permission' }),
      ]);

      const reassign = await request(app)
        .put(`/people/${visible.id}/reassign`)
        .set(headers)
        .send({ data: [{ personId: otherOwnPerson.id, assetId: adminPhotoId }] });
      expect(reassign.status).toBe(404);

      const verdict = await request(app)
        .put('/people/merge-suggestions/verdicts')
        .set(headers)
        .send({ personId: visible.id, suggestionId: otherOwnPerson.id, verdict: 'different' });
      expect(verdict.status).toBe(404);

      const faceAssign = await request(app).put(`/faces/${visible.id}`).set(headers).send({ id: adminFaceId });
      expect(faceAssign.status).toBe(404);

      const intact = await getPerson({ id: visible.id }, { headers: asBearerAuth(adminSession.accessToken) });
      expect(intact.name).toBe('visible_person');
      expect(intact.isHidden).toBe(false);
    });

    it('refuses foreign face operations, bulk edits, listing, and suggestions', async () => {
      const headers = bearer(otherAccount);

      const foreignPutFaceRes = await request(app)
        .put(`/faces/${otherOwnPerson.id}`)
        .set(headers)
        .send({ id: adminFaceId });
      expect(foreignPutFaceRes.status).toBe(400);
      const foreignDeleteFaceRes = await request(app)
        .delete(`/faces/${adminFaceId}`)
        .set(headers)
        .send({ force: false });
      expect(foreignDeleteFaceRes.status).toBe(400);

      const mergeForeign = await request(app)
        .post('/people/merge')
        .set(headers)
        .send({ ids: [otherOwnPerson.id, visible.id] });
      expect(mergeForeign.status).toBe(200);
      expect(mergeForeign.body).toEqual([
        expect.objectContaining({ id: visible.id, success: false, error: 'no_permission' }),
      ]);

      const bulkForeign = await request(app)
        .put('/people')
        .set(headers)
        .send({ people: [{ id: visible.id, isHidden: true }] });
      expect(bulkForeign.status).toBe(200);
      expect(bulkForeign.body).toEqual([expect.objectContaining({ id: visible.id, success: false })]);

      await expect(getPerson({ id: visible.id }, { headers: asBearerAuth(adminSession.accessToken) })).resolves.toEqual(
        expect.objectContaining({ id: visible.id, isHidden: false }),
      );

      const listRes = await request(app).get('/people').set(headers);
      expect((listRes.body.people as PeopleListItemDto[]).map(({ id }) => id)).not.toContain(visible.id);

      const suggestionsRes = await request(app).get('/people/merge-suggestions').set(headers);
      expect(JSON.stringify(suggestionsRes.body)).not.toContain(visible.id);
    });
  });

  // FL-37: suppressed/locked people return 404 on every route until the session is unlocked with the PIN.
  describe('PIN-locked suppressed people (FL-37)', () => {
    const pin = '135790';
    let pinUser: LoginResponseDto;
    let suppressedPerson: PersonResponseDto;
    let regularPerson: PersonResponseDto;

    const listVisibleAndHiddenIds = async () => {
      const res = await request(app).get('/people').query({ withHidden: true }).set(bearer(pinUser));
      expect(res.status).toBe(200);
      return (res.body.people as PeopleListItemDto[]).map(({ id }) => id);
    };

    beforeAll(async () => {
      pinUser = await utils.userSetup(adminSession.accessToken, createUserDto.create('fl37-locked-person'));
      await request(app).post('/auth/pin-code').set(bearer(pinUser)).send({ pinCode: pin }).expect(204);

      [suppressedPerson, regularPerson] = await Promise.all([
        utils.createPerson(pinUser.accessToken, { name: 'Secret' }),
        utils.createPerson(pinUser.accessToken, { name: 'Everyday' }),
      ]);

      const [secretPhoto, everydayPhoto] = await Promise.all([
        utils.createAsset(pinUser.accessToken),
        utils.createAsset(pinUser.accessToken),
      ]);
      await Promise.all([
        utils.createFace({ assetId: secretPhoto.id, personGroupId: suppressedPerson.id }),
        utils.createFace({ assetId: everydayPhoto.id, personGroupId: regularPerson.id }),
      ]);

      await request(app).post('/auth/session/unlock').set(bearer(pinUser)).send({ pinCode: pin }).expect(204);
      const prefRes = await request(app)
        .put('/users/me/preferences')
        .set(bearer(pinUser))
        .send({ privacy: { suppression: { personIds: [suppressedPerson.id] } } });
      expect(prefRes.status).toBe(200);
      await request(app).post('/auth/session/lock').set(bearer(pinUser)).expect(204);
    });

    it('hides suppressed people behind 404 while locked and reveals them after unlocking', async () => {
      const notFoundBody = errorDto.notFound('Person not found');
      const headers = bearer(pinUser);

      expect(await listVisibleAndHiddenIds()).toEqual([regularPerson.id]);

      for (const path of [`/people/${suppressedPerson.id}`, `/people/${suppressedPerson.id}/statistics`]) {
        const res = await request(app).get(path).set(headers);
        expect(res.status).toBe(404);
        expect(res.body).toEqual(notFoundBody);
      }

      const thumbRes = await request(app).get(`/people/${suppressedPerson.id}/thumbnail`).set(headers);
      expect(thumbRes.status).toBe(404);

      const rename = await request(app).put(`/people/${suppressedPerson.id}`).set(headers).send({ name: 'Renamed' });
      expect(rename.status).toBe(404);
      expect(rename.body).toEqual(notFoundBody);

      const mergeAttempt = await request(app)
        .post('/people/merge')
        .set(headers)
        .send({ ids: [suppressedPerson.id, regularPerson.id] });
      expect(mergeAttempt.status).toBe(200);
      expect(mergeAttempt.body).toEqual([
        expect.objectContaining({ id: suppressedPerson.id, success: false, error: 'no_permission' }),
      ]);

      const closest = await request(app).get('/people').query({ closestPersonId: suppressedPerson.id }).set(headers);
      expect(closest.status).toBe(404);

      await request(app).post('/auth/session/unlock').set(headers).send({ pinCode: pin }).expect(204);
      expect(await listVisibleAndHiddenIds()).toEqual(expect.arrayContaining([suppressedPerson.id, regularPerson.id]));

      const unlockedRes = await request(app).get(`/people/${suppressedPerson.id}`).set(headers);
      expect(unlockedRes.status).toBe(200);
      expect(unlockedRes.body).toEqual(expect.objectContaining({ id: suppressedPerson.id, name: 'Secret' }));
    });
  });
});

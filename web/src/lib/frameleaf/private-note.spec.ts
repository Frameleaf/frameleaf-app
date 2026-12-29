import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import { readNote, saveNote, typeNote } from './private-note';

// The rest is in WorkNote.spec.ts. Here nothing has been typed before, as in a page that was just opened.
it('keeps unsaved text when the same person’s account is read again, and forgets it for another', async () => {
  const user = userAdminFactory.build();
  authManager.setUser(user);
  authManager.setPreferences(preferencesFactory.build());
  sdkMock.getAssetNote.mockResolvedValue({ note: 'Stored' });
  sdkMock.updateAssetNote.mockRejectedValue(new Error('offline'));
  await readNote('asset');
  typeNote('asset', 'Not lost');
  await expect(saveNote('asset')).resolves.toBe(false);

  eventManager.emit('AuthUserLoaded', user);
  await expect(readNote('asset')).resolves.toEqual({ text: 'Not lost', isSaved: false });
  eventManager.emit('AuthUserLoaded', userAdminFactory.build());
  await expect(readNote('asset')).resolves.toEqual({ text: 'Stored', isSaved: true });
});

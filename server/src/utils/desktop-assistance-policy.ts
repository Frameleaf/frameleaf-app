import z from 'zod';

export const desktopAssistancePolicySchema = z.strictObject({
  version: z.literal(1),
  /** `memberApproved` is no longer used (FL-2198). It stays readable because servers have saved it. */
  accounts: z
    .record(z.uuid(), z.strictObject({ revisionId: z.uuid(), memberApproved: z.boolean().optional() }))
    .refine((accounts) => Object.keys(accounts).length <= 256),
  /**
   * FL-1484: the computers an administrator lets work on everyone's photos at home, not only the photos of the
   * account signed in on them. `revisionId` changes whenever the list does, so work authorized under an old list
   * is refused.
   */
  household: z
    .strictObject({
      revisionId: z.uuid(),
      devices: z.array(z.uuid()).max(64),
      /**
       * FL-1758: the household computers also allowed to convert everyone's videos. Separate because this copies
       * full originals to the computer for a while, where household AI work sends only previews. Off when absent.
       */
      transcodeDevices: z.array(z.uuid()).max(64).optional(),
    })
    .optional(),
  /**
   * FL-1761: the computers allowed to make playback copies at all. Off when absent. `household.transcodeDevices`
   * stays the separate permission to take other people's videos, and needs this one too.
   */
  transcodeEnabledDevices: z.array(z.uuid()).max(64).optional(),
});
export type DesktopAssistancePolicyRegistry = z.infer<typeof desktopAssistancePolicySchema>;

/** FL-1484: the computers that work on everyone's photos. */
export const householdDevices = (policy: DesktopAssistancePolicyRegistry): Set<string> =>
  new Set(policy.household?.devices);

/**
 * FL-1484: the authority a photo's work on the person's computers runs under: the owner's own desktop
 * assistance, else the household's while a computer works on everyone's photos.
 */
export const desktopAuthorityFor = (
  policy: DesktopAssistancePolicyRegistry,
  ownerId: string,
): { revisionId: string } | undefined =>
  policy.accounts[ownerId] ??
  (policy.household && policy.household.devices.length > 0 ? { revisionId: policy.household.revisionId } : undefined);

/** Whether work authorized under `revisionId` for `ownerId`'s photo may still run. */
export const desktopRevisionCurrent = (
  policy: DesktopAssistancePolicyRegistry,
  ownerId: string,
  revisionId: string,
): boolean =>
  policy.accounts[ownerId]?.revisionId === revisionId ||
  (!!policy.household && policy.household.devices.length > 0 && policy.household.revisionId === revisionId);

/**
 * FL-2198: any account that has linked a computer may use it for work; its entry is made when the computer links.
 * Nobody approves it.
 */
export const desktopAccountPermitted = (policy: DesktopAssistancePolicyRegistry, ownerId: string): boolean =>
  !!policy.accounts[ownerId];

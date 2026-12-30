import { extname } from 'node:path';

type ValidationStatus = {
  code?: string;
  explanation?: string;
  url?: string;
};

type ManifestIngredient = {
  title?: string;
  format?: string;
  relationship?: string;
  active_manifest?: string;
};

type Manifest = {
  title?: string;
  format?: string;
  claim_generator?: string;
  claim_generator_info?: Array<Record<string, unknown>>;
  signature_info?: {
    issuer?: string;
    common_name?: string;
    time?: string;
  };
  assertions?: Array<{
    label?: string;
    data?: unknown;
  }>;
  ingredients?: ManifestIngredient[];
};

type ManifestStore = {
  active_manifest?: string;
  manifests?: Record<string, Manifest>;
  validation_state?: string;
  validation_status?: ValidationStatus[];
  validation_results?: {
    activeManifest?: {
      failure?: ValidationStatus[];
    };
  };
};

/** Incremented whenever the stored C2PA extraction format or rules change, so backfills re-read older rows. */
export const CONTENT_CREDENTIALS_READ_VERSION = 1;

/** Hard time budget per file read so C2PA inspection never stalls metadata extraction. */
export const CONTENT_CREDENTIALS_TIMEOUT_MS = 5000;

/** Maximum serialized UTF-8 byte size for `asset_content_credential.activeManifest`. */
export const CONTENT_CREDENTIALS_MAX_MANIFEST_BYTES = 65_536;

const MAX_INGREDIENT_DEPTH = 8;
const MAX_ACTIONS_PER_MANIFEST = 32;
const MAX_INGREDIENTS_PER_MANIFEST = 32;
const MAX_TOTAL_INGREDIENT_NODES = 64;
const MAX_HISTORY_STEPS = 32;

const SUPPORTED_EXTENSIONS: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jpe': 'image/jpeg',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.hif': 'image/heif',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
};

export const CONTENT_CREDENTIALS_SUPPORTED_EXTENSIONS = Object.keys(SUPPORTED_EXTENSIONS);

/** Returns the C2PA MIME type for supported photo/video containers, or null when the container is unsupported. */
export const contentCredentialsMimeType = (filePath: string): string | null => {
  const ext = extname(filePath).toLowerCase();
  return SUPPORTED_EXTENSIONS[ext] ?? null;
};

export type ContentCredentialValidationState = 'valid' | 'unknown' | 'tampered' | 'unsigned';

export type ContentCredentialActionSummary = {
  action: string;
  digitalSourceType: string | null;
  softwareAgent: string | null;
  when: string | null;
  description: string | null;
};

export type ContentCredentialIngredientNode = {
  title: string | null;
  format: string | null;
  relationship: string | null;
  signer: string | null;
  signedAt: string | null;
  claimGenerator: string | null;
  isAiGenerated: boolean;
  isAiEdited: boolean;
  actions: ContentCredentialActionSummary[];
  ingredients: ContentCredentialIngredientNode[];
};

export type ContentCredentialHistoryStep = {
  kind: 'capture' | 'ai' | 'edit' | 'tampered';
  label: string;
  when: string | null;
  detail: string | null;
};

export type TrimmedContentCredentialManifest = {
  label: string | null;
  title: string | null;
  format: string | null;
  claimGenerator: string | null;
  signer: string | null;
  signedAt: string | null;
  validationState: ContentCredentialValidationState;
  validationErrors: string[];
  aiDescription: string | null;
  actions: ContentCredentialActionSummary[];
  ingredients: ContentCredentialIngredientNode[];
  history: ContentCredentialHistoryStep[];
  ingredientsTruncated?: boolean;
};

export type ExtractedContentCredentials = {
  activeManifest: TrimmedContentCredentialManifest;
  signer: string | null;
  signedAt: Date | null;
  claimGenerator: string | null;
  isAiGenerated: boolean;
  isAiEdited: boolean;
  validationOk: boolean;
  validationErrors: string[];
  readVersion: number;
};

/** Discriminated read result distinguishing confirmed absence from transient inspection failures. */
export type ReadContentCredentialsOutcome =
  | { status: 'found'; credentials: ExtractedContentCredentials }
  | { status: 'none' }
  | { status: 'failed'; reason: 'unavailable' | 'timeout' | 'error' };

export type ReadContentCredentialsOptions = {
  mimeType?: string;
  timeoutMs?: number;
  /** Optional PEM trust anchors; when supplied, certificate chain trust is checked against them offline. */
  trustAnchorsPem?: string;
};

const AI_GENERATED_SOURCE_TYPES = new Set([
  'trainedalgorithmicmedia',
  'algorithmicmedia',
  'compositesynthetic',
  'trainedalgorithmicdata',
]);

const AI_EDITED_SOURCE_TYPES = new Set(['compositewithtrainedalgorithmicmedia', 'algorithmicallyenhanced']);

const TAMPERING_VALIDATION_CODE_PREFIXES = [
  'assertion.dataHash.',
  'assertion.bmffHash.',
  'assertion.boxesHash.',
  'assertion.hashedURI.',
  'assertion.inaccessible',
  'claimSignature.mismatch',
  'claimSignature.missing',
  'claim.missing',
  'claim.malformed',
  'claim.multiple',
  'manifest.inaccessible',
  'manifest.unknownParent',
];

const isTamperingValidationCode = (code: string): boolean => {
  const lower = code.toLowerCase();
  if (lower.includes('hash.mismatch') || lower.includes('signature.mismatch')) {
    return true;
  }
  return TAMPERING_VALIDATION_CODE_PREFIXES.some((prefix) => code.startsWith(prefix));
};

const clampText = (value: unknown, maxLength = 256): string | null => {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength - 1)}…` : trimmed;
};

const parseIsoDate = (value: unknown): Date | null => {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const digitalSourceTypeSlug = (uri: string | null): string | null => {
  if (!uri) {
    return null;
  }
  const segment = uri.split('/').at(-1)?.trim().toLowerCase() ?? '';
  return segment || null;
};

const formatSoftwareAgent = (agent: unknown): string | null => {
  if (typeof agent === 'string') {
    return clampText(agent, 180);
  }
  if (agent && typeof agent === 'object') {
    const record = agent as Record<string, unknown>;
    const name = clampText(record.name, 120);
    const version = clampText(record.version, 48);
    if (name && version) {
      return `${name} ${version}`;
    }
    return name;
  }
  return null;
};

const extractClaimGenerator = (manifest: Manifest): string | null => {
  const infoList = manifest.claim_generator_info;
  if (Array.isArray(infoList) && infoList.length > 0) {
    const first = infoList[0];
    const formatted = formatSoftwareAgent(first);
    if (formatted) {
      return formatted;
    }
  }
  if (typeof manifest.claim_generator === 'string' && manifest.claim_generator.trim()) {
    // Strip trailing SDK tokens such as "c2pa-rs/0.92.4" when a product name precedes them.
    const primary = manifest.claim_generator
      .trim()
      .split(/\s+c2pa[-_/]/i, 1)[0]
      ?.replaceAll('_', ' ')
      .trim();
    return clampText(primary || manifest.claim_generator, 180);
  }
  return null;
};

const extractSigner = (manifest: Manifest): string | null => {
  const info = manifest.signature_info;
  if (!info) {
    return null;
  }
  return clampText(info.issuer, 180) ?? clampText(info.common_name, 180) ?? null;
};

/** Extracts all actions in the manifest so AI classification inspects every action before summary capping. */
const extractAllActions = (manifest: Manifest): ContentCredentialActionSummary[] => {
  const assertions = Array.isArray(manifest.assertions) ? manifest.assertions : [];
  const results: ContentCredentialActionSummary[] = [];

  for (const assertion of assertions) {
    const label = typeof assertion?.label === 'string' ? assertion.label : '';
    if (!label.startsWith('c2pa.actions')) {
      continue;
    }
    const data = assertion.data as Record<string, unknown> | undefined;
    const actions = Array.isArray(data?.actions) ? data.actions : [];
    for (const rawAction of actions) {
      if (!rawAction || typeof rawAction !== 'object') {
        continue;
      }
      const entry = rawAction as Record<string, unknown>;
      const action = clampText(entry.action, 128);
      if (!action) {
        continue;
      }
      const params =
        entry.parameters && typeof entry.parameters === 'object'
          ? (entry.parameters as Record<string, unknown>)
          : undefined;
      results.push({
        action,
        digitalSourceType: clampText(entry.digitalSourceType, 256),
        softwareAgent: formatSoftwareAgent(entry.softwareAgent),
        when: clampText(entry.when, 64),
        description: clampText(entry.description ?? params?.description, 320),
      });
    }
  }
  return results;
};

const classifyActionsAi = (
  actions: ContentCredentialActionSummary[],
): { isAiGenerated: boolean; isAiEdited: boolean; aiDescription: string | null } => {
  let isAiGenerated = false;
  let isAiEdited = false;
  let aiDescription: string | null = null;

  for (const entry of actions) {
    const slug = digitalSourceTypeSlug(entry.digitalSourceType);
    if (!slug) {
      continue;
    }
    const isGeneratedType = AI_GENERATED_SOURCE_TYPES.has(slug);
    const isEditedType = AI_EDITED_SOURCE_TYPES.has(slug);
    if (!isGeneratedType && !isEditedType) {
      continue;
    }

    const isCreationAction = entry.action === 'c2pa.created';
    if (isCreationAction && isGeneratedType) {
      isAiGenerated = true;
    } else if (isEditedType || !isCreationAction) {
      isAiEdited = true;
    }

    if (!aiDescription && entry.description) {
      aiDescription = entry.description;
    }
  }

  return { isAiGenerated, isAiEdited, aiDescription };
};

const collectValidationErrors = (store: ManifestStore): string[] => {
  const codes = new Set<string>();
  const addStatuses = (statuses?: ValidationStatus[]) => {
    if (!Array.isArray(statuses)) {
      return;
    }
    for (const status of statuses) {
      const code = clampText(status?.code, 128);
      if (code) {
        codes.add(code);
      }
    }
  };

  addStatuses(store.validation_status);
  const results = store.validation_results as { activeManifest?: { failure?: ValidationStatus[] } } | undefined;
  addStatuses(results?.activeManifest?.failure);
  return [...codes];
};

export const deriveValidationState = (
  validationOk: boolean,
  validationErrors: string[],
  rawState?: string,
): ContentCredentialValidationState => {
  if (validationErrors.includes('frameleaf.signingFailed')) {
    return 'unsigned';
  }
  if (validationErrors.some((code) => isTamperingValidationCode(code))) {
    return 'tampered';
  }
  if (validationOk || rawState === 'Trusted' || (validationErrors.length === 0 && rawState !== 'Invalid')) {
    return 'valid';
  }
  if (rawState === 'Invalid' && validationErrors.length === 0) {
    return 'tampered';
  }
  return 'unknown';
};

type InternalIngredientNode = ContentCredentialIngredientNode & {
  localIsAiGenerated: boolean;
  localIsAiEdited: boolean;
  internalIngredients: InternalIngredientNode[];
};

const buildIngredientTree = (
  manifest: Manifest,
  manifests: Record<string, Manifest>,
  depth: number,
  visited: Set<string>,
  budget: { remaining: number; truncated: boolean },
): InternalIngredientNode[] => {
  if (!Array.isArray(manifest.ingredients) || manifest.ingredients.length === 0) {
    return [];
  }
  if (depth >= MAX_INGREDIENT_DEPTH || budget.remaining <= 0) {
    budget.truncated = true;
    return [];
  }

  const nodes: InternalIngredientNode[] = [];
  if (manifest.ingredients.length > MAX_INGREDIENTS_PER_MANIFEST) {
    budget.truncated = true;
  }

  for (const ingredient of manifest.ingredients.slice(0, MAX_INGREDIENTS_PER_MANIFEST)) {
    if (budget.remaining <= 0) {
      budget.truncated = true;
      break;
    }
    budget.remaining -= 1;

    const childLabel = typeof ingredient.active_manifest === 'string' ? ingredient.active_manifest : null;
    const childManifest = childLabel && !visited.has(childLabel) ? manifests[childLabel] : undefined;

    if (childManifest && childLabel) {
      const nextVisited = new Set(visited);
      nextVisited.add(childLabel);
      const allActions = extractAllActions(childManifest);
      const localAi = classifyActionsAi(allActions);
      const childIngredients = buildIngredientTree(childManifest, manifests, depth + 1, nextVisited, budget);
      const nestedAiGenerated = childIngredients.some((item) => item.isAiGenerated);
      const nestedAiEdited = childIngredients.some((item) => item.isAiEdited);
      const signedAtDate = parseIsoDate(childManifest.signature_info?.time);

      nodes.push({
        title: clampText(ingredient.title ?? childManifest.title, 180),
        format: clampText(ingredient.format ?? childManifest.format, 64),
        relationship: clampText(ingredient.relationship, 64),
        signer: extractSigner(childManifest),
        signedAt: signedAtDate ? signedAtDate.toISOString() : null,
        claimGenerator: extractClaimGenerator(childManifest),
        isAiGenerated: localAi.isAiGenerated || nestedAiGenerated,
        isAiEdited: localAi.isAiEdited || nestedAiEdited,
        localIsAiGenerated: localAi.isAiGenerated,
        localIsAiEdited: localAi.isAiEdited,
        actions: allActions.slice(0, MAX_ACTIONS_PER_MANIFEST),
        ingredients: childIngredients.map((node) => stripInternalIngredientNode(node)),
        internalIngredients: childIngredients,
      });
    } else {
      nodes.push({
        title: clampText(ingredient.title, 180),
        format: clampText(ingredient.format, 64),
        relationship: clampText(ingredient.relationship, 64),
        signer: null,
        signedAt: null,
        claimGenerator: null,
        isAiGenerated: false,
        isAiEdited: false,
        localIsAiGenerated: false,
        localIsAiEdited: false,
        actions: [],
        ingredients: [],
        internalIngredients: [],
      });
    }
  }

  return nodes;
};

const stripInternalIngredientNode = (node: InternalIngredientNode): ContentCredentialIngredientNode => ({
  title: node.title,
  format: node.format,
  relationship: node.relationship,
  signer: node.signer,
  signedAt: node.signedAt,
  claimGenerator: node.claimGenerator,
  isAiGenerated: node.isAiGenerated,
  isAiEdited: node.isAiEdited,
  actions: node.actions,
  ingredients: node.ingredients,
});

const summarizeManifestStep = (
  claimGenerator: string | null,
  signer: string | null,
  title: string | null,
  signedAt: string | null,
  actions: ContentCredentialActionSummary[],
  localIsAiGenerated: boolean,
  localIsAiEdited: boolean,
): ContentCredentialHistoryStep | null => {
  const actor = claimGenerator ?? signer ?? title;
  const actionTime = actions.find((item) => item.when)?.when ?? signedAt;
  const aiAction = actions.find((item) => {
    const slug = digitalSourceTypeSlug(item.digitalSourceType);
    return slug ? AI_GENERATED_SOURCE_TYPES.has(slug) || AI_EDITED_SOURCE_TYPES.has(slug) : false;
  });

  if (localIsAiGenerated || localIsAiEdited) {
    return {
      kind: 'ai',
      label: aiAction?.description ?? actor ?? (localIsAiGenerated ? 'AI' : 'AI edit'),
      when: aiAction?.when ?? actionTime,
      detail: actor && aiAction?.description ? actor : null,
    };
  }

  const created = actions.find((item) => item.action === 'c2pa.created');
  const createdSlug = digitalSourceTypeSlug(created?.digitalSourceType ?? null);
  if (created && (createdSlug === 'digitalcapture' || createdSlug === 'computationalcapture')) {
    return {
      kind: 'capture',
      label: actor ?? created.softwareAgent ?? 'Camera',
      when: created.when ?? actionTime,
      detail: created.description,
    };
  }

  const editAction = actions.find((item) => item.action !== 'c2pa.opened');
  if (editAction || actor) {
    return {
      kind: created ? 'capture' : 'edit',
      label: editAction?.description ?? actor ?? editAction?.action ?? 'Edited',
      when: editAction?.when ?? actionTime,
      detail: editAction?.description && actor ? actor : null,
    };
  }

  return null;
};

const collectHistorySteps = (active: {
  claimGenerator: string | null;
  signer: string | null;
  title: string | null;
  signedAt: string | null;
  actions: ContentCredentialActionSummary[];
  localIsAiGenerated: boolean;
  localIsAiEdited: boolean;
  ingredients: InternalIngredientNode[];
}): ContentCredentialHistoryStep[] => {
  const steps: ContentCredentialHistoryStep[] = [];

  const visitIngredient = (node: InternalIngredientNode) => {
    for (const child of node.internalIngredients) {
      visitIngredient(child);
    }
    const step = summarizeManifestStep(
      node.claimGenerator,
      node.signer,
      node.title,
      node.signedAt,
      node.actions,
      node.localIsAiGenerated,
      node.localIsAiEdited,
    );
    if (step) {
      steps.push(step);
    }
  };

  for (const ingredient of active.ingredients) {
    visitIngredient(ingredient);
  }

  const currentStep = summarizeManifestStep(
    active.claimGenerator,
    active.signer,
    active.title,
    active.signedAt,
    active.actions,
    active.localIsAiGenerated,
    active.localIsAiEdited,
  );
  if (currentStep) {
    steps.push(currentStep);
  }

  return steps.slice(0, MAX_HISTORY_STEPS);
};

const pruneIngredientsByDepth = (
  nodes: ContentCredentialIngredientNode[],
  maxDepth: number,
  maxItems: number,
  stripActions: boolean,
): ContentCredentialIngredientNode[] => {
  if (maxDepth <= 0) {
    return [];
  }
  return nodes.slice(0, maxItems).map((node) => ({
    ...node,
    actions: stripActions ? [] : node.actions.slice(0, 8),
    ingredients: pruneIngredientsByDepth(node.ingredients, maxDepth - 1, maxItems, stripActions),
  }));
};

/** Ensures the stored `activeManifest` JSONB payload stays strictly within the 64 KB budget. */
export const trimManifestToLimit = (
  manifest: TrimmedContentCredentialManifest,
  maxBytes = CONTENT_CREDENTIALS_MAX_MANIFEST_BYTES,
): TrimmedContentCredentialManifest => {
  const fits = (candidate: TrimmedContentCredentialManifest) =>
    Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes;

  if (fits(manifest)) {
    return manifest;
  }

  const attempts: Array<() => TrimmedContentCredentialManifest> = [
    () => ({
      ...manifest,
      actions: manifest.actions.map((action) => ({ ...action, description: clampText(action.description, 120) })),
      ingredients: pruneIngredientsByDepth(manifest.ingredients, 6, 16, false),
    }),
    () => ({
      ...manifest,
      actions: manifest.actions.slice(0, 12).map((action) => ({ ...action, description: null })),
      ingredients: pruneIngredientsByDepth(manifest.ingredients, 4, 10, true),
      history: manifest.history.slice(0, 16),
      ingredientsTruncated: manifest.ingredientsTruncated || manifest.ingredients.length > 0,
    }),
    () => ({
      ...manifest,
      actions: manifest.actions.slice(0, 6).map((action) => ({ ...action, description: null })),
      ingredients: pruneIngredientsByDepth(manifest.ingredients, 2, 6, true),
      history: manifest.history.slice(0, 8),
      ingredientsTruncated: manifest.ingredientsTruncated || manifest.ingredients.length > 0,
    }),
    () => ({
      ...manifest,
      actions: manifest.actions.slice(0, 4).map((action) => ({ ...action, description: null })),
      ingredients: pruneIngredientsByDepth(manifest.ingredients, 1, 4, true),
      history: manifest.history.slice(0, 6),
      validationErrors: manifest.validationErrors.slice(0, 10),
      ingredientsTruncated: manifest.ingredientsTruncated || manifest.ingredients.length > 0,
    }),
    () => ({
      ...manifest,
      aiDescription: clampText(manifest.aiDescription, 120),
      actions: [],
      ingredients: [],
      history: manifest.history.slice(0, 4),
      validationErrors: manifest.validationErrors.slice(0, 6),
      ingredientsTruncated: manifest.ingredientsTruncated || manifest.ingredients.length > 0,
    }),
  ];

  for (const build of attempts) {
    const candidate = build();
    if (fits(candidate)) {
      return candidate;
    }
  }

  return {
    label: clampText(manifest.label, 96),
    title: clampText(manifest.title, 96),
    format: clampText(manifest.format, 48),
    claimGenerator: clampText(manifest.claimGenerator, 96),
    signer: clampText(manifest.signer, 96),
    signedAt: manifest.signedAt,
    validationState: manifest.validationState,
    validationErrors: manifest.validationErrors.slice(0, 3),
    aiDescription: null,
    actions: [],
    ingredients: [],
    history: [],
    ...(manifest.ingredientsTruncated || manifest.ingredients.length > 0 ? { ingredientsTruncated: true } : {}),
  };
};

/** Parses a `c2pa-node` `ManifestStore` into Frameleaf's database/API representation. */
export const parseManifestStore = (store: ManifestStore | null | undefined): ExtractedContentCredentials | null => {
  if (!store?.active_manifest || !store.manifests) {
    return null;
  }

  const activeManifest = store.manifests[store.active_manifest];
  if (!activeManifest) {
    return null;
  }

  const signer = extractSigner(activeManifest);
  const signedAt = parseIsoDate(activeManifest.signature_info?.time);
  const claimGenerator = extractClaimGenerator(activeManifest);
  const allActions = extractAllActions(activeManifest);
  const activeAi = classifyActionsAi(allActions);
  const actions = allActions.slice(0, MAX_ACTIONS_PER_MANIFEST);
  const visited = new Set<string>([store.active_manifest]);
  const budget = { remaining: MAX_TOTAL_INGREDIENT_NODES, truncated: false };
  const internalIngredients = buildIngredientTree(activeManifest, store.manifests, 0, visited, budget);
  const ingredients = internalIngredients.map((node) => stripInternalIngredientNode(node));

  const ingredientHasAiGenerated = internalIngredients.some((node) => node.isAiGenerated);
  const ingredientHasAiEdited = internalIngredients.some((node) => node.isAiEdited);
  const isAiGenerated = activeAi.isAiGenerated || ingredientHasAiGenerated;
  const isAiEdited = activeAi.isAiEdited || ingredientHasAiEdited;

  const validationErrors = collectValidationErrors(store);
  const rawState = typeof store.validation_state === 'string' ? store.validation_state : undefined;
  const validationState = deriveValidationState(false, validationErrors, rawState);
  const validationOk = validationState === 'valid';

  const history = collectHistorySteps({
    claimGenerator,
    signer,
    title: clampText(activeManifest.title, 180),
    signedAt: signedAt ? signedAt.toISOString() : null,
    actions,
    localIsAiGenerated: activeAi.isAiGenerated,
    localIsAiEdited: activeAi.isAiEdited,
    ingredients: internalIngredients,
  });

  const trimmedManifest = trimManifestToLimit({
    label: clampText(store.active_manifest, 180),
    title: clampText(activeManifest.title, 180),
    format: clampText(activeManifest.format, 64),
    claimGenerator,
    signer,
    signedAt: signedAt ? signedAt.toISOString() : null,
    validationState,
    validationErrors,
    aiDescription: activeAi.aiDescription,
    actions,
    ingredients,
    history,
    ...(budget.truncated ? { ingredientsTruncated: true } : {}),
  });

  return {
    activeManifest: trimmedManifest,
    signer,
    signedAt,
    claimGenerator,
    isAiGenerated,
    isAiEdited,
    validationOk,
    validationErrors,
    readVersion: CONTENT_CREDENTIALS_READ_VERSION,
  };
};

type C2paNodeModule = typeof import('@contentauth/c2pa-node');
let c2paModulePromise: Promise<C2paNodeModule | null> | undefined;
let defaultContext: InstanceType<C2paNodeModule['Context']> | undefined;

const loadC2paModule = async (): Promise<C2paNodeModule | null> => {
  if (!c2paModulePromise) {
    c2paModulePromise = import('@contentauth/c2pa-node').catch(() => null);
  }
  return c2paModulePromise;
};

const getContext = (c2pa: C2paNodeModule, trustAnchorsPem?: string) => {
  if (trustAnchorsPem) {
    return new c2pa.Context({
      verify: {
        verifyAfterReading: true,
        verifyTrust: true,
        verifyTimestampTrust: true,
        remoteManifestFetch: false,
        ocspFetch: false,
      },
      trust: {
        userAnchors: trustAnchorsPem,
      },
    });
  }

  if (!defaultContext) {
    // Offline verification: validate COSE signature and asset hashes without outbound network calls.
    defaultContext = new c2pa.Context({
      verify: {
        verifyAfterReading: true,
        verifyTrust: false,
        verifyTimestampTrust: false,
        remoteManifestFetch: false,
        ocspFetch: false,
      },
    });
  }
  return defaultContext;
};

/**
 * Reads and validates embedded C2PA Content Credentials from a media file, distinguishing confirmed
 * absence (`none`) from read errors, timeouts, or unavailable bindings (`failed`).
 * Time-boxed to 5 s by default and guaranteed never to throw so metadata extraction cannot fail.
 */
export const readContentCredentialsOutcome = async (
  filePath: string,
  options: ReadContentCredentialsOptions = {},
): Promise<ReadContentCredentialsOutcome> => {
  const mimeType = options.mimeType ?? contentCredentialsMimeType(filePath);
  if (!mimeType) {
    return { status: 'none' };
  }

  const c2pa = await loadC2paModule();
  if (!c2pa) {
    return { status: 'failed', reason: 'unavailable' };
  }

  const timeoutMs = options.timeoutMs ?? CONTENT_CREDENTIALS_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const readPromise = (async (): Promise<ReadContentCredentialsOutcome> => {
    const context = getContext(c2pa, options.trustAnchorsPem);
    const reader = await c2pa.Reader.fromAsset({ path: filePath, mimeType }, context);
    if (!reader) {
      return { status: 'none' };
    }
    const parsed = parseManifestStore(reader.json() as unknown as ManifestStore);
    return parsed ? { status: 'found', credentials: parsed } : { status: 'none' };
  })();

  const timeoutPromise = new Promise<ReadContentCredentialsOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ status: 'failed', reason: 'timeout' }), timeoutMs);
    timer.unref?.();
  });

  try {
    return await Promise.race([
      readPromise.catch((): ReadContentCredentialsOutcome => ({ status: 'failed', reason: 'error' })),
      timeoutPromise,
    ]);
  } catch {
    return { status: 'failed', reason: 'error' };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
};

/**
 * Convenience wrapper returning the extracted Content Credentials or `null` when absent or unreadable.
 */
export const readContentCredentials = async (
  filePath: string,
  options: ReadContentCredentialsOptions = {},
): Promise<ExtractedContentCredentials | null> => {
  const outcome = await readContentCredentialsOutcome(filePath, options);
  return outcome.status === 'found' ? outcome.credentials : null;
};

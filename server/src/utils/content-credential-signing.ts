import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type { ExtractedContentCredentials, TrimmedContentCredentialManifest } from 'src/utils/content-credentials.js';
import {
  CONTENT_CREDENTIALS_READ_VERSION,
  contentCredentialsMimeType,
  readContentCredentials,
  trimManifestToLimit,
} from 'src/utils/content-credentials.js';
import { mailSealKey, openMailSecret, sealMailSecret } from 'src/utils/frameleaf-mail.js';

export const CONTENT_CREDENTIAL_SIGNING_SEAL_PURPOSE = 'content-credential-signing';
const CONTENT_CREDENTIAL_SIGNING_SEAL_CONTEXT = 'content-credential-signing-key';

/** Validation error code recorded when AI output was saved unsigned because signing failed. */
export const CONTENT_CREDENTIAL_SIGNING_FAILED_CODE = 'frameleaf.signingFailed';

export const DIGITAL_SOURCE_TYPE_URIS = {
  compositeWithTrainedAlgorithmicMedia:
    'https://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia',
  trainedAlgorithmicMedia: 'https://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
} as const;

export type ContentCredentialDigitalSourceType = keyof typeof DIGITAL_SOURCE_TYPE_URIS;

export type ContentCredentialSigningIdentity = {
  privateKeyPem: string;
  certificatePem: string;
  fingerprint: string;
};

export type ContentCredentialIngredientInput = {
  filePath?: string | null;
  title?: string | null;
  format?: string | null;
  relationship?: 'parentOf' | 'componentOf';
  hashHex?: string | null;
};

export type SignContentCredentialInput = {
  filePath: string;
  mimeType?: string;
  action?: 'c2pa.edited' | 'c2pa.created';
  digitalSourceType: ContentCredentialDigitalSourceType;
  description: string;
  softwareAgent?: string;
  title?: string;
  ingredients?: ContentCredentialIngredientInput[];
  /** Optional output path; when omitted, `filePath` is replaced atomically via a sibling temp file. */
  outputPath?: string;
};

export type SignContentCredentialResult =
  | { status: 'signed'; credentials: ExtractedContentCredentials }
  | { status: 'unsupported' }
  | { status: 'failed'; error: string };

// ---------------------------------------------------------------------------
// Minimal DER / ASN.1 encoder for self-signed X.509 v3 ES256 certificates
// ---------------------------------------------------------------------------

const encodeDerLength = (length: number): Buffer => {
  if (length < 0x80) {
    return Buffer.from([length]);
  }
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};

const derTag = (tag: number, content: Buffer): Buffer =>
  Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content]);

const derSequence = (items: Buffer[]): Buffer => derTag(0x30, Buffer.concat(items));
const derSet = (items: Buffer[]): Buffer => derTag(0x31, Buffer.concat(items));
const derOctetString = (bytes: Buffer): Buffer => derTag(0x04, bytes);
const derBitString = (bytes: Buffer, unusedBits = 0): Buffer =>
  derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
const derUtf8String = (text: string): Buffer => derTag(0x0c, Buffer.from(text, 'utf8'));
const derContextExplicit = (tagNumber: number, content: Buffer): Buffer => derTag(0xa0 | tagNumber, content);

const derInteger = (bytes: Buffer): Buffer => {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) {
    start += 1;
  }
  const sliced = bytes.subarray(start);
  const needsZeroPrefix = (sliced[0] & 0x80) !== 0;
  return derTag(0x02, needsZeroPrefix ? Buffer.concat([Buffer.from([0x00]), sliced]) : sliced);
};

const derOid = (oid: string): Buffer => {
  const arcs = oid.split('.').map(Number);
  const out: number[] = [arcs[0] * 40 + arcs[1]];
  for (let index = 2; index < arcs.length; index += 1) {
    let value = arcs[index];
    const encoded: number[] = [value & 0x7f];
    value >>= 7;
    while (value > 0) {
      encoded.unshift((value & 0x7f) | 0x80);
      value >>= 7;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
};

const derTime = (date: Date): Buffer => {
  const pad = (n: number) => String(n).padStart(2, '0');
  const year = date.getUTCFullYear();
  if (year >= 1950 && year <= 2049) {
    const yy = pad(year % 100);
    const formatted =
      `${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
      `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
    return derTag(0x17, Buffer.from(formatted, 'ascii')); // UTCTime per RFC 5280
  }
  const formatted =
    `${year}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x18, Buffer.from(formatted, 'ascii')); // GeneralizedTime
};

const derName = (entries: Array<[oid: string, value: string]>): Buffer =>
  derSequence(entries.map(([oid, value]) => derSet([derSequence([derOid(oid), derUtf8String(value)])])));

const derExtension = (oid: string, valueDer: Buffer, critical = false): Buffer =>
  derSequence(
    critical
      ? [derOid(oid), derTag(0x01, Buffer.from([0xff])), derOctetString(valueDer)]
      : [derOid(oid), derOctetString(valueDer)],
  );

const derToPem = (der: Buffer, label: string): string => {
  const base64 = der.toString('base64');
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
};

const OID_ECDSA_WITH_SHA256 = '1.2.840.10045.4.3.2';
const OID_COMMON_NAME = '2.5.4.3';
const OID_ORGANIZATION = '2.5.4.10';
const OID_SUBJECT_KEY_ID = '2.5.29.14';
const OID_KEY_USAGE = '2.5.29.15';
const OID_BASIC_CONSTRAINTS = '2.5.29.19';
const OID_AUTHORITY_KEY_ID = '2.5.29.35';
const OID_EXT_KEY_USAGE = '2.5.29.37';
const OID_KP_EMAIL_PROTECTION = '1.3.6.1.5.5.7.3.4';

const randomSerial = (): Buffer => {
  const serialBytes = randomBytes(16);
  serialBytes[0] &= 0x7f;
  serialBytes[0] |= 0x01;
  return serialBytes;
};

/**
 * Generates an ECDSA P-256 server CA + end-entity signing certificate chain compatible with the
 * C2PA X.509 certificate profile (RFC 5280 UTCTime, non-self-signed leaf with AKI/SKI, KeyUsage
 * digitalSignature, ExtendedKeyUsage emailProtection). Uses pure Node.js `node:crypto`.
 */
export const generateContentCredentialSigningIdentity = (
  commonName = 'Frameleaf Server',
  organization = 'Frameleaf',
): ContentCredentialSigningIdentity => {
  const caKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const leafKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });

  const privateKeyPem = leafKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const caSpkiDer = caKeys.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const leafSpkiDer = leafKeys.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;

  const now = new Date();
  const notBefore = new Date(now.getTime() - 5 * 60_000);
  const notAfter = new Date(now.getTime() + 10 * 365 * 24 * 60 * 60_000);
  const validity = derSequence([derTime(notBefore), derTime(notAfter)]);
  const algId = derSequence([derOid(OID_ECDSA_WITH_SHA256)]);

  const caSubject = derName([
    [OID_ORGANIZATION, organization],
    [OID_COMMON_NAME, `${commonName} CA`],
  ]);
  const leafSubject = derName([
    [OID_ORGANIZATION, organization],
    [OID_COMMON_NAME, commonName],
  ]);

  const caSki = createHash('sha1').update(caSpkiDer.subarray(-65)).digest();
  const leafSki = createHash('sha1').update(leafSpkiDer.subarray(-65)).digest();

  // Root CA certificate: BasicConstraints(cA=TRUE), KeyUsage(keyCertSign | cRLSign = 0x06, 1 unused bit)
  const caExtensions = derContextExplicit(
    3,
    derSequence([
      derExtension(OID_BASIC_CONSTRAINTS, derSequence([derTag(0x01, Buffer.from([0xff]))]), true),
      derExtension(OID_KEY_USAGE, derBitString(Buffer.from([0x06]), 1), true),
      derExtension(OID_SUBJECT_KEY_ID, derOctetString(caSki), false),
    ]),
  );

  const caTbs = derSequence([
    derContextExplicit(0, derInteger(Buffer.from([0x02]))),
    derInteger(randomSerial()),
    algId,
    caSubject,
    validity,
    caSubject,
    caSpkiDer,
    caExtensions,
  ]);
  const caSigner = createSign('SHA256');
  caSigner.update(caTbs);
  caSigner.end();
  const caCertDer = derSequence([caTbs, algId, derBitString(caSigner.sign(caKeys.privateKey), 0)]);

  // End-entity signing certificate: BasicConstraints(cA=FALSE), KeyUsage(digitalSignature), EKU(emailProtection), SKI, AKI
  const leafExtensions = derContextExplicit(
    3,
    derSequence([
      derExtension(OID_BASIC_CONSTRAINTS, derSequence([]), true),
      derExtension(OID_KEY_USAGE, derBitString(Buffer.from([0x80]), 7), true),
      derExtension(OID_EXT_KEY_USAGE, derSequence([derOid(OID_KP_EMAIL_PROTECTION)]), false),
      derExtension(OID_SUBJECT_KEY_ID, derOctetString(leafSki), false),
      derExtension(OID_AUTHORITY_KEY_ID, derSequence([derTag(0x80, caSki)]), false),
    ]),
  );

  const leafTbs = derSequence([
    derContextExplicit(0, derInteger(Buffer.from([0x02]))),
    derInteger(randomSerial()),
    algId,
    caSubject,
    validity,
    leafSubject,
    leafSpkiDer,
    leafExtensions,
  ]);
  const leafSigner = createSign('SHA256');
  leafSigner.update(leafTbs);
  leafSigner.end();
  const leafCertDer = derSequence([leafTbs, algId, derBitString(leafSigner.sign(caKeys.privateKey), 0)]);

  const certificatePem = `${derToPem(leafCertDer, 'CERTIFICATE')}${derToPem(caCertDer, 'CERTIFICATE')}`;
  const fingerprint = createHash('sha256').update(leafCertDer).digest('hex');

  return { privateKeyPem, certificatePem, fingerprint };
};

export const sealContentCredentialSigningKey = (
  keyedHash: string,
  identity: Pick<ContentCredentialSigningIdentity, 'privateKeyPem' | 'certificatePem'>,
): string => sealMailSecret(mailSealKey(keyedHash), CONTENT_CREDENTIAL_SIGNING_SEAL_CONTEXT, identity);

export const openContentCredentialSigningKey = (
  keyedHash: string,
  sealed: string,
): Pick<ContentCredentialSigningIdentity, 'privateKeyPem' | 'certificatePem'> | null => {
  const opened = openMailSecret<unknown>(mailSealKey(keyedHash), CONTENT_CREDENTIAL_SIGNING_SEAL_CONTEXT, sealed);
  if (!opened || typeof opened !== 'object') {
    return null;
  }
  const record = opened as Record<string, unknown>;
  if (typeof record.privateKeyPem !== 'string' || typeof record.certificatePem !== 'string') {
    return null;
  }
  return {
    privateKeyPem: record.privateKeyPem,
    certificatePem: record.certificatePem,
  };
};

type C2paNodeModule = typeof import('@contentauth/c2pa-node');
let c2paModulePromise: Promise<C2paNodeModule | null> | undefined;

const loadC2paModule = async (): Promise<C2paNodeModule | null> => {
  if (!c2paModulePromise) {
    c2paModulePromise = import('@contentauth/c2pa-node').catch(() => null);
  }
  return c2paModulePromise;
};

const isReadableFile = async (filePath: string): Promise<boolean> => {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
};

/**
 * Signs a media file with a C2PA manifest stating the AI action and source ingredient(s).
 * Never mutates the source file on error: writes to a sibling temporary file and atomically
 * renames into place only after signing succeeds.
 */
export const signFileWithContentCredentials = async (
  identity: Pick<ContentCredentialSigningIdentity, 'privateKeyPem' | 'certificatePem'>,
  input: SignContentCredentialInput,
): Promise<SignContentCredentialResult> => {
  const mimeType = input.mimeType ?? contentCredentialsMimeType(input.filePath);
  if (!mimeType) {
    return { status: 'unsupported' };
  }

  const c2pa = await loadC2paModule();
  if (!c2pa) {
    return { status: 'failed', error: 'C2PA signing library is unavailable' };
  }

  const targetPath = input.outputPath ?? input.filePath;
  const ext = extname(targetPath) || extname(input.filePath);
  const tempPath = join(dirname(targetPath), `.c2pa-sign-${randomUUID()}${ext}`);

  try {
    const softwareAgent = input.softwareAgent ?? 'Frameleaf';
    const actionName = input.action ?? 'c2pa.edited';
    const digitalSourceType = DIGITAL_SOURCE_TYPE_URIS[input.digitalSourceType];
    const when = new Date().toISOString();
    const title = input.title ?? basename(input.filePath);

    const preparedIngredients = (input.ingredients ?? []).map((ingredient) => ({
      ...ingredient,
      instanceId: `xmp:iid:${randomUUID()}`,
      relationship: ingredient.relationship ?? ('parentOf' as const),
    }));
    const hasIngredients = preparedIngredients.length > 0;
    const parentIngredientIds = preparedIngredients
      .filter((item) => item.relationship === 'parentOf')
      .map((item) => item.instanceId);
    const openedIngredientIds =
      parentIngredientIds.length > 0 ? parentIngredientIds : preparedIngredients.map((item) => item.instanceId);

    const actions: Array<Record<string, unknown>> = [];
    if (actionName === 'c2pa.edited') {
      actions.push(
        hasIngredients
          ? {
              action: 'c2pa.opened',
              softwareAgent: { name: softwareAgent },
              when,
              parameters: {
                ingredientIds: openedIngredientIds,
              },
            }
          : {
              action: 'c2pa.created',
              digitalSourceType,
              softwareAgent: { name: softwareAgent },
              when,
            },
      );
    }
    actions.push({
      action: actionName,
      digitalSourceType,
      softwareAgent: { name: softwareAgent },
      when,
      description: input.description,
    });

    const manifestDefinition = {
      claim_generator_info: [{ name: softwareAgent }],
      title,
      format: mimeType,
      assertions: [
        {
          label: 'c2pa.actions.v2',
          data: {
            actions,
          },
        },
      ],
    };

    const context = new c2pa.Context({
      verify: {
        verifyAfterReading: false,
        verifyAfterSign: false,
        verifyTrust: false,
        verifyTimestampTrust: false,
        remoteManifestFetch: false,
        ocspFetch: false,
      },
    });

    const builder = await c2pa.Builder.withJsonAsync(manifestDefinition as never, context);

    for (const ingredient of preparedIngredients) {
      const ingredientTitle = ingredient.title ?? (ingredient.filePath ? basename(ingredient.filePath) : 'Source');
      const ingredientMime =
        ingredient.format ?? (ingredient.filePath ? contentCredentialsMimeType(ingredient.filePath) : null);

      const ingredientMeta: Record<string, unknown> = {
        title: ingredientTitle,
        relationship: ingredient.relationship,
        instance_id: ingredient.instanceId,
        ...(ingredientMime && { format: ingredientMime }),
        ...(ingredient.hashHex && { hash: ingredient.hashHex }),
      };

      if (ingredient.filePath && ingredientMime && (await isReadableFile(ingredient.filePath))) {
        try {
          await builder.addIngredient(JSON.stringify(ingredientMeta), {
            path: ingredient.filePath,
            mimeType: ingredientMime,
          });
          continue;
        } catch {
          // Fall back to metadata-only ingredient if the source container cannot be parsed by C2PA.
        }
      }

      await builder.addIngredient(JSON.stringify(ingredientMeta));
    }

    const signer = c2pa.LocalSigner.newSigner(
      Buffer.from(identity.certificatePem, 'utf8'),
      Buffer.from(identity.privateKeyPem, 'utf8'),
      'es256',
    );

    builder.sign(signer, { path: input.filePath, mimeType }, { path: tempPath, mimeType });

    await rename(tempPath, targetPath);

    const credentials = await readContentCredentials(targetPath, { mimeType });
    if (!credentials) {
      return { status: 'failed', error: 'Signed file could not be read back for content credentials' };
    }

    return { status: 'signed', credentials };
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    return {
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

/**
 * Builds an `asset_content_credential` record for an AI-produced file whose signing failed,
 * so the file is preserved unsigned and the detail panel tells the user clearly.
 */
export const buildUnsignedSigningFailureCredentials = (options: {
  title?: string | null;
  format?: string | null;
  claimGenerator?: string | null;
  description?: string | null;
  isAiGenerated?: boolean;
  isAiEdited?: boolean;
}): ExtractedContentCredentials => {
  const claimGenerator = options.claimGenerator ?? 'Frameleaf';
  const isAiGenerated = options.isAiGenerated ?? false;
  const isAiEdited = options.isAiEdited ?? !isAiGenerated;
  const validationErrors = [CONTENT_CREDENTIAL_SIGNING_FAILED_CODE];

  const manifest: TrimmedContentCredentialManifest = trimManifestToLimit({
    label: null,
    title: options.title ?? null,
    format: options.format ?? null,
    claimGenerator,
    signer: null,
    signedAt: null,
    validationState: 'unsigned' as TrimmedContentCredentialManifest['validationState'],
    validationErrors,
    aiDescription: options.description ?? null,
    actions: [],
    ingredients: [],
    history: [],
  });

  return {
    activeManifest: manifest,
    signer: null,
    signedAt: null,
    claimGenerator,
    isAiGenerated,
    isAiEdited,
    validationOk: false,
    validationErrors,
    readVersion: CONTENT_CREDENTIALS_READ_VERSION,
  };
};

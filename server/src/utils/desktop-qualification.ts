import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import z from 'zod';
import type { verifyDesktopRuntimeAttestation } from 'src/utils/desktop-runtime-attestation.js';
import {
  desktopDeviceExecutionSchema,
  desktopDeviceFactsSchema,
  validateDesktopDeviceExecution,
} from 'src/utils/desktop-device-execution.js';
import { type DesktopModelProfile, createDesktopModelChallenge } from 'src/utils/desktop-model-catalogue.js';
import { canonicalJson } from 'src/utils/object.js';

export type DesktopRuntimeIdentity = ReturnType<typeof verifyDesktopRuntimeAttestation>;
type Challenge = ReturnType<typeof createDesktopModelChallenge>;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const label = z.string().max(256);
const factsSchema = z.strictObject({
  system: z.enum(['Darwin', 'Linux', 'Windows']),
  release: label,
  architecture: z.enum(['arm64', 'aarch64', 'x86_64', 'AMD64']),
  processor: label,
  python: label,
  ort: label,
  packages: z
    .record(z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/), z.string().max(64))
    .refine((value) => Object.keys(value).length <= 16),
  providers: z.array(z.string().min(1).max(64)).min(1).max(32),
  gpus: z
    .array(
      z.strictObject({
        index: z.string().max(8),
        identitySha256: digest,
        driver: z.string().max(64),
        memoryBytes: integer.positive(),
      }),
    )
    .max(64),
  totalMemoryBytes: integer.positive(),
  // What OpenVINO can run on ("CPU", "GPU.0", "NPU"); a runtime states it only where it has that provider.
  openvinoDevices: z
    .array(z.string().regex(/^[ -~]{1,64}$/))
    .max(16)
    .optional(),
  appleSilicon: z.literal(true).optional(),
  rocmDevices: z
    .array(z.string().regex(/^[0-9]{1,8}$/))
    .max(16)
    .optional(),
  deviceEvidence: desktopDeviceFactsSchema.optional(),
});
const state = z.enum(['ready-cpu', 'ready-accelerator', 'ready-mixed']);
const reportSchema = z.strictObject({
  protocolVersion: z.union([z.literal(1), z.literal(3)]),
  modelKey: z.string().max(256),
  provider: z.string().max(64),
  preprocessingSha256: digest,
  fixtureSha256: digest,
  bindingSha256: digest,
  runtimeFingerprint: digest,
  runtime: factsSchema,
  deviceExecution: desktopDeviceExecutionSchema.optional(),
  coldMilliseconds: z.number().min(0).max(600_000),
  warmMilliseconds: z.number().min(0).max(600_000),
  reason: z.null(),
  state,
  execution: z
    .array(
      z.strictObject({
        state,
        reason: z.null(),
        nodes: z.record(z.string().max(64), integer.positive().max(200_000)),
        microseconds: z.record(z.string().max(64), z.number().min(0).max(Number.MAX_SAFE_INTEGER)),
      }),
    )
    .min(1)
    .max(64),
});
// FD-31: a description runs in the runtime's llama.cpp process (native_qualification.py), which reports
// its build, the digest of the binary it ran and two cold runs (each prediction owns its own process).
const qwenReportSchema = z.strictObject({
  protocolVersion: z.union([z.literal(1), z.literal(3)]),
  engine: z.literal('qwen-gguf'),
  modelKey: z.string().max(256),
  provider: z.literal('CPUExecutionProvider'),
  preprocessingSha256: digest,
  fixtureSha256: digest,
  bindingSha256: digest,
  runtimeFingerprint: digest,
  runtime: factsSchema,
  reason: z.null(),
  state: z.literal('ready-cpu'),
  qwenExecution: z.strictObject({
    build: z.string().regex(/^b[0-9]{1,9}-7fe450e19[a-f0-9]{0,31}$/),
    binarySha256: digest,
    coldMilliseconds: z.tuple([z.number().min(0).max(600_000), z.number().min(0).max(600_000)]),
  }),
});
const profilesSchema = z.object({
  profiles: z.record(z.string(), z.object({ python: z.string(), provider: z.string(), targets: z.array(z.string()) })),
});

/** The runtime facts both report shapes carry: they are the attested runtime's, on a computer that can run the profile. */
function assertRuntimeFacts(
  report: { runtime: z.infer<typeof factsSchema>; runtimeFingerprint: string; provider: string },
  profile: DesktopModelProfile,
  runtime: DesktopRuntimeIdentity,
) {
  const invalid = () => new Error('desktop_qualification_invalid');
  const facts = report.runtime;
  // Python's stable-fact encoder sorts keys and escapes non-ASCII UTF-16 code units.
  // Python escapes UTF-16 code units, including DEL and each surrogate separately.
  const encoded = canonicalJson(facts).replaceAll(
    // eslint-disable-next-line unicorn/prefer-unicode-code-point-escapes
    /[\u007F-\uFFFF]/g,
    (character) => String.raw`\u` + character.codePointAt(0)!.toString(16).padStart(4, '0'),
  );
  const platform = { Darwin: 'macos', Linux: 'linux', Windows: 'windows' }[facts.system];
  const architecture = { arm64: 'aarch64', aarch64: 'aarch64', x86_64: 'x86_64', AMD64: 'x86_64' }[facts.architecture];
  const approved = profilesSchema.parse(
    JSON.parse(readFileSync(join(import.meta.dirname, '../../resources/desktop/runtime-profiles.json'), 'utf8')),
  ).profiles;
  if (
    sha(encoded) !== report.runtimeFingerprint ||
    platform !== runtime.platform ||
    architecture !== runtime.architecture ||
    facts.totalMemoryBytes < profile.spec.minMemoryBytes ||
    canonicalJson([...new Set(facts.providers)].sort()) !== canonicalJson(facts.providers) ||
    !facts.providers.includes(report.provider) ||
    Object.values(approved).every(
      (item) =>
        !(
          item.provider === runtime.provider &&
          item.python === facts.python &&
          item.targets.includes(`${platform}-${architecture}`)
        ),
    ) ||
    // each provider's runtime ships onnxruntime under its own package name
    ![
      facts.packages.onnxruntime,
      facts.packages['onnxruntime-gpu'],
      facts.packages['onnxruntime-openvino'],
      facts.packages['onnxruntime-migraphx'],
    ].includes(facts.ort)
  )
    throw invalid();
}

/** A sealed, validated receipt; recording it does not authorize a model grant. */
export class DesktopQualificationReceipt {
  private constructor(
    readonly reportSha256: string,
    readonly runtimeFingerprint: string,
    readonly bindingSha256: string,
    readonly manifestSha256: string,
    readonly modelKey: string,
    readonly profileSha256: string,
    readonly durationMs: number | null = null,
  ) {
    Object.freeze(this);
  }

  static validate(
    value: unknown,
    profile: DesktopModelProfile,
    challenge: Challenge,
    runtime: DesktopRuntimeIdentity,
  ): DesktopQualificationReceipt {
    const invalid = () => new Error('desktop_qualification_invalid');
    if (profile.spec.engine === 'qwen-gguf')
      return DesktopQualificationReceipt.validateQwen(value, profile, challenge, runtime);
    const report = reportSchema.parse(value);
    const spec: unknown = JSON.parse(challenge.specJson);
    const filename = z.object({ fixtureFile: z.string() }).parse(spec).fixtureFile;
    const expected = createDesktopModelChallenge(profile, filename.slice(0, 36));
    if (
      canonicalJson(expected) !== canonicalJson(challenge) ||
      runtime.sourceRevision !== profile.runtimeSourceRevision ||
      runtime.provider !== profile.spec.provider ||
      !/^[a-f0-9]{64}$/.test(runtime.manifestSha256) ||
      report.bindingSha256 !== challenge.bindingSha256 ||
      report.protocolVersion !== profile.spec.protocolVersion ||
      report.modelKey !== profile.modelKey ||
      report.provider !== profile.spec.provider ||
      report.preprocessingSha256 !== profile.spec.preprocessingSha256 ||
      report.fixtureSha256 !== profile.spec.fixtureSha256 ||
      report.execution.length !== profile.spec.models.length ||
      report.coldMilliseconds + report.warmMilliseconds > profile.spec.deadlineSeconds * 1000
    )
      throw invalid();
    const facts = report.runtime;
    assertRuntimeFacts(report, profile, runtime);
    const provider = report.provider;
    // OpenVINO (Intel graphics) qualifies like CUDA: a plain accelerator report with no signed device
    // collector, from a computer that has the device; CoreML keeps its signed-collector proof and stays macOS-only.
    if (
      ![
        'CPUExecutionProvider',
        'CUDAExecutionProvider',
        'CoreMLExecutionProvider',
        'OpenVINOExecutionProvider',
        'MIGraphXExecutionProvider',
      ].includes(provider)
    )
      throw invalid();
    if (provider === 'CoreMLExecutionProvider') {
      if (facts.system !== 'Darwin' || !['arm64', 'aarch64'].includes(facts.architecture)) throw invalid();
      validateDesktopDeviceExecution(
        report.deviceExecution,
        facts.deviceEvidence,
        profile.spec.models,
        runtime.collectorSha256,
      );
    } else if (report.deviceExecution || facts.deviceEvidence || runtime.collectorSha256) throw invalid();
    let mixed = false;
    for (const execution of report.execution) {
      const providers = Object.keys(execution.nodes).sort();
      if (
        !execution.nodes[provider] ||
        providers.some((name) => name !== provider && name !== 'CPUExecutionProvider') ||
        canonicalJson(Object.keys(execution.microseconds).sort()) !== canonicalJson(providers)
      )
        throw invalid();
      const itemState =
        provider === 'CPUExecutionProvider'
          ? 'ready-cpu'
          : provider === 'CoreMLExecutionProvider' || execution.nodes.CPUExecutionProvider
            ? 'ready-mixed'
            : 'ready-accelerator';
      if (execution.state !== itemState) throw invalid();
      mixed ||= itemState === 'ready-mixed';
    }
    const expectedState =
      provider === 'CPUExecutionProvider' ? 'ready-cpu' : mixed ? 'ready-mixed' : 'ready-accelerator';
    if (
      report.state !== expectedState ||
      (provider === 'CUDAExecutionProvider' && facts.gpus.length === 0) ||
      // OpenVINO also runs on the processor, which is no accelerator: it needs one of its graphics devices
      (provider === 'OpenVINOExecutionProvider' &&
        !facts.openvinoDevices?.some((device) => device.toUpperCase().startsWith('GPU'))) ||
      (provider === 'MIGraphXExecutionProvider' && !facts.rocmDevices?.length)
    )
      throw invalid();
    const durationMs =
      report.warmMilliseconds > 0
        ? report.warmMilliseconds
        : report.coldMilliseconds > 0
          ? report.coldMilliseconds
          : null;
    return new DesktopQualificationReceipt(
      sha(canonicalJson(report)),
      report.runtimeFingerprint,
      report.bindingSha256,
      runtime.manifestSha256,
      profile.modelKey,
      sha(canonicalJson(profile)),
      durationMs,
    );
  }

  private static validateQwen(
    value: unknown,
    profile: DesktopModelProfile,
    challenge: Challenge,
    runtime: DesktopRuntimeIdentity,
  ): DesktopQualificationReceipt {
    const invalid = () => new Error('desktop_qualification_invalid');
    const report = qwenReportSchema.parse(value);
    const spec: unknown = JSON.parse(challenge.specJson);
    const filename = z.object({ fixtureFile: z.string() }).parse(spec).fixtureFile;
    const expected = createDesktopModelChallenge(profile, filename.slice(0, 36));
    const [first, second] = report.qwenExecution.coldMilliseconds;
    if (
      canonicalJson(expected) !== canonicalJson(challenge) ||
      runtime.sourceRevision !== profile.runtimeSourceRevision ||
      runtime.provider !== profile.spec.provider ||
      !/^[a-f0-9]{64}$/.test(runtime.manifestSha256) ||
      report.bindingSha256 !== challenge.bindingSha256 ||
      report.protocolVersion !== profile.spec.protocolVersion ||
      report.modelKey !== profile.modelKey ||
      report.provider !== profile.spec.provider ||
      report.preprocessingSha256 !== profile.spec.preprocessingSha256 ||
      report.fixtureSha256 !== profile.spec.fixtureSha256 ||
      Math.max(first, second) > profile.spec.deadlineSeconds * 1000 ||
      // A processor runtime has no device collector; Desktop has already matched the binary to its signed manifest.
      runtime.collectorSha256
    )
      throw invalid();
    assertRuntimeFacts(report, profile, runtime);
    const durationMs = second > 0 ? second : first > 0 ? first : null;
    return new DesktopQualificationReceipt(
      sha(canonicalJson(report)),
      report.runtimeFingerprint,
      report.bindingSha256,
      runtime.manifestSha256,
      profile.modelKey,
      sha(canonicalJson(profile)),
      durationMs,
    );
  }
}

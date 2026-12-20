import { Command } from 'commander';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { availableFunctions } from 'src/host-functions.js';

interface ManifestMethodEntry {
  name: string;
}

interface ParsedManifest {
  methods?: ManifestMethodEntry[];
}

function buildDeclarationSource(rawManifest: string, methodNames: string[]): string {
  const hostLines = availableFunctions
    .map((fnName) => `    ${fnName}(ptr: PTR): I64;`)
    .join('\n');
  const exportLines = methodNames
    .map((methodName) => `  export function ${methodName}(): I32;`)
    .join('\n');

  return [
    '',
    "declare module 'extism:host' {",
    '  interface user {',
    hostLines,
    '  }',
    '}',
    '',
    "declare module 'main' {",
    exportLines,
    '}',
    '',
    `export type Manifest = ${rawManifest};`,
    '',
  ].join('\n');
}

function parseManifestMethods(rawManifest: string): string[] {
  const parsed = JSON.parse(rawManifest) as ParsedManifest;
  if (parsed.methods === undefined) {
    return [];
  }
  if (!Array.isArray(parsed.methods)) {
    throw new TypeError('Manifest "methods" field must be an array when present');
  }
  return parsed.methods.map((entry) => {
    if (!entry || typeof entry.name !== 'string' || entry.name.length === 0) {
      throw new TypeError('Every manifest method entry must have a non-empty string "name"');
    }
    return entry.name;
  });
}

const program = new Command('plugin-sdk');

program
  .command('prepareBuild')
  .description('Generate Extism host and export TypeScript declarations from a plugin manifest')
  .argument('[manifest]', "Path to the plugin's manifest file", 'manifest.json')
  .option('-o, --output <file>', 'Output file for generated declarations', 'dist/index.d.ts')
  .action((manifestPath: string, { output }: { output: string }) => {
    const rawManifest = readFileSync(manifestPath, 'utf8');
    const methodNames = parseManifestMethods(rawManifest);

    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, buildDeclarationSource(rawManifest, methodNames));
  });

program.parse();

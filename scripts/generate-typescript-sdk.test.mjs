import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const generator = fileURLToPath(
  new URL("./generate-typescript-sdk.mjs", import.meta.url),
);
const enums = {
  ProcessingProvenanceVersion: [1],
  ProcessingProvenanceFamily: ["anime4k"],
  ProcessingProvenanceEvidence: ["client-reported"],
  ProcessingProvenanceSourceNamespace: ["freecut-media"],
  StudioImportPublicationState: [
    "registered",
    "preparing",
    "published",
    "aborted",
  ],
  StudioImportPublicationCancelStatus: ["cancelled", "already-published"],
};

for (const malformed of [false, true, "request-shape", "response-shape"]) {
  test(`native modular SDK generator preserves enum exports, projections, and canonical input (malformed=${malformed})`, () => {
    const directory = mkdtempSync(
      path.join(tmpdir(), "frameleaf-sdk-projection-"),
    );
    try {
      const schemas = Object.fromEntries(
        Object.entries(enums).map(([name, values]) => [
          name,
          {
            type: typeof values[0] === "number" ? "integer" : "string",
            enum: values,
            ...(typeof values[0] === "number" ? { format: "int32" } : {}),
          },
        ]),
      );
      schemas.StudioExportShape = {
        type: "string",
        enum: ["original", "vertical", "square"],
      };
      schemas.StudioExportRequestShape = {
        type: "string",
        enum: ["original", "landscape", "vertical", "square"],
        description: "Delivery shape",
      };
      schemas.Evidence = {
        type: "string",
        enum: ["registered-current-originals"],
      };
      schemas.Envelope = {
        type: "object",
        required: ["ProcessingProvenanceVersion", "Evidence"],
        properties: {
          ...Object.fromEntries(
            [...Object.keys(enums), "Evidence"].map((name) => [
              name,
              {
                $ref: `#/components/schemas/${name}`,
                description: `retained ${name}`,
              },
            ]),
          ),
          suggestedLabel: {
            type: "string",
            nullable: true,
            enum: ["administrative-original", null],
          },
        },
      };
      const query = {
        $ref: "#/components/schemas/StudioImportPublicationState",
      };
      const spec = {
        openapi: "3.0.3",
        info: { title: "projection", version: "1" },
        paths: {
          "/publications": {
            get: {
              operationId: "listPublications",
              tags: ["Studio Projects"],
              parameters: [{ in: "query", name: "state", schema: query }],
              responses: {
                200: {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: { $ref: "#/components/schemas/Envelope" },
                    },
                  },
                },
              },
            },
          },
        },
        components: { schemas },
      };
      if (malformed === true) schemas.ProcessingProvenanceVersion.enum = [2];
      if (malformed === "request-shape")
        schemas.StudioExportRequestShape.enum.push("unknown");
      if (malformed === "response-shape")
        schemas.StudioExportShape.enum.push("landscape");
      const input = path.join(directory, "input.json");
      const output = path.join(directory, "generated");
      const source = JSON.stringify(spec);
      writeFileSync(input, source);

      const result = spawnSync(process.execPath, [generator, input, output], {
        encoding: "utf8",
      });
      assert.ifError(result.error);
      assert.equal(readFileSync(input, "utf8"), source);
      if (malformed) {
        assert.notEqual(result.status, 0);
        assert.match(
          result.stderr,
          malformed === true
            ? /Structural enum requires generator review/u
            : /Studio export request shape requires generator review/u,
        );
        return;
      }
      assert.equal(result.status, 0, result.stdout + result.stderr);

      const enumsTs = readFileSync(path.join(output, "enums.ts"), "utf8");
      const typesTs = readFileSync(path.join(output, "types.ts"), "utf8");
      const opsTs = readFileSync(
        path.join(output, "operations", "studio-projects.ts"),
        "utf8",
      );
      assert.equal(existsSync(path.join(output, "operations", "index.ts")), true);
      assert.equal(existsSync(path.join(output, "index.ts")), true);

      for (const name of [...Object.keys(enums), "StudioExportShape", "Evidence"]) {
        assert.match(enumsTs, new RegExp(`export enum ${name} \\{`));
      }
      assert.match(enumsTs, /export enum SuggestedLabel \{\n  AdministrativeOriginal = "administrative-original",\n\}/);
      assert.match(typesTs, /suggestedLabel\?: SuggestedLabel \| null;/);
      assert.match(typesTs, /ProcessingProvenanceVersion: 1;/);
      assert.match(typesTs, /ProcessingProvenanceFamily\?: "anime4k";/);
      assert.match(typesTs, /StudioImportPublicationCancelStatus\?: "cancelled" \| "already-published";/);
      assert.match(typesTs, /Evidence: Evidence;/);
      assert.match(
        typesTs,
        /export type StudioExportRequestShape = StudioExportShape \| "landscape";/,
      );
      assert.match(
        opsTs,
        /export function listPublications\(\{\n  state,\n\}: \{\n  state\?: "registered" \| "preparing" \| "published" \| "aborted";\n\}, opts\?: RequestOpts\)/,
      );

      const receipt = JSON.parse(result.stdout.trim());
      assert.equal(
        receipt.structuralEnumGeneratorProjections.length,
        Object.keys(enums).length + 1,
      );
      assert.equal(receipt.nullableEnumGeneratorProjections.length, 1);
      assert.equal(receipt.operationModules, 1);
      assert.equal(receipt.operationCount, 1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

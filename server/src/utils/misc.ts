import { BadRequestException, INestApplication } from '@nestjs/common';
import {
  ApiBodyOptions,
  DocumentBuilder,
  OpenAPIObject,
  SwaggerCustomOptions,
  SwaggerDocumentOptions,
  SwaggerModule,
} from '@nestjs/swagger';
import { get, isArray, isDate, isEmpty, isObject, orderBy, unset } from 'lodash-es';
import { cleanupOpenApiDoc } from 'nestjs-zod';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import picomatch from 'picomatch';
import { CLIP_MODEL_INFO, JOBS_ASSET_PAGINATION_SIZE, endpointTags, serverVersion } from 'src/constants.js';
import { extraModels } from 'src/decorators.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import { ApiCustomExtension, AuthCookie, MetadataKey, RequestHeader } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { withBasePath } from 'src/utils/base-path.js';

type OperationObject = NonNullable<OpenAPIObject['paths'][string]['get']>;
type ReferenceOrSchemaObject = Extract<ApiBodyOptions, { schema: unknown }>['schema'];
type ReferenceObject = Extract<ReferenceOrSchemaObject, { $ref: unknown }>;
type SchemaObject = Exclude<ReferenceOrSchemaObject, ReferenceObject>;

type ExtendedOperation = OperationObject & {
  [ApiCustomExtension.AdminOnly]?: boolean;
  [ApiCustomExtension.Permission]?: string;
};

export interface OpenGraphTags {
  title: string;
  description: string;
  imageUrl?: string;
}

export class FrameleafStartupError extends Error {}

const TRANSIENT_STARTUP_PG_CODES: ReadonlySet<string> = new Set(['55P03', '40P01']);
const HF_REPO_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;

export const isStartUpError = (error: unknown): error is FrameleafStartupError =>
  error instanceof FrameleafStartupError;

export const isRetryableStartupError = (error: unknown): boolean => {
  const candidates = [error, (error as { cause?: unknown } | undefined)?.cause];
  for (const item of candidates) {
    const code = (item as { code?: unknown } | null | undefined)?.code;
    if (typeof code === 'string' && TRANSIENT_STARTUP_PG_CODES.has(code)) {
      return true;
    }
  }
  return false;
};

export const getKeyByValue = (object: Record<string, unknown>, value: unknown): string | undefined =>
  Object.keys(object).find((key) => object[key] === value);

export const getMethodNames = (instance: any): string[] => {
  const prototype = Object.getPrototypeOf(instance);
  const names: string[] = [];

  for (const prop of Object.getOwnPropertyNames(prototype)) {
    const desc = Object.getOwnPropertyDescriptor(prototype, prop);
    if (!desc || desc.get || desc.set) {
      continue;
    }
    if (typeof instance[prop] === 'function') {
      names.push(prop);
    }
  }

  return names;
};

export const getExternalDomain = (
  server: SystemConfig['server'],
  defaultDomain: string | undefined,
  basePath: string,
): string | undefined => withBasePath(server.externalDomain, basePath) || defaultDomain || undefined;

export const getKeysDeep = (target: unknown, pathPrefix: string[] = []): string[] => {
  if (!target || typeof target !== 'object') {
    return [];
  }

  const keysOut: string[] = [];
  const root = target as Record<string, unknown>;
  const initialPrefix = pathPrefix.length > 0 ? `${pathPrefix.join('.')}.` : '';
  const frames = [{ record: root, keys: Object.keys(root), cursor: 0, prefix: initialPrefix }];
  const activePath = new WeakSet<object>([root]);

  while (frames.length > 0) {
    const current = frames.at(-1)!;
    if (current.cursor >= current.keys.length) {
      activePath.delete(current.record);
      frames.pop();
      continue;
    }

    const key = current.keys[current.cursor++];
    const val = current.record[key];
    if (val === undefined) {
      continue;
    }

    const fullPath = `${current.prefix}${key}`;
    if (isObject(val) && !isArray(val) && !isDate(val)) {
      if (typeof val === 'function') {
        continue;
      }
      if (activePath.has(val)) {
        throw new RangeError('Cannot list keys of a circular object');
      }
      activePath.add(val);
      const child = val as Record<string, unknown>;
      frames.push({ record: child, keys: Object.keys(child), cursor: 0, prefix: `${fullPath}.` });
      continue;
    }

    keysOut.push(fullPath);
  }

  return keysOut;
};

export const unsetDeep = (object: unknown, key: string) => {
  const segments = key.split('.');
  while (segments.length > 0) {
    unset(object, segments);
    segments.pop();
    if (!isEmpty(get(object, segments))) {
      break;
    }
  }
  return isEmpty(object) ? undefined : object;
};

export const isMachineLearningEnabled = (ml: SystemConfig['machineLearning']): boolean => ml.enabled;

export const isSmartSearchEnabled = (ml: SystemConfig['machineLearning']): boolean =>
  isMachineLearningEnabled(ml) && ml.clip.enabled;

export const isOcrEnabled = (ml: SystemConfig['machineLearning']): boolean =>
  isMachineLearningEnabled(ml) && ml.ocr.enabled;

export const isVideoUnderstandingEnabled = (ml: SystemConfig['machineLearning']): boolean =>
  isMachineLearningEnabled(ml) && ml.videoUnderstanding.enabled;

export const isImageDescriptionEnabled = (ml: SystemConfig['machineLearning']): boolean =>
  isMachineLearningEnabled(ml) && ml.imageDescription.enabled;

export const isNsfwDetectionEnabled = (ml: SystemConfig['machineLearning']): boolean =>
  isMachineLearningEnabled(ml) && ml.nsfwDetection.enabled;

export const isSensitiveAnalysisEnabled = (ml: SystemConfig['machineLearning']): boolean =>
  isNsfwDetectionEnabled(ml) || isImageDescriptionEnabled(ml);

export const isNsfwHidingEnabled = (ml: SystemConfig['machineLearning']): boolean => ml.nsfwDetection.hideFromLibrary;

export const isFacialRecognitionEnabled = (ml: SystemConfig['machineLearning']): boolean =>
  isMachineLearningEnabled(ml) && ml.facialRecognition.enabled;

export const isDuplicateDetectionEnabled = (ml: SystemConfig['machineLearning']): boolean =>
  isSmartSearchEnabled(ml) && ml.duplicateDetection.enabled;

export const isFaceImportEnabled = (metadata: SystemConfig['metadata']): boolean => metadata.faces.import;

export const handlePromiseError = <T>(promise: Promise<T>, logger: LoggingRepository): void => {
  promise.catch((error: Error | any) => logger.error(`Promise error: ${error}`, error?.stack));
};

export const findOrFail = async <T>(find: () => Promise<T>, entity: string): Promise<NonNullable<T>> => {
  const found = await find();
  if (!found) {
    throw new BadRequestException(`${entity} not found`);
  }
  return found;
};

export async function* batched<T>(items: AsyncIterable<T>, size = JOBS_ASSET_PAGINATION_SIZE): AsyncGenerator<T[]> {
  if (!Number.isSafeInteger(size) || size < 1) {
    throw new RangeError('Batch size must be a positive safe integer');
  }

  let chunk: T[] = [];
  for await (const item of items) {
    chunk.push(item);
    if (chunk.length === size) {
      yield chunk;
      chunk = [];
    }
  }

  if (chunk.length > 0) {
    yield chunk;
  }
}

const normalizeModelSegment = (modelName: string): string => {
  const segment = modelName.split('/').at(-1);
  if (!segment) {
    throw new Error(`Invalid model name: ${modelName}`);
  }
  return segment.replaceAll(':', '_');
};

export function isCustomClipModelName(modelName: string): boolean {
  return (
    HF_REPO_NAME_PATTERN.test(modelName) &&
    !modelName.includes('..') &&
    !modelName.includes('--') &&
    !CLIP_MODEL_INFO[normalizeModelSegment(modelName)]
  );
}

export function getCLIPModelInfo(modelName: string) {
  const info = CLIP_MODEL_INFO[normalizeModelSegment(modelName)];
  if (!info) {
    throw new Error(`Unknown CLIP model: ${modelName}`);
  }
  return info;
}

const sortObjectKeys = <T>(value: T): T => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const sortedKeys = Object.keys(value).toSorted() as Array<keyof T>;
  return Object.fromEntries(sortedKeys.map((key) => [key, sortObjectKeys(value[key])])) as T;
};

export const routeToErrorMessage = (methodName: string): string =>
  `Failed to ${methodName.replaceAll(/[A-Z]+/g, (segment) => ` ${segment.toLowerCase()}`)}`;

const isSchemaObject = (candidate: string | ReferenceObject | SchemaObject): candidate is SchemaObject =>
  !(typeof candidate === 'string' || '$ref' in candidate);

export const removeOpenApi30IncompatibleKeys = (target: unknown): void => {
  if (!target || typeof target !== 'object') {
    return;
  }

  if (Array.isArray(target)) {
    for (const element of target) {
      removeOpenApi30IncompatibleKeys(element);
    }
    return;
  }

  const node = target as Record<string, unknown>;
  if (typeof node.type === 'string' && Object.hasOwn(node, 'const')) {
    node.enum = node.nullable === true && node.const !== null ? [node.const, null] : [node.const];
    delete node.const;
  }
  delete node.propertyNames;
  delete node.contentEncoding;

  if (Array.isArray(node.prefixItems)) {
    if ((node.items ?? false) === false) {
      node.items = node.prefixItems[0];
    }
    delete node.prefixItems;
  }

  for (const child of Object.values(node)) {
    removeOpenApi30IncompatibleKeys(child);
  }
};

const normalizeSchemas = (schemas: Record<string, SchemaObject>): Record<string, SchemaObject> => {
  for (const schema of Object.values(schemas)) {
    delete (schema as Record<string, unknown>).id;
    for (const [propKey, propSchema] of Object.entries(schema.properties ?? {})) {
      if (!(ApiCustomExtension.Required in propSchema)) {
        continue;
      }
      delete (propSchema as Record<string, unknown>)[ApiCustomExtension.Required];
      (schema.required ??= []).push(propKey);
    }
  }

  const sortedSchemas = sortObjectKeys(schemas);
  const validationErrors: string[] = [];

  for (const [schemaName, schema] of Object.entries(sortedSchemas)) {
    if (!schema.properties) {
      continue;
    }

    schema.properties = sortObjectKeys(schema.properties);

    for (const [propKey, propValue] of Object.entries(schema.properties)) {
      if (typeof propValue === 'string' || !isSchemaObject(propValue)) {
        continue;
      }

      const inspected: SchemaObject | ReferenceObject =
        propValue.type === 'array' && propValue.items ? propValue.items : propValue;

      if (isSchemaObject(inspected) && inspected.type === 'number') {
        if (inspected.format === 'float') {
          validationErrors.push(`Invalid number format: ${schemaName}.${propKey}=float (use double instead). `);
        }
        if (!inspected.format) {
          validationErrors.push(
            `${schemaName}.${propKey} is a number (not an integer) and requires a format (e.g .meta({ format: 'double' })). `,
          );
        }
      }
    }

    schema.required?.sort();

    if (validationErrors.length > 0) {
      throw new Error(`Schema validation failed:\n  ${validationErrors.join('\n  ')}`);
    }
  }

  return sortedSchemas;
};

const normalizeOpenApiDocument = (document: OpenAPIObject): OpenAPIObject => {
  document.paths = sortObjectKeys(document.paths);
  removeOpenApi30IncompatibleKeys(document);

  if (document.components?.schemas) {
    document.components.schemas = normalizeSchemas(document.components.schemas as Record<string, SchemaObject>);
  }

  for (const [rawRoute, pathItem] of Object.entries(document.paths)) {
    const trimmedRoute = rawRoute.replace('/api/', '/');
    delete document.paths[rawRoute];
    document.paths[trimmedRoute] = pathItem;
  }

  for (const pathItem of Object.values(document.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method] as ExtendedOperation | undefined;
      if (!operation) {
        continue;
      }
      if (operation.summary === '') {
        delete operation.summary;
      }
      if (operation.description === '') {
        delete operation.description;
      }
      if (operation.parameters) {
        operation.parameters = orderBy(operation.parameters, 'name');
      }
    }
  }

  return document;
};

export const useSwagger = (app: INestApplication, { write }: { write: boolean }): void => {
  let memoizedDocument: OpenAPIObject | undefined;

  const buildOpenApiDoc = (): OpenAPIObject => {
    if (!memoizedDocument) {
      const builder = new DocumentBuilder()
        .setTitle('Frameleaf')
        .setDescription('Frameleaf API')
        .setVersion(serverVersion.toString())
        .addBearerAuth({ type: 'http', scheme: 'bearer' })
        .addCookieAuth(AuthCookie.AccessToken)
        .addApiKey({ type: 'apiKey', in: 'header', name: RequestHeader.ApiKey }, MetadataKey.ApiKeySecurity)
        .addServer('/api');

      for (const [tag, description] of Object.entries(endpointTags)) {
        builder.addTag(tag, description);
      }

      const options: SwaggerDocumentOptions = {
        operationIdFactory: (_controllerKey: string, methodKey: string) => methodKey,
        extraModels,
        ignoreGlobalPrefix: true,
      };

      const rawDoc = SwaggerModule.createDocument(app, builder.build(), options);
      memoizedDocument = cleanupOpenApiDoc(rawDoc);
    }

    return memoizedDocument;
  };

  const uiOptions: SwaggerCustomOptions = {
    swaggerOptions: { persistAuthorization: true },
    jsonDocumentUrl: '/api/spec.json',
    yamlDocumentUrl: '/api/spec.yaml',
    customSiteTitle: 'Frameleaf API documentation',
  };

  if (write) {
    const doc = buildOpenApiDoc();
    SwaggerModule.setup('doc', app, doc, uiOptions);
    const destination = path.resolve(process.cwd(), '../open-api/frameleaf-openapi.json');
    writeFileSync(destination, JSON.stringify(normalizeOpenApiDocument(doc), null, 2), { encoding: 'utf8' });
    return;
  }

  SwaggerModule.setup('doc', app, buildOpenApiDoc, uiOptions);
};

export const globToPostgresRegex = (glob: string): string => picomatch.makeRe(glob).source;

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

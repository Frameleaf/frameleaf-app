import { hostFunctions } from 'src/host-functions.js';
import type {
  WorkflowEventPayload,
  WorkflowResponse,
  WorkflowStepConfig,
} from 'src/types.js';

type SchemaProperty = {
  type: 'string' | 'boolean' | 'number';
  array?: boolean;
  enum?: string[];
} & {
  type: 'object';
  properties: Record<string, SchemaProperty>;
  required?: string[];
};

type ApplyRequiredKeys<
  Props extends Record<string, unknown>,
  RequiredList extends string[] | undefined,
  RequiredKey extends string = RequiredList extends undefined
    ? never
    : NonNullable<RequiredList>[number],
> = {
  properties: Pick<Props, RequiredKey> & Partial<Omit<Props, RequiredKey>>;
};

type InferPropertyType<P extends SchemaProperty> = 'enum' extends keyof P
  ? NonNullable<P['enum']>[number]
  : P['type'] extends 'boolean'
    ? boolean
    : P['type'] extends 'number'
      ? number
      : P['type'] extends 'string'
        ? string
        : P['type'] extends 'object'
          ? InferObjectConfig<P>
          : never;

type InferObjectConfig<
  S extends { properties: Record<string, SchemaProperty>; required?: string[] },
  Props extends Record<string, SchemaProperty> = S['properties'],
> = S extends never
  ? never
  : ApplyRequiredKeys<
      {
        [K in keyof Props]: Props[K]['array'] extends true
          ? Array<InferPropertyType<Props[K]>>
          : InferPropertyType<Props[K]>;
      },
      'required' extends keyof S ? S['required'] : undefined
    >['properties'];

export function wrapper<TManifest extends Record<string, any>>(handlers: {
  [M in TManifest['methods'][number] as M['name']]: (
    payload: WorkflowEventPayload<
      M['types'][number],
      InferObjectConfig<M['schema']>
    > & {
      functions: ReturnType<typeof hostFunctions>;
    },
  ) => WorkflowResponse<M['types'][number]> | undefined;
}): { [K in keyof typeof handlers]: () => void } {
  const exportsMap = {} as { [K in keyof typeof handlers]: () => void };

  for (const methodName of Object.keys(handlers) as Array<keyof typeof handlers>) {
    const handler = handlers[methodName];
    exportsMap[methodName] = () => {
      const rawInput = Host.inputString();

      try {
        const payload = JSON.parse(rawInput) as WorkflowEventPayload<
          typeof methodName,
          (TManifest['methods'][number]['name'] & { name: typeof methodName })['schema']
        >;

        const context = {
          ...payload,
          functions: hostFunctions(payload.workflow.authToken),
        };

        const serializedConfigBefore = JSON.stringify(context.config);
        const response = handler(context) ?? {};

        // Persist in-place config mutations automatically unless an explicit replacement was returned.
        if (!response.config && serializedConfigBefore !== JSON.stringify(context.config)) {
          response.config = context.config as WorkflowStepConfig;
        }

        Host.outputString(JSON.stringify(response));
      } catch (error) {
        console.error('Plugin execution failed');
        throw error;
      }
    };
  }

  return exportsMap;
}

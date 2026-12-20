import type { DatabaseEnum, DatabaseFunction, EnumOptions, FunctionOptions, RegisterItem } from './types.js';

const registeredItems: RegisterItem[] = [];

export const register = (item: RegisterItem): undefined => {
  registeredItems.push(item);
  return undefined;
};

export const getRegisteredItems = (): RegisterItem[] => registeredItems;

export const resetRegisteredItems = (): void => {
  registeredItems.length = 0;
};

export const registerEnum = (options: EnumOptions): DatabaseEnum => {
  const item: DatabaseEnum = {
    name: options.name,
    values: options.values,
    synchronize: options.synchronize ?? true,
  };
  register({ type: 'enum', item });
  return item;
};

const formatFunctionSql = (options: FunctionOptions): string => {
  const args = (options.arguments ?? []).join(', ');
  const lines = [`CREATE OR REPLACE FUNCTION ${options.name}(${args})`, `RETURNS ${options.returnType}`];

  const attributes: string[] = [];
  if (options.parallel) attributes.push(`PARALLEL ${options.parallel.toUpperCase()}`);
  if (options.strict) attributes.push('STRICT');
  if (options.behavior) attributes.push(options.behavior.toUpperCase());
  attributes.push(`LANGUAGE ${options.language ?? 'SQL'}`);
  if (attributes.length > 0) {
    lines.push(attributes.join(' '));
  }

  if ('return' in options) {
    lines.push(`  RETURN ${options.return}`);
  } else if ('body' in options) {
    if (options.body.includes('\n')) {
      lines.push('AS $$', `  ${options.body.trim()}`, '$$;');
    } else {
      lines.push(`AS $$${options.body}$$;`);
    }
  }

  return lines.join('\n  ').trim();
};

export const registerFunction = (options: FunctionOptions): DatabaseFunction => {
  const item: DatabaseFunction = {
    name: options.name,
    expression: formatFunctionSql(options),
    synchronize: options.synchronize ?? true,
  };
  register({ type: 'function', item });
  return item;
};

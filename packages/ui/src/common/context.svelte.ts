import { getContext, setContext } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import type { ChildKey } from '../constants.js';
import type { ChildContext, ChildData, FieldContext, TableContext } from '../types.js';
import { withPrefix } from '../utilities/internal.js';

const fieldKey = Symbol(withPrefix('field'));

export const setFieldContext = (context: () => FieldContext) => setContext(fieldKey, context);

export const getFieldContext = () => {
  return (): FieldContext => {
    const context = getContext<(() => FieldContext) | undefined>(fieldKey);
    const {
      label,
      color = 'secondary',
      invalid = false,
      readOnly = false,
      required = false,
      disabled = false,
      description,
      ...restProps
    } = context?.() || {};
    return { label, description, color, invalid, readOnly, required, disabled, ...restProps };
  };
};

const tableKey = Symbol(withPrefix('table'));

export const setTableContext = (context: () => TableContext) => setContext(tableKey, context);

export const getTableContext = () => {
  return (): Required<TableContext> => {
    const context = getContext<(() => TableContext) | undefined>(tableKey);
    const { spacing = 'medium', size = 'medium', striped = false } = context?.() || {};
    return { spacing, size, striped };
  };
};

type ChildRegistration = {
  data: () => ChildData;
};

export const setChildContext = (key: ChildKey) => {
  const map = new SvelteMap<ChildKey, ChildRegistration>();
  const context: ChildContext = {
    register: (child, data) => {
      const registration: ChildRegistration = { data };
      map.set(child, registration);
      return () => {
        if (map.get(child) === registration) {
          map.delete(child);
        }
      };
    },
  };
  setContext(withPrefix(key), () => context);
  return {
    getByKey: (child: ChildKey): ChildData | undefined => {
      const data = map.get(child)?.data;
      return data?.();
    },
  };
};

const noop = () => {};
const emptyChildContext: ChildContext = { register: () => noop };

export const getChildContext = (key: ChildKey) => {
  const contextKey = withPrefix(key);
  return (): ChildContext => {
    const context = getContext<(() => ChildContext) | undefined>(contextKey);
    if (!context) {
      console.log(`Unable to find child context for key: ${key}`);
    }
    const { register } = context?.() ?? emptyChildContext;
    return { register };
  };
};

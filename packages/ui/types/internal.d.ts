import type { Component } from 'svelte';
import type { ActionItem, ChildContext, ChildData, ChildKey, Color, FieldContext, IconLike, TableContext } from './index.js';

export { ChildKey } from './index.js';
export declare const CommandPaletteItem: Component<{
  item: ActionItem;
  selected: boolean;
  onSelect: () => void;
}>;
export declare const setFieldContext: (context: () => FieldContext) => () => FieldContext;
export declare const getFieldContext: () => () => FieldContext;
export declare const setTableContext: (context: () => TableContext) => () => TableContext;
export declare const getTableContext: () => () => Required<TableContext>;
export declare const setChildContext: (key: ChildKey) => {
  getByKey: (child: ChildKey) => ChildData | undefined;
};
export declare const getChildContext: (key: ChildKey) => () => ChildContext;
export declare const cleanClass: (...classNames: unknown[]) => string;
export declare const withPrefix: (key: string) => string;
export declare const generateId: () => string;
export declare const isIconLike: (icon: unknown) => icon is IconLike;
export declare const resolveIcon: (options: {
  icons: Partial<Record<Color, IconLike>>;
  color: Color;
  override?: IconLike | false;
  fallback?: IconLike;
}) => IconLike | undefined;
export declare const asArray: <T>(items?: T | T[] | false | null) => T[];
export declare const escapeHtml: (text: string) => string;
export declare const highlightHtml: (text: string, highlights: string[]) => string;

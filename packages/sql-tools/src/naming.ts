import { createHash } from 'node:crypto';
import type { NamingInterface, NamingItem } from './types.js';

export type { NamingInterface, NamingItem };

export const sha1 = (value: string): string => createHash('sha1').update(value).digest('hex');

const toSnakeCase = (input: string): string => input.replaceAll(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();

export class DefaultNamingStrategy implements NamingInterface {
  getName(item: NamingItem): string {
    switch (item.type) {
      case 'database':
      case 'table':
        return toSnakeCase(item.name);
      case 'column':
        return item.name;
      case 'primaryKey':
        return `${item.tableName}_pkey`;
      case 'foreignKey':
        return `${item.tableName}_${item.columnNames.join('_')}_fkey`;
      case 'check':
        return `${item.tableName}_${sha1(item.expression).slice(0, 8)}_chk`;
      case 'unique':
        return `${item.tableName}_${item.columnNames.join('_')}_uq`;
      case 'index':
        if (item.columnNames) {
          return `${item.tableName}_${item.columnNames.join('_')}_idx`;
        }
        return `${item.tableName}_${sha1(item.expression || item.where || '').slice(0, 8)}_idx`;
      case 'trigger':
        return `${item.tableName}_${item.functionName}`;
    }
  }
}

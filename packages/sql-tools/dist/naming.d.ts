import type { NamingInterface, NamingItem } from './types.js';
export type { NamingInterface, NamingItem };
export declare const sha1: (value: string) => string;
export declare class DefaultNamingStrategy implements NamingInterface {
    getName(item: NamingItem): string;
}

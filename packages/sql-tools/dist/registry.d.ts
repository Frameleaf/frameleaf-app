import type { DatabaseEnum, DatabaseFunction, EnumOptions, FunctionOptions, RegisterItem } from './types.js';
export declare const register: (item: RegisterItem) => undefined;
export declare const getRegisteredItems: () => RegisterItem[];
export declare const resetRegisteredItems: () => void;
export declare const registerEnum: (options: EnumOptions) => DatabaseEnum;
export declare const registerFunction: (options: FunctionOptions) => DatabaseFunction;

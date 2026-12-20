import { register } from './registry.js';
import type {
  CheckOptions,
  ColumnOptions,
  ConfigurationParameterOptions,
  DatabaseOptions,
  ExtensionOptions,
  ExtensionsOptions,
  ForeignKeyColumnOptions,
  ForeignKeyConstraintOptions,
  GenerateColumnOptions,
  IndexOptions,
  InternalColumnOptions,
  TableOptions,
  TriggerFunctionOptions,
  TriggerOptions,
  UniqueOptions,
} from './types.js';

export const asOptions = <T extends { name?: string }>(options: string | T): T =>
  typeof options === 'string' ? ({ name: options } as T) : options;

export const InternalColumn =
  (options: string | InternalColumnOptions = {}): PropertyDecorator =>
  (object, propertyName) => {
    register({
      type: 'column',
      item: { object, propertyName, options: asOptions(options) },
    });
  };

export const Database =
  (options: DatabaseOptions): ClassDecorator =>
  (object) => {
    register({ type: 'database', item: { object, options } });
  };

export const Table =
  (options: string | TableOptions = {}): ClassDecorator =>
  (object) => {
    register({ type: 'table', item: { object, options: asOptions(options) } });
  };

export const Column = (options: string | ColumnOptions = {}): PropertyDecorator => InternalColumn(options);

export const PrimaryColumn = (options: Omit<ColumnOptions, 'primary'> = {}): PropertyDecorator =>
  Column({ ...options, primary: true });

export const GeneratedColumn = ({ strategy = 'uuid', ...options }: GenerateColumnOptions = {}): PropertyDecorator =>
  InternalColumn({ strategy, ...options });

export const PrimaryGeneratedColumn = (options: Omit<GenerateColumnOptions, 'primary'> = {}): PropertyDecorator =>
  GeneratedColumn({ ...options, primary: true });

export const CreateDateColumn = (options: ColumnOptions = {}): PropertyDecorator =>
  Column({ type: 'timestamp with time zone', default: () => 'now()', ...options });

export const UpdateDateColumn = (options: ColumnOptions = {}): PropertyDecorator =>
  Column({ type: 'timestamp with time zone', default: () => 'now()', ...options });

export const DeleteDateColumn = (options: ColumnOptions = {}): PropertyDecorator =>
  Column({ type: 'timestamp with time zone', nullable: true, ...options });

export const ForeignKeyColumn =
  (target: () => Function, options?: ForeignKeyColumnOptions): PropertyDecorator =>
  (object, propertyName) => {
    register({
      type: 'foreignKeyColumn',
      item: { object, propertyName, options: options ?? {}, target },
    });
  };

export const ForeignKeyConstraint =
  (options: ForeignKeyConstraintOptions): ClassDecorator =>
  (object) => {
    register({ type: 'foreignKeyConstraint', item: { object, options } });
  };

export const Index =
  (options: string | IndexOptions = {}): ClassDecorator =>
  (object) => {
    register({ type: 'index', item: { object, options: asOptions(options) } });
  };

export const Unique =
  (options: UniqueOptions): ClassDecorator =>
  (object) => {
    register({ type: 'uniqueConstraint', item: { object, options } });
  };

export const Check =
  (options: CheckOptions): ClassDecorator =>
  (object) => {
    register({ type: 'checkConstraint', item: { object, options } });
  };

export const Trigger =
  (options: TriggerOptions): ClassDecorator =>
  (object) => {
    register({ type: 'trigger', item: { object, options } });
  };

export const TriggerFunction = (options: TriggerFunctionOptions): ClassDecorator =>
  Trigger({
    name: options.function.name,
    ...options,
    functionName: options.function.name,
  });

export const AfterDeleteTrigger = (options: Omit<TriggerFunctionOptions, 'timing' | 'actions'>): ClassDecorator =>
  TriggerFunction({ timing: 'after', actions: ['delete'], ...options });

export const AfterInsertTrigger = (options: Omit<TriggerFunctionOptions, 'timing' | 'actions'>): ClassDecorator =>
  TriggerFunction({ timing: 'after', actions: ['insert'], ...options });

export const AfterUpdateTrigger = (options: Omit<TriggerFunctionOptions, 'timing' | 'actions'>): ClassDecorator =>
  TriggerFunction({ timing: 'after', actions: ['update'], ...options });

export const BeforeDeleteTrigger = (options: Omit<TriggerFunctionOptions, 'timing' | 'actions'>): ClassDecorator =>
  TriggerFunction({ timing: 'before', actions: ['delete'], ...options });

export const BeforeUpdateTrigger = (options: Omit<TriggerFunctionOptions, 'timing' | 'actions'>): ClassDecorator =>
  TriggerFunction({ timing: 'before', actions: ['update'], ...options });

export const Extension =
  (options: string | ExtensionOptions): ClassDecorator =>
  (object) => {
    register({ type: 'extension', item: { object, options: asOptions(options) } });
  };

export const Extensions =
  (options: Array<string | ExtensionsOptions>): ClassDecorator =>
  (object) => {
    for (const option of options) {
      register({ type: 'extension', item: { object, options: asOptions(option) } });
    }
  };

export const ConfigurationParameter =
  (options: ConfigurationParameterOptions): ClassDecorator =>
  (object) => {
    register({ type: 'configurationParameter', item: { object, options } });
  };

import { register } from './registry.js';
export const asOptions = (options) => typeof options === 'string' ? { name: options } : options;
export const InternalColumn = (options = {}) => (object, propertyName) => {
    register({
        type: 'column',
        item: { object, propertyName, options: asOptions(options) },
    });
};
export const Database = (options) => (object) => {
    register({ type: 'database', item: { object, options } });
};
export const Table = (options = {}) => (object) => {
    register({ type: 'table', item: { object, options: asOptions(options) } });
};
export const Column = (options = {}) => InternalColumn(options);
export const PrimaryColumn = (options = {}) => Column({ ...options, primary: true });
export const GeneratedColumn = ({ strategy = 'uuid', ...options } = {}) => InternalColumn({ strategy, ...options });
export const PrimaryGeneratedColumn = (options = {}) => GeneratedColumn({ ...options, primary: true });
export const CreateDateColumn = (options = {}) => Column({ type: 'timestamp with time zone', default: () => 'now()', ...options });
export const UpdateDateColumn = (options = {}) => Column({ type: 'timestamp with time zone', default: () => 'now()', ...options });
export const DeleteDateColumn = (options = {}) => Column({ type: 'timestamp with time zone', nullable: true, ...options });
export const ForeignKeyColumn = (target, options) => (object, propertyName) => {
    register({
        type: 'foreignKeyColumn',
        item: { object, propertyName, options: options ?? {}, target },
    });
};
export const ForeignKeyConstraint = (options) => (object) => {
    register({ type: 'foreignKeyConstraint', item: { object, options } });
};
export const Index = (options = {}) => (object) => {
    register({ type: 'index', item: { object, options: asOptions(options) } });
};
export const Unique = (options) => (object) => {
    register({ type: 'uniqueConstraint', item: { object, options } });
};
export const Check = (options) => (object) => {
    register({ type: 'checkConstraint', item: { object, options } });
};
export const Trigger = (options) => (object) => {
    register({ type: 'trigger', item: { object, options } });
};
export const TriggerFunction = (options) => Trigger({
    name: options.function.name,
    ...options,
    functionName: options.function.name,
});
export const AfterDeleteTrigger = (options) => TriggerFunction({ timing: 'after', actions: ['delete'], ...options });
export const AfterInsertTrigger = (options) => TriggerFunction({ timing: 'after', actions: ['insert'], ...options });
export const AfterUpdateTrigger = (options) => TriggerFunction({ timing: 'after', actions: ['update'], ...options });
export const BeforeDeleteTrigger = (options) => TriggerFunction({ timing: 'before', actions: ['delete'], ...options });
export const BeforeUpdateTrigger = (options) => TriggerFunction({ timing: 'before', actions: ['update'], ...options });
export const Extension = (options) => (object) => {
    register({ type: 'extension', item: { object, options: asOptions(options) } });
};
export const Extensions = (options) => (object) => {
    for (const option of options) {
        register({ type: 'extension', item: { object, options: asOptions(option) } });
    }
};
export const ConfigurationParameter = (options) => (object) => {
    register({ type: 'configurationParameter', item: { object, options } });
};

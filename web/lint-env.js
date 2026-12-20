// Loaded prior to eslint-plugin-svelte and svelte-eslint-parser so typescript-eslint
// reuses a single TypeScript program across .svelte modules instead of recreating it per file.
const TS_SYS_HOOK_ENV = 'SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK';
process.env[TS_SYS_HOOK_ENV] ??= '1';

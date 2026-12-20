import { defineConfig, type UserConfig } from 'vite';

export default defineConfig({
  resolve: {
    alias: { src: '/src' },
    tsconfigPaths: true,
  },
  build: {
    ssr: true,
    rolldownOptions: {
      input: 'src/index.ts',
      output: {
        dir: 'dist',
      },
    },
  },
  ssr: {
    // Keep Node built-ins and the native better-sqlite3 addon external so its binary resolves at runtime.
    noExternal: /^(?!node:|better-sqlite3).*$/,
    external: ['better-sqlite3'],
  },
  test: {
    name: 'cli:unit',
    globals: true,
    server: {
      deps: {
        external: ['better-sqlite3'],
      },
    },
  },
} as UserConfig);

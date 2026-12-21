import { defineConfig, type UserConfig } from 'vite';

export default defineConfig({
  resolve: {
    alias: { src: '/src' },
    tsconfigPaths: true,
  },
  build: {
    ssr: true,
    rolldownOptions: {
      input: 'src/main.ts',
      output: {
        dir: 'dist',
      },
    },
  },
  ssr: {
    noExternal: /^(?!node:).*$/,
  },
  test: {
    name: 'scripts:unit',
    globals: true,
  },
} as UserConfig);

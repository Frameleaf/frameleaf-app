const { build } = require('esbuild');

build({
  entryPoints: ['src/index.ts'],
  outdir: 'dist',
  bundle: true,
  format: 'cjs',
  target: ['es2020'],
  sourcemap: false,
  minify: false,
}).catch((error) => {
  console.error(error);
  process.exit(1);
});

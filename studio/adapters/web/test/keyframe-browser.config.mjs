import adapterConfig from "../vite.config.mjs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
const require = createRequire(new URL("../../../engine/package.json", import.meta.url));
export default async () => {
  const config = await adapterConfig();
  return {
    ...config,
    // The dev harnesses open /studio-engine/test/*.html; the production build uses a relative base (FL-962).
    base: "/studio-engine/",
    cacheDir: path.join(
      tmpdir(),
      `frameleaf-fl100-browser-${createHash("sha256")
        .update(import.meta.url)
        .digest("hex")
        .slice(0, 12)}`,
    ),
    server: {
      // Qualification inspects every media request; the dev HMR socket is unnecessary.
      hmr: false,
      fs: { allow: [new URL("../../../../", import.meta.url).pathname] },
    },
    optimizeDeps: {
      ...config.optimizeDeps,
      // The scan reads the web app's own tsconfig for a file taken from there, and that one extends a file which only
      // exists once the web app is installed. Without the scan the page would wait for a reload that never comes.
      rolldownOptions: { ...config.optimizeDeps?.rolldownOptions, tsconfig: false },
      entries: [
        "test/keyframe-render.browser.html",
        "test/editor-controls.browser.html",
        "test/boundary-hit.browser.html",
        "test/linked-edit-axis.browser.html",
        "test/edge-parity.browser.html",
      ],
    },
    resolve: {
      ...config.resolve,
      alias: [
        ...[
          "react",
          "react-dom/client",
          "react-dom",
          "react/jsx-runtime",
          "react/jsx-dev-runtime",
        ].map((name) => ({
          find: new RegExp(`^${name.replaceAll("/", "\\/")}$`),
          replacement: require.resolve(name),
        })),
        ...config.resolve.alias,
      ],
    },
  };
};

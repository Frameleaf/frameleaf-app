# Frameleaf UI (`@frameleaf/ui`)

Frameleaf 1.4.0 component library, runtime UI managers, and Tailwind 4 semantic theme built with Svelte 5 runes and TypeScript.

- Source modules live directly under `src/` and are compiled by Vite and SvelteKit as a workspace package — no separate package build step is required.
- Theme styling in `src/theme/default.css` derives its Tailwind color ramps directly from Frameleaf `--fl-*` semantic tokens.
- Includes accessible icon handling (automatic decorative hiding and RTL directional mirroring), modal/toast/menu/command-palette managers, persisted state helpers, and decimal byte-unit formatting.

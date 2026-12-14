# Firefox Extension

This fork of [`nightly-labs/openbot`](https://github.com/nightly-labs/openbot) adds a Firefox Manifest V3 target to `apps/browser-extension` on the `firefox-extension` branch.

## What Changed

- Adds a `build:firefox` target (`vite.config.ts`) with `sidebar_action`, `background.scripts`, and Firefox MV3 manifest fields.
- Replaces `chrome.debugger` automation with `chrome.scripting.executeScript`, Shadow DOM traversal, and `tabs.captureVisibleTab` (`firefox-browser-executor.ts`, `page-scripts.ts`, `browser-compat.ts`).
- Runs the offscreen host in the background page (`offscreen.tsx`, `background.ts`, `panel-window.ts`) and restores the last opened chat in the sidebar (`App.tsx`, `extension-storage.ts`).
- Tightens X messaging/rules checks, gates `developmentCode` to dev builds, adds Firefox i18n keys, and excludes `dist-firefox` from Biome.

## Build & Use

```bash
bun install --frozen-lockfile
bun run --cwd apps/browser-extension build:firefox
bunx web-ext build -s apps/browser-extension/dist-firefox --artifacts-dir ./artifacts --overwrite-dest --filename openbot-firefox.xpi
```

Install `artifacts/openbot-firefox.xpi` via `about:addons` (**Install Add-on From File...**), or load `apps/browser-extension/dist-firefox/manifest.json` temporarily in `about:debugging`.

## AI Disclosure

Built with AI assistance using Gemini 4 Neon, Gemini 4 Hydrogen, and Meta Muse Ember 1.1.

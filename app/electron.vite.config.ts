import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

/**
 * electron-vite bundles three targets from one config:
 *  - main:      the Electron main process (window, tray, local HTTP, wiring)
 *  - preload:   the contextBridge IPC facade
 *  - renderer:  React UI (no state of its own beyond the snapshot + events)
 *
 * `src/core/**` is plain TypeScript with no Electron imports; it is pulled into
 * the main bundle by Rollup. The same code is compiled by `tsconfig.test.json`
 * and exercised with `node --test` (see package.json), which is why the core is
 * deliberately framework-free.
 */
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      target: 'node22',
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts') }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      target: 'node22',
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') }
      }
    }
  },
  renderer: {
    // electron-vite defaults the renderer root to ./src/renderer; our
    // index.html lives at the app root, so pin the root explicitly.
    root: resolve(__dirname),
    build: {
      target: 'chrome128',
      // electron-vite leaves the renderer unminified by default; minifying
      // halves the first-paint parse cost (880 KB → ~390 KB).
      minify: 'esbuild',
      rollupOptions: {
        input: { index: resolve(__dirname, 'index.html') }
      }
    },
    esbuild: {
      jsx: 'automatic',
      jsxImportSource: 'react'
    }
  }
})

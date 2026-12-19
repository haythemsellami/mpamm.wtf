import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const BACKEND = process.env.BACKEND_URL ?? 'http://localhost:8787';

// A Brotli 11 and a gzip 9 copy beside each text file of the build (`.br`,
// `.gz`), which the service sends as they are to a client that accepts them
// (service/crates/api/src/dashboard.rs): compressed once here instead of at
// quality 4 on every request. Images and video are compressed already. A copy
// no smaller than its file is not kept (nor one an earlier build left beside
// it, which would be stale), and a copy keeps its file's mtime, so every
// encoding has the same Last-Modified.
const precompress = (): Plugin => ({
  name: 'precompress',
  apply: 'build',
  writeBundle({ dir }) {
    if (!dir) return;
    for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (!/\.(html|js|css|svg|json|txt|xml)$/.test(name)) continue;
      const file = join(dir, name);
      const stat = statSync(file);
      if (!stat.isFile()) continue;
      const raw = readFileSync(file);
      const copies = {
        br: brotliCompressSync(raw, {
          params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length },
        }),
        gz: gzipSync(raw, { level: 9 }),
      };
      for (const [ext, copy] of Object.entries(copies)) {
        const path = `${file}.${ext}`;
        if (copy.length >= raw.length) {
          rmSync(path, { force: true });
          continue;
        }
        writeFileSync(path, copy);
        utimesSync(path, stat.atimeMs / 1000, stat.mtimeMs / 1000);
      }
    }
  },
});

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), precompress()],
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('../shared/src/index.ts', import.meta.url)),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true },
      '/stream': { target: BACKEND, ws: true, changeOrigin: true },
    },
  },
});

import { defineConfig } from 'vite';
import { rm } from 'node:fs/promises';

export default defineConfig({
  plugins: [{
    name: 'remove-source-assets-from-build',
    async closeBundle() {
      await Promise.all([
        rm('dist/frames', { recursive: true, force: true }),
        rm('dist/Images', { recursive: true, force: true }),
      ]);
    },
  }],
  server: {
    port: 5173,
    watch: {
      // ~8,000 frame files never change at runtime; keep them out of the file watcher.
      ignored: ['**/public/frames/**', '**/public/Images/**'],
    },
  },
});

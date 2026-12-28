import { defineConfig } from 'vite';

export default defineConfig({
  root: '.',
  publicDir: 'public',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5173,
    proxy:
      process.env.CF_PROXY === 'true'
        ? {
            '/api': {
              target: 'http://127.0.0.1:8787',
              changeOrigin: true,
            },
            '/auth': {
              target: 'http://127.0.0.1:8787',
              changeOrigin: true,
            },
          }
        : undefined,
  },
});

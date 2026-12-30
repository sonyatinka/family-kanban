import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // Use the TypeScript source of shared, not its CommonJS build in dist/. The API needs
      // CommonJS, but Rollup can't see named exports (loginSchema…) of a linked CommonJS package.
      // Bonus: edits in packages/shared/src reach the web app without rebuilding shared.
      '@family/shared': fileURLToPath(
        new URL('../../packages/shared/src/index.ts', import.meta.url),
      ),
    },
  },
  server: {
    port: 5173,
    // Requests to /api go to NestJS, so the frontend and the API look like one site.
    // The e2e tests run their own API on another port and set API_PROXY_TARGET. ws: the live
    // updates' socket (/api/socket.io) upgrades to a WebSocket, which a plain rule doesn't carry
    proxy: {
      '/api': { target: process.env.API_PROXY_TARGET ?? 'http://localhost:3000', ws: true },
    },
  },
});

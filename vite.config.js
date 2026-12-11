import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The React UI lives in web/ and builds to dist/, which the server serves.
export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: { outDir: '../dist', emptyOutDir: true },
  server: { port: 5178, proxy: { '/api': 'http://127.0.0.1:7878' } },
});

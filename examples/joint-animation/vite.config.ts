import { defineConfig } from 'vite';

// The smoke test uses top-level await for device/asset initialization.
export default defineConfig({
  build: { target: 'esnext' },
});

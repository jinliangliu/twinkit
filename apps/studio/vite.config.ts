import { defineConfig } from 'vite';

export default defineConfig({
  // Relative base so a built Studio runs from any static prefix.
  base: './',
  server: { port: 5180 },
  preview: { port: 5180 },
});

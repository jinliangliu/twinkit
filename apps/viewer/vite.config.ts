import { defineConfig } from 'vite';

export default defineConfig({
  // Relative base so the viewer runs from any static prefix.
  base: './',
  server: { port: 5182 },
  preview: { port: 5182 },
});

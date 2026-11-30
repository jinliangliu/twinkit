/**
 * Studio dev server used by the local test stack.
 *
 * The QA asset library lives outside apps/studio/public, so the Vite CLI's
 * default publicDir is not enough. Keep that choice in one place instead of
 * an inline `node -e` command that nobody can read later.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServer } from '../../apps/studio/node_modules/vite/dist/node/index.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const port = Number(process.env.STUDIO_PORT ?? 5188);

const server = await createServer({
  root: path.join(repo, 'apps/studio'),
  publicDir: path.join(repo, '.workbuddy/viewer-qa/cascade-studio-public'),
  server: { host: '127.0.0.1', port, strictPort: true },
});
await server.listen();
server.printUrls();

const stop = async () => {
  await server.close();
  process.exit(0);
};
process.on('SIGINT', () => { void stop(); });
process.on('SIGTERM', () => { void stop(); });

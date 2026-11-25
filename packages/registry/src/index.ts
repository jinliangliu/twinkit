/**
 * TwinKit assembly registry.
 *
 * Publishing is append-only; activation is a pointer move. The same rules are
 * implemented twice — in memory and over PostgreSQL — so keep `memory.ts` as
 * the reference when the two disagree.
 */
export * from './types.js';
export { MemoryRegistryStore } from './memory.js';
export {
  PostgresRegistryStore,
  applySchema,
  createPostgresStore,
  type PostgresOptions,
  type Queryable,
} from './postgres.js';
export { createRegistryHandler, type RegistryHttpOptions } from './http.js';
export { validatePublish, type ValidPublish } from './input.js';

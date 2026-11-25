# @twinkit/registry

Assembly versions, and which one is live.

```ts
import { MemoryRegistryStore, createRegistryHandler } from '@twinkit/registry';

const store = new MemoryRegistryStore();
await store.publish({ definition, note: 'first' });   // validated, stored, made live
await store.publish({ definition: next });            // stored dormant
await store.activate('tyz_station_001', '1.0.0');     // rollback is a pointer move
```

## Rules

1. **A version is immutable.** Republishing `assemblyId@version` is a conflict; bump the version.
2. **Publishing is not activation.** The first version of an assembly becomes live so a new assembly
   is usable immediately; later ones wait. A half-finished document cannot become what a plant runs.
3. **Activation is a pointer.** `assemblies.active_version` is nullable: when it is null the first
   published version is resolved on read, which keeps publish a single INSERT instead of a two-table
   transaction with a torn state in the middle.
4. **Validation happens at the boundary.** The same `validateAssemblyDefinition` the runtime uses, plus
   "at least one node" — an assembly nothing can mount is almost always a mistake.

## Stores

| Store | Use | Notes |
| --- | --- | --- |
| `MemoryRegistryStore` | tests, single-tenant demos, `--store memory` | Forgets on restart. The reference implementation of the rules. |
| `PostgresRegistryStore` | production | `sql/schema.sql`; two tables, append-only versions. |

Both take the same arguments and return the same records; `createPostgresStore({ connectionString })`
connects lazily so a memory-backed registry never loads the driver.

## HTTP

`createRegistryHandler(store, { token?, allowOrigin?, maxBodyBytes? })` returns a plain Node
`(req, res)` handler. Routes: `/health`, `/assemblies` (GET, POST), `/assemblies/:id`,
`/assemblies/:id/versions`, `/assemblies/:id/versions/:version`, `/assemblies/:id/activate`.
Errors are `{ error: { code, message } }` with `invalid` 400, `conflict` 409, `not_found` 404.

## Test coverage, honestly

- Rules and HTTP: tested against the memory store over a real socket.
- Postgres adapter: tested against **pg-mem**, a real SQL engine with a Postgres grammar — the
  schema, the inserts, ordering, the `EXISTS` guard and the unique violation all execute. pg-mem is a
  subset, so the one built-in it lacks (`jsonb_array_length`) is registered in the test with Postgres
  semantics.
- What is still not proven by `pnpm test`: the behaviour of an actual server (locking, timestamps
  across time zones, `bigserial` sequences under concurrency). Run
  `DATABASE_URL=postgres://… pnpm registry:smoke` against a real database to cover that.

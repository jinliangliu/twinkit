# TwinKit viewer

Read-only view of whatever a twin service is running.

```bash
pnpm build
pnpm viewer        # http://127.0.0.1:5182
```

It opens `http://127.0.0.1:8791` by default; point it elsewhere with `?twin=`:

```text
http://127.0.0.1:5182/?twin=http://plant-twin:8791
```

The viewer fetches three things from that one origin — `/definition`, `/catalog.json` and the GLBs
behind `/assets/*` — then subscribes to `/events`. Each frame carries a local matrix per node, which
the viewer applies verbatim: it computes no joints, so what you see is what the twin decided.

| Piece | Purpose |
| --- | --- |
| `src/scene.ts` | luma.gl device, wrapper group per definition node, orbit camera |
| `src/main.ts` | fetch, HUD, `EventSource` subscription |

Like Studio it builds the scene from the document rather than the GLB hierarchy, so parts that the
definition places appear where the document says. Unlike Studio it has no editing, no preflight and no
publish: a viewer that could change the assembly would be a second editor.

The Draco decoder is served from `public/draco/` (`src/draco.ts`) rather than a
CDN, so the viewer works on a network with no internet — which is where twins
usually live.

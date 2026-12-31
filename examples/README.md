# Examples

Reference assemblies that exercise the protocol contract without shipping proprietary CAD data.

| Example | Demonstrates |
| --- | --- |
| [`dn50-valve-lever`](./dn50-valve-lever/) | Studio's reference example: fixed valve body, lever revolute about the stem axis (`pivot [0.3562, 0.83, 2.8127]`, 0–90°), telemetry binding and a 4 s ping-pong clip |
| [`valve-assembly`](./valve-assembly/) | Schema fixture: parent/child nodes, revolute constraint with angle limits, telemetry binding, control request |
| [`joint-animation`](./joint-animation/) | luma.gl render of the valve, joint animation, live WebSocket telemetry with reconnect |

`dn50-valve-lever` is the document `scripts/build-studio-library.js` stages for **Load example** and
the first run in Studio; it resolves against the derived asset `lib_dn50_butterfly_valve_v1`
(`pnpm derive:valve`, see `docs/guide/asset-pipeline.md`). `valve-assembly` remains the fixture the
protocol, registry and runtime tests read. Every example definition must validate against the
protocol schema. Run `pnpm test` from the repository root to check the shipped examples.

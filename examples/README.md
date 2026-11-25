# Examples

Reference assemblies that exercise the protocol contract without shipping proprietary CAD data.

| Example | Demonstrates |
| --- | --- |
| [`valve-assembly`](./valve-assembly/) | Parent/child nodes, revolute constraint with angle limits, telemetry binding, control request |
| [`joint-animation`](./joint-animation/) | luma.gl render of the valve, joint animation, live WebSocket telemetry with reconnect |

Every example definition must validate against the protocol schema. Run `pnpm test` from the repository root to check the shipped examples.

# @twinkit/mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server that lets an agent read a TwinKit
workspace, validate and open assemblies, pose joints and replay simulated telemetry.

The point is not to give a model a chat box over CAD files. The point is to give it the same
deterministic operations the runtime uses — validation, binding resolution, quaternion math — so it
can author and debug a digital twin without guessing.

```bash
pnpm build
node packages/mcp/dist/cli.js --workspace .
```

```
twinkit-mcp: workspace /repo/twinkit: 1 assemblies, 1 assets, convert enabled
```

## Safety model

| Question | Answer |
| --- | --- |
| Can it move real equipment? | **No.** There is no PLC, OPC-UA, MQTT or vendor-gateway client in this package. |
| What does `twinkit_draft_control_request` do? | Builds a protocol-shaped payload and returns it with `transmitted: false`. A backend or a human sends it. |
| Does simulation leave the process? | No. Telemetry is fabricated locally and applied to an in-memory scene graph. |
| What can it read or write? | Only files under `--workspace`. `..` escapes and symlinks that point outside are rejected. |
| Can it run the converter? | Only when `--no-convert` is absent. It spawns `scripts/convert.js` with an argument array (never a shell) and writes inside the workspace. |

The machine-readable version is the `twinkit://safety` resource, so an agent can check the posture
before it acts.

## Tools

| Tool | Mutates state | Purpose |
| --- | --- | --- |
| `twinkit_workspace_summary` | – | Indexed assemblies/assets, load errors, safety posture. Call first. |
| `twinkit_list_assets` | – | assetId, version, triangles, node count, GLB size, GLB presence. |
| `twinkit_inspect_asset` | – | Full manifest including the STEP/glTF node tree, for picking `assetNodeId`. |
| `twinkit_validate_definition` | – | Inline definition → issues with JSON paths (`nodes[1].transform.rotation`). |
| `twinkit_open_assembly` | session | Validate + resolve + build the scene graph; becomes the active assembly. |
| `twinkit_read_joints` | – | Joint value, quaternion and local matrix per node. |
| `twinkit_set_joint` | sim | Absolute angle in degrees, clamped to declared limits, idempotent. |
| `twinkit_simulate_telemetry` | sim | Apply a fake signal value to every bound node and report what moved. |
| `twinkit_draft_control_request` | – | Payload for approval; always `transmitted: false`. |
| `twinkit_compute_joint_rotation` | – | Axis + degrees → quaternion and matrix, for checking math by hand. |
| `twinkit_convert_step` | disk | STEP/glTF → Draco GLB + manifest, then registers the asset. Opt-out with `--no-convert`. |

Positions are metres, rotations are `[x, y, z, w]`, joint angles are degrees.

`twinkit_set_joint` derives the pose from the *authored* rotation rather than the previous frame, so
calling it twice with the same angle yields the same quaternion. That is deliberately different from
`JointController`, which accumulates for animation loops.

## Resources

| URI | Content |
| --- | --- |
| `twinkit://workspace/summary` | Same payload as `twinkit_workspace_summary`. |
| `twinkit://safety` | Safety posture as JSON. |
| `twinkit://schema/assembly-definition` | Authoritative JSON Schema. |
| `twinkit://schema/asset-manifest` | Manifest JSON Schema. |
| `twinkit://assemblies/{assemblyId}` | Raw `Assembly_Definition.json`. |
| `twinkit://assets/{assetId}` | Raw `asset.manifest.json`. |

## Prompts

- `twinkit_author_assembly` — drafts or extends a definition using the **real** asset and node
  inventory; refuses to invent ids.
- `twinkit_diagnose_assembly` — walks `unresolved` entries and explains `missing-asset` versus
  `missing-asset-node`.

## Client configuration

Stdio is the default and what local agents expect.

```json
{
  "mcpServers": {
    "twinkit": {
      "command": "node",
      "args": ["packages/mcp/dist/cli.js", "--workspace", "."]
    }
  }
}
```

Claude Code:

```bash
claude mcp add twinkit -- node packages/mcp/dist/cli.js --workspace .
```

Streamable HTTP, for an agent that does not run on the same machine:

```bash
node packages/mcp/dist/cli.js --workspace . --http 7788 --host 127.0.0.1 --token "$TWINKIT_MCP_TOKEN"
# POST http://127.0.0.1:7788/mcp  with  Authorization: Bearer <token>
```

HTTP mode is stateless at the transport level (one MCP server per request) but shares one workspace,
so the active assembly persists across calls. Use one workspace per token if you need isolation.

### Flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `-w, --workspace <dir>` | `cwd` | Directory to index. |
| `--http <port>` | – | Serve Streamable HTTP instead of stdio. |
| `--host <host>` | `127.0.0.1` | Bind address for HTTP. |
| `--token <token>` | random | Bearer token; a random one is printed when omitted. |
| `--no-convert` | off | Hides `twinkit_convert_step` from the tool list. |

Environment: `TWINKIT_WORKSPACE`, `TWINKIT_MCP_TOKEN`, `TWINKIT_MCP_ALLOW_CONVERT=0`.

## How the workspace is discovered

The server walks the root (depth ≤ 8, `.git`/`node_modules`/`dist` ignored) and indexes files named:

- `Assembly_Definition.json`, `*.assembly.json`, `*.assembly-definition.json`
- `asset.manifest.json`, `*.asset.json`

A malformed file becomes a warning in `twinkit_workspace_summary` instead of killing the server.
Duplicate ids keep the first file and report the conflict.

## Using the package directly

```ts
import { TwinWorkspace, createTwinKitServer } from '@twinkit/mcp';

const workspace = await TwinWorkspace.open('.');
const server = await createTwinKitServer({ workspace, allowConvert: false });
// connect your own transport
```

This is how a host (Studio, a gateway, a test harness) reuses the same tool surface without
spawning a process.

## Not implemented

- No prismatic translation: `setPosition` is drafted but joints are only *posed* as rotations.
- The server holds no live stream, deliberately: `twinkit_simulate_telemetry` feeds one frame at a
  time. A socket to a plant does not belong inside an agent session; the host application uses
  `TelemetryLink` from `@twinkit/runtime` instead.
- No authentication on stdio (the OS process boundary is the boundary); HTTP requires a bearer token.

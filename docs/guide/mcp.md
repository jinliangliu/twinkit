# Agent access (MCP)

TwinKit ships a [Model Context Protocol](https://modelcontextprotocol.io) server so an agent can
work on an assembly with the same deterministic operations the runtime uses: validate a definition,
resolve every asset binding, pose a joint, replay a telemetry frame.

The reference for every tool, resource and flag is
[`packages/mcp/README.md`](https://github.com/jinliangliu/twinkit/blob/main/packages/mcp/README.md).
The [MCP tool reference](/guide/mcp-tools) is generated from the registration call the server uses,
so titles, descriptions, parameters and annotations cannot drift from what an agent receives.
This page is the short version.

## Why an MCP server at all

A digital twin definition is small but unforgiving. A quaternion written as `[x, y, z]`, an
`assetNodeId` that no longer matches the STEP part, a `parentId` that points at a deleted node — each
of those renders an empty scene at best. Prose advice to "be careful" does not help; a validator that
answers `nodes[1].transform.rotation: rotation must be four finite numbers [x, y, z, w]` does.

That is the split:

- **The server computes.** Validation, binding resolution, quaternion and matrix math, bounds.
- **The model decides.** What to build, which part to bind, which joint should move.
- **The human approves.** Control intents are drafted, never transmitted.

## Run it

```bash
pnpm build
node packages/mcp/dist/cli.js --workspace .
```

Then point a client at it:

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

For a remote agent, `--http 7788 --token <secret>` serves the same tools over Streamable HTTP at
`POST /mcp`. HTTP without a bearer token is rejected.

## The loop an agent actually runs

1. `twinkit_workspace_summary` — what assemblies and assets exist, and what failed to load.
2. `twinkit_inspect_asset` — the real node names and ids, so `assetNodeId` is not guessed.
3. `twinkit_validate_definition` — fix issues by path until `ok: true`.
4. `twinkit_open_assembly` — confirm `ready: true` and `unresolved: []` before rendering.
5. `twinkit_set_joint` / `twinkit_simulate_telemetry` — check that the motion is right.
6. `twinkit_draft_control_request` — show what a command *would* look like, for approval.

Step 4 is the one that matters most. `ready: false` with a concrete `unresolved` entry is the
difference between "the model is broken" and "the handwheel was renamed in CAD to
`valve_handwheel_02`".

## What it will never do

This server has no PLC, OPC-UA, MQTT or vendor-gateway client. `twinkit_draft_control_request`
returns a payload with `transmitted: false` and `requiresApproval: true`; sending it is the job of the
business backend, exactly like a browser client. The `twinkit://safety` resource exposes this posture
as JSON so the claim is checkable rather than aspirational.

Joint and telemetry tools mutate an in-memory scene graph only, and file access is confined to the
workspace root — including through symlinks.

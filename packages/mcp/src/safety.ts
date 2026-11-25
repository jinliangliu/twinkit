/**
 * The safety posture is part of the protocol surface: tools, resources and the
 * README all quote this one object so the claim cannot drift.
 */
export const SAFETY_POSTURE = {
  controlTransport: 'none',
  canActuateEquipment: false,
  canWriteOutsideWorkspace: false,
  networkAccess: 'none',
  rules: [
    'The server never connects to a PLC, OPC-UA server, MQTT broker or vendor gateway.',
    'Control intents are drafted as payloads (twinkit_draft_control_request) and must be approved and sent by a backend.',
    'Joint and telemetry tooling mutates in-memory simulation state only.',
    'File access is confined to the workspace root; paths escaping it are rejected, including through symlinks.',
    'STEP conversion runs the local pipeline binary and writes only inside the workspace.',
  ],
  note:
    'TwinKit MCP reads CAD-derived assets and simulates joints in memory. It has no PLC, OPC-UA or gateway client. ' +
    'twinkit_draft_control_request returns a payload for a human or backend to approve; it never transmits anything.',
} as const;

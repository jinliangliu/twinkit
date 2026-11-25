# Live telemetry

A definition says where the parts are; a stream says what they are doing. This page covers the
second half: how frames reach the scene graph, and what TwinKit refuses to do with them.

## The frame

One JSON object per WebSocket text frame, matching `TelemetryPayload` in
[`packages/protocol`](https://github.com/jinliangliu/twinkit/blob/main/packages/protocol/src/index.ts):

```json
{ "type": "telemetry", "signal": "PLC.valve_01_status", "value": 42.5, "ts": 1764031200000 }
```

`signal` is matched against `constraints[].dataBinding`, not against a node id, so one frame can move
several parts — the reference assembly binds both the stem and the handwheel to
`PLC.valve_01_status`, and both turn.

`ts` is epoch milliseconds on the producer's clock. It is used for ordering only; freshness is
measured on the consumer's clock, so a gateway with a skewed clock cannot make the view look stale.

## Try it

```bash
# 1. publish a signal at 10 Hz
node scripts/mock-gateway.js --port 8787 --hz 10

# 2. open the example, pointed at the gateway
pnpm --filter @twinkit/example-joint-animation dev
# http://127.0.0.1:5173/?ws=ws://127.0.0.1:8787
```

The badge in the header reports the link state, the log reports the last frame and the applied
count, and the handwheel follows the stream. Stop the gateway: the badge goes to `retrying`, start it
again and the joint resumes without a reload.

The gateway is a sensor simulator. It publishes and accepts nothing — no command path is created by
running it.

## The link

`TelemetryLink` connects one `TwinRuntime` to one source and applies these rules to every frame:

| Rule | Behaviour |
| --- | --- |
| Contract | Anything that is not a `telemetry` payload is counted as `rejected` and never reaches the scene. |
| Ordering | A frame whose `ts` is older than the last applied frame for that signal is counted as `stale` and dropped. A late packet cannot rewind a joint. |
| Binding | A valid frame with no bound node is counted as `unmatched` — the usual cause is a typo in `dataBinding`, not a broken gateway. |
| Posing | Revolute joints are recomputed from the **authored** rotation, so `localMatrix` is render-ready when `ingest` returns and the same frame twice gives the same pose. |
| Staleness | `link.isStale()` turns true when no frame arrived within `staleAfterMs` (default 5000). "No data yet" and "data stopped" are both stale, and both deserve a different label than `0°`. |

```ts
const runtime = new TwinRuntime({ definition, assets });
const link = new TelemetryLink(runtime, {
  staleAfterMs: 2000,
  onFrame: (frame) => console.log(frame.signal, frame.value, frame.nodeIds),
  onStatus: (status) => badge.dataset.state = status,
});

link.connect(createWebSocketSource({ url: 'ws://127.0.0.1:8787', maxRetries: Infinity }));
```

`stats` is a live counter object (`received`, `applied`, `rejected`, `stale`, `unmatched`,
`lastSignal`, `lastValue`, `lastTs`, `lastFrameAt`). It is what a diagnostics panel should display;
`received - applied` is not an error count, because `unmatched` frames are legitimately applied to
nothing.

## Status

| Status | Meaning |
| --- | --- |
| `connecting` | A socket is being opened. |
| `live` | Open, frames may arrive. |
| `retrying` | The socket closed or never opened; a retry is scheduled. |
| `closed` | Stopped by the caller, reconnect disabled, or retries exhausted. |

Retries use capped exponential backoff — 500 ms, 1 s, 2 s, 4 s, 8 s, then 8 s forever — and reset
after a successful open. `maxRetries` defaults to 5; pass `Infinity` for an always-on wall display.

## Not a control channel

`WebSocketTelemetrySource` has no `send` method. That is a design constraint, not an omission: a
telemetry socket that can also write is a path from a web page to equipment, and TwinKit's rule is
that control intents travel to the business backend with a nonce and an approval step
(`TwinRuntime.requestControl`), then onward through an industrial gateway. The unit tests assert the
absence of the method.

## Other transports

`TelemetrySource` is two methods:

```ts
interface TelemetrySource {
  readonly kind: string;
  start(handlers: { onFrame(value: unknown): void; onStatus?(s, d?): void; onError?(e): void }): void;
  stop(): void;
}
```

An SSE client, an MQTT bridge, or a recorded replay file is a small adapter. `onFrame` accepts a
parsed payload or a JSON string, so `event.data` can be forwarded verbatim.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| `unmatched` climbs, joint never moves | `signal` and `constraints[].dataBinding` differ, including case. |
| Joint jumps to `0` or its limit | The gateway sends engineering units the limits do not use; limits are enforced in metres/degrees. |
| Badge stays `retrying` | Wrong port, or the gateway binds `127.0.0.1` while the page runs on another host. |
| View freezes with no errors | Frames stopped; check `link.isStale()` rather than assuming the renderer died. |

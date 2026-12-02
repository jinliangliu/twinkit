/**
 * Web Worker entry for the vector-field CPU fallback.
 * Reuses the core IDW kernel; only moves the packed snapshot off the main thread.
 */
import { interpolatePackedFlow, type PackedFlowField } from '@twinkit/core';

export interface FlowWorkerRequest {
  samples: ArrayBuffer;
  queries: ArrayBuffer;
  params: ArrayBuffer;
}

export interface FlowWorkerResponse {
  values?: ArrayBuffer;
  error?: string;
}

const scope = self as unknown as {
  addEventListener(type: 'message', listener: (event: MessageEvent<FlowWorkerRequest>) => void): void;
  postMessage(message: FlowWorkerResponse, transfer?: Transferable[]): void;
};

scope.addEventListener('message', (event) => {
  try {
    const { samples, queries, params } = event.data;
    const packed: PackedFlowField = {
      samples: new Float32Array(samples),
      queries: new Float32Array(queries),
      params: new Uint32Array(params),
    };
    const values = interpolatePackedFlow(packed);
    const buffer = values.buffer as ArrayBuffer;
    scope.postMessage({ values: buffer }, [buffer]);
  } catch (error) {
    scope.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
});

/**
 * Web Worker entry for the CPU fallback of pressure interpolation.
 *
 * The arithmetic lives in `@twinkit/core`; this file only moves the existing
 * packed f32 snapshot off the main thread and transfers the result back.
 */
import { interpolatePackedPressure, type PackedPressureField } from '@twinkit/core';

export interface PressureWorkerRequest {
  samples: ArrayBuffer;
  queries: ArrayBuffer;
  params: ArrayBuffer;
}

export interface PressureWorkerResponse {
  values?: ArrayBuffer;
  error?: string;
}

/** Minimal worker scope type: the package compiles with DOM libs, not WebWorker libs. */
const scope = self as unknown as {
  addEventListener(type: 'message', listener: (event: MessageEvent<PressureWorkerRequest>) => void): void;
  postMessage(message: PressureWorkerResponse, transfer?: Transferable[]): void;
};

scope.addEventListener('message', (event) => {
  try {
    const { samples, queries, params } = event.data;
    const packed: PackedPressureField = {
      samples: new Float32Array(samples),
      queries: new Float32Array(queries),
      params: new Uint32Array(params),
    };
    const values = interpolatePackedPressure(packed);
    const buffer = values.buffer as ArrayBuffer;
    scope.postMessage({ values: buffer }, [buffer]);
  } catch (error) {
    scope.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
});

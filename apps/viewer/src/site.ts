/**
 * The viewer's view of the twin's placement.
 *
 * The definition itself has no location: origin and heading are deployment
 * configuration, and the twin publishes the validated contract at `/geo`.
 * Fetching it here keeps the viewer honest — no guessed latitude, no invented
 * north — and lets the macro view stay absent when a twin is not placed.
 */
import { parseGeodeticOrigin, type GeodeticOrigin } from '@twinkit/runtime';

export interface ViewerGeo {
  origin: GeodeticOrigin;
  sceneToEcef: readonly number[];
  ecefToScene: readonly number[];
}

function matrix(value: unknown, field: string): readonly number[] {
  if (!Array.isArray(value) || value.length !== 16 || !value.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw new TypeError(`/geo ${field} must be 16 finite numbers.`);
  }
  return value as number[];
}

/** Ask the twin where the assembly sits. An unplaced twin simply has no macro view. */
export async function fetchViewerGeo(twinUrl: string): Promise<ViewerGeo | undefined> {
  const response = await fetch(`${twinUrl}/geo`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Geo request returned HTTP ${response.status}.`);
  const body: unknown = await response.json();
  if (!body || typeof body !== 'object') throw new Error('Geo response is not an object.');
  const record = body as Record<string, unknown>;
  if (record.configured === false) return undefined;
  if (record.configured !== true) throw new Error('Geo response must report whether it is configured.');
  return {
    origin: parseGeodeticOrigin(record.origin),
    sceneToEcef: matrix(record.sceneToEcef, 'sceneToEcef'),
    ecefToScene: matrix(record.ecefToScene, 'ecefToScene'),
  };
}

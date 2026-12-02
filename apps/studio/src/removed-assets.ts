export const REMOVED_ASSETS_KEY = 'twinkit.studio.removedAssets.v1';

type AssetStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function readRemovedAssets(storage: AssetStorage = localStorage): Set<string> {
  const raw = storage.getItem(REMOVED_ASSETS_KEY);
  if (raw === null) return new Set();
  const ids: unknown = JSON.parse(raw);
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id.trim())) {
    throw new Error('Invalid removed assets: expected an array of non-empty asset IDs.');
  }
  return new Set(ids);
}

export function writeRemovedAssets(ids: ReadonlySet<string>, storage: AssetStorage = localStorage): void {
  storage.setItem(REMOVED_ASSETS_KEY, JSON.stringify([...ids]));
}

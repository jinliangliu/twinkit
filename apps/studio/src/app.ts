import type { StudioViewport } from './render/viewport';
import type { StudioStore } from './store';

/** Shared services handed to every view. */
export interface StudioApp {
  store: StudioStore;
  creatingDocument: boolean;
  beginDocument(): void;
  navigate(hash: `#/${string}`): void;
  /**
   * The viewport is created once and re-parented between views: a WebGL device
   * and four GLBs should not be rebuilt because someone opened the library.
   */
  ensureViewport(container: HTMLElement): Promise<StudioViewport>;
  exampleUrl?: string;
  toast(message: string, tone?: 'info' | 'warn' | 'error', action?: { label: string; run(): void }): void;
  /** A workspace-local reason (e.g. a stray pivot) overrides the global preflight line. */
  statusOverride?: { text: string; tone: 'ok' | 'warn' | 'error' } | undefined;
  refreshStatus(): void;
}

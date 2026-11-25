/**
 * Draco decoder, served from our own origin.
 *
 * `@loaders.gl/gltf` decodes `KHR_draco_mesh_compression` by pulling the decoder
 * from gstatic and a worker from unpkg — on the open internet that just works,
 * which is why it went unnoticed. On a plant network it means every compressed
 * part renders as nothing, and even online it is two third-party requests per
 * page load.
 *
 * The decoder files ship inside `@loaders.gl/draco`; `scripts/copy-draco-decoder.js`
 * copies them to `public/draco/`, and this module injects the wrapper and hands
 * the factory to the loader through `modules.draco3d`, which is the branch that
 * never touches the network.
 */
import { setLoaderOptions } from '@loaders.gl/core';

type DecoderFactory = (config: Record<string, unknown>) => Promise<unknown>;

interface DracoModules {
  /** loaders.gl treats this as a bag of libraries keyed by name. */
  [name: string]: unknown;
  draco3d: { createDecoderModule: (config?: Record<string, unknown>) => Promise<unknown> };
}

const base = import.meta.env.BASE_URL;
const scriptUrl = new URL(`${base}draco/draco_wasm_wrapper.js`, document.baseURI).href;
const wasmUrl = new URL(`${base}draco/draco_decoder.wasm`, document.baseURI).href;

let pending: Promise<DracoModules> | undefined;

function globalFactory(): DecoderFactory | undefined {
  return (globalThis as { DracoDecoderModule?: DecoderFactory }).DracoDecoderModule;
}

function wrap(factory: DecoderFactory): DracoModules {
  return {
    draco3d: {
      // loaders.gl calls this with `{}`; the wasm paths are ours to decide.
      createDecoderModule: (config = {}) =>
        factory({
          ...config,
          locateFile: (file: string) =>
            file.endsWith('.wasm') ? wasmUrl : new URL(file, scriptUrl).href,
        }),
    },
  };
}

/** Inject the decoder once, then reuse it for every asset. */
export function dracoModules(): Promise<DracoModules> {
  const already = globalFactory();
  if (already) return Promise.resolve(wrap(already));

  pending ??= new Promise<DracoModules>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = scriptUrl;
    script.async = true;
    script.onload = () => {
      const factory = globalFactory();
      if (!factory) {
        reject(new Error(`${scriptUrl} did not define DracoDecoderModule`));
        return;
      }
      resolve(wrap(factory));
    };
    script.onerror = () => reject(new Error(`Could not load ${scriptUrl}`));
    document.head.append(script);
  });

  return pending;
}

/**
 * Point loaders.gl at the local decoder.
 *
 * `worker` and `modules` are core options, so they are not part of the glTF
 * loader's typed options — they are set once, globally, instead of being passed
 * to every `load()` call. Both apps only ever load glTF.
 */
export function configureDraco(): Promise<void> {
  dracoReady ??= dracoModules().then((modules) => {
    setLoaderOptions({ worker: false, modules });
  });
  return dracoReady;
}

let dracoReady: Promise<void> | undefined;

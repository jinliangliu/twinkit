/**
 * Draco decoder, served from the app's own origin.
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
 *
 * This package has no base URL of its own: the app states where its public
 * directory lives (Vite's `import.meta.env.BASE_URL`) the first time it loads
 * an asset, and the same directory is used for the rest of the session.
 */
import { setLoaderOptions } from '@loaders.gl/core';

type DecoderFactory = (config: Record<string, unknown>) => Promise<unknown>;

interface DracoModules {
  /** loaders.gl treats this as a bag of libraries keyed by name. */
  [name: string]: unknown;
  draco3d: { createDecoderModule: (config?: Record<string, unknown>) => Promise<unknown> };
}

let ready: Promise<void> | undefined;

function globalFactory(): DecoderFactory | undefined {
  return (globalThis as { DracoDecoderModule?: DecoderFactory }).DracoDecoderModule;
}

function wrap(factory: DecoderFactory, scriptUrl: string, wasmUrl: string): DracoModules {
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

function loadDecoder(baseUrl: string): Promise<DracoModules> {
  const scriptUrl = new URL(`${baseUrl}draco/draco_wasm_wrapper.js`, document.baseURI).href;
  const wasmUrl = new URL(`${baseUrl}draco/draco_decoder.wasm`, document.baseURI).href;

  const already = globalFactory();
  if (already) return Promise.resolve(wrap(already, scriptUrl, wasmUrl));

  return new Promise<DracoModules>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = scriptUrl;
    script.async = true;
    script.onload = () => {
      const factory = globalFactory();
      if (!factory) {
        reject(new Error(`${scriptUrl} did not define DracoDecoderModule`));
        return;
      }
      resolve(wrap(factory, scriptUrl, wasmUrl));
    };
    script.onerror = () => reject(new Error(`Could not load ${scriptUrl}`));
    document.head.append(script);
  });
}

/**
 * Point loaders.gl at the local decoder, once per page.
 *
 * `worker` and `modules` are core options, so they are not part of the glTF
 * loader's typed options — they are set once, globally, instead of being passed
 * to every `load()` call. Both apps only ever load glTF.
 *
 * @param baseUrl The app's public directory, with a trailing slash (`/` for a
 * page served from the domain root).
 */
export function configureDraco(baseUrl = '/'): Promise<void> {
  ready ??= loadDecoder(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).then((modules) => {
    setLoaderOptions({ worker: false, modules });
  });
  return ready;
}

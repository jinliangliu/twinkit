/**
 * Rendering backend selection.
 *
 * TwinKit targets WebGPU. luma.gl 9 ships a WebGPU adapter and WGSL glTF
 * materials, so the viewport can run on it without a second renderer. WebGL2
 * stays as a fallback for browsers that cannot expose WebGPU — a locked-down
 * plant desktop, or the plain-HTTP deployment where `navigator.gpu` is absent
 * because the page is not a secure context.
 *
 * `?backend=webgl` forces the fallback, which is how the two paths are compared
 * without rebuilding.
 */
import { luma, type Device } from '@luma.gl/core';
import { webgpuAdapter } from '@luma.gl/webgpu';
import { webgl2Adapter } from '@luma.gl/webgl';

export type Backend = 'webgpu' | 'webgl2';

export interface RenderDevice {
  device: Device;
  backend: Backend;
}

/**
 * Create the device and its canvas inside `container`.
 *
 * No size is given on purpose. A canvas luma.gl sizes itself gets that size as
 * an inline style and then ignores its container; left unsized it fills the
 * container, and luma.gl's own observer keeps the drawing buffer in step with
 * the container's device-pixel size.
 */
export async function createRenderDevice(container: HTMLElement): Promise<RenderDevice> {
  const forced = new URLSearchParams(window.location.search).get('backend');
  const preferWebGPU = forced !== 'webgl';
  const adapters = preferWebGPU ? [webgpuAdapter, webgl2Adapter] : [webgl2Adapter];

  try {
    const device = await luma.createDevice({
      adapters,
      createCanvasContext: { container, width: undefined, height: undefined },
    });
    return { device, backend: device.info.type === 'webgpu' ? 'webgpu' : 'webgl2' };
  } catch (error) {
    if (!preferWebGPU) throw error;

    // A webgpu adapter can exist and still fail device creation (driver
    // blocklist, headless GPU process). Clear the half-created canvas before
    // retrying, or the second context has nothing to attach to.
    container.replaceChildren();
    const device = await luma.createDevice({
      adapters: [webgl2Adapter],
      createCanvasContext: { container, width: undefined, height: undefined },
    });
    return { device, backend: 'webgl2' };
  }
}

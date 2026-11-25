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

export async function createRenderDevice(
  container: HTMLElement,
  width: number,
  height: number,
): Promise<RenderDevice> {
  const forced = new URLSearchParams(window.location.search).get('backend');
  const preferWebGPU = forced !== 'webgl';
  const adapters = preferWebGPU ? [webgpuAdapter, webgl2Adapter] : [webgl2Adapter];

  try {
    const device = await luma.createDevice({
      adapters,
      createCanvasContext: { container, width, height },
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
      createCanvasContext: { container, width, height },
    });
    return { device, backend: 'webgl2' };
  }
}

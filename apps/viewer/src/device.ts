/**
 * Rendering backend selection.
 *
 * Same policy as Studio: WebGPU first, WebGL2 as the fallback for browsers
 * that do not expose `navigator.gpu`. `?backend=webgl` forces the fallback.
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
    container.replaceChildren();
    const device = await luma.createDevice({
      adapters: [webgl2Adapter],
      createCanvasContext: { container, width, height },
    });
    return { device, backend: 'webgl2' };
  }
}

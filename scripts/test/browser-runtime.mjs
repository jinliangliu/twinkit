/**
 * One browser launch policy for the tests.
 *
 * A workstation can point at an installed Edge; CI installs Playwright's own
 * Chromium. The GPU flags ask for software WebGPU where no adapter exists, so
 * a headless runner exercises the same code path instead of silently dropping
 * to CPU before the first assertion.
 */
import { chromium } from 'playwright-core';

export function launchBrowser() {
  const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  const channel = process.env.PLAYWRIGHT_CHANNEL;
  return chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : channel ? { channel } : {}),
    args: [
      '--enable-unsafe-webgpu',
      '--enable-unsafe-swiftshader',
      '--use-gl=angle',
      '--use-angle=swiftshader',
    ],
  });
}

/**
 * One browser launch policy for the tests.
 *
 * A workstation can point at an installed Edge; CI installs Playwright's own
 * Chromium. The GPU flags ask for software WebGPU where no adapter exists, so
 * a headless runner exercises the same code path instead of silently dropping
 * to CPU before the first assertion.
 */
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';

const WINDOWS_EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

export function launchBrowser(options = {}) {
  const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH
    ?? (process.platform === 'win32' && existsSync(WINDOWS_EDGE) ? WINDOWS_EDGE : undefined);
  const channel = process.env.PLAYWRIGHT_CHANNEL;
  const args = [
    '--enable-unsafe-webgpu',
    '--enable-unsafe-swiftshader',
    '--use-gl=angle',
    process.env.QA_NATIVE_GPU === '1' ? '--use-angle=default' : '--use-angle=swiftshader',
    ...(options.args ?? []),
  ];
  return chromium.launch({
    headless: true,
    ...(channel ? { channel } : executablePath ? { executablePath } : {}),
    args,
  });
}

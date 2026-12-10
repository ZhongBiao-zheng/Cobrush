// Chromium startup switches and host-resolver tuning for the desktop shell.
// Switch A (backgrounding / timer-throttling disable) is intentionally omitted to preserve battery
// and thermal budgets when the window is occluded or minimized.
import os from 'node:os';

const DISK_CACHE_BYTES = String(256 * 1024 * 1024);
const MAX_DECODED_IMAGE_MB = '512';
const V8_JS_FLAGS = '--max-old-space-size=4096 --max-semi-space-size=64';

function clampRasterThreads(cpuCount) {
  const half = Math.floor((Number.isFinite(cpuCount) && cpuCount > 0 ? cpuCount : 4) / 2);
  return String(Math.min(8, Math.max(4, half)));
}

function mergeFeatures(existing, additions) {
  const seen = new Set(
    String(existing || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );
  for (const feature of additions) seen.add(feature);
  return [...seen].join(',');
}

/**
 * Must run before `app.whenReady()`.
 * Applies low-risk GPU/canvas/cache/WebGPU defaults, V8 heap tuning (Switch B), and AsyncDns (Switch C).
 */
export function applyChromiumPerfBeforeReady(
  app,
  {
    env = process.env,
    platform = process.platform,
    arch = process.arch,
    cpuCount = os.cpus().length,
  } = {},
) {
  if (env.COBRUSH_DISABLE_CHROMIUM_PERF === '1') return false;
  const cmd = app?.commandLine;
  if (!cmd?.appendSwitch) return false;

  cmd.appendSwitch('disk-cache-size', DISK_CACHE_BYTES);
  cmd.appendSwitch('enable-gpu-rasterization');
  cmd.appendSwitch('enable-zero-copy');
  cmd.appendSwitch('enable-native-gpu-memory-buffers');
  cmd.appendSwitch('num-raster-threads', clampRasterThreads(cpuCount));
  cmd.appendSwitch('max-decoded-image-size-mb', MAX_DECODED_IMAGE_MB);
  // Switch B: raise V8 heap ceiling for large canvas / PSD / PhotoCraft sessions.
  cmd.appendSwitch('js-flags', V8_JS_FLAGS);

  const features = ['CanvasOopRasterization', 'Accelerated2dCanvas', 'AsyncDns'];
  if (platform === 'darwin') {
    cmd.appendSwitch('enable-unsafe-webgpu');
    features.push('WebGPU', 'WebGPUService');
    if (arch === 'arm64') {
      cmd.appendSwitch('use-angle', 'metal');
      features.push('Metal');
    }
  }

  const existingFeatures = typeof cmd.getSwitchValue === 'function'
    ? cmd.getSwitchValue('enable-features')
    : '';
  cmd.appendSwitch('enable-features', mergeFeatures(existingFeatures, features));
  return true;
}

/**
 * Must run after `app.whenReady()`.
 * Disables spellchecker overhead and configures local/built-in DNS without DoH stall (Switch C).
 */
export function applyChromiumPerfAfterReady(app, ses, { env = process.env, log = () => {} } = {}) {
  if (env.COBRUSH_DISABLE_CHROMIUM_PERF === '1') return false;
  if (typeof ses?.setSpellCheckerEnabled === 'function') {
    try {
      ses.setSpellCheckerEnabled(false);
    } catch (error) {
      log(`spellchecker disable skipped: ${error.message}`);
    }
  }
  if (typeof app?.configureHostResolver === 'function') {
    try {
      const maybePromise = app.configureHostResolver({
        enableBuiltInResolver: true,
        enableHappyEyeballs: true,
        secureDnsMode: 'off',
      });
      if (typeof maybePromise?.catch === 'function') {
        maybePromise.catch((error) => log(`host resolver tuning skipped: ${error.message}`));
      }
    } catch (error) {
      log(`host resolver tuning skipped: ${error.message}`);
    }
  }
  return true;
}

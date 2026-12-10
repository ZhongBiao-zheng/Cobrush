import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyChromiumPerfAfterReady, applyChromiumPerfBeforeReady,
} from '../src/chromium-perf.mjs';

function fakeApp(initialFeatures = '') {
  const switches = new Map();
  if (initialFeatures) switches.set('enable-features', initialFeatures);
  let resolverConfig = null;
  return {
    switches,
    get resolverConfig() { return resolverConfig; },
    commandLine: {
      appendSwitch(name, value = '') {
        switches.set(name, value);
      },
      getSwitchValue(name) {
        return switches.get(name) ?? '';
      },
    },
    configureHostResolver(config) {
      resolverConfig = config;
      return Promise.resolve();
    },
  };
}

test('applyChromiumPerfBeforeReady applies defaults + Switch B + Switch C and omits Switch A', () => {
  const app = fakeApp('ExistingFeature');
  const applied = applyChromiumPerfBeforeReady(app, {
    env: {},
    platform: 'darwin',
    arch: 'arm64',
    cpuCount: 12,
  });
  assert.equal(applied, true);
  assert.equal(app.switches.get('disk-cache-size'), String(256 * 1024 * 1024));
  assert.equal(app.switches.get('enable-gpu-rasterization'), '');
  assert.equal(app.switches.get('enable-zero-copy'), '');
  assert.equal(app.switches.get('enable-native-gpu-memory-buffers'), '');
  assert.equal(app.switches.get('num-raster-threads'), '6');
  assert.equal(app.switches.get('max-decoded-image-size-mb'), '512');
  assert.equal(app.switches.get('js-flags'), '--max-old-space-size=4096 --max-semi-space-size=64');
  assert.equal(app.switches.get('enable-unsafe-webgpu'), '');
  assert.equal(app.switches.get('use-angle'), 'metal');

  const features = new Set(app.switches.get('enable-features').split(','));
  for (const required of ['ExistingFeature', 'CanvasOopRasterization', 'Accelerated2dCanvas', 'AsyncDns', 'WebGPU', 'WebGPUService', 'Metal']) {
    assert.ok(features.has(required), `missing feature ${required}`);
  }

  // Switch A must stay disabled.
  assert.equal(app.switches.has('disable-renderer-backgrounding'), false);
  assert.equal(app.switches.has('disable-backgrounding-occluded-windows'), false);
  assert.equal(app.switches.has('disable-background-timer-throttling'), false);
});

test('applyChromiumPerfBeforeReady skips macOS-only switches on Windows and respects opt-out env', () => {
  const winApp = fakeApp();
  applyChromiumPerfBeforeReady(winApp, {
    env: {},
    platform: 'win32',
    arch: 'x64',
    cpuCount: 2,
  });
  assert.equal(winApp.switches.get('num-raster-threads'), '4');
  assert.equal(winApp.switches.has('enable-unsafe-webgpu'), false);
  assert.equal(winApp.switches.has('use-angle'), false);
  assert.equal(winApp.switches.get('enable-features').includes('Metal'), false);

  const disabledApp = fakeApp();
  assert.equal(
    applyChromiumPerfBeforeReady(disabledApp, { env: { COBRUSH_DISABLE_CHROMIUM_PERF: '1' } }),
    false,
  );
  assert.equal(disabledApp.switches.size, 0);
});

test('applyChromiumPerfAfterReady disables spellchecker and turns off DoH (Switch C)', () => {
  const app = fakeApp();
  let spellchecker = true;
  const ses = { setSpellCheckerEnabled(enabled) { spellchecker = enabled; } };
  assert.equal(applyChromiumPerfAfterReady(app, ses, { env: {} }), true);
  assert.equal(spellchecker, false);
  assert.deepEqual(app.resolverConfig, {
    enableBuiltInResolver: true,
    enableHappyEyeballs: true,
    secureDnsMode: 'off',
  });
});

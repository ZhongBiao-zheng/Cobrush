import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  allowedNavigation, externalAllowed, isBuiltinToolUrl, isFocusedToolUrl,
  isServerUrl, isToolsWorkspaceUrl, shouldYieldDesktopShortcut, trustedSender,
} from '../src/security.mjs';
import { buildMenuTemplate } from '../src/menu-template.mjs';

const LOCAL = path.resolve('/Applications/Cobrush.app/Contents/Resources/app.asar/ui/index.html');
const localUrl = (query = '') => `${pathToFileURL(LOCAL)}${query}`;
const SERVER = 'http://127.0.0.1:5174';

test('only the loopback Cobrush page and the bundled page are navigable', () => {
  assert.ok(isServerUrl(`${SERVER}/canvas`));
  assert.ok(allowedNavigation(`${SERVER}/`, LOCAL));
  assert.ok(allowedNavigation(localUrl('?error=start&name=Cobrush'), LOCAL));
  for (const url of [
    'http://localhost:5174/', 'https://127.0.0.1:5174/', 'http://127.0.0.1/', 'http://127.0.0.2:5174/',
    'https://example.com/', `${pathToFileURL('/etc/passwd')}`, 'data:text/html,x', 'javascript:alert(1)', 'about:blank',
  ]) {
    assert.ok(!allowedNavigation(url, LOCAL), url);
  }
});

test('only web and mail links go to the system browser', () => {
  assert.ok(externalAllowed('https://example.com/'));
  assert.ok(externalAllowed('mailto:a@example.com'));
  assert.ok(!externalAllowed('file:///etc/passwd'));
  assert.ok(!externalAllowed('smb://host/share'));
  assert.ok(!externalAllowed('not a url'));
});

test('IPC is trusted only from the main frame showing the expected page', () => {
  const mainFrame = { url: `${SERVER}/studio` };
  const context = { serverOrigin: SERVER, localPagePath: LOCAL };
  assert.ok(trustedSender(mainFrame, mainFrame, 'page', context));
  // A plugin iframe (srcdoc, opaque origin) is never the main frame.
  const iframe = { url: 'about:srcdoc' };
  assert.ok(!trustedSender(iframe, mainFrame, 'page', context));
  // Another port (an older instance, another local service) or host.
  for (const url of ['http://127.0.0.1:5175/', 'http://localhost:5174/', 'https://example.com/']) {
    const frame = { url };
    assert.ok(!trustedSender(frame, frame, 'page', context), url);
  }
  // No server shown yet: page channels are closed.
  assert.ok(!trustedSender(mainFrame, mainFrame, 'page', { ...context, serverOrigin: null }));
  // The server page cannot use the loading page's channels, and the other way round.
  assert.ok(!trustedSender(mainFrame, mainFrame, 'local', context));
  const loading = { url: localUrl('?stage=first') };
  assert.ok(trustedSender(loading, loading, 'local', context));
  assert.ok(!trustedSender(loading, loading, 'page', context));
  const otherFile = { url: `${pathToFileURL('/tmp/index.html')}` };
  assert.ok(!trustedSender(otherFile, otherFile, 'local', context));
  assert.ok(!trustedSender(null, mainFrame, 'page', context));
  assert.ok(!trustedSender(mainFrame, mainFrame, 'other', context));
});

test('only same-origin /builtin-tools/ frames match isBuiltinToolUrl and /tools matches isToolsWorkspaceUrl', () => {
  assert.ok(isBuiltinToolUrl(`${SERVER}/builtin-tools/photocraft/`, SERVER));
  assert.ok(isBuiltinToolUrl(`${SERVER}/builtin-tools/photocraft/?webgl`, SERVER));
  assert.ok(!isBuiltinToolUrl(`${SERVER}/api/plugins/foo/package/index.html`, SERVER));
  assert.ok(!isBuiltinToolUrl('http://127.0.0.1:5175/builtin-tools/photocraft/', SERVER));
  assert.ok(!isBuiltinToolUrl('https://example.com/builtin-tools/photocraft/', SERVER));
  assert.ok(!isBuiltinToolUrl('about:srcdoc', SERVER));

  assert.ok(isToolsWorkspaceUrl(`${SERVER}/tools`, SERVER));
  assert.ok(isToolsWorkspaceUrl(`${SERVER}/tools/photocraft`, SERVER));
  assert.ok(!isToolsWorkspaceUrl(`${SERVER}/settings/tools`, SERVER));
  assert.ok(!isToolsWorkspaceUrl(`${SERVER}/canvas/abc`, SERVER));

  assert.ok(!isFocusedToolUrl(`${SERVER}/tools`, SERVER));
  assert.ok(!isFocusedToolUrl(`${SERVER}/tools/`, SERVER));
  assert.ok(isFocusedToolUrl(`${SERVER}/tools/photocraft`, SERVER));
  assert.ok(!isFocusedToolUrl(`${SERVER}/canvas/abc`, SERVER));
});

test('desktop shell yields conflicting shortcuts only inside focused tool routes and restores them on leave', () => {
  for (const action of ['settings', 'reload', 'actualSize', 'closeWindow']) {
    assert.ok(shouldYieldDesktopShortcut(`${SERVER}/tools/photocraft`, SERVER, action), action);
    assert.ok(!shouldYieldDesktopShortcut(`${SERVER}/tools`, SERVER, action), `${action} on catalog`);
    assert.ok(!shouldYieldDesktopShortcut(`${SERVER}/canvas/abc`, SERVER, action), `${action} on canvas`);
  }
  assert.ok(!shouldYieldDesktopShortcut(`${SERVER}/tools/photocraft`, SERVER, 'quit'));

  const noop = () => {};
  const actions = { settings: noop, reload: noop, actualSize: noop, closeWindow: noop, openLog: noop, quit: noop };
  const collectAccelerators = (template) => Object.fromEntries(
    template.flatMap((group) => (group.submenu || []).filter((i) => i.label).map((i) => [i.label, i.accelerator ?? null])),
  );

  const normal = collectAccelerators(buildMenuTemplate('Cobrush', actions, { yieldToolShortcuts: false }));
  assert.equal(normal['设置…'], 'CmdOrCtrl+,');
  assert.equal(normal['重新载入'], 'CmdOrCtrl+R');
  assert.equal(normal['实际大小'], 'CmdOrCtrl+0');
  assert.equal(normal['关闭窗口'], 'CmdOrCtrl+W');
  assert.equal(normal['退出 Cobrush'], 'CmdOrCtrl+Q');

  const yielded = collectAccelerators(buildMenuTemplate('Cobrush', actions, { yieldToolShortcuts: true }));
  assert.equal(yielded['设置…'], null);
  assert.equal(yielded['重新载入'], null);
  assert.equal(yielded['实际大小'], null);
  assert.equal(yielded['关闭窗口'], null);
  assert.equal(yielded['退出 Cobrush'], 'CmdOrCtrl+Q');
});

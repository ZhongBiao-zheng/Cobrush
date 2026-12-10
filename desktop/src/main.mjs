// Desktop shell: a window, a tray icon and the viewer-server's lifetime. No business logic.
// Behaviour contract: docs/contracts/desktop-shell.md.
import {
  app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, powerMonitor, screen, session, shell, Tray,
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  applyChromiumPerfAfterReady, applyChromiumPerfBeforeReady,
} from './chromium-perf.mjs';
import {
  checkImported, downloadRuntime, plannedSources, readRelease,
} from './download.mjs';
import { bundlesToNotice, markNoticed } from './earlier-app.mjs';
import { createFileDrag } from './file-drag.mjs';
import { buildMenu } from './menu.mjs';
import { securityProbe } from './probe.mjs';
import * as rt from './runtime.mjs';
import {
  clearDownloadDir, downloadTarget, saveDownloadDir, usableFolder,
} from './storage.mjs';
import {
  allowedNavigation, externalAllowed, isBuiltinToolUrl, isFocusedToolUrl,
  isServerUrl, shouldYieldDesktopShortcut, trustedSender,
} from './security.mjs';
import { unpackRuntime } from './unpack.mjs';
import { initialBounds, MIN_SIZE, saveBounds } from './window-state.mjs';

const { log } = rt;
const PROBE_INTERVAL = 3000;
/** About nine seconds without an answer before the window reports a stopped server. */
const FAILED_PROBES_BEFORE_ERROR = 3;
/** At most one automatic restart of a stopped server in this window. */
const AUTO_RESTART_WINDOW = 10 * 60_000;
/** Extra time for a first start after the launcher's own 8 s check has given up. */
const SLOW_START_GRACE = 30_000;
const SMOKE_TIMEOUT = 180_000;
const DOWNLOAD_EVENT = 'atelier:download-saved';
const NAVIGATE_EVENT = 'atelier:navigate';
/** --background / --foreground in web/src/styles/tokens.css. */
const BACKGROUND = { dark: '#0A0A0B', light: '#F2F2F3' };
const FOREGROUND = { dark: '#EDEDEF', light: '#0A0A0B' };
/** Traffic lights centred in the page's 80 px top bar (lg:h-20). */
const TRAFFIC_LIGHTS = { x: 20, y: 33 };
/** Height of the Windows caption buttons drawn over the page's top-right corner (system standard). */
const CAPTION_HEIGHT = 40;
/**
 * Transparent: the buttons are drawn over whatever the page shows there, so a dialog's dimming
 * layer or the canvas runs under them too. Only the symbols follow the theme.
 */
const CAPTION_BACKGROUND = '#00000000';
const ARGS = process.argv.slice(1);
/** Ask the running instance to go through its normal quit flow. */
const QUIT_REQUEST = ARGS.includes('--quit');
const SMOKE = process.env.ATELIER_SMOKE === '1';
const MAC = process.platform === 'darwin';
const LOCAL_PAGE = path.join(app.getAppPath(), 'ui', 'index.html');
const PRELOAD = path.join(app.getAppPath(), 'src', 'preload.cjs');
const TRAY_TEMPLATE = path.join(app.getAppPath(), 'stage', 'icons', 'trayTemplate.png');
const TRAY_ICON = path.join(process.resourcesPath, 'icon.ico');
/** Where the runtime is downloaded from (src/viewer_server/release_sources.json, staged by `pnpm stage`). */
const RELEASE_FILE = path.join(app.getAppPath(), 'stage', 'release_sources.json');
const PLATFORM = MAC ? 'macos-arm64' : 'windows-x64';
/** The runtime this build goes with (scripts/build_desktop.py): downloaded on first start, checked against it. */
const RUNTIME_INFO = path.join(app.getAppPath(), 'stage', 'runtime.json');

const localData = rt.localDataDir();
const parent = rt.runtimeParent(localData);
// Chromium profile (cookies, localStorage, single-instance lock) at a fixed place: renaming the
// product keeps it, and on Windows it stays out of the roaming profile.
const profile = path.join(localData, rt.APP_DIR, 'desktop');
app.setPath('userData', profile);
applyChromiumPerfBeforeReady(app);

const state = {
  win: null,
  tray: null,
  runtime: null,
  /** Fixed for the server this shell attached to (see Runtime.stop). */
  dataRoot: null,
  /** Server the window currently shows; null while the bundled page is up. */
  shown: null,
  currentUrl: null,
  booting: false,
  quitting: false,
  /** Last automatic restart after the server stopped (watchdog). */
  autoRestartedAt: 0,
  /** Shut down / log out / session end: quit without asking, never hold up the system. */
  systemEnding: false,
  /** Set once a runtime was unpacked by this launch (a first start). */
  unpacked: false,
  progressAt: 0,
  /** The runtime download in progress: its AbortController and the last progress. */
  download: null,
  downloadAt: 0,
  /** Aborts the unpack in progress (tar or the unzip workers) when the app quits. */
  unpack: null,
};

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const describe = (server) => `{ port: ${server.port}, instance: ${server.instance}${server.version ? `, version: ${server.version}` : ''} }`;
const serverUrl = (server) => `http://127.0.0.1:${server.port}/`;
const theme = () => rt.savedTheme(parent) ?? 'dark';

function failure(kind, detail = '') {
  return Object.assign(new Error(detail), { kind, detail });
}

function exitNow(code) {
  state.quitting = true;
  app.exit(code);
}

function showMain() {
  const { win } = state;
  if (!win) return;
  if (win.isMinimized()) win.restore();
  // A smoke run must not take focus from whoever is using the machine.
  if (SMOKE) {
    win.showInactive();
    return;
  }
  win.show();
  win.focus();
}

function localUrl(query = {}) {
  const url = pathToFileURL(LOCAL_PAGE);
  url.searchParams.set('name', app.getName());
  url.searchParams.set('theme', theme());
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url.toString();
}

/** The server page is always reloaded: after an in-app update it is a new instance on the same URL. */
function navigate(url, server = null) {
  state.shown = server;
  if (!server && state.currentUrl === url) return;
  state.currentUrl = url;
  log(`navigate ${url}`);
  state.win?.loadURL(url).catch((error) => log(`load failed ${url}: ${error.message}`));
}

function showError(kind, detail = '') {
  navigate(localUrl(detail ? { error: kind, detail } : { error: kind }));
  if (SMOKE) {
    log(`smoke: failed: ${kind} ${detail}`);
    exitNow(1);
  }
}

function openExternal(url) {
  if (!externalAllowed(url)) {
    log(`refused to open ${url}`);
    return;
  }
  log(`open externally: ${url}`);
  shell.openExternal(url).catch((error) => log(`open externally failed: ${error.message}`));
}

function openLog() {
  const file = state.dataRoot
    ? path.join(state.dataRoot, '.runtime', 'server.log')
    : path.join(parent, 'shell.log');
  shell.openPath(file).then((error) => { if (error) log(`open log failed: ${error}`); });
}

/** A documented event the Atelier page may listen to (docs/contracts/desktop-shell.md). */
function dispatch(event, detail) {
  if (!state.shown || !state.win) return;
  const code = `window.dispatchEvent(new CustomEvent(${JSON.stringify(event)}, { detail: ${JSON.stringify(detail)} }))`;
  state.win.webContents.mainFrame.executeJavaScript(code).catch(() => {});
}

/** Unpacking progress is pushed to the loading page, at most every 100 ms. */
function pushProgress(done, total) {
  if (!state.unpacked) {
    state.unpacked = true;
    navigate(localUrl({ stage: 'preparing' }));
  }
  const now = Date.now();
  if (now - state.progressAt < 100) return;
  state.progressAt = now;
  state.win?.webContents
    .executeJavaScript(`window.atelierProgress && window.atelierProgress(${done}, ${total})`)
    .catch(() => {});
}

/** Download progress for the loading page, at most every 200 ms. */
function pushDownload(done, total) {
  if (state.download) Object.assign(state.download, { done, total });
  const now = Date.now();
  if (done < total && now - state.downloadAt < 200) return;
  state.downloadAt = now;
  state.win?.webContents
    .executeJavaScript(`window.atelierDownload && window.atelierDownload(${done}, ${total})`)
    .catch(() => {});
}

const downloadSessions = {};
/** CNB is tried without any proxy first; everything else goes through the system proxy. */
function fetchFor(proxy) {
  if (!downloadSessions[proxy]) {
    const ses = session.fromPartition(`atelier-download-${proxy}`);
    downloadSessions[proxy] = ses.setProxy({ mode: proxy === 'direct' ? 'direct' : 'system' }).then(() => ses);
  }
  return async (url, options) => (await downloadSessions[proxy]).fetch(url, options);
}

/** Unpacks into the runtime root; quitting meanwhile stops it (see quit). */
async function unpack(archive) {
  const controller = new AbortController();
  state.unpack = controller;
  try {
    return await unpackRuntime(parent, archive, pushProgress, controller.signal);
  } finally {
    state.unpack = null;
  }
}

/** The downloaded release archive into the runtime root, then the archive is removed. */
async function unpackArchive(file, version) {
  const root = await unpack({ file, version });
  fs.rmSync(file, { force: true });
  return root;
}

/**
 * Downloads this shell's runtime and unpacks it. Cancelling raises `paused`; the loading page then
 * offers to resume (boot again, continuing the partial file) or to import a file instead.
 */
async function downloadAndUnpack(info) {
  const release = readRelease(RELEASE_FILE);
  const { version, sha256 } = info;
  const controller = new AbortController();
  state.download = { controller, done: 0, total: 0 };
  navigate(localUrl({ stage: 'download' }));
  const started = Date.now();
  try {
    const file = await downloadRuntime({
      release, version, platform: PLATFORM, sha256, dir: path.join(parent, 'download'),
      sources: plannedSources(release), fetchFor, onProgress: pushDownload, signal: controller.signal,
      onSource: (source) => log(`download ${version} from ${source.id} (${source.proxy})`),
    });
    const seconds = (Date.now() - started) / 1000;
    const bytes = fs.statSync(file).size;
    log(`downloaded ${path.basename(file)}: ${bytes} bytes in ${seconds.toFixed(1)} s (${(bytes / 1024 ** 2 / seconds).toFixed(1)} MB/s)`);
    return await unpackArchive(file, version);
  } catch (error) {
    if (error.kind === 'cancelled') {
      log('download paused');
      const { done, total } = state.download;
      throw Object.assign(failure('paused'), { done, total });
    }
    if (error.failures) for (const f of error.failures) log(`download failed at ${f.source} (${f.proxy}): ${f.kind} ${f.message}`);
    log(`download failed: ${error.kind || ''} ${error.message}`);
    if (error.kind === 'disk' && error.need) throw failure('download', `磁盘空间不足，还需 ${Math.ceil(error.need / 1024 ** 2)} MB`);
    throw failure('download', error.kind ? error.message : '网络连接失败');
  } finally {
    state.download = null;
  }
}

function cancelDownload() {
  state.download?.controller.abort();
}

/** A runtime archive the user downloaded in a browser. Nothing changes unless it checks out. */
async function importRuntime() {
  if (state.booting) return;
  const info = rt.readRuntimeInfo(RUNTIME_INFO);
  if (!info) return;
  const release = readRelease(RELEASE_FILE);
  const { version, sha256 } = info;
  const ext = release.archive_ext[PLATFORM].replace(/^\./, '').split('.').pop();
  const { canceled, filePaths } = await dialog.showOpenDialog(state.win, {
    properties: ['openFile'], filters: [{ name: '运行包', extensions: [ext] }],
  });
  if (canceled || !filePaths[0]) return;
  state.booting = true;
  try {
    const file = await checkImported(filePaths[0], { release, version, platform: PLATFORM, sha256 });
    log(`importing ${file}`);
    await unpack({ file, version });
  } catch (error) {
    log(`import failed: ${error.message}`);
    showError('download', error.message);
    return;
  } finally {
    state.booting = false;
  }
  boot();
}

async function confirm(title, message, ok) {
  showMain();
  const { response } = await dialog.showMessageBox(state.win, {
    type: 'warning', title, message, buttons: [ok, '取消'], defaultId: 1, cancelId: 1, noLink: true,
  });
  return response === 0;
}

function workMessage(work, action) {
  return work === null
    ? `无法确认是否有任务正在进行，${action}会中断进行中的任务。`
    : `还有 ${work} 项任务正在进行，${action}会中断它们。`;
}

/**
 * Before the runtime is replaced: stop the server this shell started from it, asking first while
 * work is in flight. False when the user keeps it running.
 */
async function releaseRuntime(root) {
  const old = new rt.Runtime(root);
  const dataRoot = rt.readConfiguredDataRoot() || await old.dataRoot().catch(() => null);
  const server = dataRoot && await rt.verifiedServer(dataRoot);
  if (!server || !rt.isOwned(dataRoot, server)) return true;
  const work = await rt.activeWork(dataRoot, server);
  const ask = work !== 0 && !SMOKE;
  if (ask && !(await confirm(app.getName(), workMessage(work, '更新运行环境'), '仍然更新'))) {
    return false;
  }
  await old.stop(dataRoot).catch((error) => log(`stop failed: ${error.message}`));
  rt.clearOwned(dataRoot);
  return true;
}

async function prepareRuntime() {
  if (state.runtime) return state.runtime;
  let root = rt.runtimeRoot(parent);
  if (!process.env.ATELIER_RUNTIME_ROOT) {
    const info = rt.readRuntimeInfo(RUNTIME_INFO);
    if (!info) throw failure('install');
    log(`runtime for this build: ${info.file} build=${info.build}`);
    try {
      rt.repairBundlePointers(root);
    } catch (error) {
      log(`bundle pointer recovery stopped: ${error.message}`);
      throw failure('start', '运行包指针未能恢复，请查看日志后重试');
    }
    const reason = rt.replacementReason(root, info);
    if (reason) log(`runtime replacement: ${reason}`);
    if (reason && fs.existsSync(path.join(root, 'updates', 'pending.json'))) {
      throw failure('start', '运行包尚有更新事务，请稍后重试');
    }
    if (reason === 'too-old') throw failure('install', '已有的运行环境比本安装包新，请安装新版 Cobrush');
    if (reason === 'missing' || (reason && await releaseRuntime(root))) {
      root = await downloadAndUnpack(info);
    } else if (reason) {
      log('runtime replacement postponed');
    }
  }
  log(`runtime current=${rt.meetsContract(root)}`);
  state.runtime = new rt.Runtime(root);
  return state.runtime;
}

async function waitForServer(dataRoot) {
  const started = Date.now();
  const backoff = [50, 75, 100, 150, 200, 300, 500];
  let step = 0;
  while (Date.now() - started <= SLOW_START_GRACE) {
    const server = await rt.verifiedServer(dataRoot);
    if (server) return server;
    await delay(backoff[Math.min(step, backoff.length - 1)]);
    step += 1;
  }
  return null;
}

/** Attach to the recorded server, or start one through the fixed launcher. */
async function boot() {
  if (state.booting) return;
  state.booting = true;
  try {
    const runtime = await prepareRuntime();
    // A runtime unpacked just now still has to pass the system's first-load checks.
    navigate(localUrl(state.unpacked ? { stage: 'first' } : {}));
    let dataRoot;
    try {
      dataRoot = rt.readConfiguredDataRoot();
    } catch {
      dataRoot = await runtime.dataRoot().catch((error) => { throw failure('start', error.message); });
    }
    let server = await rt.verifiedServer(dataRoot);
    if (server) {
      const owned = rt.isOwned(dataRoot, server);
      log(`attached to ${describe(server)}, owned=${owned}`);
      const bundled = rt.installed(runtime.root) ? rt.runtimeVersion(runtime.root) : null;
      if (!owned && server.version && bundled && server.version !== bundled) {
        log(`attached external server version ${server.version} differs from bundled runtime ${bundled}`);
      }
    } else {
      let reason = '';
      // The launcher reports the data root it started with (first start writes the config).
      dataRoot = await runtime.start().catch((error) => { reason = error.message; return dataRoot; });
      // The launcher gives up after 8 s, but a freshly unpacked runtime waits on the system's
      // first-load check of every native library: wait for the record instead of failing.
      server = await waitForServer(dataRoot);
      if (!server) {
        log('no verified server after the grace period');
        throw failure('start', reason);
      }
      rt.markOwned(dataRoot, server);
      log(`started ${describe(server)}`);
    }
    state.dataRoot = dataRoot;
    navigate(serverUrl(server), server);
  } catch (error) {
    if (error.kind === 'paused') {
      const { done = 0, total = 0 } = error;
      navigate(localUrl({ stage: 'paused', done, total }));
      return;
    }
    if (!error.kind) log(`boot failed: ${error.stack || error.message}`);
    showError(error.kind || 'start', error.kind ? error.detail : '');
  } finally {
    state.booting = false;
  }
}

function watchdog() {
  let failures = 0;
  let busy = false;
  setInterval(async () => {
    const { shown, dataRoot, runtime } = state;
    if (busy || state.quitting || !shown || !dataRoot) return;
    busy = true;
    try {
      const server = await rt.verifiedServer(dataRoot);
      if (state.shown !== shown || state.quitting) return;
      if (server && rt.sameServer(server, shown)) {
        failures = 0;
      } else if (server) {
        // Restarted elsewhere (in-app update, another launcher): follow the record.
        failures = 0;
        log(`server moved ${describe(shown)} -> ${describe(server)}`);
        // An update restarts our server as a new instance; it is still ours to stop.
        if (rt.isOwned(dataRoot, shown)) rt.markOwned(dataRoot, server);
        navigate(serverUrl(server), server);
      } else if (runtime?.updateInProgress(dataRoot)) {
        failures = 0;
      } else if (await followDataRoot(runtime, dataRoot, shown)) {
        // 下一轮按新目录照常处理：服务换了实例就跟过去，正在更新就等。
        failures = 0;
      } else {
        failures += 1;
        log(`status probe failed (${failures})`);
        if (failures >= FAILED_PROBES_BEFORE_ERROR) {
          failures = 0;
          // A server this shell started gets one automatic restart (per AUTO_RESTART_WINDOW);
          // the error page only appears when that also fails or it keeps stopping.
          const now = Date.now();
          if (rt.isOwned(dataRoot, shown) && now - state.autoRestartedAt > AUTO_RESTART_WINDOW) {
            state.autoRestartedAt = now;
            log('server stopped; restarting it once');
            boot();
          } else {
            showError('stopped');
          }
        }
      }
    } finally {
      busy = false;
    }
  }, PROBE_INTERVAL);
}

/**
 * 设置 → 存储换了数据目录：服务把运行记录（含 shell-owned）交接到新目录，旧目录那份只在同一个服务活着时
 * 有效。服务在新目录重启后（应用内更新等）旧记录失效：按启动器重新解析数据目录，只在新目录的 shell-owned
 * 记着本外壳正在显示的实例（交接证据）时才改看新目录；外部改了指针、或那是别人的服务，都不跟。
 */
async function followDataRoot(runtime, dataRoot, shown) {
  if (!runtime || !shown) return false;
  const current = await runtime.dataRoot().catch(() => null);
  if (!current || path.resolve(current) === path.resolve(dataRoot)) return false;
  if (!rt.isOwned(current, shown)) {
    log(`data root changed ${dataRoot} -> ${current} without a hand-over; not following`);
    return false;
  }
  log(`data root changed ${dataRoot} -> ${current}`);
  state.dataRoot = current;
  return true;
}

/** Stop the server only if this shell started it; ask first while work is in flight. */
async function quit() {
  if (state.quitting) return;
  state.quitting = true;
  saveBounds(parent, state.win);
  // A download or unpack still running would keep the process alive after exit.
  state.download?.controller.abort();
  state.unpack?.abort();
  const { runtime, shown } = state;
  let { dataRoot } = state;
  if (runtime && dataRoot) {
    let server = await rt.verifiedServer(dataRoot);
    // 换过数据目录、服务已在新目录重启而看门狗还没跟上：先跟过去，否则会漏停服务。
    if (!server && await followDataRoot(runtime, dataRoot, shown)) {
      dataRoot = state.dataRoot;
      server = await rt.verifiedServer(dataRoot);
    }
    // 服务换了实例（更新重启）但还是本外壳的：所有权跟着走，与看门狗的「server moved」一致。
    if (server && shown && !rt.sameServer(server, shown) && rt.isOwned(dataRoot, shown)) rt.markOwned(dataRoot, server);
    if (server && rt.isOwned(dataRoot, server)) {
      const work = await rt.activeWork(dataRoot, server);
      const ask = work !== 0 && !SMOKE && !state.systemEnding;
      if (ask && !(await confirm(`退出 ${app.getName()}`, workMessage(work, '退出'), '仍然退出'))) {
        state.quitting = false;
        return;
      }
      await runtime.stop(dataRoot).catch((error) => log(`stop failed: ${error.message}`));
      rt.clearOwned(dataRoot);
    } else if (server) {
      log('server was not started by this shell; leaving it running');
    }
  }
  app.exit(0);
}

/** The system is going down: stop the server this shell started, without a question. */
function endSession(reason) {
  log(`system ending (${reason}): quitting without confirmation`);
  state.systemEnding = true;
  quit();
}

function setTheme(value) {
  if (value !== 'light' && value !== 'dark') return;
  if (rt.savedTheme(parent) === value) return;
  rt.saveTheme(parent, value);
  log(`theme ${value}`);
  const { win } = state;
  if (!win) return;
  win.setBackgroundColor(BACKGROUND[value]);
  if (!MAC) win.setTitleBarOverlay({ color: CAPTION_BACKGROUND, symbolColor: FOREGROUND[value], height: CAPTION_HEIGHT });
}

/** IPC from the pages, each checked against the sender frame first (src/security.mjs). */
function trusted(channel, event, kind) {
  const context = {
    serverOrigin: state.shown ? `http://127.0.0.1:${state.shown.port}` : null,
    localPagePath: LOCAL_PAGE,
  };
  if (trustedSender(event.senderFrame, state.win?.webContents.mainFrame, kind, context)) return true;
  log(`ignored ${channel} from ${event.senderFrame?.url ?? 'unknown frame'}`);
  return false;
}

function listen(channel, kind, handler) {
  ipcMain.on(channel, (event, ...args) => {
    if (!trusted(channel, event, kind)) return;
    handler(...args);
  });
}

/** Same check for the calls that answer (`ipcRenderer.invoke`); an untrusted sender gets null. */
function answer(channel, kind, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!trusted(channel, event, kind)) return null;
    return handler(...args);
  });
}

function webPreferences() {
  return {
    preload: PRELOAD,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    nodeIntegrationInSubFrames: false,
    webviewTag: false,
    spellcheck: false,
    navigateOnDragDrop: false,
    devTools: process.env.ATELIER_DEVTOOLS === '1',
    // The page leaves room for the window controls (DESKTOP_CONTRACT 2, guaranteed by prepareRuntime).
    additionalArguments: ['--atelier-titlebar=overlay'],
  };
}

const EDIT_MENU = [
  { role: 'cut', label: '剪切' },
  { role: 'copy', label: '拷贝' },
  { role: 'paste', label: '粘贴' },
  { type: 'separator' },
  { role: 'selectAll', label: '全选' },
];

/** URLs whose next download is a 图片另存为: will-download lets the system save dialog pick the place. */
const saveAsPending = new Set();

function saveImageAs(win, url) {
  saveAsPending.add(url);
  win.webContents.downloadURL(url);
}

/** No web context menu, except the edit items in text fields, on selected text and on images. */
function contextMenu(win, params) {
  if (params.isEditable) {
    const flags = params.editFlags;
    const enabled = { cut: flags.canCut, copy: flags.canCopy, paste: flags.canPaste, selectAll: flags.canSelectAll };
    Menu.buildFromTemplate(EDIT_MENU.map((item) => (item.role ? { ...item, enabled: enabled[item.role] } : item)))
      .popup({ window: win });
  } else if (params.mediaType === 'image' && params.srcURL) {
    const { x, y, srcURL } = params;
    Menu.buildFromTemplate([
      { label: '复制图片', click: () => win.webContents.copyImageAt(x, y) },
      { label: '图片另存为…', click: () => saveImageAs(win, srcURL) },
    ]).popup({ window: win });
  } else if (params.selectionText) {
    Menu.buildFromTemplate([{ role: 'copy', label: '拷贝' }]).popup({ window: win });
  }
}

/**
 * Files this shell saved to 下载, by the id sent with the download event. The page only ever passes
 * an id back (打开所在文件夹), never a path.
 */
const savedDownloads = new Map();
const SAVED_DOWNLOADS_KEPT = 50;
let downloadCount = 0;

function rememberDownload(file) {
  downloadCount += 1;
  const id = String(downloadCount);
  savedDownloads.set(id, file);
  if (savedDownloads.size > SAVED_DOWNLOADS_KEPT) savedDownloads.delete(savedDownloads.keys().next().value);
  return id;
}

function showDownload(id) {
  const file = typeof id === 'string' ? savedDownloads.get(id) : undefined;
  if (!file) return;
  if (fs.existsSync(file)) shell.showItemInFolder(file);
  else shell.openPath(path.dirname(file)).then((error) => { if (error) log(`open folder failed: ${error}`); });
}

/** 下载按钮拖到其他应用：页面交来的内容写成临时文件（src/file-drag.mjs）后交给系统拖动，图标用缩略图。 */
let fileDrag = null;

async function dragIcon(file) {
  const thumbnail = await nativeImage.createThumbnailFromPath(file, { width: 128, height: 128 }).catch(() => null);
  if (thumbnail && !thumbnail.isEmpty()) return thumbnail;
  return app.getFileIcon(file, { size: 'normal' });
}

async function startFileDrag(request) {
  const win = state.win;
  if (!win || !fileDrag) return;
  try {
    const file = await fileDrag.write(request);
    win.webContents.startDrag({ file, icon: await dragIcon(file) });
  } catch (error) {
    log(`drag failed: ${error.message}`);
  }
}

function openSettings() {
  showMain();
  dispatch(NAVIGATE_EVENT, { path: '/settings/providers' });
}

function currentServerOrigin() {
  return state.shown ? `http://127.0.0.1:${state.shown.port}` : null;
}

function inFocusedTool(url = state.win?.webContents.getURL()) {
  return isFocusedToolUrl(url, currentServerOrigin());
}

function syncMacMenuForUrl(url = state.win?.webContents.getURL()) {
  if (!MAC) return;
  const yieldToolShortcuts = inFocusedTool(url);
  if (state.menuYieldingTools === yieldToolShortcuts) return;
  state.menuYieldingTools = yieldToolShortcuts;
  applyMacMenu(yieldToolShortcuts);
}

/** Windows has no menu bar: the menu's shortcuts are handled here. */
function windowsShortcut(event, input) {
  if (input.type !== 'keyDown' || input.alt || input.meta) return;
  const key = input.key.toLowerCase();
  const url = state.win?.webContents.getURL();
  const origin = currentServerOrigin();
  if (input.control && key === ',') {
    if (shouldYieldDesktopShortcut(url, origin, 'settings')) return;
    openSettings();
  } else if (key === 'f5' || (input.control && key === 'r')) {
    if (shouldYieldDesktopShortcut(url, origin, 'reload')) return;
    state.win?.webContents.reload();
  } else if (input.control && key === '0') {
    if (shouldYieldDesktopShortcut(url, origin, 'actualSize')) return;
    state.win?.webContents.setZoomLevel(0);
  } else if (key === 'f11') {
    state.win?.setFullScreen(!state.win.isFullScreen());
  } else {
    return;
  }
  event.preventDefault();
}

function guardNavigation(event, url) {
  const target = event.url ?? url;
  if (allowedNavigation(target, LOCAL_PAGE)) return;
  event.preventDefault();
  openExternal(target);
}

function createWindow() {
  const current = theme();
  const { bounds, maximized } = initialBounds(parent, screen);
  log('title bar overlay=true');
  const win = new BrowserWindow({
    ...bounds,
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    title: app.getName(),
    backgroundColor: BACKGROUND[current],
    show: false,
    titleBarStyle: 'hidden',
    ...(MAC
      ? { trafficLightPosition: TRAFFIC_LIGHTS }
      : { titleBarOverlay: { color: CAPTION_BACKGROUND, symbolColor: FOREGROUND[current], height: CAPTION_HEIGHT } }),
    webPreferences: webPreferences(),
  });
  state.win = win;
  if (bounds.x === undefined) win.center();
  if (maximized) win.maximize();
  if (SMOKE) win.showInactive();
  else win.show();
  const wc = win.webContents;
  wc.on('did-finish-load', () => log(`page loaded ${wc.getURL()}`));
  wc.on('will-navigate', guardNavigation);
  wc.on('will-redirect', guardNavigation);
  // Backstop: about:blank (and anything else the renderer commits without asking) never reaches
  // will-navigate. If the main frame lands somewhere unlisted, go back to the expected page.
  wc.on('did-navigate', (_event, url) => {
    if (allowedNavigation(url, LOCAL_PAGE)) {
      syncMacMenuForUrl(url);
      return;
    }
    log(`left the allowed pages (${url.slice(0, 120)}); going back`);
    state.currentUrl = null;
    navigate(state.shown ? serverUrl(state.shown) : localUrl(), state.shown);
  });
  wc.on('did-navigate-in-page', (_event, url) => {
    syncMacMenuForUrl(url);
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (allowedNavigation(url, LOCAL_PAGE)) log(`blocked same-host new window ${url}`);
    else openExternal(url);
    return { action: 'deny' };
  });
  wc.on('context-menu', (_event, params) => contextMenu(win, params));
  if (!MAC) wc.on('before-input-event', windowsShortcut);
  wc.on('render-process-gone', (_event, details) => {
    const exitCode = Number.isInteger(details.exitCode) ? ` (exit ${details.exitCode})` : '';
    log(`page process gone: ${details.reason}${exitCode}`);
    if (!state.quitting) wc.reload();
  });
  // Windows: the user is logging off or shutting down.
  win.on('session-end', () => endSession('session-end'));
  win.on('close', (event) => {
    if (state.quitting) return;
    // Closing keeps the server, running jobs and agent connections alive in the tray.
    event.preventDefault();
    saveBounds(parent, win);
    win.hide();
  });
  // The loading page from the first frame, in the remembered theme.
  navigate(localUrl());
}

function createTray() {
  const name = app.getName();
  let icon;
  if (MAC) {
    // The bare glyph as a template image (scripts/build_tray_icon.py), drawn 18 pt tall from a 3x render.
    icon = nativeImage.createFromBuffer(fs.readFileSync(TRAY_TEMPLATE), { scaleFactor: 3 });
    icon.setTemplateImage(true);
  } else {
    icon = nativeImage.createFromPath(TRAY_ICON);
  }
  const tray = new Tray(icon);
  tray.setToolTip(name);
  const menu = Menu.buildFromTemplate([
    { label: `显示 ${name}`, click: showMain },
    ...(MAC ? [] : [{ label: '查看日志', click: openLog }]),
    { label: `退出 ${name}`, click: () => { quit(); } },
  ]);
  if (MAC) {
    tray.setContextMenu(menu);
  } else {
    tray.on('click', showMain);
    tray.on('right-click', () => tray.popUpContextMenu(menu));
  }
  state.tray = tray;
}

function setupSession() {
  const ses = session.defaultSession;
  const allowed = new Set(['clipboard-sanitized-write', 'fullscreen']);
  const serverOrigin = currentServerOrigin;
  const permitted = (permission, origin, isMainFrame, requestingUrl) => {
    let requested = null;
    try { requested = new URL(requestingUrl || origin).origin; } catch { /* opaque */ }
    if (!allowed.has(permission) || requested === null || requested !== serverOrigin()) return false;
    if (isMainFrame !== false) return true;
    return isBuiltinToolUrl(requestingUrl || origin, serverOrigin());
  };
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const ok = permitted(permission, details.requestingUrl, details.isMainFrame, details.requestingUrl);
    if (!ok) log(`denied permission ${permission} for ${details.requestingUrl}`);
    callback(ok);
  });
  ses.setPermissionCheckHandler((_wc, permission, origin, details) => permitted(
    permission, origin, details?.isMainFrame, details?.requestingUrl || origin,
  ));
  ses.on('will-download', (_event, item) => {
    const { dir } = downloadTarget(profile, systemDownloads());
    const url = item.getURLChain()[0] ?? item.getURL();
    if (saveAsPending.delete(url)) {
      // No save path set: Electron asks with the system save dialog; cancelling it cancels the download.
      const name = rt.imageFileName(url, item.getFilename());
      item.setSaveDialogOptions({ title: '图片另存为', defaultPath: path.join(dir, name) });
      log(`save as ${url.slice(0, 200)} (${name})`);
      item.once('done', (_e, result) => log(`save as finished ${item.getSavePath()} ${result}`));
      return;
    }
    const target = rt.uniqueDownloadPath(dir, item.getFilename());
    item.setSavePath(target);
    log(`download ${item.getURL().slice(0, 200)} -> ${target}`);
    item.once('done', (_e, result) => {
      log(`download finished ${target} ${result}`);
      if (result === 'completed') {
        dispatch(DOWNLOAD_EVENT, { name: path.basename(target), id: rememberDownload(target), folder: path.basename(dir) });
      }
    });
  });
}

/** 系统的「下载」文件夹：下载目录没改过或改过的那个不能用时存这里。 */
function systemDownloads() {
  return MAC ? path.join(process.env.HOME || app.getPath('home'), 'Downloads') : app.getPath('downloads');
}

/** 设置 → 存储（docs/contracts/desktop-shell.md「存储」）：外壳这边的状态。 */
async function storageInfo() {
  const target = downloadTarget(profile, systemDownloads());
  const cacheBytes = await session.defaultSession.getCacheSize().catch(() => null);
  return {
    downloadDir: target.dir, downloadDirCustom: target.custom, downloadDirMissing: target.missing, cacheBytes,
  };
}

async function pickFolder(title, defaultPath) {
  const { canceled, filePaths } = await dialog.showOpenDialog(state.win, {
    title, defaultPath, buttonLabel: '选择', properties: ['openDirectory', 'createDirectory'],
  });
  return canceled || !filePaths[0] ? null : filePaths[0];
}

async function chooseDownloadDir() {
  const picked = await pickFolder('选择下载目录', downloadTarget(profile, systemDownloads()).dir);
  if (picked) {
    if (!usableFolder(picked)) throw new Error('这个文件夹不能写入，请换一个');
    saveDownloadDir(profile, picked);
    log(`download folder ${picked}`);
  }
  return storageInfo();
}

/** 网页缓存、着色器、Service Worker 与 Cache Storage；不动 localStorage / IndexedDB / Cookie（页面的会话与偏好）。 */
async function clearShellCache() {
  const ses = session.defaultSession;
  const before = await ses.getCacheSize().catch(() => 0);
  await ses.clearCache();
  await ses.clearStorageData({ storages: ['shadercache', 'serviceworkers', 'cachestorage'] });
  log(`cleared shell cache (${before} bytes)`);
  return before;
}

/** 只打开数据目录、项目目录（按启动器解析的当前数据目录）或下载目录；页面只给种类，不给路径。 */
async function revealFolder(kind) {
  let dir = null;
  if (kind === 'downloads') {
    dir = downloadTarget(profile, systemDownloads()).dir;
  } else if (kind === 'data' || kind === 'projects') {
    const root = await state.runtime?.dataRoot().catch(() => null);
    dir = root && (kind === 'data' ? root : path.join(root, 'canvases'));
  }
  if (!dir || !usableFolder(dir)) return false;
  const error = await shell.openPath(dir);
  if (error) log(`open folder failed: ${error}`);
  return !error;
}

function applyMacMenu(yieldToolShortcuts) {
  Menu.setApplicationMenu(buildMenu(app.getName(), {
    settings: () => { if (!inFocusedTool()) openSettings(); },
    reload: () => { if (!inFocusedTool()) state.win?.webContents.reload(); },
    actualSize: () => { if (!inFocusedTool()) state.win?.webContents.setZoomLevel(0); },
    closeWindow: () => { if (!inFocusedTool()) state.win?.close(); },
    openLog,
    quit: () => { quit(); },
  }, { yieldToolShortcuts }));
}

function setupMenu() {
  if (!MAC) {
    Menu.setApplicationMenu(null);
    return;
  }
  app.setAboutPanelOptions({ applicationName: app.getName(), applicationVersion: app.getVersion(), version: '' });
  state.menuYieldingTools = false;
  applyMacMenu(false);
}

function runSmoke() {
  // CI: boot, wait for the server page, check the shell interface, then the normal quit path.
  const started = Date.now();
  const timer = setInterval(async () => {
    if (!state.shown) {
      if (Date.now() - started > SMOKE_TIMEOUT) {
        clearInterval(timer);
        log('smoke: timed out waiting for the server');
        exitNow(2);
      }
      return;
    }
    clearInterval(timer);
    await delay(8000);
    const problems = await securityProbe(state.win, state.shown.port, webPreferences())
      .catch((error) => [`probe crashed: ${error.message}`]);
    if (problems.length) {
      log(`security probe: failed: ${problems.join('; ')}`);
      exitNow(1);
      return;
    }
    log('security probe: ok');
    log('smoke: page shown, quitting');
    quit();
  }, 500);
}

/** macOS: once, point at an old Atelier.app left in Applications (desktop/src/earlier-app.mjs). */
async function noticeEarlierApp() {
  const userData = app.getPath('userData');
  const bundles = bundlesToNotice({
    userData, name: app.getName(), exe: app.getPath('exe'), home: app.getPath('home'),
  });
  if (!bundles.length) return;
  markNoticed(userData, bundles);
  log(`earlier app found: ${bundles.join(', ')}`);
  const { response } = await dialog.showMessageBox(state.win, {
    type: 'info',
    title: app.getName(),
    message: '「应用程序」里还有旧版 Atelier',
    detail: `${app.getName()} 是 Atelier 的新名字，作品与设置照常保留。旧版可以移到废纸篓。`,
    buttons: ['在访达中显示', '好'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (response === 0) shell.showItemInFolder(bundles[0]);
}

/** Same id as the installer's shortcuts (electron-builder appId, passed in as build metadata). */
function appUserModelId() {
  try {
    return JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8')).atelierAppId || null;
  } catch {
    return null;
  }
}

function start() {
  log(`${app.getName()} ${app.getVersion()} starting`);
  // Smoke runs on a developer's Mac: no Dock icon, never activated.
  if (SMOKE && MAC) app.setActivationPolicy('accessory');
  const appId = MAC ? null : appUserModelId();
  if (appId) app.setAppUserModelId(appId);
  setupSession();
  applyChromiumPerfAfterReady(app, session.defaultSession, { log });
  fileDrag = createFileDrag({ root: path.join(app.getPath('temp'), 'Cobrush-drag'), log });
  fileDrag.clear();
  setupMenu();
  listen('atelier:set-theme', 'page', setTheme);
  listen('atelier:retry', 'local', () => { boot(); });
  listen('atelier:open-log', 'local', openLog);
  listen('atelier:page-open-log', 'page', openLog);
  listen('atelier:show-download', 'page', showDownload);
  listen('atelier:start-drag', 'page', (request) => { startFileDrag(request); });
  answer('atelier:storage', 'page', storageInfo);
  answer('atelier:choose-folder', 'page', (title) => pickFolder(title || '选择文件夹'));
  answer('atelier:choose-download-dir', 'page', chooseDownloadDir);
  answer('atelier:reset-download-dir', 'page', () => { clearDownloadDir(profile); return storageInfo(); });
  answer('atelier:clear-cache', 'page', clearShellCache);
  answer('atelier:reveal-folder', 'page', revealFolder);
  listen('atelier:cancel', 'local', cancelDownload);
  listen('atelier:resume', 'local', () => { boot(); });
  listen('atelier:import', 'local', () => { importRuntime(); });
  createWindow();
  createTray();
  if (MAC && !SMOKE) noticeEarlierApp().catch((error) => log(`earlier app notice: ${error.message}`));
  // macOS: shut down, restart or log out. preventDefault asks the system to wait for the quit.
  powerMonitor.on('shutdown', (event) => {
    event.preventDefault();
    endSession('shutdown');
  });
  boot();
  watchdog();
  if (SMOKE) runSmoke();
}

if (!app.requestSingleInstanceLock()) {
  // The running instance received our arguments (second-instance), --quit included.
  app.exit(0);
} else if (QUIT_REQUEST) {
  // Nothing is running, so there is nothing to quit.
  app.exit(0);
} else {
  app.on('second-instance', (_event, argv) => {
    if (argv.includes('--quit')) {
      log('quit requested by another launch');
      quit();
    } else {
      showMain();
    }
  });
  // ⌘Q, the app menu, the Dock and the tray all go through the same quit flow.
  app.on('before-quit', (event) => {
    if (state.quitting) return;
    event.preventDefault();
    quit();
  });
  app.on('activate', showMain);
  app.whenReady().then(start);
}

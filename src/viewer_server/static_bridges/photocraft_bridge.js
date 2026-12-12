/* Cobrush <-> PhotoCraft same-origin host bridge (theme sync, preference seeding, file handoff & export capture). */
(function () {
  'use strict';

  var ORIGIN = window.location.origin;
  var THEME_STORAGE_KEY = 'cobrush:photocraft-theme-v1';
  var PREFS_SEED_KEY = 'cobrush:photocraft-prefs-v2';

  function applyThemePayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.themeJson === 'string' && payload.themeJson.length > 0) {
      window.__cobrushInitialTheme = {
        dark: Boolean(payload.dark),
        themeJson: payload.themeJson,
      };
    }
    var root = document.documentElement;
    if (!root) return;
    if (typeof payload.dark === 'boolean') {
      root.dataset.cobrushMode = payload.dark ? 'dark' : 'light';
    }
    if (payload.cssVars && typeof payload.cssVars === 'object') {
      var keys = Object.keys(payload.cssVars);
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var val = payload.cssVars[key];
        if (typeof val === 'string' && key.indexOf('--cobrush-') === 0) {
          root.style.setProperty(key, val);
        }
      }
    }
  }

  // 0. Synchronously hydrate Cobrush theme tokens BEFORE WASM & first paint to prevent dark-grey flash.
  (function hydrateInitialTheme() {
    try {
      if (
        window.parent &&
        window.parent !== window &&
        typeof window.parent.__cobrushBuildPhotoCraftTheme === 'function'
      ) {
        applyThemePayload(window.parent.__cobrushBuildPhotoCraftTheme());
        return;
      }
    } catch (err) {
      // Cross-origin or parent not mounted yet: fall back to sessionStorage cache.
    }
    try {
      var cached = window.sessionStorage.getItem(THEME_STORAGE_KEY);
      if (cached) {
        applyThemePayload(JSON.parse(cached));
      }
    } catch (err) {
      // Ignore storage access errors in restricted frames.
    }
  })();

  // 1. Pre-seed Cobrush defaults before PhotoCraft reads localStorage:
  //    Simplified Chinese UI, hairline canvas border, and direct-to-workspace launch (skip welcome screen).
  try {
    var raw = window.localStorage.getItem('photocraft.preferences');
    var prefs = raw ? JSON.parse(raw) : {};
    if (!prefs || typeof prefs !== 'object') prefs = {};
    if (!prefs.interface || typeof prefs.interface !== 'object') prefs.interface = {};
    if (!prefs.general || typeof prefs.general !== 'object') prefs.general = {};

    var dirtyPrefs = false;
    if (!prefs.interface.language) {
      prefs.interface.language = 'zh-hans';
      dirtyPrefs = true;
    }
    if (!prefs.interface.canvasBorder) {
      prefs.interface.canvasBorder = 'line';
      dirtyPrefs = true;
    }

    var seededV2 = window.localStorage.getItem(PREFS_SEED_KEY) === '1';
    if (!seededV2) {
      prefs.general.autoShowHomeScreen = false;
      prefs.general.automaticallyCheckUpdates = false;
      window.localStorage.setItem(PREFS_SEED_KEY, '1');
      dirtyPrefs = true;
    }

    if (dirtyPrefs) {
      window.localStorage.setItem('photocraft.preferences', JSON.stringify(prefs));
    }
  } catch (err) {
    console.warn('[cobrush-photocraft-bridge] failed to seed preferences:', err);
  }

  function localizeBootChrome() {
    var loading = document.getElementById('photocraft_loading');
    if (loading) {
      var paragraphs = loading.querySelectorAll('p');
      if (paragraphs.length > 0 && /Loading PhotoCraft/i.test(paragraphs[0].textContent || '')) {
        paragraphs[0].textContent = 'PhotoCraft 加载中…';
      }
      var stalled = document.getElementById('photocraft_stalled');
      if (stalled && /taking longer than usual/i.test(stalled.textContent || '')) {
        stalled.innerHTML = '加载时间较长，可尝试 <a href="">重新加载</a> 或在左侧菜单切换 WebGL2 兼容模式。';
      }
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', localizeBootChrome, { once: true });
  } else {
    localizeBootChrome();
  }

  function postToHost(payload, transfer) {
    if (!window.parent || window.parent === window) return;
    try {
      if (transfer && transfer.length) {
        window.parent.postMessage(payload, ORIGIN, transfer);
      } else {
        window.parent.postMessage(payload, ORIGIN);
      }
    } catch (err) {
      console.warn('[cobrush-photocraft-bridge] postMessage failed:', err);
    }
  }

  // 2. Intercept Blob URL creation and <a download> click for outbound exports.
  var blobMap = new Map();
  var origCreateObjectURL = URL.createObjectURL.bind(URL);
  var origRevokeObjectURL = URL.revokeObjectURL.bind(URL);

  URL.createObjectURL = function (obj) {
    var url = origCreateObjectURL(obj);
    if (obj instanceof Blob) {
      blobMap.set(url, obj);
    }
    return url;
  };

  URL.revokeObjectURL = function (url) {
    window.setTimeout(function () {
      blobMap.delete(url);
    }, 15000);
    return origRevokeObjectURL(url);
  };

  var interceptExports = true;
  var origAnchorClick = HTMLAnchorElement.prototype.click;

  HTMLAnchorElement.prototype.click = function () {
    var downloadName = this.getAttribute('download');
    var href = this.getAttribute('href') || '';
    if (downloadName && href.indexOf('blob:') === 0 && blobMap.has(href)) {
      var blob = blobMap.get(href);
      blob.arrayBuffer().then(function (buf) {
        postToHost(
          {
            type: 'photocraft:export',
            name: downloadName,
            mime: blob.type || 'application/octet-stream',
            size: buf.byteLength,
            bytes: buf,
          },
          [buf]
        );
      });
      if (interceptExports) {
        return;
      }
    }
    return origAnchorClick.apply(this, arguments);
  };

  // 3. Inbound host commands: theme sync, export intercept, open/place file on canvas.
  var isReady = false;
  var pendingFiles = [];

  function dispatchFileToCanvas(msg) {
    var canvas = document.getElementById('photocraft_canvas');
    if (!canvas) {
      postToHost({
        type: 'photocraft:ack',
        requestId: msg.requestId || null,
        ok: false,
        error: 'missing photocraft_canvas',
      });
      return;
    }
    var payloadBytes = msg.bytes;
    var file = new File([payloadBytes], msg.name || 'image.png', {
      type: msg.mime || 'application/octet-stream',
    });

    // Workaround for PhotoCraft v0.24.4 double-drop bug (upstream #10100):
    // both craft::files::seen (on_begin_pass) and WebShell::logic read
    // input.raw.dropped_files in the same frame and call file.arrayBuffer().
    var origArrayBuffer = Blob.prototype.arrayBuffer;
    var readCalls = 0;
    var firstTimer = null;
    var pendingFirstReject = null;
    function takeBytes() {
      var out = payloadBytes;
      payloadBytes = null;
      return out ? Promise.resolve(out) : origArrayBuffer.call(file);
    }
    var dedupedArrayBuffer = function () {
      readCalls += 1;
      if (readCalls === 1) {
        return new Promise(function (resolve, reject) {
          pendingFirstReject = reject;
          firstTimer = window.setTimeout(function () {
            firstTimer = null;
            if (readCalls === 1) {
              pendingFirstReject = null;
              takeBytes().then(resolve, reject);
            }
          }, 16);
        });
      }
      if (readCalls === 2 && pendingFirstReject) {
        if (firstTimer !== null) {
          window.clearTimeout(firstTimer);
          firstTimer = null;
        }
        var cancelFirst = pendingFirstReject;
        pendingFirstReject = null;
        cancelFirst(new DOMException('Deduplicated concurrent drop read', 'AbortError'));
        return takeBytes();
      }
      return Promise.reject(new DOMException('Duplicate drop read suppressed', 'AbortError'));
    };
    file.arrayBuffer = dedupedArrayBuffer;

    var dt = new DataTransfer();
    dt.items.add(file);
    if (dt.files && dt.files[0] && dt.files[0] !== file) {
      dt.files[0].arrayBuffer = dedupedArrayBuffer;
    }
    var rect = canvas.getBoundingClientRect();
    var isPlace = msg.mode === 'place';
    var clientX = isPlace ? rect.left + rect.width / 2 : rect.left + 8;
    var clientY = isPlace ? rect.top + rect.height / 2 : rect.top + 8;

    var dragOver = new DragEvent('dragover', {
      bubbles: false,
      cancelable: true,
      dataTransfer: dt,
      clientX: clientX,
      clientY: clientY,
    });
    canvas.dispatchEvent(dragOver);

    var drop = new DragEvent('drop', {
      bubbles: false,
      cancelable: true,
      dataTransfer: dt,
      clientX: clientX,
      clientY: clientY,
    });
    canvas.dispatchEvent(drop);

    postToHost({
      type: 'photocraft:ack',
      requestId: msg.requestId || null,
      ok: true,
      mode: isPlace ? 'place' : 'open',
      name: msg.name || 'image.png',
    });
  }

  window.addEventListener('message', function (ev) {
    if (ev.origin !== ORIGIN || ev.source !== window.parent) return;
    var msg = ev.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'cobrush:set-theme') {
      applyThemePayload(msg);
      return;
    }
    if (msg.type === 'cobrush:set-intercept') {
      interceptExports = Boolean(msg.enabled);
      return;
    }
    if (msg.type === 'cobrush:focus-canvas') {
      var targetCanvas = document.getElementById('photocraft_canvas');
      if (targetCanvas) {
        if (!targetCanvas.hasAttribute('tabindex')) {
          targetCanvas.setAttribute('tabindex', '0');
        }
        targetCanvas.focus({ preventScroll: true });
      }
      return;
    }
    if (msg.type === 'cobrush:open-file') {
      if (!isReady) {
        pendingFiles.push(msg);
      } else {
        dispatchFileToCanvas(msg);
      }
    }
  });

  // 4. Lifecycle notifications: ready & stopped/crash.
  //    Document count & unsaved state are broadcast authoritatively by PhotoCraft WebShell
  //    via `photocraft:session-state` (no heuristic pointerdown/keydown dirty guessing).
  function watchStopped() {
    var stopped = document.getElementById('photocraft_stopped');
    if (!stopped || typeof MutationObserver === 'undefined') return;
    var notifyIfStopped = function () {
      if (!stopped.hasAttribute('hidden')) {
        var detailEl = document.getElementById('photocraft_stopped_detail');
        postToHost({
          type: 'photocraft:stopped',
          detail: detailEl ? detailEl.textContent || '' : '',
        });
      }
    };
    var observer = new MutationObserver(notifyIfStopped);
    observer.observe(stopped, { attributes: true, attributeFilter: ['hidden'] });
    notifyIfStopped();
  }

  // The bridge runs in <head>. Wait for the loading node to be parsed before watching its removal.
  function watchReady() {
    var observer = new MutationObserver(notifyIfReady);
    function notifyIfReady() {
      if (document.getElementById('photocraft_loading')) return;
      observer.disconnect();
      isReady = true;
      watchStopped();
      postToHost({ type: 'photocraft:ready' });
      if (pendingFiles.length > 0) {
        var queued = pendingFiles.slice();
        pendingFiles.length = 0;
        window.setTimeout(function () {
          for (var i = 0; i < queued.length; i++) {
            dispatchFileToCanvas(queued[i]);
          }
        }, 250);
      }
    }
    observer.observe(document.body, { childList: true, subtree: true });
    notifyIfReady();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', watchReady, { once: true });
  } else {
    watchReady();
  }

  // 5. Tier B Web shortcut guard: prevent browser-default actions (Save Page, Open File,
  //    Bookmark, Find Next, Downloads, Reload, Browser Zoom, Print) on editor chords without
  //    blocking event propagation to PhotoCraft or interfering with native clipboard events.
  var TIER_B_MOD_KEYS = {
    s: true,
    o: true,
    d: true,
    g: true,
    j: true,
    e: true,
    r: true,
    '0': true,
    '=': true,
    '+': true,
    '-': true,
    _: true,
    i: true,
    u: true,
    m: true,
    p: true,
  };
  window.addEventListener(
    'keydown',
    function (ev) {
      if (!(ev.metaKey || ev.ctrlKey) || ev.altKey) return;
      var target = ev.target;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      var key = (ev.key || '').toLowerCase();
      if (TIER_B_MOD_KEYS[key]) {
        ev.preventDefault();
      }
    },
    false
  );
})();

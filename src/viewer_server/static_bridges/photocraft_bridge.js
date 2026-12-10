/* Cobrush <-> PhotoCraft same-origin host bridge (Phase 1, zero Rust fork). */
(function () {
  'use strict';

  var ORIGIN = window.location.origin;

  // 1. Pre-seed Simplified Chinese before PhotoCraft reads localStorage.
  try {
    var raw = window.localStorage.getItem('photocraft.preferences');
    var prefs = raw ? JSON.parse(raw) : {};
    if (!prefs || typeof prefs !== 'object') prefs = {};
    if (!prefs.interface || typeof prefs.interface !== 'object') prefs.interface = {};
    if (!prefs.interface.language) {
      prefs.interface.language = 'zh-hans';
      window.localStorage.setItem('photocraft.preferences', JSON.stringify(prefs));
    }
  } catch (err) {
    console.warn('[cobrush-photocraft-bridge] failed to seed language preference:', err);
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

  // 3. Inbound host commands: open as new document or place as layer on active canvas.
  var isReady = false;
  var activityReported = false;
  var pendingFiles = [];

  function reportActivity() {
    if (activityReported) return;
    activityReported = true;
    postToHost({ type: 'photocraft:activity' });
  }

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
    // Defer the 1st read by 1 frame tick: if a 2nd read arrives concurrently,
    // reject the 1st cleanly (craft::files::seen drops Err without UI alert)
    // and fulfill the 2nd (WebShell::logic, which honors listen_drag coords).
    // On future PhotoCraft builds that only read once, the 1st read resolves.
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
    // Drop outside document area opens a new document tab; center places as layer on active document.
    var isPlace = msg.mode === 'place';
    var clientX = isPlace ? rect.left + rect.width / 2 : rect.left + 8;
    var clientY = isPlace ? rect.top + rect.height / 2 : rect.top + 8;

    // Non-bubbling dispatch prevents hitting both canvas and ancestor listeners (which would duplicate layers).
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

    reportActivity();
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

    if (msg.type === 'cobrush:set-intercept') {
      interceptExports = Boolean(msg.enabled);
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

  // 4. Lifecycle notifications: ready, stopped/crash, first edit activity.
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

  var readyPoll = window.setInterval(function () {
    if (!document.getElementById('photocraft_loading')) {
      window.clearInterval(readyPoll);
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
  }, 150);

  window.addEventListener('pointerdown', function () {
    if (isReady) reportActivity();
  }, { passive: true });
  window.addEventListener('keydown', function () {
    if (isReady) reportActivity();
  }, { passive: true });
})();

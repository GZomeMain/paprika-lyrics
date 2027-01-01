'use strict';

const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');

const rootDir = path.resolve(__dirname, '..');

async function loadIpc() {
  const href = pathToFileURL(path.join(rootDir, 'frontend/src/ipc.js')).href;
  return import(href);
}

async function main() {
  console.log('=== TEST SUITE: Dual-Backend IPC Adapter (Rust wry + pywebview) ===');
  const ipcMod = await loadIpc();

  const origWindow = globalThis.window;
  try {
    // 1. None backend when window is absent or empty
    delete globalThis.window;
    assert.strictEqual(ipcMod.getHostBackend(), 'none');
    assert.strictEqual(ipcMod.callHost('minimize'), undefined);

    globalThis.window = {};
    assert.strictEqual(ipcMod.getHostBackend(), 'none');
    assert.strictEqual(ipcMod.callHost('toggle_playback'), undefined);
    console.log('[PASS] getHostBackend() returns "none" safely with no host');

    // 2. Python (pywebview) backend: detection, positional args, sync & async returns
    const pyCalls = [];
    globalThis.window = {
      pywebview: {
        api: {
          minimize: () => {
            pyCalls.push(['minimize']);
            return 'minimized';
          },
          save_latency: (trackKey, offsetMs) => {
            pyCalls.push(['save_latency', trackKey, offsetMs]);
            return Promise.resolve({ ok: true, trackKey, offsetMs });
          },
          resize_window: (w, h, dir) => {
            pyCalls.push(['resize_window', w, h, dir]);
            return true;
          },
        },
      },
    };
    assert.strictEqual(ipcMod.getHostBackend(), 'pywebview');
    assert.strictEqual(ipcMod.callHost('minimize'), 'minimized');
    assert.strictEqual(ipcMod.callHost('resize_window', 800, 600, 'se'), true);
    const pyAsync = await ipcMod.ipc.transport.saveLatency('trk-1', -45);
    assert.deepStrictEqual(pyAsync, { ok: true, trackKey: 'trk-1', offsetMs: -45 });
    assert.strictEqual(ipcMod.callHost('check_for_updates'), undefined);
    assert.deepStrictEqual(pyCalls, [
      ['minimize'],
      ['resize_window', 800, 600, 'se'],
      ['save_latency', 'trk-1', -45],
    ]);
    console.log('[PASS] pywebview backend preserves positional args & return values');

    // 3. Rust (wry) backend takes precedence over pywebview when both exist
    const posted = [];
    globalThis.window.ipc = {
      postMessage: (msg) => {
        posted.push(JSON.parse(msg));
      },
    };
    ipcMod.installRustIpcResolver(globalThis.window);
    assert.strictEqual(ipcMod.getHostBackend(), 'rust');
    assert.strictEqual(typeof globalThis.window.__paprikaIpcResolve, 'function');

    // 4. Positional args forwarding + out-of-order concurrent resolution
    const p1 = ipcMod.callHost('minimize');
    const p2 = ipcMod.callHost('save_latency', 'trk-99', 120);
    const p3 = ipcMod.ipc.providers.set({ order: ['unison'] }, true);

    assert.strictEqual(posted.length, 3);
    assert.strictEqual(ipcMod.getPendingIpcCount(), 3);
    assert.strictEqual(posted[0].method, 'minimize');
    assert.deepStrictEqual(posted[0].args, []);
    assert.strictEqual(posted[1].method, 'save_latency');
    assert.deepStrictEqual(posted[1].args, ['trk-99', 120]);
    assert.strictEqual(posted[2].method, 'set_provider_settings');
    assert.deepStrictEqual(posted[2].args, [{ order: ['unison'] }, true]);

    // Resolve out of order: p3, p1, then p2
    globalThis.window.__paprikaIpcResolve(posted[2].id, true, { saved: true });
    globalThis.window.__paprikaIpcResolve(posted[0].id, true, undefined);
    globalThis.window.__paprikaIpcResolve(posted[1].id, true, 'ok-99');

    assert.deepStrictEqual(await p3, { saved: true });
    assert.strictEqual(await p1, undefined);
    assert.strictEqual(await p2, 'ok-99');
    assert.strictEqual(ipcMod.getPendingIpcCount(), 0);
    console.log('[PASS] Rust wry backend forwards positional args & resolves out-of-order IDs');

    // 5. Unknown/duplicate resolve ID is ignored safely
    globalThis.window.__paprikaIpcResolve(999999, true, 'noop');
    globalThis.window.__paprikaIpcResolve(posted[0].id, false, 'late error');
    assert.strictEqual(ipcMod.getPendingIpcCount(), 0);

    // 6. Error rejection via ok=false
    const pErr = ipcMod.callHost('open_external_url', 'https://example.com');
    const errMsg = posted[posted.length - 1];
    globalThis.window.__paprikaIpcResolve(errMsg.id, false, 'blocked host');
    await assert.rejects(() => pErr, /blocked host/);
    assert.strictEqual(ipcMod.getPendingIpcCount(), 0);
    console.log('[PASS] Rust wry backend rejects cleanly on ok=false and ignores unknown IDs');

    // 7. Per-call timeout rejects and cleans up Map (interactive dialogs exempted)
    ipcMod.setIpcTimeoutMs(25);
    const pTimeout = ipcMod.callHost('get_update_status');
    assert.strictEqual(ipcMod.getPendingIpcCount(), 1);
    await assert.rejects(() => pTimeout, /IPC timeout for "get_update_status"/);
    assert.strictEqual(ipcMod.getPendingIpcCount(), 0);

    const pFontImport = ipcMod.callHost('font_import');
    const pTtmlImport = ipcMod.callHost('ttml_import');
    const fontMsg = posted[posted.length - 2];
    const ttmlMsg = posted[posted.length - 1];
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(ipcMod.getPendingIpcCount(), 2);
    globalThis.window.__paprikaIpcResolve(fontMsg.id, true, { count: 1 });
    globalThis.window.__paprikaIpcResolve(ttmlMsg.id, true, { ok: true });
    assert.deepStrictEqual(await pFontImport, { count: 1 });
    assert.deepStrictEqual(await pTtmlImport, { ok: true });
    assert.strictEqual(ipcMod.getPendingIpcCount(), 0);

    ipcMod.setIpcTimeoutMs(ipcMod.DEFAULT_IPC_TIMEOUT_MS);
    console.log('[PASS] Rust wry backend times out normally and exempts interactive dialogs');

    // 8. Synchronous postMessage throw cleans up pending Map and rejects
    globalThis.window.ipc = {
      postMessage: () => {
        throw new Error('webview closed');
      },
    };
    await assert.rejects(() => ipcMod.callHost('close'), /webview closed/);
    assert.strictEqual(ipcMod.getPendingIpcCount(), 0);
    console.log('[PASS] Synchronous postMessage failure cleans up pending Map');

    console.log('\n>>> ALL DUAL-BACKEND IPC ADAPTER TESTS PASSED! <<<');
  } finally {
    if (origWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = origWindow;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

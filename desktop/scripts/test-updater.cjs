const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { installUpdater, canSelfUpdate, shortError } = require('../updater.cjs');

function setup({ supported = true, trusted = true } = {}) {
  const handlers = new Map();
  const sent = [];
  const calls = [];
  const timers = { timeouts: [], setTimeout(fn) { this.timeouts.push(fn); }, setInterval() { return { unref() {} }; } };
  const updater = Object.assign(new EventEmitter(), {
    checkForUpdates: async () => { calls.push('check'); updater.emit('checking-for-update'); },
    downloadUpdate: async () => { calls.push('download'); updater.emit('download-progress', { percent: 41.6 }); },
    quitAndInstall: (silent, run) => calls.push(['install', silent, run]),
  });
  const win = { isDestroyed: () => false, webContents: { send: (channel, state) => sent.push([channel, state]) } };
  installUpdater({
    app: { getVersion: () => '0.1.7' },
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    updater: supported ? updater : null,
    getWindow: () => win,
    trusted: () => trusted,
    timers,
  });
  const invoke = (channel) => handlers.get(channel)({ senderFrame: { url: 'http://127.0.0.1:47300/' } });
  return { updater, invoke, sent, calls, timers };
}

test('nothing downloads until asked, and install waits for a finished download', async () => {
  const { updater, invoke, sent, calls, timers } = setup();
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.deepEqual(await invoke('updates:get'), { status: 'idle', current: '0.1.7' });
  // The first check is scheduled, not run at once.
  assert.equal(timers.timeouts.length, 1);
  assert.deepEqual(calls, []);
  await invoke('updates:install');
  assert.deepEqual(calls, [], 'no install before a download');
  await invoke('updates:download');
  assert.deepEqual(calls, [], 'no download before an update is found');
  await invoke('updates:check');
  updater.emit('update-available', { version: '0.1.8' });
  assert.deepEqual(await invoke('updates:get'), { status: 'available', current: '0.1.7', version: '0.1.8' });
  await invoke('updates:check');
  assert.deepEqual(calls, ['check'], 'an offered update is not checked again');
  await invoke('updates:download');
  assert.deepEqual((await invoke('updates:get')).percent, 42);
  updater.emit('update-downloaded', { version: '0.1.8' });
  await invoke('updates:install');
  timers.timeouts.at(-1)();
  assert.deepEqual(calls, ['check', 'download', ['install', true, true]]);
  assert.ok(sent.every(([channel]) => channel === 'updates:state'));
  assert.equal(sent.at(-1)[1].status, 'ready');
});

test('errors are reported in one short line and a check can follow', async () => {
  const { updater, invoke } = setup();
  updater.emit('error', new Error('HttpError: 404\n' + 'x'.repeat(5000)));
  assert.deepEqual(await invoke('updates:get'), { status: 'error', current: '0.1.7', error: 'HttpError: 404' });
  updater.checkForUpdates = async () => { throw new Error('offline'); };
  assert.equal((await invoke('updates:check')).error, 'offline');
  assert.equal(shortError('a'.repeat(400)).length, 300);
});

test('builds that cannot update say so, and other pages cannot drive updates', async () => {
  assert.equal((await setup({ supported: false }).invoke('updates:check')).status, 'unsupported');
  const foreign = setup({ trusted: false });
  await foreign.invoke('updates:check');
  assert.deepEqual(foreign.calls, []);
  assert.equal(canSelfUpdate({ isPackaged: true, platform: 'win32', env: {} }), true);
  assert.equal(canSelfUpdate({ isPackaged: true, platform: 'win32', env: { PORTABLE_EXECUTABLE_DIR: 'C:/x' } }), false);
  assert.equal(canSelfUpdate({ isPackaged: false, platform: 'win32', env: {} }), false);
});

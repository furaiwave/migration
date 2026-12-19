const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDbfGrants, installDbfFiles } = require('../dbf-files.cjs');

const tempStore = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dbf-grants-')), 'dbf-files.json');

test('a granted table resolves by its token, and only by a well-formed one', () => {
  const grants = createDbfGrants({ storePath: tempStore() });
  const token = grants.grant('C:/legacy/ORDERS.DBF');
  assert.match(token, /^dbf-[0-9a-f]{32}$/);
  assert.deepEqual(grants.resolve(token), { path: 'C:/legacy/ORDERS.DBF' });
  for (const bad of ['../x', 'dbf-zz', '', null, 42, token + 'a', 'dbf-' + '0'.repeat(32), 'toString', '__proto__']) {
    assert.equal(grants.resolve(bad), null, String(bad));
  }
});

test('grants survive a restart, and the same path keeps its token', () => {
  const storePath = tempStore();
  const token = createDbfGrants({ storePath }).grant('C:/legacy/ORDERS.DBF');
  const second = createDbfGrants({ storePath });
  assert.deepEqual(second.resolve(token), { path: 'C:/legacy/ORDERS.DBF' });
  assert.equal(second.grant('C:/legacy/ORDERS.DBF'), token);
});

function setup({ trusted = true, open = ['C:/legacy/ORDERS.DBF'] } = {}) {
  const handlers = new Map();
  const backupRoot = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dbf-backups-')), 'dbf-backups');
  const grants = createDbfGrants({ storePath: tempStore() });
  const opened = [];
  const dialog = { showOpenDialog: async (_win, options) => { dialog.options = options; return { canceled: !open, filePaths: open ?? [] }; } };
  const shell = { openPath: async (p) => { opened.push(p); return ''; } };
  installDbfFiles({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, dialog, shell, grants, backupRoot, getWindow: () => ({}), trusted: () => trusted });
  const invoke = (channel) => handlers.get(channel)({ senderFrame: { url: 'http://127.0.0.1:47300/' } });
  return { invoke, grants, dialog, opened, backupRoot };
}

test('opening a table returns a token and the file name, never the path', async () => {
  const { invoke, grants, dialog } = setup();
  const result = await invoke('dbf:open');
  assert.deepEqual(Object.keys(result).sort(), ['name', 'token']);
  assert.equal(result.name, 'ORDERS.DBF');
  assert.deepEqual(grants.resolve(result.token), { path: 'C:/legacy/ORDERS.DBF' });
  assert.ok(dialog.options.filters[0].extensions.includes('dbf'));
});

test('a cancelled dialog answers null; backups open the backup folder', async () => {
  assert.equal(await setup({ open: null }).invoke('dbf:open'), null);
  const { invoke, opened, backupRoot } = setup();
  await invoke('dbf:backups');
  assert.deepEqual(opened, [backupRoot]);
});

test('an untrusted page cannot open tables or folders', async () => {
  const { invoke } = setup({ trusted: false });
  await assert.rejects(invoke('dbf:open'), /not allowed/);
  await assert.rejects(invoke('dbf:backups'), /not allowed/);
});

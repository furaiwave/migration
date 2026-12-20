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

// Folders of DBF tables, kept like connections: the page sees a token and the folder name only.
test('a granted folder resolves by its own token kind, never as a table', () => {
  const grants = createDbfGrants({ storePath: tempStore() });
  const token = grants.grantFolder('C:/legacy/shop');
  assert.match(token, /^dbfdir-[0-9a-f]{32}$/);
  assert.deepEqual(grants.resolveFolder(token), { path: 'C:/legacy/shop' });
  assert.equal(grants.resolve(token), null);
  const file = grants.grant('C:/legacy/ORDERS.DBF');
  assert.equal(grants.resolveFolder(file), null);
  for (const bad of ['../x', 'dbfdir-zz', '', null, 42, token + 'a', 'dbfdir-' + '0'.repeat(32), '__proto__']) {
    assert.equal(grants.resolveFolder(bad), null, String(bad));
  }
});

test('folders survive a restart in the order they were added, and can be forgotten', () => {
  const storePath = tempStore();
  const first = createDbfGrants({ storePath });
  const shop = first.grantFolder('C:/legacy/shop');
  const stock = first.grantFolder('D:/stock');
  assert.equal(first.grantFolder('C:/legacy/shop'), shop);
  const second = createDbfGrants({ storePath });
  assert.deepEqual(second.folders(), [{ token: shop, name: 'shop' }, { token: stock, name: 'stock' }]);
  assert.equal(second.forgetFolder(shop), true);
  assert.equal(second.forgetFolder(shop), false);
  assert.deepEqual(createDbfGrants({ storePath }).folders(), [{ token: stock, name: 'stock' }]);
});

test('a store from an earlier version keeps its tables', () => {
  const storePath = tempStore();
  const token = 'dbf-' + '1'.repeat(32);
  fs.writeFileSync(storePath, JSON.stringify({ [token]: { path: 'C:/legacy/ORDERS.DBF' } }));
  const grants = createDbfGrants({ storePath });
  assert.deepEqual(grants.resolve(token), { path: 'C:/legacy/ORDERS.DBF' });
  assert.deepEqual(grants.folders(), []);
});

function folderSetup({ trusted = true, open = ['C:/legacy/shop'] } = {}) {
  const handlers = new Map();
  const grants = createDbfGrants({ storePath: tempStore() });
  const opened = [];
  const dialog = { showOpenDialog: async (_win, options) => { dialog.options = options; return { canceled: !open, filePaths: open ?? [] }; } };
  const shell = { openPath: async (p) => { opened.push(p); return ''; } };
  installDbfFiles({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, dialog, shell, grants, backupRoot: tempStore(), getWindow: () => ({}), trusted: () => trusted });
  const invoke = (channel, ...args) => handlers.get(channel)({ senderFrame: { url: 'http://127.0.0.1:47300/' } }, ...args);
  return { invoke, grants, dialog, opened };
}

test('choosing a folder may create one, and answers its token and name', async () => {
  const { invoke, grants, dialog } = folderSetup();
  const result = await invoke('dbf:addFolder');
  assert.deepEqual(Object.keys(result).sort(), ['name', 'token']);
  assert.equal(result.name, 'shop');
  assert.deepEqual(grants.resolveFolder(result.token), { path: 'C:/legacy/shop' });
  assert.ok(dialog.options.properties.includes('openDirectory'));
  assert.ok(dialog.options.properties.includes('createDirectory'));
  assert.equal(await folderSetup({ open: null }).invoke('dbf:addFolder'), null);
});

test('saved folders are listed, shown in the file manager and forgotten by token', async () => {
  const { invoke, opened } = folderSetup();
  const { token } = await invoke('dbf:addFolder');
  assert.deepEqual(await invoke('dbf:folders'), [{ token, name: 'shop' }]);
  await invoke('dbf:showFolder', token);
  assert.deepEqual(opened, ['C:/legacy/shop']);
  await assert.rejects(invoke('dbf:showFolder', 'dbfdir-' + '9'.repeat(32)), /unknown folder/i);
  assert.equal(await invoke('dbf:forgetFolder', token), true);
  assert.deepEqual(await invoke('dbf:folders'), []);
});

test('an untrusted page cannot list, add, show or forget folders', async () => {
  const { invoke } = folderSetup({ trusted: false });
  for (const channel of ['dbf:addFolder', 'dbf:folders', 'dbf:showFolder', 'dbf:forgetFolder'])
    await assert.rejects(invoke(channel, 'dbfdir-' + '1'.repeat(32)), /not allowed/, channel);
});

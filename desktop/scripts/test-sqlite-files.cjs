const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSqliteGrants, installSqliteFiles } = require('../sqlite-files.cjs');

const tempStore = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'grants-')), 'sqlite-files.json');

test('a granted file resolves by its token, and only by a well-formed one', () => {
  const grants = createSqliteGrants({ storePath: tempStore() });
  const token = grants.grant('C:/data/shop.sqlite', false);
  assert.match(token, /^sqlite-[0-9a-f]{32}$/);
  assert.deepEqual(grants.resolve(token), { path: 'C:/data/shop.sqlite', create: false });
  for (const bad of ['../x', 'sqlite-zz', '', null, 42, token + 'a', 'sqlite-' + '0'.repeat(32)]) {
    assert.equal(grants.resolve(bad), null, String(bad));
  }
});

test('grants survive a restart, and granting the same path again reuses its token', () => {
  const storePath = tempStore();
  const first = createSqliteGrants({ storePath });
  const token = first.grant('C:/data/shop.sqlite', false);
  const second = createSqliteGrants({ storePath });
  assert.deepEqual(second.resolve(token), { path: 'C:/data/shop.sqlite', create: false });
  assert.equal(second.grant('C:/data/shop.sqlite', false), token);
  assert.notEqual(second.grant('C:/data/new.sqlite', true), token);
});

test('a damaged store starts empty instead of failing', () => {
  const storePath = tempStore();
  fs.writeFileSync(storePath, '{not json');
  const grants = createSqliteGrants({ storePath });
  assert.equal(grants.resolve('sqlite-' + 'a'.repeat(32)), null);
  assert.match(grants.grant('C:/x.db', false), /^sqlite-/);
});

function setup({ trusted = true, open = ['C:/data/shop.sqlite'], save = 'C:/data/new.sqlite' } = {}) {
  const handlers = new Map();
  const grants = createSqliteGrants({ storePath: tempStore() });
  const dialog = {
    showOpenDialog: async (_win, options) => { dialog.openOptions = options; return { canceled: !open, filePaths: open ?? [] }; },
    showSaveDialog: async (_win, options) => { dialog.saveOptions = options; return { canceled: !save, filePath: save ?? '' }; },
  };
  installSqliteFiles({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, dialog, grants, getWindow: () => ({}), trusted: () => trusted });
  const invoke = (channel) => handlers.get(channel)({ senderFrame: { url: 'http://127.0.0.1:47300/' } });
  return { invoke, grants, dialog };
}

test('opening a file returns a token and the file name, never the path', async () => {
  const { invoke, grants, dialog } = setup();
  const result = await invoke('sqlite:open');
  assert.deepEqual(Object.keys(result).sort(), ['name', 'token']);
  assert.equal(result.name, 'shop.sqlite');
  assert.deepEqual(grants.resolve(result.token), { path: 'C:/data/shop.sqlite', create: false });
  assert.ok(dialog.openOptions.filters[0].extensions.includes('sqlite'));
  assert.ok(dialog.openOptions.properties.includes('openFile'));
});

test('creating a file grants a path that may not exist yet', async () => {
  const { invoke, grants } = setup();
  const result = await invoke('sqlite:create');
  assert.equal(result.name, 'new.sqlite');
  assert.deepEqual(grants.resolve(result.token), { path: 'C:/data/new.sqlite', create: true });
});

test('a cancelled dialog returns null', async () => {
  assert.equal(await setup({ open: null }).invoke('sqlite:open'), null);
  assert.equal(await setup({ save: null }).invoke('sqlite:create'), null);
});

test('pages other than the app cannot open dialogs', async () => {
  const { invoke } = setup({ trusted: false });
  await assert.rejects(invoke('sqlite:open'), /not allowed/);
  await assert.rejects(invoke('sqlite:create'), /not allowed/);
});

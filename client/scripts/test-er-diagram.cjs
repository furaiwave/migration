const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const moduleValue = { exports: {} };
const source = readFileSync(path.join(__dirname, '../src/lib/erDiagram.ts'), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText;
vm.runInNewContext(compiled, { module: moduleValue, exports: moduleValue.exports });
const { buildDiagram, layoutKey, savedPositions, savePositions, resetPositions, toSvg, nodeSize } = moduleValue.exports;
const plain = value => JSON.parse(JSON.stringify(value));

const column = (name, primaryKey = false, ordinal = 1) => ({ name, dataType: 'integer', nullable: !primaryKey, ordinal, primaryKey });
const result = () => ({
  engine: 'postgres', database: 'shop', truncated: false, elapsedMs: 3,
  tables: [
    { schema: 'public', name: 'orders', kind: 'table', columns: [column('region', true, 1), column('id', true, 2), column('client', false, 3)] },
    { schema: 'public', name: 'lines', kind: 'table', columns: [column('id', true, 1), column('order_region', false, 2), column('order_id', false, 3), column('parent', false, 4)] },
    { schema: 'audit', name: 'orders', kind: 'table', columns: [column('id', true, 1)] },
    { schema: 'public', name: 'big', kind: 'view', columns: [column('id')] },
  ],
  foreignKeys: [
    { name: 'lines_order', schema: 'public', table: 'lines', columns: ['order_region', 'order_id'], refSchema: 'public', refTable: 'orders', refColumns: ['region', 'id'], onDelete: 'CASCADE', onUpdate: 'NO ACTION' },
    { name: 'lines_parent', schema: 'public', table: 'lines', columns: ['parent'], refSchema: 'public', refTable: 'lines', refColumns: ['id'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' },
    { name: 'orders_client', schema: 'public', table: 'orders', columns: ['client'], refSchema: 'crm', refTable: 'clients', refColumns: ['id'], onDelete: 'SET NULL', onUpdate: 'NO ACTION' },
  ],
});

test('a composite foreign key is one edge carrying every column pair', () => {
  const { edges, nodes } = buildDiagram(result());
  const order = edges.filter(e => e.name === 'lines_order');
  assert.equal(order.length, 1);
  assert.deepEqual(plain(order[0].columns), [['order_region', 'region'], ['order_id', 'id']]);
  const lines = nodes.find(n => n.name === 'lines');
  assert.deepEqual(plain(lines.columns.filter(c => c.foreignKey).map(c => c.name)), ['order_region', 'order_id', 'parent']);
  assert.equal(edges.find(e => e.name === 'lines_parent').source, edges.find(e => e.name === 'lines_parent').target);
});

test('a reference outside the diagram ends at a ghost node named after it, never dropped', () => {
  const { nodes, edges } = buildDiagram(result());
  const ghost = nodes.find(n => n.kind === 'ghost');
  assert.deepEqual(plain({ schema: ghost.schema, name: ghost.name, columns: ghost.columns.map(c => c.name) }), { schema: 'crm', name: 'clients', columns: ['id'] });
  assert.equal(edges.find(e => e.name === 'orders_client').target, ghost.id);
  assert.equal(nodes.filter(n => n.kind === 'ghost').length, 1);
});

test('the same table name in two schemas stays two nodes', () => {
  const { nodes, edges } = buildDiagram(result());
  const orders = nodes.filter(n => n.name === 'orders');
  assert.equal(orders.length, 2);
  assert.notEqual(orders[0].id, orders[1].id);
  const target = edges.find(e => e.name === 'lines_order').target;
  assert.equal(nodes.find(n => n.id === target).schema, 'public');
  // Dots in names do not make ids collide.
  const tricky = buildDiagram({ ...result(), tables: [{ schema: 'a.b', name: 'c', kind: 'table', columns: [] }, { schema: 'a', name: 'b.c', kind: 'table', columns: [] }], foreignKeys: [] });
  assert.equal(new Set(tricky.nodes.map(n => n.id)).size, 2);
});

test('the layout key depends on where the database is, never on credentials', () => {
  const base = { engine: 'postgres', host: 'db', port: 5432, database: 'shop', user: 'u', password: 'one' };
  const key = layoutKey(base, 'public');
  assert.equal(key, layoutKey({ ...base, password: 'two', user: 'other' }, 'public'));
  assert.notEqual(key, layoutKey({ ...base, database: 'crm' }, 'public'));
  assert.notEqual(key, layoutKey(base, 'audit'));
  assert.ok(!key.includes('one') && !key.includes('shop') && !key.includes('db:'), key);
  assert.match(key, /^dbf-inspector:er-layout:[0-9a-f]{16}$/);
});

test('saved positions of tables that no longer exist are ignored; reset forgets them', () => {
  const store = new Map();
  const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  const { nodes } = buildDiagram(result());
  const [first, second] = nodes;
  savePositions(storage, 'k', { [first.id]: { x: 10, y: 20 }, gone: { x: 1, y: 2 }, [second.id]: { x: 'bad', y: 3 } });
  assert.deepEqual(plain(savedPositions(storage, 'k', nodes.map(n => n.id))), { [first.id]: { x: 10, y: 20 } });
  assert.ok(![...store.values()].some(v => v.includes('orders') || v.includes('public')), 'no table or schema name is stored');
  store.set('k', '{not json');
  assert.deepEqual(plain(savedPositions(storage, 'k', [first.id])), {});
  resetPositions(storage, 'k');
  assert.equal(store.has('k'), false);
});

test('the SVG export draws every table and escapes names', () => {
  const data = result();
  data.tables.push({ schema: 'public', name: 'a<b&"c"', kind: 'table', columns: [column("x'y")] });
  const model = buildDiagram(data);
  const positions = Object.fromEntries(model.nodes.map((n, i) => [n.id, { x: i * 300, y: 0 }]));
  const svg = toSvg(model, positions, { background: '#fff', card: '#f8f8f8', border: '#ccc', text: '#111', muted: '#666', accent: '#06c' });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  for (const name of ['orders', 'lines', 'big', 'clients']) assert.ok(svg.includes('>' + name + '<'), name);
  assert.ok(svg.includes('a&lt;b&amp;&quot;c&quot;'));
  assert.ok(svg.includes('x&apos;y'));
  assert.ok(!svg.includes('a<b'));
  assert.equal((svg.match(/<path /g) ?? []).length, model.edges.length);
  const size = nodeSize(model.nodes[0]);
  assert.ok(size.width > 0 && size.height > 0);
});

test('the schema is shown only when the diagram spans more than one', () => {
  const theme = { background: '#fff', card: '#fff', border: '#ccc', text: '#111', muted: '#666', accent: '#06c' };
  const one = buildDiagram({ engine: 'postgres', database: 'shop', truncated: false, elapsedMs: 1, tables: [{ schema: 'public', name: 'a', kind: 'table', columns: [] }], foreignKeys: [] });
  assert.ok(!toSvg(one, {}, theme).includes('>public<'));
  const many = buildDiagram(result());
  assert.ok(toSvg(many, {}, theme).includes('>audit<'));
});

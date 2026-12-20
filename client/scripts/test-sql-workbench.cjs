const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), ts = require('typescript');

// Loads a src/lib module with its relative imports, without a bundler.
const cache = new Map();
function load(name) {
  if (cache.has(name)) return cache.get(name);
  const source = fs.readFileSync(path.join(__dirname, '../src/lib', name + '.ts'), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText;
  const module = { exports: {} };
  cache.set(name, module.exports);
  vm.runInNewContext(output, { exports: module.exports, module, TextEncoder,
    require: (id) => id.startsWith('./') ? load(id.slice(2)) : {} });
  return module.exports;
}
// Values from the module's realm compare by content.
const eq = (actual, expected, message) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected, message);
const statements = load('sqlStatements');
const explain = load('sqlExplain');
const edits = load('sqlEdits');
const texts = (sql, dialect = 'postgres') => statements.splitStatements(sql, dialect).map((s) => s.text);

test('scripts split on top-level semicolons only', () => {
  eq(texts("SELECT 1; SELECT ';' AS x;\n-- c; d\nSELECT 2"), ['SELECT 1', "SELECT ';' AS x", 'SELECT 2']);
  eq(texts('CREATE FUNCTION f() RETURNS int AS $body$ SELECT 1; $body$ LANGUAGE sql; SELECT 3;'),
    ['CREATE FUNCTION f() RETURNS int AS $body$ SELECT 1; $body$ LANGUAGE sql', 'SELECT 3']);
  eq(texts('SELECT "a;b", $1; /* x; /* nested; */ y; */ SELECT 4'), ['SELECT "a;b", $1', 'SELECT 4']);
  eq(texts("SELECT 'it''s; fine', `a;b`, 'x\\';y'; # note;\nSELECT 5", 'mysql'), ["SELECT 'it''s; fine', `a;b`, 'x\\';y'", 'SELECT 5']);
  eq(texts('SELECT [a;]]b] FROM t; SELECT 6', 'mssql'), ['SELECT [a;]]b] FROM t', 'SELECT 6']);
  eq(texts('  ;; -- only comments\n'), []);
  const [first] = statements.splitStatements('\n\n  SELECT 1;', 'postgres');
  eq([first.from, first.to], [4, 12]);
});

test('the statement at the cursor follows database IDE rules', () => {
  const sql = 'SELECT 1;\nSELECT 2;   \n\nSELECT\n  3;';
  const at = (position) => statements.statementAt(sql, 'postgres', position)?.text;
  assert.equal(at(0), 'SELECT 1');
  assert.equal(at(9), 'SELECT 1', 'right after the semicolon');
  assert.equal(at(12), 'SELECT 2');
  assert.equal(at(22), 'SELECT 2', 'trailing spaces on the same line');
  assert.equal(at(23), 'SELECT\n  3', 'a blank line before the next statement');
  assert.equal(at(sql.length), 'SELECT\n  3');
  assert.equal(statements.statementAt('  ', 'postgres', 1), null);
});

test('EXPLAIN SQL fits each engine', () => {
  assert.equal(explain.explainSql('postgres', 'SELECT 1;', false), 'EXPLAIN (FORMAT JSON) SELECT 1');
  assert.equal(explain.explainSql('postgres', 'SELECT 1', true), 'EXPLAIN (FORMAT JSON, ANALYZE, BUFFERS) SELECT 1');
  assert.equal(explain.explainSql('mysql', 'SELECT 1', false), 'EXPLAIN FORMAT=JSON SELECT 1');
  assert.equal(explain.explainSql('sqlite', 'SELECT 1', false), 'EXPLAIN QUERY PLAN SELECT 1');
  assert.match(explain.explainSql('mssql', 'SELECT 1', false), /^SET STATISTICS XML ON;\nSELECT 1;\nSET STATISTICS XML OFF;$/);
  assert.equal(explain.explainRuns('mssql', false), true);
  assert.equal(explain.explainRuns('postgres', false), false);
});

const set = (name, rows) => ({ columns: [{ name, dataType: 'text' }], rows, affectedRows: null, rowCount: rows.length, truncated: false, clipped: false });
const report = (...sets) => ({ connector: 'rust', elapsedMs: 1, truncated: false, error: null, sets });

test('PostgreSQL JSON plans become a tree with costs and timings', () => {
  const json = JSON.stringify([{ Plan: { 'Node Type': 'Hash Join', 'Join Type': 'Inner', 'Hash Cond': '(a.id = b.a_id)', 'Total Cost': 42.5, 'Plan Rows': 10,
    'Actual Total Time': 1.5, 'Actual Rows': 9, 'Actual Loops': 1,
    Plans: [{ 'Node Type': 'Seq Scan', 'Relation Name': 'a', Schema: 'public', Alias: 'a', 'Total Cost': 12, 'Plan Rows': 100, Filter: '(x > 1)', 'Rows Removed by Filter': 3 },
      { 'Node Type': 'Hash', 'Total Cost': 20, 'Plan Rows': 5, Plans: [{ 'Node Type': 'Index Scan', 'Relation Name': 'b', Alias: 't', 'Index Name': 'b_pkey', 'Total Cost': 19 }] }] },
    'Planning Time': 0.2, 'Execution Time': 1.7 }]);
  const plan = explain.parsePlan('postgres', report(set('QUERY PLAN', [[json]])), true);
  assert.equal(plan.roots[0].label, 'Hash Join');
  assert.equal(plan.roots[0].cost, 42.5);
  assert.equal(plan.roots[0].actualRows, 9);
  eq(plan.roots[0].details, ['Join Type: Inner', 'Hash Cond: (a.id = b.a_id)']);
  assert.equal(plan.roots[0].children[0].object, 'public.a');
  assert.ok(plan.roots[0].children[0].details.includes('Rows Removed by Filter: 3'));
  assert.equal(plan.roots[0].children[1].children[0].object, 'b t');
  eq(plan.summary, ['Planning Time: 0.2 ms', 'Execution Time: 1.7 ms']);
  eq(explain.flattenPlan(plan.roots).map((r) => r.depth), [0, 1, 1, 2]);
  assert.equal(explain.parsePlan('postgres', report(set('x', [['not json']])), false), null);
});

test('MySQL JSON plans keep nested loops, sorting and tables', () => {
  const json = JSON.stringify({ query_block: { select_id: 1, cost_info: { query_cost: '3.20' },
    ordering_operation: { using_filesort: true, nested_loop: [
      { table: { table_name: 'u', access_type: 'ALL', rows_examined_per_scan: 4, rows_produced_per_join: 4, cost_info: { prefix_cost: '1.0' }, attached_condition: '(u.x > 1)' } },
      { table: { table_name: 'o', access_type: 'ref', key: 'user_id', rows_produced_per_join: 8, cost_info: { prefix_cost: '3.2' } } }] } } });
  const plan = explain.parsePlan('mysql', report(set('EXPLAIN', [[json]])), false);
  const flat = explain.flattenPlan(plan.roots).map((r) => r.node.label + (r.node.object ? ':' + r.node.object : ''));
  eq(flat, ['Query block #1', 'Sort', 'Nested loop', 'Full table scan:u', 'Table access:o']);
  assert.equal(plan.roots[0].cost, 3.2);
  assert.ok(plan.roots[0].children[0].children[0].children[0].details.includes('attached condition: (u.x > 1)'));
});

test('SQLite query plans nest by parent id', () => {
  const rows = [['2', '0', '0', 'SCAN t'], ['5', '0', '0', 'USE TEMP B-TREE FOR ORDER BY'], ['7', '2', '0', 'SEARCH u USING INDEX i (a=?)']];
  const sqlite = { columns: [{ name: 'id' }, { name: 'parent' }, { name: 'notused' }, { name: 'detail' }], rows, affectedRows: null, rowCount: 3, truncated: false, clipped: false };
  const plan = explain.parsePlan('sqlite', report(sqlite), false);
  eq(plan.roots.map((n) => n.label), ['SCAN t', 'USE TEMP B-TREE FOR ORDER BY']);
  assert.equal(plan.roots[0].children[0].label, 'SEARCH u USING INDEX i (a=?)');
});

test('only plain single-table SELECTs are editable', () => {
  const path = (sql) => edits.editTarget(sql)?.path ?? null;
  eq(path('SELECT * FROM "public"."users" LIMIT 5000;'), ['public', 'users']);
  eq(path('select id, name from users u where name = \'a;b JOIN\' order by id'), ['users']);
  eq(path('SELECT TOP (10) * FROM [dbo].[x]]y];'), ['dbo', 'x]y']);
  eq(path('SELECT * FROM `Sales.Backup`.`order.lines`'), ['Sales.Backup', 'order.lines']);
  eq(path('SELECT * FROM "Sales.EU"."event.logs" LIMIT 5000;'), ['Sales.EU', 'event.logs']);
  for (const sql of ['SELECT * FROM a JOIN b ON a.id = b.id', 'SELECT * FROM a, b', 'SELECT count(*) FROM a GROUP BY x',
    'SELECT * FROM a UNION SELECT * FROM b', 'WITH x AS (SELECT 1) SELECT * FROM x', 'SELECT * FROM (SELECT 1) s',
    'SELECT 1; SELECT 2', 'UPDATE a SET x = 1', 'SELECT DISTINCT x FROM a', 'SELECT * FROM a -- note', 'SELECT 1'])
    assert.equal(path(sql), null, sql);
});

test('only result columns that are plain table columns can key or receive edits', () => {
  const plain = (sql, name) => edits.isPlainColumn(edits.editTarget(sql), name);
  // An alias that takes a key column's name must not stand for the key: WHERE id = <parent_id>
  // would update another row.
  assert.equal(plain('SELECT parent_id AS id, name FROM tree', 'id'), false);
  assert.equal(plain('SELECT parent_id id, name FROM tree', 'id'), false);
  assert.equal(plain('SELECT parent_id AS id, name FROM tree', 'name'), true);
  assert.equal(plain('SELECT id, upper(name) AS name FROM users', 'name'), false);
  assert.equal(plain('SELECT id, coalesce(note, \'\') note FROM users', 'note'), false);
  assert.equal(plain('SELECT id + 0 AS id FROM users', 'id'), false);
  assert.equal(plain('SELECT u.id, u.name AS name, "Note" FROM users u', 'id'), true);
  assert.equal(plain('SELECT u.id, u.name AS name, "Note" FROM users u', 'name'), true);
  assert.equal(plain('SELECT u.id, u.name AS name, "Note" FROM users u', 'Note'), true);
  assert.equal(plain('SELECT TOP (10) [id], [name] FROM [dbo].[users]', 'id'), true);
  assert.equal(plain('SELECT * FROM users LIMIT 5', 'anything'), true);
  assert.equal(plain('SELECT u.* FROM users u', 'id'), true);
  assert.equal(plain('SELECT *, parent_id AS id FROM tree', 'id'), false);
  assert.equal(plain('SELECT name FROM users', 'id'), false);
  assert.equal(edits.isPlainColumn(null, 'id'), false);
});

test('literals read back exactly in every engine', () => {
  assert.equal(edits.quoteLiteral("O'Brien", 'postgres'), "'O''Brien'");
  assert.equal(edits.quoteLiteral(null, 'mysql'), 'NULL');
  assert.equal(edits.quoteLiteral("É'", 'mssql'), "N'É'''");
  assert.equal(edits.quoteLiteral('a\\b', 'mysql'), "_utf8mb4 X'615c62'");
  assert.equal(edits.quoteLiteral('a\\b', 'postgres'), "'a\\b'");
});

test('staged edits become one transaction of keyed UPDATEs', () => {
  const result = { columns: [{ name: 'id' }, { name: 'name' }, { name: 'note' }], rows: [['1', 'a', null], ['2', "b'", 'x']], affectedRows: null, rowCount: 2, truncated: false, clipped: false };
  const staged = new Map([[1, new Map([[2, null], [1, 'c']])], [0, new Map([[0, '10']])]]);
  assert.equal(edits.updateScript('postgres', ['public', 'users'], result, [0], staged), [
    'BEGIN;',
    'UPDATE "public"."users" SET "id" = \'10\' WHERE "id" = \'1\';',
    'UPDATE "public"."users" SET "name" = \'c\', "note" = NULL WHERE "id" = \'2\';',
    'COMMIT;'].join('\n'));
  assert.match(edits.updateScript('mssql', ['dbo', 'users'], result, [0, 1], new Map([[1, new Map([[2, 'y']])]])),
    /^SET XACT_ABORT ON;\nBEGIN TRANSACTION;\nUPDATE \[dbo\]\.\[users\] SET \[note\] = N'y' WHERE \[id\] = N'2' AND \[name\] = N'b'''; *\nCOMMIT TRANSACTION;$/);
  assert.equal(edits.updateScript('mysql', ['t'], result, [0], new Map()), '');
  eq(edits.applyEdits(result, staged).rows, [['10', 'a', null], ['2', 'c', null]]);
  assert.match(edits.primaryKeySql('postgres', ['public', 'us"ers']), /= '"public"."us""ers"'::regclass/);
  assert.match(edits.primaryKeySql('mysql', ['users']), /TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = 'users'/);
  assert.match(edits.primaryKeySql('mssql', ['dbo', 'u']), /OBJECT_ID\(N'\[dbo\]\.\[u\]'\)/);
  assert.match(edits.primaryKeySql('sqlite', ['main', 'u']), /FROM "main"\.pragma_table_info\('u'\)/);
});

test('argument hints find the call around the cursor', () => {
  const assist = load('sqlAssist');
  const at = (sql, dialect = 'postgres') => {
    const pos = sql.indexOf('|');
    const call = assist.callAt(sql.replace('|', ''), pos, dialect);
    return call && [call.name, call.argument];
  };
  eq(at('SELECT COALESCE(a, |'), ['COALESCE', 1]);
  eq(at('SELECT round(price * (1 + tax), |) FROM t'), ['round', 1]);
  eq(at("SELECT replace(name, ',', |"), ['replace', 2], 'commas in strings do not count');
  eq(at("SELECT replace(name, '(|"), null, 'inside a string');
  eq(at('SELECT concat(a, -- (x,\n |'), ['concat', 1]);
  eq(at('SELECT * FROM t WHERE id IN (1, |'), null, 'IN lists are not calls');
  eq(at('SELECT max(a) |'), null, 'after the call is closed');
  eq(at('SELECT f(a); SELECT |'), null);
  eq(at('SELECT DATEADD(day, [a,b], |', 'mssql'), ['DATEADD', 2]);
  eq(at("SELECT IF(a, 'x\\',', |", 'mysql'), ['IF', 2]);
  eq(at('SELECT f($$a,($$, |'), ['f', 1]);
  const coalesce = assist.functionsFor('postgres').get('COALESCE');
  assert.equal(assist.signature(coalesce), 'COALESCE(value, fallback, …)');
  assert.equal(assist.argumentSlot(coalesce, 5), 1, 'variadic arguments repeat the last one');
  assert.equal(assist.argumentSlot(assist.functionsFor('postgres').get('NULLIF'), 2), -1);
  assert.ok(assist.functionsFor('mssql').has('GETDATE') && !assist.functionsFor('postgres').has('GETDATE'));
});

test('snippets use each dialect\'s syntax', () => {
  const assist = load('sqlAssist');
  const body = (dialect, label) => assist.snippetsFor(dialect).find((s) => s.label === label).body;
  assert.match(body('postgres', 'selt'), /LIMIT 100;$/);
  assert.match(body('mssql', 'selt'), /^SELECT TOP \(100\)/);
  assert.match(body('mysql', 'ups'), /ON DUPLICATE KEY UPDATE/);
  assert.match(body('mssql', 'ups'), /^MERGE /);
  assert.match(body('postgres', 'ups'), /ON CONFLICT/);
  assert.match(body('mssql', 'tx'), /^BEGIN TRANSACTION;/);
  assert.match(body('sqlite', 'cols'), /pragma_table_info/);
  assert.equal(assist.snippetPreview(body('postgres', 'sel')), 'SELECT *\nFROM table\nWHERE condition;');
  for (const dialect of ['postgres', 'mysql', 'mssql', 'sqlite']) {
    const labels = assist.snippetsFor(dialect).map((s) => s.label);
    assert.equal(new Set(labels).size, labels.length, 'labels are unique');
    for (const s of assist.snippetsFor(dialect)) assert.doesNotMatch(s.body, /\$\{\d/, s.label + ': numbered fields would be empty');
  }
});

test('the safety check flags writes and statements that are hard to undo', () => {
  const safety = load('sqlSafety');
  const risks = (sql, dialect = 'postgres') => safety.scriptRisks(sql, dialect).map((r) => [r.index, r.danger ?? 'write']);
  eq(risks('SELECT * FROM t; SHOW search_path; EXPLAIN SELECT 1; SET x = 1; VALUES (1)'), []);
  eq(risks('DELETE FROM t'), [[1, 'delete-all']]);
  eq(risks('DELETE FROM t WHERE id = 1'), [[1, 'write']]);
  eq(risks("UPDATE t SET a = (SELECT max(b) FROM u WHERE u.id = 1)"), [[1, 'update-all']], 'a WHERE inside a subquery does not bound the UPDATE');
  eq(risks("UPDATE t SET note = 'no WHERE here' WHERE id = 2"), [[1, 'write']]);
  eq(risks("UPDATE t SET note = 'WHERE in a string'"), [[1, 'update-all']]);
  eq(risks('select 1; drop table t; truncate u'), [[2, 'drop'], [3, 'truncate']]);
  eq(risks('ALTER TABLE t DROP COLUMN c'), [[1, 'drop']]);
  eq(risks('ALTER TABLE t ADD COLUMN c int'), [[1, 'write']]);
  eq(risks('WITH gone AS (DELETE FROM t RETURNING *) SELECT count(*) FROM gone'), [[1, 'delete-all']], 'a data-modifying CTE without WHERE empties the table');
  eq(risks('WITH gone AS (DELETE FROM t WHERE id = 1 RETURNING *) SELECT count(*) FROM gone'), [[1, 'write']]);
  eq(risks('WITH s AS (SELECT id FROM t FOR UPDATE) UPDATE t SET a = 1 FROM s WHERE t.id = s.id'), [[1, 'write']]);
  eq(risks('WITH x AS (SELECT 1) DELETE FROM t'), [[1, 'delete-all']]);
  eq(risks('WITH x AS (SELECT 1) SELECT * FROM x'), []);
  eq(risks('EXPLAIN ANALYZE DELETE FROM t'), [[1, 'delete-all']]);
  eq(risks('EXPLAIN (ANALYZE, BUFFERS) UPDATE t SET a = 1 WHERE id = 1'), [[1, 'write']]);
  eq(risks('EXPLAIN DELETE FROM t'), [], 'a plain EXPLAIN does not run the statement');
  eq(risks('SELECT * INTO copy FROM t'), [[1, 'write']]);
  eq(risks('SELECT a INTO @v FROM t', 'mysql'), []);
  eq(risks("SELECT a INTO OUTFILE '/tmp/x' FROM t", 'mysql'), [[1, 'write']]);
  eq(risks('-- DROP TABLE t\nSELECT 1 /* DELETE FROM t */'), [], 'comments are not code');
  eq(risks('EXEC sp_rename N\'a\', N\'b\'', 'mssql'), [[1, 'write']]);
  eq(risks('CREATE FUNCTION f() RETURNS int AS $$ DELETE FROM t; SELECT 1 $$ LANGUAGE sql'), [[1, 'write']]);
  // SQL Server batches: control flow and bare procedure calls are not reads.
  eq(risks('IF OBJECT_ID(N\'t\') IS NOT NULL DROP TABLE t', 'mssql'), [[1, 'drop']], 'a DROP behind IF is still a DROP');
  eq(risks('IF @x = 1 BEGIN DELETE FROM a END ELSE BEGIN DELETE FROM b WHERE id = 1 END', 'mssql'), [[1, 'delete-all']]);
  eq(risks('IF @x = 1 BEGIN UPDATE a SET n = 1 WHERE id = 2 END', 'mssql'), [[1, 'write']]);
  eq(risks('WHILE @i < 3 BEGIN INSERT INTO t VALUES (@i); END', 'mssql').length, 1);
  eq(risks("sp_rename N'a', N'b'", 'mssql'), [[1, 'write']], 'a bare procedure call may change anything');
  eq(risks('[dbo].[cleanup]', 'mssql'), [[1, 'write']]);
  eq(risks("IF @x = 1 PRINT 'x'; BEGIN TRANSACTION; DECLARE @n int; SET @n = 1; WAITFOR DELAY '00:00:01'", 'mssql'), []);
  eq(risks('CREATE TABLE c (id int REFERENCES p ON DELETE CASCADE ON UPDATE CASCADE)'), [[1, 'write']]);
  eq(risks('INSERT INTO t (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET n = 2'), [[1, 'write']]);
  eq(risks('INSERT INTO t (id) VALUES (1) ON DUPLICATE KEY UPDATE n = 2', 'mysql'), [[1, 'write']]);
  eq(risks('FLUSH PRIVILEGES', 'mysql'), [[1, 'write']]);
  eq(risks('RECONFIGURE', 'mssql'), [[1, 'write']]);
  assert.match(safety.readOnlyPrefix('postgres'), /READ ONLY;\n$/);
  assert.match(safety.readOnlyPrefix('mysql'), /^SET SESSION TRANSACTION READ ONLY;/);
  assert.equal(safety.readOnlyPrefix('mssql'), null);
});

test('the tree menu writes SQL for the dialect', () => {
  const t = load('sqlTemplates');
  const users = { kind: 'table', path: ['public', 'users'], columns: [
    { name: 'id', dataType: 'bigint', nullable: false, primary: true },
    { name: 'Full Name', dataType: 'text', nullable: true },
  ] };
  assert.equal(t.countSql('mssql', ['dbo', 'u']), 'SELECT count(*) AS total\nFROM [dbo].[u];');
  assert.equal(t.selectColumnsSql('postgres', users, 50), 'SELECT\n  "id",\n  "Full Name"\nFROM "public"."users"\nLIMIT 50;');
  assert.match(t.selectColumnsSql('mssql', users, 10), /^SELECT TOP \(10\)\n/);
  assert.equal(t.insertSql('postgres', users), 'INSERT INTO "public"."users" ("id", "Full Name")\nVALUES (\n  NULL, -- id bigint PK NOT NULL\n  NULL -- Full Name text\n);');
  const update = t.updateSql('postgres', users);
  assert.match(update, /SET\n  "Full Name" = NULL -- Full Name text\nWHERE "id" = NULL;$/);
  assert.match(t.updateSql('mysql', { ...users, columns: users.columns.map((c) => ({ ...c, primary: false })) }), /WHERE 1 = 0;$/, 'without a key nothing matches');
  assert.equal(t.createTableSql('postgres', users).split('\n').slice(1).join('\n'), 'CREATE TABLE "public"."users" (\n  "id" bigint NOT NULL,\n  "Full Name" text,\n  PRIMARY KEY ("id")\n);');
  assert.equal(t.definitionQuery('postgres', users), null);
  eq(t.definitionQuery('mysql', { ...users, path: ['shop', 'users'] }), { sql: 'SHOW CREATE TABLE `shop`.`users`;', cell: [0, 1] });
  assert.equal(t.definitionQuery('sqlite', { ...users, path: ['main', "o'k"] }).sql, "SELECT sql FROM \"main\".sqlite_master WHERE name = 'o''k';");
  assert.match(t.definitionQuery('postgres', { ...users, kind: 'view' }).sql, /pg_get_viewdef\('"public"\."users"'::regclass, true\)/);
  assert.match(t.definitionQuery('mssql', { ...users, kind: 'view', path: ['dbo', 'v'] }).sql, /OBJECT_DEFINITION\(OBJECT_ID\(N'\[dbo\]\.\[v\]'\)\)/);
  assert.match(t.distinctValuesSql('postgres', ['t'], 'status', 100), /GROUP BY "status"\nORDER BY total DESC\nLIMIT 100;$/);
});

test('SQLite connections keep only the file token and its name', () => {
  const editor = load('sqlEditor');
  const file = 'sqlite-' + 'b'.repeat(32);
  const sqlite = { engine: 'sqlite', file, fileName: 'shop.db', host: 'h', port: 5, user: 'u', password: 'p', database: 'x', encrypt: true };
  const saved = { engine: 'sqlite', host: '', port: 0, user: '', database: 'main', encrypt: false, trustServerCertificate: false, file, fileName: 'shop.db' };
  eq(editor.safeConnection(sqlite), saved, 'no host, user or password is kept for a file');
  assert.equal(editor.safeConnection({ ...sqlite, file: 'C:/Windows/win.ini' }), null, 'a path is never a token');
  assert.equal(editor.safeConnection({ ...sqlite, fileName: '' }), null);
  eq(editor.connectionBody({ ...saved, password: '' }, true), { engine: 'sqlite', file, readOnly: true });
  eq(editor.connectionBody({ ...saved, password: '' }, false), { engine: 'sqlite', file });
  assert.equal(editor.connectionLabel(saved), 'SQLite · shop.db');

  const pg = { engine: 'postgres', host: 'db', port: 5432, user: 'ann', password: 'pw', database: 'shop', encrypt: true, trustServerCertificate: false };
  assert.equal(editor.safeConnection({ ...pg, file }).file, undefined, 'a token belongs only to SQLite');
  eq(editor.connectionBody({ ...pg, file, fileName: 'x' }, true), pg, 'server connections are sent as they are');
  assert.equal(editor.connectionLabel(pg), 'PostgreSQL · ann@db:5432');
  assert.equal(editor.ENGINE_NAMES.sqlite, 'SQLite');
  assert.equal(editor.isEditorEngine('sqlite'), true);
});

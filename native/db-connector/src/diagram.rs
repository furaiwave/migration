//! Reverse engineering for the ER diagram: every table and view of a database with its columns,
//! primary keys and foreign keys. Engines answer flat rows; `assemble` groups and bounds them.
use crate::{
    connection::{self, Connection},
    schema, Engine,
};
use mysql_async::prelude::Queryable;
use serde::Serialize;
use std::{collections::BTreeMap, time::Instant};

const MAX_TABLES: usize = 1000;
const MAX_COLUMNS: usize = 20_000;
const MAX_FOREIGN_KEYS: usize = 5000;
const MAX_BYTES: usize = 8 * 1024 * 1024;
const QUERY_FAILED: &str = "Could not read the database diagram. Check metadata permissions.";

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DiagramColumn {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub ordinal: u32,
    pub primary_key: bool,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DiagramTable {
    pub schema: String,
    pub name: String,
    pub kind: String,
    pub columns: Vec<DiagramColumn>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKey {
    pub name: String,
    pub schema: String,
    pub table: String,
    pub columns: Vec<String>,
    pub ref_schema: String,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
    pub on_delete: String,
    pub on_update: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagram {
    pub engine: Engine,
    pub database: String,
    pub tables: Vec<DiagramTable>,
    pub foreign_keys: Vec<ForeignKey>,
    pub truncated: bool,
    pub elapsed_ms: u64,
}

/// One table, or one of its columns: (name, type, nullable, ordinal, primary key).
pub struct ColumnRow {
    pub schema: String,
    pub table: String,
    pub kind: String,
    pub column: Option<(String, String, bool, u32, bool)>,
}

/// One column pair of a foreign key; `ordinal` orders the pairs of a composite key.
pub struct ForeignKeyRow {
    pub name: String,
    pub schema: String,
    pub table: String,
    pub column: String,
    pub ref_schema: String,
    pub ref_table: String,
    pub ref_column: String,
    pub ordinal: u32,
    pub on_delete: String,
    pub on_update: String,
}

/// (schema, table, constraint name): one foreign key.
type KeyName = (String, String, String);
/// (position in the key, column, referenced column).
type ColumnPair = (u32, String, String);

pub fn assemble(
    engine: Engine,
    database: String,
    columns: Vec<ColumnRow>,
    foreign_keys: Vec<ForeignKeyRow>,
) -> Diagram {
    let mut truncated = false;
    let mut tables: BTreeMap<(String, String), DiagramTable> = BTreeMap::new();
    let mut column_count = 0;
    for row in columns {
        let key = (row.schema.clone(), row.table.clone());
        if !tables.contains_key(&key) && tables.len() >= MAX_TABLES {
            truncated = true;
            continue;
        }
        let table = tables.entry(key).or_insert_with(|| DiagramTable {
            schema: row.schema,
            name: row.table,
            kind: row.kind,
            columns: vec![],
        });
        if let Some((name, data_type, nullable, ordinal, primary_key)) = row.column {
            if column_count >= MAX_COLUMNS {
                truncated = true;
                continue;
            }
            column_count += 1;
            table.columns.push(DiagramColumn {
                name,
                data_type,
                nullable,
                ordinal,
                primary_key,
            });
        }
    }
    let mut tables: Vec<_> = tables.into_values().collect();
    for table in &mut tables {
        table.columns.sort_by_key(|c| c.ordinal);
    }

    let mut groups: BTreeMap<KeyName, (Vec<ColumnPair>, ForeignKeyRow)> = BTreeMap::new();
    for row in foreign_keys {
        let key = (row.schema.clone(), row.table.clone(), row.name.clone());
        let pair = (row.ordinal, row.column.clone(), row.ref_column.clone());
        groups
            .entry(key)
            .or_insert_with(|| (vec![], row))
            .0
            .push(pair);
    }
    let mut keys = vec![];
    for ((_, _, name), (mut pairs, first)) in groups {
        if keys.len() >= MAX_FOREIGN_KEYS {
            truncated = true;
            break;
        }
        pairs.sort_by_key(|p| p.0);
        keys.push(ForeignKey {
            // SQLite keys have no names: their group key is "#<id>", never shown.
            name: if engine == Engine::Sqlite {
                String::new()
            } else {
                name
            },
            schema: first.schema,
            table: first.table,
            columns: pairs.iter().map(|p| p.1.clone()).collect(),
            ref_schema: first.ref_schema,
            ref_table: first.ref_table,
            ref_columns: pairs.iter().map(|p| p.2.clone()).collect(),
            on_delete: first.on_delete,
            on_update: first.on_update,
        });
    }
    let mut diagram = Diagram {
        engine,
        database,
        tables,
        foreign_keys: keys,
        truncated,
        elapsed_ms: 0,
    };
    while serde_json::to_vec(&diagram).map_or(true, |json| json.len() > MAX_BYTES) {
        diagram.truncated = true;
        if diagram.tables.pop().is_none() && diagram.foreign_keys.pop().is_none() {
            break;
        }
    }
    diagram
}

fn sqlite_rows(c: &Connection) -> Result<(Vec<ColumnRow>, Vec<ForeignKeyRow>), &'static str> {
    let db = crate::sqlite::open(c)?;
    let names = db
        .prepare("SELECT name, type FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name LIMIT 1001")
        .and_then(|mut s| {
            s.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<Result<Vec<_>, _>>()
        })
        .map_err(|_| QUERY_FAILED)?;
    let mut columns = vec![];
    let mut keys = vec![];
    let mut info = db
        .prepare("SELECT name, type, \"notnull\", cid, pk FROM pragma_table_xinfo(?1) WHERE hidden IN (0, 2, 3) ORDER BY cid")
        .map_err(|_| QUERY_FAILED)?;
    let mut fks = db
        .prepare("SELECT id, seq, \"table\", \"from\", \"to\", on_update, on_delete FROM pragma_foreign_key_list(?1) ORDER BY id, seq")
        .map_err(|_| QUERY_FAILED)?;
    let mut pk = db
        .prepare("SELECT name FROM pragma_table_info(?1) WHERE pk > 0 ORDER BY pk")
        .map_err(|_| QUERY_FAILED)?;
    for (name, kind) in &names {
        let kind = if kind == "view" { "view" } else { "table" };
        let list = info
            .query_map([name], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    r.get::<_, i64>(2)? == 0,
                    r.get::<_, i64>(3)? as u32 + 1,
                    r.get::<_, i64>(4)? > 0,
                ))
            })
            .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
            // A view over a dropped table, or a virtual table whose module is missing, cannot
            // describe its columns: it is drawn without them rather than failing the diagram.
            .unwrap_or_default();
        let own: Vec<String> = list.iter().map(|c| c.0.clone()).collect();
        if list.is_empty() {
            columns.push(ColumnRow {
                schema: "main".into(),
                table: name.clone(),
                kind: kind.into(),
                column: None,
            });
        }
        for column in list {
            columns.push(ColumnRow {
                schema: "main".into(),
                table: name.clone(),
                kind: kind.into(),
                column: Some(column),
            });
        }
        if kind == "view" {
            continue;
        }
        let rows = fks
            .query_map([name], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                ))
            })
            .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
            .unwrap_or_default();
        for (id, seq, parent, from, to, on_update, on_delete) in rows {
            // SQLite names are case-insensitive and the key keeps them as the DDL spelled them
            // (REFERENCES users(id) for table Users): use the catalog's spelling.
            let parent = names
                .iter()
                .find(|(n, _)| n.eq_ignore_ascii_case(&parent))
                .map_or(parent, |(n, _)| n.clone());
            let parent_columns: Vec<String> = db
                .prepare_cached("SELECT name FROM pragma_table_info(?1) ORDER BY cid")
                .and_then(|mut st| {
                    st.query_map([&parent], |r| r.get::<_, String>(0))?
                        .collect::<Result<Vec<_>, _>>()
                })
                .unwrap_or_default();
            let spelled = |name: String, known: &[String]| {
                known
                    .iter()
                    .find(|k| k.eq_ignore_ascii_case(&name))
                    .cloned()
                    .unwrap_or(name)
            };
            let from = spelled(from, &own);
            // REFERENCES parent without columns means the parent's primary key, in key order.
            let to = match to {
                Some(to) => to,
                None => pk
                    .query_map([&parent], |r| r.get::<_, String>(0))
                    .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
                    .map_err(|_| QUERY_FAILED)?
                    .get(seq as usize)
                    .cloned()
                    .unwrap_or_default(),
            };
            let to = spelled(to, &parent_columns);
            keys.push(ForeignKeyRow {
                name: format!("#{id}"),
                schema: "main".into(),
                table: name.clone(),
                column: from,
                ref_schema: "main".into(),
                ref_table: parent,
                ref_column: to,
                ordinal: seq as u32,
                on_delete,
                on_update,
            });
        }
    }
    Ok((columns, keys))
}

// Partitions are left out, and so are the foreign keys PostgreSQL clones onto partitions (or that
// point at them): a table split by month would otherwise draw every month as its own box.
pub(crate) const PG_COLUMNS: &str = "SELECT t.table_schema::text, t.table_name::text, t.table_type::text, c.column_name::text, c.data_type::text, (c.is_nullable = 'YES'), COALESCE(c.ordinal_position, 0)::int, EXISTS (SELECT 1 FROM pg_index i JOIN pg_class r ON r.oid = i.indrelid JOIN pg_namespace n ON n.oid = r.relnamespace JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = ANY(i.indkey) WHERE i.indisprimary AND n.nspname = t.table_schema AND r.relname = t.table_name AND a.attname = c.column_name) FROM information_schema.tables t LEFT JOIN information_schema.columns c ON c.table_schema = t.table_schema AND c.table_name = t.table_name WHERE t.table_schema NOT IN ('pg_catalog', 'information_schema') AND t.table_schema NOT LIKE 'pg\\_toast%' AND ($1::text IS NULL OR t.table_schema = $1) AND t.table_type IN ('BASE TABLE', 'VIEW') AND NOT EXISTS (SELECT 1 FROM pg_class p JOIN pg_namespace pn ON pn.oid = p.relnamespace WHERE pn.nspname = t.table_schema AND p.relname = t.table_name AND p.relispartition) ORDER BY 1, 2, c.ordinal_position LIMIT 20001";
pub(crate) const PG_KEYS: &str = "SELECT con.conname::text, ns.nspname::text, cl.relname::text, a.attname::text, fns.nspname::text, fcl.relname::text, fa.attname::text, k.ord::int, con.confdeltype::text, con.confupdtype::text FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_namespace ns ON ns.oid = cl.relnamespace JOIN pg_class fcl ON fcl.oid = con.confrelid JOIN pg_namespace fns ON fns.oid = fcl.relnamespace CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(col, fcol, ord) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.col JOIN pg_attribute fa ON fa.attrelid = con.confrelid AND fa.attnum = k.fcol WHERE con.contype = 'f' AND con.conparentid = 0 AND ns.nspname NOT IN ('pg_catalog', 'information_schema') AND ($1::text IS NULL OR ns.nspname = $1) ORDER BY 2, 3, 1, 8 LIMIT 50001";
const MYSQL_COLUMNS: &str = "SELECT t.TABLE_SCHEMA, t.TABLE_NAME, t.TABLE_TYPE, c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE, COALESCE(c.ORDINAL_POSITION, 0), COALESCE(c.COLUMN_KEY = 'PRI', 0) FROM information_schema.TABLES t LEFT JOIN information_schema.COLUMNS c ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME WHERE t.TABLE_SCHEMA = ? AND t.TABLE_TYPE IN ('BASE TABLE', 'VIEW') ORDER BY t.TABLE_NAME, c.ORDINAL_POSITION LIMIT 20001";
const MYSQL_KEYS: &str = "SELECT k.CONSTRAINT_NAME, k.TABLE_SCHEMA, k.TABLE_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, k.ORDINAL_POSITION, r.DELETE_RULE, r.UPDATE_RULE FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME WHERE k.TABLE_SCHEMA = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION LIMIT 50001";
const MSSQL_COLUMNS: &str = "SELECT TOP (20001) s.name, o.name, CASE o.type WHEN 'V' THEN 'VIEW' ELSE 'BASE TABLE' END, c.name, ty.name, CAST(COALESCE(c.is_nullable, 1) AS int), COALESCE(c.column_id, 0), CASE WHEN EXISTS (SELECT 1 FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id WHERE i.object_id = o.object_id AND i.is_primary_key = 1 AND ic.column_id = c.column_id) THEN 1 ELSE 0 END FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id LEFT JOIN sys.columns c ON c.object_id = o.object_id LEFT JOIN sys.types ty ON ty.user_type_id = c.user_type_id WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0 AND (@P1 IS NULL OR s.name = @P1) ORDER BY s.name, o.name, c.column_id";
const MSSQL_KEYS: &str = "SELECT TOP (50001) fk.name, s.name, t.name, c.name, rs.name, rt.name, rc.name, fkc.constraint_column_id, fk.delete_referential_action_desc, fk.update_referential_action_desc FROM sys.foreign_keys fk JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id JOIN sys.tables t ON t.object_id = fk.parent_object_id JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.columns c ON c.object_id = fkc.parent_object_id AND c.column_id = fkc.parent_column_id JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id JOIN sys.schemas rs ON rs.schema_id = rt.schema_id JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id WHERE (@P1 IS NULL OR s.name = @P1) ORDER BY s.name, t.name, fk.name, fkc.constraint_column_id";

fn kind(table_type: &str) -> String {
    if table_type == "VIEW" {
        "view"
    } else {
        "table"
    }
    .into()
}

/// PostgreSQL stores referential actions as one letter.
fn pg_action(code: &str) -> String {
    match code {
        "r" => "RESTRICT",
        "c" => "CASCADE",
        "n" => "SET NULL",
        "d" => "SET DEFAULT",
        _ => "NO ACTION",
    }
    .into()
}

pub async fn read(c: Connection, schema_filter: Option<String>) -> Result<Diagram, &'static str> {
    let started = Instant::now();
    c.validate()?;
    if !matches!(c.engine, Engine::Mongo | Engine::Sqlite) && c.database.trim().is_empty() {
        return Err("Choose a database before reading its diagram");
    }
    let schema_filter = schema_filter.filter(|s| !s.trim().is_empty());
    let mut database = c.database.clone();
    let (columns, keys) = match c.engine {
        Engine::Sqlite => {
            database = "main".into();
            let c = c.clone();
            tokio::task::spawn_blocking(move || sqlite_rows(&c))
                .await
                .map_err(|_| QUERY_FAILED)??
        }
        Engine::Redis => return Err("Redis stores keys, not tables; there is no diagram to draw"),
        Engine::Mongo => {
            let inspected = schema::inspect(c.clone()).await?;
            database = inspected.database.clone();
            let rows = inspected
                .objects
                .into_iter()
                .map(|o| ColumnRow {
                    schema: o.schema,
                    table: o.name,
                    kind: o.kind,
                    column: None,
                })
                .collect();
            (rows, vec![])
        }
        Engine::Postgres => {
            let (client, task) = connection::postgres(&c).await?;
            let result = async {
                let columns = client
                    .query(PG_COLUMNS, &[&schema_filter])
                    .await
                    .map_err(|_| QUERY_FAILED)?
                    .into_iter()
                    .map(|r| {
                        let name: Option<String> = r.try_get(3).map_err(|_| QUERY_FAILED)?;
                        Ok(ColumnRow {
                            schema: r.try_get(0).map_err(|_| QUERY_FAILED)?,
                            table: r.try_get(1).map_err(|_| QUERY_FAILED)?,
                            kind: kind(r.try_get::<_, &str>(2).map_err(|_| QUERY_FAILED)?),
                            column: match name {
                                Some(name) => Some((
                                    name,
                                    r.try_get::<_, Option<String>>(4)
                                        .map_err(|_| QUERY_FAILED)?
                                        .unwrap_or_default(),
                                    r.try_get::<_, Option<bool>>(5)
                                        .map_err(|_| QUERY_FAILED)?
                                        .unwrap_or(true),
                                    r.try_get::<_, i32>(6).map_err(|_| QUERY_FAILED)? as u32,
                                    r.try_get::<_, Option<bool>>(7)
                                        .map_err(|_| QUERY_FAILED)?
                                        .unwrap_or(false),
                                )),
                                None => None,
                            },
                        })
                    })
                    .collect::<Result<Vec<_>, &'static str>>()?;
                let keys = client
                    .query(PG_KEYS, &[&schema_filter])
                    .await
                    .map_err(|_| QUERY_FAILED)?
                    .into_iter()
                    .map(|r| {
                        let text = |i: usize| r.try_get::<_, String>(i).map_err(|_| QUERY_FAILED);
                        Ok(ForeignKeyRow {
                            name: text(0)?,
                            schema: text(1)?,
                            table: text(2)?,
                            column: text(3)?,
                            ref_schema: text(4)?,
                            ref_table: text(5)?,
                            ref_column: text(6)?,
                            ordinal: r.try_get::<_, i32>(7).map_err(|_| QUERY_FAILED)? as u32,
                            on_delete: pg_action(&text(8)?),
                            on_update: pg_action(&text(9)?),
                        })
                    })
                    .collect::<Result<Vec<_>, &'static str>>()?;
                Ok::<_, &'static str>((columns, keys))
            }
            .await;
            drop(client);
            task.abort();
            result?
        }
        Engine::Mysql => {
            let mut client = connection::mysql(&c).await?;
            type Col = (
                String,
                String,
                String,
                Option<String>,
                Option<String>,
                Option<String>,
                u64,
                i64,
            );
            type Key = (
                String,
                String,
                String,
                String,
                String,
                String,
                String,
                u64,
                String,
                String,
            );
            let columns: Result<Vec<Col>, _> = client.exec(MYSQL_COLUMNS, (&c.database,)).await;
            let keys: Result<Vec<Key>, _> = client.exec(MYSQL_KEYS, (&c.database,)).await;
            let _ = client.disconnect().await;
            let columns = columns
                .map_err(|_| QUERY_FAILED)?
                .into_iter()
                .map(
                    |(schema, table, t, name, ty, null, ordinal, pk)| ColumnRow {
                        schema,
                        table,
                        kind: kind(&t),
                        column: name.map(|name| {
                            (
                                name,
                                ty.unwrap_or_default(),
                                null.as_deref() == Some("YES"),
                                ordinal as u32,
                                pk != 0,
                            )
                        }),
                    },
                )
                .collect();
            let keys = keys
                .map_err(|_| QUERY_FAILED)?
                .into_iter()
                .map(
                    |(
                        name,
                        schema,
                        table,
                        column,
                        ref_schema,
                        ref_table,
                        ref_column,
                        ordinal,
                        on_delete,
                        on_update,
                    )| ForeignKeyRow {
                        name,
                        schema,
                        table,
                        column,
                        ref_schema,
                        ref_table,
                        ref_column,
                        ordinal: ordinal as u32,
                        on_delete,
                        on_update,
                    },
                )
                .collect();
            (columns, keys)
        }
        Engine::Mssql => {
            let mut client = connection::mssql(&c).await?;
            let filter = schema_filter.as_deref();
            let columns = client
                .query(MSSQL_COLUMNS, &[&filter])
                .await
                .map_err(|_| QUERY_FAILED)?
                .into_first_result()
                .await
                .map_err(|_| QUERY_FAILED)?
                .into_iter()
                .map(|r| ColumnRow {
                    schema: r.get::<&str, _>(0).unwrap_or_default().into(),
                    table: r.get::<&str, _>(1).unwrap_or_default().into(),
                    kind: kind(r.get::<&str, _>(2).unwrap_or_default()),
                    column: r.get::<&str, _>(3).map(|name| {
                        (
                            name.to_owned(),
                            r.get::<&str, _>(4).unwrap_or_default().to_owned(),
                            r.get::<i32, _>(5).unwrap_or(1) != 0,
                            r.get::<i32, _>(6).unwrap_or_default() as u32,
                            r.get::<i32, _>(7).unwrap_or_default() != 0,
                        )
                    }),
                })
                .collect();
            let keys = client
                .query(MSSQL_KEYS, &[&filter])
                .await
                .map_err(|_| QUERY_FAILED)?
                .into_first_result()
                .await
                .map_err(|_| QUERY_FAILED)?
                .into_iter()
                .map(|r| {
                    let text = |i: usize| r.get::<&str, _>(i).unwrap_or_default().to_owned();
                    ForeignKeyRow {
                        name: text(0),
                        schema: text(1),
                        table: text(2),
                        column: text(3),
                        ref_schema: text(4),
                        ref_table: text(5),
                        ref_column: text(6),
                        ordinal: r.get::<i32, _>(7).unwrap_or_default() as u32,
                        on_delete: text(8).replace('_', " "),
                        on_update: text(9).replace('_', " "),
                    }
                })
                .collect();
            (columns, keys)
        }
    };
    let mut diagram = assemble(c.engine, database, columns, keys);
    diagram.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(diagram)
}

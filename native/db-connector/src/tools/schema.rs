use super::Result;
use crate::{connection::Connection, query, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, time::Instant};
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Column {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub default: Option<String>,
    pub generated: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Index {
    pub name: String,
    pub primary: bool,
    pub unique: bool,
    pub columns: Vec<String>,
    pub details: Vec<String>,
    pub manual: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKey {
    pub name: String,
    pub columns: Vec<String>,
    pub parent_schema: String,
    pub parent: String,
    pub parent_columns: Vec<String>,
    pub on_delete: String,
    pub on_update: String,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Table {
    pub name: String,
    pub columns: Vec<Column>,
    pub indexes: Vec<Index>,
    pub foreign_keys: Vec<ForeignKey>,
}
fn literal(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}
pub fn quote(s: &str, engine: Engine) -> String {
    match engine {
        Engine::Mysql => {
            let tick = char::from(96);
            format!("{tick}{}{tick}", s.replace(tick, &format!("{tick}{tick}")))
        }
        Engine::Mssql => format!("[{}]", s.replace(']', "]]")),
        _ => format!("\"{}\"", s.replace('\"', "\"\"")),
    }
}
fn truth(s: &str) -> bool {
    ["true", "t", "1", "YES"].contains(&s)
}
async fn rows(c: &Connection, sql: String) -> Result<Vec<Vec<Option<String>>>> {
    let report = query::execute(c.clone(), sql, 5000)
        .await
        .map_err(str::to_owned)?;
    if report.error.is_some() {
        return Err(
            "Could not read complete schema metadata; check catalog permissions and server version"
                .into(),
        );
    }
    if report.truncated || report.sets.iter().any(|s| s.clipped || s.truncated) {
        return Err("Schema metadata exceeds the inspection limit; select a smaller schema".into());
    }
    Ok(report.sets.into_iter().flat_map(|s| s.rows).collect())
}
fn value(row: &[Option<String>], i: usize) -> String {
    row.get(i)
        .and_then(Option::as_ref)
        .cloned()
        .unwrap_or_default()
}
pub async fn snapshot(c: &Connection, schema: &str) -> Result<BTreeMap<String, Table>> {
    c.validate().map_err(str::to_owned)?;
    let filter = literal(schema);
    let columns=match c.engine{
 Engine::Postgres=>format!("SELECT cl.relname,a.attname,pg_catalog.format_type(a.atttypid,a.atttypmod),CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END,pg_get_expr(d.adbin,d.adrelid),CASE WHEN a.attgenerated<>'' OR a.attidentity<>'' THEN '1' ELSE '0' END FROM pg_catalog.pg_class cl JOIN pg_catalog.pg_namespace n ON n.oid=cl.relnamespace JOIN pg_catalog.pg_attribute a ON a.attrelid=cl.oid LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=cl.oid AND d.adnum=a.attnum WHERE n.nspname={filter} AND cl.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped ORDER BY cl.relname,a.attnum LIMIT 5001"),
 Engine::Mysql=>format!("SELECT c.TABLE_NAME,c.COLUMN_NAME,c.COLUMN_TYPE,c.IS_NULLABLE,c.COLUMN_DEFAULT,CASE WHEN c.EXTRA LIKE '%GENERATED%' OR c.EXTRA LIKE '%auto_increment%' THEN '1' ELSE '0' END FROM information_schema.COLUMNS c JOIN information_schema.TABLES t ON t.TABLE_SCHEMA=c.TABLE_SCHEMA AND t.TABLE_NAME=c.TABLE_NAME WHERE c.TABLE_SCHEMA={filter} AND t.TABLE_TYPE='BASE TABLE' ORDER BY c.TABLE_NAME,c.ORDINAL_POSITION LIMIT 5001"),
 Engine::Mssql=>format!("SELECT TOP (5001) t.name,c.name,ty.name+CASE WHEN ty.name IN ('varchar','char','varbinary','binary') THEN '('+CASE WHEN c.max_length=-1 THEN 'max' ELSE CONVERT(varchar(10),c.max_length) END+')' WHEN ty.name IN ('nvarchar','nchar') THEN '('+CASE WHEN c.max_length=-1 THEN 'max' ELSE CONVERT(varchar(10),c.max_length/2) END+')' WHEN ty.name IN ('decimal','numeric') THEN '('+CONVERT(varchar(10),c.precision)+','+CONVERT(varchar(10),c.scale)+')' WHEN ty.name IN ('datetime2','datetimeoffset','time') THEN '('+CONVERT(varchar(10),c.scale)+')' ELSE '' END,CASE WHEN c.is_nullable=1 THEN 'YES' ELSE 'NO' END,d.definition,CASE WHEN c.is_identity=1 OR c.is_computed=1 THEN '1' ELSE '0' END FROM sys.tables t JOIN sys.schemas s ON s.schema_id=t.schema_id JOIN sys.columns c ON c.object_id=t.object_id JOIN sys.types ty ON ty.user_type_id=c.user_type_id LEFT JOIN sys.default_constraints d ON d.object_id=c.default_object_id WHERE s.name={filter} AND t.is_ms_shipped=0 ORDER BY t.name,c.column_id"),
 _=>return Err("Schema comparison supports PostgreSQL, MySQL/MariaDB and SQL Server".into())};
    let mut tables = BTreeMap::<String, Table>::new();
    for row in rows(c, columns).await? {
        let name = value(&row, 0);
        let table = tables.entry(name.clone()).or_insert_with(|| Table {
            name,
            ..Default::default()
        });
        table.columns.push(Column {
            name: value(&row, 1),
            data_type: value(&row, 2),
            nullable: truth(&value(&row, 3)),
            default: row.get(4).cloned().flatten(),
            generated: truth(&value(&row, 5)),
        });
    }
    let index_sql=match c.engine{
 Engine::Postgres=>format!("SELECT t.relname,ci.relname,i.indisprimary::text,i.indisunique::text,a.attname,k.ordinality::text,pg_get_indexdef(i.indexrelid,k.ordinality::int,true)||\x27:\x27||COALESCE(pg_get_expr(i.indpred,i.indrelid),\x27\x27),CASE WHEN i.indpred IS NOT NULL OR i.indexprs IS NOT NULL OR k.ordinality>i.indnkeyatts OR am.amname<>'btree' OR NOT i.indisvalid THEN '1' ELSE '0' END FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_class ci ON ci.oid=i.indexrelid JOIN pg_am am ON am.oid=ci.relam CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum,ordinality) LEFT JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum WHERE n.nspname={filter} ORDER BY t.relname,ci.relname,k.ordinality LIMIT 5001"),
 Engine::Mysql=>format!("SELECT TABLE_NAME,INDEX_NAME,CASE WHEN INDEX_NAME='PRIMARY' THEN '1' ELSE '0' END,CASE WHEN NON_UNIQUE=0 THEN '1' ELSE '0' END,COLUMN_NAME,CAST(SEQ_IN_INDEX AS CHAR),CONCAT(COALESCE(COLLATION,''),':',COALESCE(CAST(SUB_PART AS CHAR),''),':',INDEX_TYPE),CASE WHEN SUB_PART IS NOT NULL OR COLUMN_NAME IS NULL OR INDEX_TYPE<>'BTREE' THEN '1' ELSE '0' END FROM information_schema.STATISTICS WHERE TABLE_SCHEMA={filter} ORDER BY TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX LIMIT 5001"),
 _=>format!("SELECT TOP (5001) t.name,i.name,CONVERT(varchar(1),i.is_primary_key),CONVERT(varchar(1),i.is_unique),c.name,CONVERT(varchar(10),ic.index_column_id),CONCAT(CONVERT(varchar(1),ic.is_descending_key),':',CONVERT(varchar(1),ic.is_included_column),':',COALESCE(i.filter_definition,''),':',i.type_desc),CASE WHEN ic.is_included_column=1 OR i.has_filter=1 OR i.type NOT IN (1,2) OR i.is_disabled=1 THEN '1' ELSE '0' END FROM sys.indexes i JOIN sys.tables t ON t.object_id=i.object_id JOIN sys.schemas s ON s.schema_id=t.schema_id JOIN sys.index_columns ic ON ic.object_id=i.object_id AND ic.index_id=i.index_id JOIN sys.columns c ON c.object_id=ic.object_id AND c.column_id=ic.column_id WHERE s.name={filter} AND i.name IS NOT NULL ORDER BY t.name,i.name,ic.index_column_id")};
    for row in rows(c, index_sql).await? {
        let Some(table) = tables.get_mut(&value(&row, 0)) else {
            continue;
        };
        let name = value(&row, 1);
        let at = if let Some(at) = table.indexes.iter().position(|i| i.name == name) {
            at
        } else {
            table.indexes.push(Index {
                name,
                primary: truth(&value(&row, 2)),
                unique: truth(&value(&row, 3)),
                columns: vec![],
                details: vec![],
                manual: false,
            });
            table.indexes.len() - 1
        };
        let index = &mut table.indexes[at];
        index.columns.push(value(&row, 4));
        index.details.push(value(&row, 6));
        index.manual |= truth(&value(&row, 7)) || value(&row, 4).is_empty();
    }
    let fk_sql=match c.engine{
 Engine::Postgres=>format!("SELECT t.relname,k.conname,a.attname,pn.nspname,p.relname,pa.attname,CASE k.confdeltype WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT' WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' ELSE 'SET DEFAULT' END,CASE k.confupdtype WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT' WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' ELSE 'SET DEFAULT' END FROM pg_constraint k JOIN pg_class t ON t.oid=k.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_class p ON p.oid=k.confrelid JOIN pg_namespace pn ON pn.oid=p.relnamespace CROSS JOIN LATERAL unnest(k.conkey,k.confkey) WITH ORDINALITY z(c,p,o) JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=z.c JOIN pg_attribute pa ON pa.attrelid=p.oid AND pa.attnum=z.p WHERE k.contype='f' AND n.nspname={filter} ORDER BY t.relname,k.conname,z.o LIMIT 5001"),
 Engine::Mysql=>format!("SELECT k.TABLE_NAME,k.CONSTRAINT_NAME,k.COLUMN_NAME,k.REFERENCED_TABLE_SCHEMA,k.REFERENCED_TABLE_NAME,k.REFERENCED_COLUMN_NAME,r.DELETE_RULE,r.UPDATE_RULE FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME AND r.TABLE_NAME=k.TABLE_NAME WHERE k.TABLE_SCHEMA={filter} AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY k.TABLE_NAME,k.CONSTRAINT_NAME,k.ORDINAL_POSITION LIMIT 5001"),
 _=>format!("SELECT TOP (5001) t.name,f.name,c.name,ps.name,p.name,pc.name,REPLACE(f.delete_referential_action_desc,'_',' '),REPLACE(f.update_referential_action_desc,'_',' ') FROM sys.foreign_keys f JOIN sys.tables t ON t.object_id=f.parent_object_id JOIN sys.schemas s ON s.schema_id=t.schema_id JOIN sys.tables p ON p.object_id=f.referenced_object_id JOIN sys.schemas ps ON ps.schema_id=p.schema_id JOIN sys.foreign_key_columns fc ON fc.constraint_object_id=f.object_id JOIN sys.columns c ON c.object_id=t.object_id AND c.column_id=fc.parent_column_id JOIN sys.columns pc ON pc.object_id=p.object_id AND pc.column_id=fc.referenced_column_id WHERE s.name={filter} ORDER BY t.name,f.name,fc.constraint_column_id")};
    for row in rows(c, fk_sql).await? {
        let Some(table) = tables.get_mut(&value(&row, 0)) else {
            continue;
        };
        let name = value(&row, 1);
        let at = if let Some(at) = table.foreign_keys.iter().position(|f| f.name == name) {
            at
        } else {
            table.foreign_keys.push(ForeignKey {
                name,
                columns: vec![],
                parent_schema: value(&row, 3),
                parent: value(&row, 4),
                parent_columns: vec![],
                on_delete: value(&row, 6),
                on_update: value(&row, 7),
            });
            table.foreign_keys.len() - 1
        };
        table.foreign_keys[at].columns.push(value(&row, 2));
        table.foreign_keys[at].parent_columns.push(value(&row, 5));
    }
    Ok(tables)
}
fn safe_type(s: &str) -> bool {
    let base = s
        .split(['(', ' ', '['])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    [
        "bool",
        "boolean",
        "bit",
        "tinyint",
        "smallint",
        "mediumint",
        "int",
        "integer",
        "bigint",
        "int2",
        "int4",
        "int8",
        "decimal",
        "numeric",
        "money",
        "smallmoney",
        "float",
        "real",
        "double",
        "text",
        "ntext",
        "char",
        "nchar",
        "varchar",
        "nvarchar",
        "character",
        "tinytext",
        "mediumtext",
        "longtext",
        "binary",
        "varbinary",
        "image",
        "bytea",
        "blob",
        "tinyblob",
        "mediumblob",
        "longblob",
        "date",
        "time",
        "timestamp",
        "timestamptz",
        "datetime",
        "datetime2",
        "datetimeoffset",
        "smalldatetime",
        "interval",
        "uuid",
        "uniqueidentifier",
        "json",
        "jsonb",
        "xml",
    ]
    .contains(&base.as_str())
        && s.len() < 256
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || " _(),.[]".contains(c))
}
fn alter_column(c: &Column, previous: &Column, engine: Engine, table: &str) -> Option<String> {
    if c.generated
        || previous.generated
        || c.default.is_some()
        || c.default != previous.default
        || !safe_type(&c.data_type)
    {
        return None;
    }
    let name = quote(&c.name, engine);
    Some(match engine {
        Engine::Postgres => {
            let mut sql = vec![];
            if c.data_type != previous.data_type {
                sql.push(format!(
                    "ALTER TABLE {table} ALTER COLUMN {name} TYPE {};",
                    c.data_type
                ));
            }
            if c.nullable != previous.nullable {
                sql.push(format!(
                    "ALTER TABLE {table} ALTER COLUMN {name} {} NOT NULL;",
                    if c.nullable { "DROP" } else { "SET" }
                ));
            }
            sql.join("\n")
        }
        Engine::Mysql => format!(
            "ALTER TABLE {table} MODIFY COLUMN {name} {} {};",
            c.data_type,
            if c.nullable { "NULL" } else { "NOT NULL" }
        ),
        Engine::Mssql => format!(
            "ALTER TABLE {table} ALTER COLUMN {name} {} {};",
            c.data_type,
            if c.nullable { "NULL" } else { "NOT NULL" }
        ),
        _ => return None,
    })
}
fn column_sql(c: &Column, engine: Engine) -> Option<String> {
    if c.generated || c.default.is_some() || !safe_type(&c.data_type) {
        return None;
    }
    Some(format!(
        "{} {} {}",
        quote(&c.name, engine),
        c.data_type,
        if c.nullable { "NULL" } else { "NOT NULL" }
    ))
}
pub fn diff(
    source: &BTreeMap<String, Table>,
    target: &BTreeMap<String, Table>,
    source_engine: Engine,
    target_engine: Engine,
    target_schema: &str,
) -> Value {
    let mut changes = vec![];
    let mut sql = vec![];
    let mut manual = 0usize;
    let same = source_engine == target_engine;
    for (name, table) in source {
        let qualified = format!(
            "{}.{}",
            quote(target_schema, target_engine),
            quote(name, target_engine)
        );
        let mut table_ready = target.contains_key(name);
        if let Some(old) = target.get(name) {
            for c in &table.columns {
                if let Some(previous) = old.columns.iter().find(|p| p.name == c.name) {
                    if previous != c {
                        let statement = if same {
                            alter_column(c, previous, target_engine, &qualified)
                        } else {
                            None
                        };
                        if let Some(text) = &statement {
                            sql.push(text.clone());
                        } else {
                            manual += 1;
                        }
                        changes.push(json!({"kind":"columnChanged","table":name,"column":c.name,"source":c,"target":previous,"sql":statement,"manual":statement.is_none(),"requiresDataValidation":true}));
                    }
                } else {
                    let statement = if same {
                        column_sql(c, target_engine)
                            .map(|definition| format!("ALTER TABLE {qualified} ADD {definition};"))
                    } else {
                        None
                    };
                    manual += usize::from(statement.is_none());
                    if let Some(s) = &statement {
                        sql.push(s.clone());
                    }
                    changes.push(json!({"kind":"columnMissing","table":name,"column":c.name,"source":c,"sql":statement,"manual":statement.is_none()}));
                }
            }
            for c in &old.columns {
                if !table.columns.iter().any(|p| p.name == c.name) {
                    changes.push(json!({"kind":"columnExtra","table":name,"column":c.name,"manual":true,"destructive":true}));
                    manual += 1;
                }
            }
        } else {
            let definitions = if same {
                table
                    .columns
                    .iter()
                    .map(|c| column_sql(c, target_engine))
                    .collect::<Option<Vec<_>>>()
            } else {
                None
            };
            let statement = definitions
                .map(|cols| format!("CREATE TABLE {qualified} (\n  {}\n);", cols.join(",\n  ")));
            if let Some(s) = &statement {
                sql.push(s.clone());
                table_ready = true;
            } else {
                manual += 1;
            }
            changes.push(json!({"kind":"tableMissing","table":name,"source":table,"sql":statement,"manual":statement.is_none()}));
        }
        for index in &table.indexes {
            let old = target.get(name).and_then(|t| {
                t.indexes.iter().find(|i| {
                    if index.primary {
                        i.primary
                    } else {
                        i.name == index.name
                    }
                })
            });
            if old == Some(index) {
                continue;
            }
            let ready = table_ready
                && same
                && old.is_none()
                && !index.manual
                && !index.columns.is_empty()
                && (source_engine != Engine::Postgres
                    || index
                        .columns
                        .iter()
                        .zip(&index.details)
                        .all(|(column, detail)| {
                            detail == &format!("{column}:")
                                || detail == &format!("{}:", quote(column, Engine::Postgres))
                        }))
                && (source_engine != Engine::Mssql
                    || index
                        .details
                        .iter()
                        .all(|detail| detail.ends_with(":NONCLUSTERED")))
                && index
                    .details
                    .iter()
                    .all(|d| !d.contains(" DESC") && !d.starts_with("D:") && !d.starts_with("1:"));
            let statement = if ready {
                let cols = index
                    .columns
                    .iter()
                    .map(|c| quote(c, target_engine))
                    .collect::<Vec<_>>()
                    .join(", ");
                Some(if index.primary {
                    format!("ALTER TABLE {qualified} ADD PRIMARY KEY ({cols});")
                } else {
                    format!(
                        "CREATE {}INDEX {} ON {qualified} ({cols});",
                        if index.unique { "UNIQUE " } else { "" },
                        quote(&index.name, target_engine)
                    )
                })
            } else {
                None
            };
            if let Some(s) = &statement {
                sql.push(s.clone());
            } else {
                manual += 1;
            }
            changes.push(json!({"kind":if index.primary{"primaryKeyChanged"}else{"indexChanged"},"table":name,"source":index,"target":old,"sql":statement,"manual":statement.is_none()}));
        }
        if let Some(old) = target.get(name) {
            for index in &old.indexes {
                if !table.indexes.iter().any(|i| {
                    if index.primary {
                        i.primary
                    } else {
                        i.name == index.name
                    }
                }) {
                    changes.push(json!({"kind":"indexExtra","table":name,"target":index,"manual":true,"destructive":true}));
                    manual += 1;
                }
            }
        }
        for fk in &table.foreign_keys {
            if target
                .get(name)
                .is_none_or(|t| !t.foreign_keys.iter().any(|f| f == fk))
            {
                changes.push(
                    json!({"kind":"foreignKeyChanged","table":name,"source":fk,"manual":true}),
                );
                manual += 1;
            }
        }
        if let Some(old) = target.get(name) {
            for fk in &old.foreign_keys {
                if !table.foreign_keys.iter().any(|f| f.name == fk.name) {
                    changes.push(
                        json!({"kind":"foreignKeyExtra","table":name,"target":fk,"manual":true}),
                    );
                    manual += 1;
                }
            }
        }
    }
    for (name, table) in target {
        if !source.contains_key(name) {
            changes.push(json!({"kind":"tableExtra","table":name,"target":table,"manual":true,"destructive":true}));
            manual += 1;
        }
    }
    json!({"connector":"rust","operation":"schemaCompare","equal":changes.is_empty(),"changes":changes,"sql":sql.join("\n\n"),"manualChanges":manual,"sqlComplete":manual==0,"warnings":["Preview only. SQL is never executed. Review locks, dependencies and existing rows before applying any statement.","Default/generated-column changes, foreign keys, destructive changes and cross-engine conversions require manual SQL review. Metadata is limited to the selected schema and visible objects."]})
}
pub async fn compare(
    source: Connection,
    target: Connection,
    source_schema: Option<String>,
    target_schema: Option<String>,
) -> Result<Value> {
    let started = Instant::now();
    let schema = |c: &Connection| match c.engine {
        Engine::Mysql => c.database.clone(),
        Engine::Mssql => "dbo".into(),
        _ => "public".into(),
    };
    let source_schema = source_schema
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| schema(&source));
    let target_schema = target_schema
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| schema(&target));
    if source_schema.len() > 128 || target_schema.len() > 128 {
        return Err("Schema name is too long".into());
    }
    let a = snapshot(&source, &source_schema).await?;
    let b = snapshot(&target, &target_schema).await?;
    let mut result = diff(&a, &b, source.engine, target.engine, &target_schema);
    if serde_json::to_vec(&result)
        .map_err(|_| "Could not encode schema differences")?
        .len()
        > 900_000
    {
        return Err(
            "Schema comparison report exceeds the size limit; select a smaller schema".into(),
        );
    }
    result["sourceSchema"] = json!(source_schema);
    result["targetSchema"] = json!(target_schema);
    result["elapsedMs"] = json!(started.elapsed().as_millis() as u64);
    Ok(result)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identifiers_are_quoted() {
        assert_eq!(
            quote("x\"; DROP TABLE y;--", Engine::Postgres),
            "\"x\"\"; DROP TABLE y;--\""
        );
        assert!(!safe_type("text);DROP TABLE x;--"));
    }
    #[test]
    fn differences_do_not_execute_or_silently_drop() {
        let mut a = BTreeMap::new();
        a.insert(
            "new".into(),
            Table {
                name: "new".into(),
                columns: vec![Column {
                    name: "id".into(),
                    data_type: "bigint".into(),
                    nullable: false,
                    default: None,
                    generated: false,
                }],
                ..Default::default()
            },
        );
        let r = diff(
            &a,
            &BTreeMap::new(),
            Engine::Postgres,
            Engine::Postgres,
            "public",
        );
        assert_eq!(r["equal"], false);
        assert!(r["sql"].as_str().unwrap().contains("CREATE TABLE"));
        let r = diff(&a, &BTreeMap::new(), Engine::Postgres, Engine::Mysql, "db");
        assert_eq!(r["sqlComplete"], false);
        assert_eq!(r["sql"], "");
    }
}

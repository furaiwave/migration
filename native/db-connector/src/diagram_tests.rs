//! The diagram request: tables, primary keys and foreign keys, as the ER diagram draws them.
use crate::diagram::{self, ColumnRow, ForeignKeyRow};
use crate::Engine;
use std::path::PathBuf;

fn fixture() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("db-connector-diagram-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("orders.sqlite");
    let _ = std::fs::remove_file(&file);
    let db = rusqlite::Connection::open(&file).unwrap();
    db.execute_batch(
        "CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
         CREATE TABLE orders (id INTEGER, region TEXT, customer INTEGER REFERENCES customers(id) ON DELETE CASCADE, PRIMARY KEY (region, id));
         CREATE TABLE lines (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES lines(id), order_region TEXT, order_id INTEGER, note INTEGER REFERENCES customers,
           FOREIGN KEY (order_region, order_id) REFERENCES orders(region, id));
         CREATE VIEW big AS SELECT * FROM orders;",
    )
    .unwrap();
    file
}

fn conn(file: &PathBuf) -> crate::connection::Connection {
    serde_json::from_value(
        serde_json::json!({ "engine": "sqlite", "file": file.to_string_lossy(), "readOnly": true }),
    )
    .unwrap()
}

#[tokio::test]
async fn sqlite_diagram_has_keys_and_one_edge_per_foreign_key() {
    let d = diagram::read(conn(&fixture()), None).await.unwrap();
    assert_eq!(d.database, "main");
    let names: Vec<_> = d
        .tables
        .iter()
        .map(|t| (t.name.as_str(), t.kind.as_str()))
        .collect();
    assert_eq!(
        names,
        vec![
            ("big", "view"),
            ("customers", "table"),
            ("lines", "table"),
            ("orders", "table")
        ]
    );
    let orders = d.tables.iter().find(|t| t.name == "orders").unwrap();
    let pk: Vec<_> = orders
        .columns
        .iter()
        .filter(|c| c.primary_key)
        .map(|c| c.name.as_str())
        .collect();
    assert_eq!(pk, vec!["id", "region"]);
    let mut fks: Vec<_> = d
        .foreign_keys
        .iter()
        .map(|f| {
            (
                f.table.as_str(),
                f.columns.join(","),
                f.ref_table.as_str(),
                f.ref_columns.join(","),
                f.on_delete.as_str(),
            )
        })
        .collect();
    fks.sort();
    assert_eq!(
        fks,
        vec![
            (
                "lines",
                "note".to_string(),
                "customers",
                "id".to_string(),
                "NO ACTION"
            ),
            (
                "lines",
                "order_region,order_id".to_string(),
                "orders",
                "region,id".to_string(),
                "NO ACTION"
            ),
            (
                "lines",
                "parent".to_string(),
                "lines",
                "id".to_string(),
                "NO ACTION"
            ),
            (
                "orders",
                "customer".to_string(),
                "customers",
                "id".to_string(),
                "CASCADE"
            ),
        ]
    );
    assert!(!d.truncated);
}

#[test]
fn assembling_groups_rows_and_marks_truncation() {
    let column = |table: &str, name: &str, ordinal: u32, pk: bool| ColumnRow {
        schema: "public".into(),
        table: table.into(),
        kind: "table".into(),
        column: Some((name.into(), "int".into(), false, ordinal, pk)),
    };
    let fk = |seq: u32, from: &str, to: &str| ForeignKeyRow {
        name: "fk_line_order".into(),
        schema: "public".into(),
        table: "line".into(),
        column: from.into(),
        ref_schema: "sales".into(),
        ref_table: "order".into(),
        ref_column: to.into(),
        ordinal: seq,
        on_delete: "CASCADE".into(),
        on_update: "NO ACTION".into(),
    };
    let rows = vec![
        column("line", "b", 2, false),
        column("line", "a", 1, true),
        column("order", "id", 1, true),
    ];
    let d = diagram::assemble(
        Engine::Postgres,
        "shop".into(),
        rows,
        vec![fk(2, "y", "id2"), fk(1, "x", "id1")],
    );
    assert_eq!(d.tables.len(), 2);
    assert_eq!(
        d.tables[0]
            .columns
            .iter()
            .map(|c| c.name.as_str())
            .collect::<Vec<_>>(),
        vec!["a", "b"]
    );
    assert_eq!(d.foreign_keys.len(), 1);
    assert_eq!(d.foreign_keys[0].columns, vec!["x", "y"]);
    assert_eq!(d.foreign_keys[0].ref_columns, vec!["id1", "id2"]);
    assert_eq!(d.foreign_keys[0].ref_schema, "sales");

    let many: Vec<_> = (0..1001)
        .map(|i| column(&format!("t{i:04}"), "id", 1, true))
        .collect();
    let d = diagram::assemble(Engine::Postgres, "big".into(), many, vec![]);
    assert_eq!(d.tables.len(), 1000);
    assert!(d.truncated);
}

fn fixture_with(name: &str, sql: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("db-connector-diagram-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join(name);
    let _ = std::fs::remove_file(&file);
    rusqlite::Connection::open(&file)
        .unwrap()
        .execute_batch(sql)
        .unwrap();
    file
}

#[tokio::test]
async fn sqlite_a_broken_view_does_not_hide_the_rest() {
    let file = fixture_with(
        "broken.sqlite",
        "CREATE TABLE gone (x INTEGER); CREATE VIEW stale AS SELECT x FROM gone; DROP TABLE gone;
         CREATE TABLE kept (id INTEGER PRIMARY KEY);",
    );
    let d = diagram::read(conn(&file), None).await.unwrap();
    let names: Vec<_> = d
        .tables
        .iter()
        .map(|t| (t.name.as_str(), t.columns.len()))
        .collect();
    assert_eq!(names, vec![("kept", 1), ("stale", 0)]);
}

#[tokio::test]
async fn sqlite_references_use_the_catalog_spelling_of_names() {
    let file = fixture_with(
        "case.sqlite",
        "CREATE TABLE Users (ID INTEGER PRIMARY KEY, Name TEXT);
         CREATE TABLE posts (id INTEGER PRIMARY KEY, AUTHOR INTEGER REFERENCES users(id), Editor INTEGER REFERENCES USERS);",
    );
    let d = diagram::read(conn(&file), None).await.unwrap();
    let mut keys: Vec<_> = d
        .foreign_keys
        .iter()
        .map(|f| {
            (
                f.columns.join(","),
                f.ref_table.clone(),
                f.ref_columns.join(","),
            )
        })
        .collect();
    keys.sort();
    assert_eq!(
        keys,
        vec![
            ("AUTHOR".to_string(), "Users".to_string(), "ID".to_string()),
            ("Editor".to_string(), "Users".to_string(), "ID".to_string()),
        ]
    );
}

#[test]
fn postgres_leaves_out_partitions_and_their_cloned_keys() {
    // No PostgreSQL server runs in these tests: the SQL text is pinned instead.
    assert!(diagram::PG_COLUMNS.contains("relispartition"));
    assert!(diagram::PG_KEYS.contains("con.conparentid = 0"));
}

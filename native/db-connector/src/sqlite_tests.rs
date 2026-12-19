//! SQLite through the same entry points as the server engines: test, catalog, inspect, query.
use crate::{connection, query, schema};
use std::path::PathBuf;

fn fixture() -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "db-connector-sqlite-{}-{}",
        std::process::id(),
        rand_suffix()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("shop.sqlite");
    let db = rusqlite::Connection::open(&file).unwrap();
    db.execute_batch(
        "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price NUMERIC, raw, picture BLOB);
         INSERT INTO items VALUES (1, 'тест', 12.5, 'x', x'00ff'), (2, 'b', 9223372036854775807, 7, NULL), (3, 'c', NULL, NULL, NULL);
         CREATE VIEW cheap AS SELECT name FROM items WHERE price < 20;
         CREATE INDEX items_name ON items(name);",
    )
    .unwrap();
    file
}
fn rand_suffix() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    N.fetch_add(1, Ordering::Relaxed)
}
fn conn(file: &PathBuf, read_only: bool) -> connection::Connection {
    serde_json::from_value(serde_json::json!({
        "engine": "sqlite", "file": file.to_string_lossy(), "readOnly": read_only
    }))
    .unwrap()
}

#[tokio::test]
async fn test_and_catalog_report_version_and_main() {
    let file = fixture();
    let info = connection::test(conn(&file, false)).await.unwrap();
    assert!(
        info.server_version.starts_with("SQLite 3."),
        "{}",
        info.server_version
    );
    assert_eq!(info.databases, vec!["main"]);
    assert_eq!(
        connection::catalog(conn(&file, false))
            .await
            .unwrap()
            .databases,
        vec!["main"]
    );
}

#[tokio::test]
async fn inspect_lists_tables_and_views_with_declared_types() {
    let file = fixture();
    let s = schema::inspect(conn(&file, false)).await.unwrap();
    assert_eq!(s.database, "main");
    let names: Vec<_> = s
        .objects
        .iter()
        .map(|o| (o.name.as_str(), o.kind.as_str()))
        .collect();
    assert_eq!(names, vec![("cheap", "view"), ("items", "table")]);
    let items = s.objects.iter().find(|o| o.name == "items").unwrap();
    let cols: Vec<_> = items
        .columns
        .iter()
        .map(|c| (c.name.as_str(), c.data_type.as_str(), c.nullable))
        .collect();
    assert_eq!(
        cols,
        vec![
            ("id", "INTEGER", true),
            ("name", "TEXT", false),
            ("price", "NUMERIC", true),
            ("raw", "", true),
            ("picture", "BLOB", true)
        ]
    );
    assert!(items.columns.iter().all(|c| c.ordinal >= 1));
}

#[tokio::test]
async fn query_runs_each_statement_and_keeps_exact_values() {
    let file = fixture();
    let r = query::execute(
        conn(&file, false),
        "SELECT id, name, price, picture FROM items ORDER BY id; SELECT 2 AS two".into(),
        2,
    )
    .await
    .unwrap();
    assert!(r.error.is_none(), "{:?}", r.error);
    assert_eq!(r.sets.len(), 2);
    let first = &r.sets[0];
    assert_eq!(first.columns[1].name, "name");
    assert_eq!(first.columns[1].data_type, "TEXT");
    assert_eq!(
        first.rows[0],
        vec![
            Some("1".into()),
            Some("тест".into()),
            Some("12.5".into()),
            Some("0x00ff".into())
        ]
    );
    assert_eq!(first.rows[1][2].as_deref(), Some("9223372036854775807"));
    assert_eq!(first.rows.len(), 2);
    assert!(first.truncated);
    assert_eq!(first.row_count, 3);
    assert_eq!(r.sets[1].rows[0][0].as_deref(), Some("2"));
}

#[tokio::test]
async fn writes_report_affected_rows_and_errors_name_the_problem() {
    let file = fixture();
    let r = query::execute(
        conn(&file, false),
        "UPDATE items SET name = name || '!' WHERE id < 3".into(),
        100,
    )
    .await
    .unwrap();
    assert_eq!(r.sets[0].affected_rows.as_deref(), Some("2"));
    let r = query::execute(
        conn(&file, false),
        "INSERT INTO items(id, name) VALUES (1, 'dup')".into(),
        100,
    )
    .await
    .unwrap();
    assert_eq!(r.error.unwrap().message, "Unique constraint violation");
    let r = query::execute(conn(&file, false), "SELEC 1".into(), 100)
        .await
        .unwrap();
    assert_eq!(r.error.unwrap().message, "SQL syntax error");
}

#[tokio::test]
async fn read_only_blocks_every_kind_of_write() {
    let file = fixture();
    let copy = file.with_file_name("copy.sqlite");
    for sql in [
        "INSERT INTO items(id, name) VALUES (9, 'z')".to_string(),
        format!(
            "VACUUM INTO '{}'",
            copy.to_string_lossy().replace('\'', "''")
        ),
        "CREATE TABLE t(x)".to_string(),
    ] {
        let r = query::execute(conn(&file, true), sql.clone(), 100)
            .await
            .unwrap();
        assert_eq!(
            r.error.map(|e| e.message),
            Some("Read-only connection: the statement changes data or structure"),
            "{sql}"
        );
    }
    assert!(!copy.exists());
    // ATTACH is "read-only" to SQLite itself; on a read-only connection it cannot create a file.
    let attached = file.with_file_name("attached.sqlite");
    let sql = format!(
        "ATTACH '{}' AS other; CREATE TABLE other.t(x)",
        attached.to_string_lossy().replace('\'', "''")
    );
    let r = query::execute(conn(&file, true), sql, 100).await.unwrap();
    assert!(r.error.is_some());
    assert!(!attached.exists());
    let r = query::execute(conn(&file, true), "SELECT count(*) FROM items".into(), 100)
        .await
        .unwrap();
    assert_eq!(r.sets[0].rows[0][0].as_deref(), Some("3"));
}

#[tokio::test]
async fn a_missing_file_is_not_created() {
    let file = fixture().with_file_name("absent.sqlite");
    assert_eq!(
        connection::test(conn(&file, false)).await.err(),
        Some("The SQLite file is missing")
    );
    assert!(query::execute(conn(&file, false), "SELECT 1".into(), 10)
        .await
        .is_err());
    assert!(!file.exists());
}

#[tokio::test]
async fn a_file_locked_by_another_writer_reports_busy() {
    let file = fixture();
    let holder = rusqlite::Connection::open(&file).unwrap();
    holder
        .execute_batch("BEGIN EXCLUSIVE; UPDATE items SET name = 'held';")
        .unwrap();
    let r = query::execute(conn(&file, false), "UPDATE items SET name = 'x'".into(), 10)
        .await
        .unwrap();
    assert_eq!(
        r.error.map(|e| e.message),
        Some("The SQLite file is busy: another program is writing to it")
    );
    holder.execute_batch("ROLLBACK").unwrap();
}

#[test]
fn validation_requires_an_absolute_file_path() {
    for file in ["", "relative.db", "C:/x\0y.db"] {
        let c: connection::Connection =
            serde_json::from_value(serde_json::json!({"engine":"sqlite","file":file})).unwrap();
        assert_eq!(c.validate(), Err("Invalid SQLite file"), "{file:?}");
    }
}

use super::*;
use parquet::file::reader::{FileReader, SerializedFileReader};
use serde_json::json;
use std::{
    fs,
    io::Write,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};
static SERIAL: AtomicU64 = AtomicU64::new(0);
struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!(
            "data-tools-tests-{}-{}",
            std::process::id(),
            SERIAL.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir(&p).unwrap();
        Self(p)
    }
    fn path(&self, name: &str) -> String {
        self.0.join(name).to_string_lossy().into_owned()
    }
    fn put(&self, name: &str, bytes: &[u8]) -> String {
        let p = self.path(name);
        fs::write(&p, bytes).unwrap();
        p
    }
    fn dataset(
        &self,
        name: &str,
        columns: serde_json::Value,
        rows: Vec<serde_json::Value>,
    ) -> String {
        let p = self.path(name);
        let mut f = fs::File::create(&p).unwrap();
        writeln!(f, "{}", json!({"columns":columns})).unwrap();
        for row in rows {
            writeln!(f, "{row}").unwrap();
        }
        p
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn columns() -> serde_json::Value {
    json!([{"name":"id","kind":"integer","nullable":false},{"name":"amount","kind":"decimal","nullable":true},{"name":"value","kind":"text","nullable":true}])
}
#[test]
fn reconciliation_is_order_independent_and_exact() {
    let t = Temp::new();
    let a = t.dataset(
        "a",
        columns(),
        vec![
            json!(["9007199254740993", "1.2300", null]),
            json!(["2", "0", ""]),
            json!(["3", "5", "missing"]),
        ],
    );
    let b = t.dataset(
        "b",
        columns(),
        vec![
            json!(["2", "-0.0", ""]),
            json!(["9007199254740993", "1.23", null]),
            json!(["4", "5", "extra"]),
        ],
    );
    let r = analysis::reconcile(&a, &b, &["id".into()], &t.path("idx")).unwrap();
    assert_eq!(r["matched"], 2);
    assert_eq!(r["missing"], 1);
    assert_eq!(r["extra"], 1);
    assert_eq!(r["equal"], false);
}
#[test]
fn null_empty_and_duplicate_keys_cannot_be_reported_equal() {
    let t = Temp::new();
    let a = t.dataset(
        "a",
        columns(),
        vec![
            json!(["1", "1", null]),
            json!(["1", "1", ""]),
            json!([null, "1", "null key"]),
        ],
    );
    let b = t.dataset("b", columns(), vec![json!(["1", "1", ""])]);
    let r = analysis::reconcile(&a, &b, &["id".into()], &t.path("idx")).unwrap();
    assert_eq!(r["changed"], 1);
    assert_eq!(r["duplicateSourceKeys"], 1);
    assert_eq!(r["nullSourceKeys"], 1);
    assert_eq!(r["equal"], false);
}
#[test]
fn quality_detects_invalid_dates_decimal_overflow_and_exact_bounds() {
    let t = Temp::new();
    let input=t.dataset("a",json!([{"name":"id","kind":"integer","nullable":false},{"name":"date","kind":"date","nullable":false},{"name":"money","kind":"decimal","nullable":false}]),vec![json!(["9007199254740993","2024-02-30","123.456"]),json!(["9007199254740993","2024-02-29","1"])]);
    let rules:Vec<analysis::Rule>=serde_json::from_value(json!([{"column":"money","precision":4,"scale":2},{"column":"id","max":"9007199254740992"}])).unwrap();
    let r = analysis::quality(&input, &["id".into()], &rules, &[], &t.path("idx")).unwrap();
    assert_eq!(r["duplicateKeys"], 1);
    assert_eq!(r["issues"], 5);
    assert_eq!(r["passed"], false);
}
#[test]
fn quality_checks_composite_references_and_skips_nullable_links() {
    let t = Temp::new();
    let c = json!([{"name":"a","kind":"integer","nullable":true},{"name":"b","kind":"text","nullable":true}]);
    let input = t.dataset(
        "child",
        c.clone(),
        vec![
            json!(["1", "ok"]),
            json!(["2", "missing"]),
            json!([null, "optional"]),
        ],
    );
    let parent = t.dataset("parent", c, vec![json!(["01", "ok"])]);
    let refs: Vec<analysis::Reference> = serde_json::from_value(
        json!([{"columns":["a","b"],"parent":parent,"parentColumns":["a","b"]}]),
    )
    .unwrap();
    let r = analysis::quality(&input, &[], &[], &refs, &t.path("idx")).unwrap();
    assert_eq!(r["orphans"], 1);
}
#[test]
fn export_round_trips_exact_values_nulls_binary_and_csv_escaping() {
    let t = Temp::new();
    let columns = json!([{"name":"big","kind":"integer","nullable":true},{"name":"amount","kind":"decimal","nullable":true},{"name":"when","kind":"date","nullable":true},{"name":"raw","kind":"binary","nullable":true},{"name":"label","kind":"text","nullable":true}]);
    let input = t.dataset(
        "input",
        columns,
        vec![
            json!([
                "18446744073709551615",
                "12345678901234567890.1234567890",
                "0001-01-01",
                "0x00ff",
                "quote,\"line\nnext"
            ]),
            json!([null, null, null, "0x", "\\N"]),
            json!(["0", "0", "2024-02-29", null, ""]),
        ],
    );
    let output = t.path("data.parquet");
    let r = export::export(&input, &output, "parquet").unwrap();
    assert_eq!(r["rows"], 3);
    let reader = SerializedFileReader::new(fs::File::open(&output).unwrap()).unwrap();
    let rows = reader
        .get_row_iter(None)
        .unwrap()
        .collect::<std::result::Result<Vec<_>, _>>()
        .unwrap();
    use parquet::record::RowAccessor;
    assert_eq!(rows[0].get_string(0).unwrap(), "18446744073709551615");
    assert_eq!(
        rows[0].get_string(1).unwrap(),
        "12345678901234567890.1234567890"
    );
    assert_eq!(rows[0].get_bytes(3).unwrap().data(), &[0, 255]);
    assert!(rows[1].get_bytes(3).unwrap().data().is_empty());
    assert_eq!(rows[1].get_string(4).unwrap(), "\\N");
    assert!(reader
        .metadata()
        .file_metadata()
        .key_value_metadata()
        .unwrap()
        .iter()
        .any(|kv| kv.key == "data-migrator.columns"));
    let csv = t.path("data.csv");
    export::export(&input, &csv, "csv").unwrap();
    let csv = fs::read_to_string(csv).unwrap();
    assert!(csv.contains("\"18446744073709551615\""));
    assert!(csv.contains("\"quote,\"\"line\nnext\""));
    assert!(csv.contains("\\N,\\N,\\N,\"0x\",\"\\N\""));
}
#[test]
fn export_does_not_overwrite_or_delete_an_existing_file() {
    let t = Temp::new();
    let input = t.dataset("a", columns(), vec![]);
    let output = t.put("existing", b"keep");
    assert!(export::export(&input, &output, "csv").is_err());
    assert_eq!(fs::read(output).unwrap(), b"keep");
}
#[test]
fn rejects_incomplete_dataset_and_invalid_binary_export_removes_partial_file() {
    let t = Temp::new();
    let p = t.put(
        "incomplete",
        b"{\"columns\":[{\"name\":\"x\",\"kind\":\"text\",\"nullable\":true}]}\n[\"unfinished\"]",
    );
    let mut d = dataset::Dataset::open(&p).unwrap();
    assert!(d.next().is_err());
    let input = t.dataset(
        "bad",
        json!([{"name":"b","kind":"binary","nullable":true}]),
        vec![json!(["0xodd"])],
    );
    let output = t.path("partial");
    assert!(export::export(&input, &output, "parquet").is_err());
    assert!(!std::path::Path::new(&output).exists());
}
fn dbf(memo: bool, count: u32) -> Vec<u8> {
    let len = if memo { 5u16 } else { 9 };
    let mut b = vec![0u8; 65 + len as usize * count as usize + 1];
    b[0] = if memo { 0x30 } else { 3 };
    b[4..8].copy_from_slice(&count.to_le_bytes());
    b[8..10].copy_from_slice(&65u16.to_le_bytes());
    b[10..12].copy_from_slice(&len.to_le_bytes());
    b[32..34].copy_from_slice(b"ID");
    b[43] = if memo { b'M' } else { b'N' };
    b[48] = (len - 1) as u8;
    b[64] = 13;
    for i in 0..count as usize {
        b[65 + i * len as usize] = b' ';
        for j in 1..len as usize {
            b[65 + i * len as usize + j] = b' ';
        }
    }
    let last = b.len() - 1;
    b[last] = 0x1a;
    b
}
fn file(name: &str, path: String) -> integrity::InputFile {
    integrity::InputFile {
        name: name.into(),
        path,
    }
}
#[test]
fn dbf_detects_truncation_counts_offsets_and_bad_memo_payloads() {
    let t = Temp::new();
    let valid = dbf(false, 2);
    let r = integrity::check(&[file("good.dbf", t.put("good", &valid))]).unwrap();
    assert_eq!(r["passed"], true);
    assert_eq!(r["tables"][0]["recordsScanned"], 2);
    let mut bad = valid.clone();
    bad.truncate(70);
    let r = integrity::check(&[file("bad.dbf", t.put("bad", &bad))]).unwrap();
    assert_eq!(r["passed"], false);
    assert_eq!(r["issues"][0]["offset"], 70);
    let mut bad = valid.clone();
    bad[4..8].copy_from_slice(&1u32.to_le_bytes());
    let r = integrity::check(&[file("count.dbf", t.put("count", &bad))]).unwrap();
    assert!(r["issues"]
        .as_array()
        .unwrap()
        .iter()
        .any(|i| i["code"] == "recordCountMismatch"));
    let mut table = dbf(true, 1);
    table[66..70].copy_from_slice(&1u32.to_le_bytes());
    let mut memo = vec![0u8; 520];
    memo[6..8].copy_from_slice(&512u16.to_be_bytes());
    memo[512..516].copy_from_slice(&1u32.to_be_bytes());
    memo[516..520].copy_from_slice(&100u32.to_be_bytes());
    let r = integrity::check(&[
        file("memo.dbf", t.put("mdbf", &table)),
        file("memo.fpt", t.put("mfpt", &memo)),
    ])
    .unwrap();
    assert_eq!(r["issues"][0]["code"], "memoPayloadTruncated");
    assert_eq!(r["issues"][0]["record"], 1);
    assert_eq!(r["issues"][0]["offset"], 66);
}
fn leaf(bytes: &mut [u8], at: usize, key: &[u8], record: u32) {
    bytes[at..at + 2].copy_from_slice(&3u16.to_le_bytes());
    bytes[at + 2..at + 4].copy_from_slice(&1u16.to_le_bytes());
    bytes[at + 14..at + 18].copy_from_slice(&u32::MAX.to_le_bytes());
    bytes[at + 18] = 15;
    bytes[at + 19] = 15;
    bytes[at + 20] = 32;
    bytes[at + 21] = 4;
    bytes[at + 22] = 4;
    bytes[at + 23] = 5;
    bytes[at + 24..at + 28].copy_from_slice(&record.to_le_bytes());
    bytes[at + 512 - key.len()..at + 512].copy_from_slice(key);
}
#[test]
fn compact_cdx_checks_tag_tree_and_record_bounds() {
    let t = Temp::new();
    let mut index = vec![0u8; 3584];
    index[0..4].copy_from_slice(&1024u32.to_le_bytes());
    index[12..14].copy_from_slice(&4u16.to_le_bytes());
    index[14] = 0x60;
    leaf(&mut index, 1024, b"TAG1", 2048);
    index[2048..2052].copy_from_slice(&3072u32.to_le_bytes());
    index[2060..2062].copy_from_slice(&4u16.to_le_bytes());
    index[2062] = 0x20;
    leaf(&mut index, 3072, b"0001", 1);
    let dbf = t.put("table", &dbf(false, 1));
    let r = integrity::check(&[
        file("t.dbf", dbf.clone()),
        file("t.cdx", t.put("valid-index", &index)),
    ])
    .unwrap();
    assert_eq!(r["passed"], true, "{r}");
    index[3096..3100].copy_from_slice(&2u32.to_le_bytes());
    let r = integrity::check(&[
        file("t.dbf", dbf),
        file("t.cdx", t.put("bad-index", &index)),
    ])
    .unwrap();
    assert_eq!(r["passed"], false);
    assert_eq!(r["issues"][0]["code"], "indexRecordOutsideTable");
    assert_eq!(r["issues"][0]["offset"], 3096);
}
#[test]
fn corruption_never_panics_on_short_headers() {
    let t = Temp::new();
    for n in [0, 1, 31, 32, 64, 65, 100] {
        let mut bytes = vec![0xff; n];
        if n > 0 {
            bytes[0] = 0x30;
        }
        let r = integrity::check(&[file("x.dbf", t.put(&format!("bad-{n}"), &bytes))]).unwrap();
        assert_eq!(r["passed"], false);
    }
}

#[test]
fn json_numbers_keep_arbitrary_precision_and_time_values_normalize() {
    assert_ne!(
        dataset::canonical("json", r#"{ "n": 123456789012345678901.1 }"#).unwrap(),
        dataset::canonical("json", r#"{ "n": 123456789012345678901.2 }"#).unwrap()
    );
    assert_eq!(
        dataset::canonical("json", r#"{ "x": 1.0, "y": true }"#).unwrap(),
        dataset::canonical("json", r#"{ "y": true, "x": 1 }"#).unwrap()
    );
    assert_eq!(
        dataset::canonical("datetime", "12:34:56.123000").unwrap(),
        "12:34:56.123"
    );
}

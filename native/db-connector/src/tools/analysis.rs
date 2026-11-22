use super::{
    dataset::{self, Column, Dataset, Row},
    Result,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rule {
    pub column: String,
    #[serde(default)]
    pub required: bool,
    pub max_length: Option<usize>,
    pub kind: Option<String>,
    pub precision: Option<usize>,
    pub scale: Option<usize>,
    pub min: Option<String>,
    pub max: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Reference {
    pub columns: Vec<String>,
    pub parent: String,
    pub parent_columns: Vec<String>,
}
fn index(path: &str) -> Result<Connection> {
    let db = Connection::open(path).map_err(|_| "Could not open temporary row index")?;
    db.execute_batch("PRAGMA cache_size=-16384; PRAGMA temp_store=FILE; PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; CREATE TABLE rows(side INTEGER NOT NULL,k BLOB NOT NULL,v BLOB NOT NULL,n INTEGER NOT NULL,seen INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(side,k)) WITHOUT ROWID; BEGIN;").map_err(|_|"Could not initialize row index")?;
    Ok(db)
}
fn sql<T>(r: rusqlite::Result<T>) -> Result<T> {
    r.map_err(|_| "Temporary row index failed; check free disk space".into())
}
fn sample(items: &mut Vec<Value>, kind: &str, row: u64, columns: &[String]) {
    if items.len() < 100 {
        items.push(json!({"kind":kind,"row":row,"columns":columns.iter().take(8).collect::<Vec<_>>(),"columnsTruncated":columns.len()>8}));
    }
}
fn sample_key(items: &mut Vec<Value>, kind: &str, row: u64, columns: &[String], key: &[u8]) {
    let length = items.len();
    sample(items, kind, row, columns);
    if items.len() > length {
        let text = String::from_utf8_lossy(key);
        items[length]["key"] = json!(text.chars().take(512).collect::<String>());
        items[length]["keyTruncated"] = json!(text.chars().count() > 512);
    }
}
fn checkpoint(db: &Connection, row: u64) -> Result<()> {
    if row.is_multiple_of(1000) {
        sql(db.execute_batch("COMMIT; BEGIN;"))?;
    }
    Ok(())
}
pub fn reconcile(source: &str, target: &str, keys: &[String], work: &str) -> Result<Value> {
    if keys.is_empty() {
        return Err("Choose primary key columns before reconciliation".into());
    }
    let mut a = Dataset::open(source)?;
    let mut b = Dataset::open(target)?;
    let key_indices = a.indices(keys)?;
    let names = a.columns.iter().map(|c| c.name.clone()).collect::<Vec<_>>();
    let mapping = b.indices(&names)?;
    if a.columns.len() != b.columns.len() {
        return Err("Map datasets to the same columns before reconciliation".into());
    }
    let db = index(work)?;
    let mut duplicates = [0u64; 2];
    let mut null_keys = [0u64; 2];
    let mut samples = vec![];
    while let Some(row) = a.next()? {
        let row = dataset::normalize(&a.columns, &row)?;
        let Some(key) = dataset::key(&row, &key_indices)? else {
            null_keys[0] += 1;
            sample(&mut samples, "nullSourceKey", a.row, keys);
            continue;
        };
        let digest = Sha256::digest(serde_json::to_vec(&row).map_err(|_| "Could not encode row")?);
        if sql(db.execute(
            "INSERT OR IGNORE INTO rows(side,k,v,n) VALUES(0,?1,?2,?3)",
            params![key, digest.as_slice(), a.row as i64],
        ))? == 0
        {
            duplicates[0] += 1;
            sample_key(&mut samples, "duplicateSourceKey", a.row, keys, &key);
        }
        checkpoint(&db, a.row)?;
    }
    let (mut matched, mut changed, mut extra) = (0u64, 0u64, 0u64);
    while let Some(row) = b.next()? {
        let mapped: Row = mapping.iter().map(|&i| row[i].clone()).collect();
        let row = dataset::normalize(&a.columns, &mapped)?;
        let Some(key) = dataset::key(&row, &key_indices)? else {
            null_keys[1] += 1;
            sample(&mut samples, "nullTargetKey", b.row, keys);
            continue;
        };
        if sql(db.execute(
            "INSERT OR IGNORE INTO rows(side,k,v,n) VALUES(1,?1,X'',?2)",
            params![&key, b.row as i64],
        ))? == 0
        {
            duplicates[1] += 1;
            sample_key(&mut samples, "duplicateTargetKey", b.row, keys, &key);
            continue;
        }
        let old = sql(db
            .query_row(
                "SELECT v FROM rows WHERE side=0 AND k=?1",
                params![&key],
                |r| r.get::<_, Vec<u8>>(0),
            )
            .optional())?;
        if let Some(old) = old {
            sql(db.execute("UPDATE rows SET seen=1 WHERE side=0 AND k=?1", params![key]))?;
            let digest =
                Sha256::digest(serde_json::to_vec(&row).map_err(|_| "Could not encode row")?);
            if old.as_slice() == digest.as_slice() {
                matched += 1;
            } else {
                changed += 1;
                sample_key(&mut samples, "changed", b.row, &names, &key);
            }
        } else {
            extra += 1;
            sample_key(&mut samples, "extra", b.row, keys, &key);
        }
        checkpoint(&db, b.row)?;
    }
    let missing = sql(db.query_row(
        "SELECT count(*) FROM rows WHERE side=0 AND seen=0",
        [],
        |r| r.get::<_, i64>(0),
    ))? as u64;
    let mut statement = sql(db.prepare("SELECT n,k FROM rows WHERE side=0 AND seen=0 LIMIT 100"))?;
    for row in sql(statement.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?))))?
    {
        let (row, key) = sql(row)?;
        sample_key(&mut samples, "missing", row as u64, keys, &key);
    }
    sql(db.execute_batch("COMMIT"))?;
    let differences =
        missing + extra + changed + duplicates.iter().sum::<u64>() + null_keys.iter().sum::<u64>();
    Ok(
        json!({"operation":"reconcile","sourceRows":a.row,"targetRows":b.row,"matched":matched,"changed":changed,"missing":missing,"extra":extra,"duplicateSourceKeys":duplicates[0],"duplicateTargetKeys":duplicates[1],"nullSourceKeys":null_keys[0],"nullTargetKeys":null_keys[1],"equal":differences==0,"samples":samples,"samplesTruncated":differences>samples.len() as u64,"warnings":["Reads are sequential snapshots. Quiesce writes for a definitive post-migration comparison; databases are never modified."]}),
    )
}
fn compare_numbers(a: &str, b: &str) -> Result<std::cmp::Ordering> {
    let a = dataset::decimal(a)?;
    let b = dataset::decimal(b)?;
    let (an, bn) = (a.starts_with('-'), b.starts_with('-'));
    if an != bn {
        return Ok(if an {
            std::cmp::Ordering::Less
        } else {
            std::cmp::Ordering::Greater
        });
    }
    let (a, b) = (a.trim_start_matches('-'), b.trim_start_matches('-'));
    let (ai, af) = a.split_once('.').unwrap_or((a, ""));
    let (bi, bf) = b.split_once('.').unwrap_or((b, ""));
    let n = af.len().max(bf.len());
    let af = format!("{af:0<n$}");
    let bf = format!("{bf:0<n$}");
    let order = ai.len().cmp(&bi.len()).then(ai.cmp(bi)).then(af.cmp(&bf));
    Ok(if an { order.reverse() } else { order })
}
fn violation(c: &Column, v: &Option<String>, rule: Option<&Rule>) -> Option<&'static str> {
    if v.is_none() {
        return if !c.nullable || rule.is_some_and(|r| r.required) {
            Some("required")
        } else {
            None
        };
    }

    let v = v.as_deref().unwrap();
    let kind = rule.and_then(|r| r.kind.as_deref()).unwrap_or(&c.kind);
    let normalized = match dataset::canonical(kind, v) {
        Ok(v) => v,
        Err(_) => return Some("invalidValue"),
    };

    if let Some(r) = rule {
        if r.max_length.is_some_and(|n| v.chars().count() > n) {
            return Some("tooLong");
        }

        if matches!(kind, "integer" | "decimal" | "float") {
            if let Some(p) = r.precision {
                let n = normalized.trim_start_matches('-');
                let (w, f) = n.split_once('.').unwrap_or((n, ""));
                let s = r.scale.unwrap_or(0);
                if f.len() > s || w.trim_start_matches('0').len() > p.saturating_sub(s) {
                    return Some("decimalOverflow");
                }
            }
            if r.min
                .as_ref()
                .is_some_and(|n| compare_numbers(v, n).is_ok_and(|o| o.is_lt()))
            {
                return Some("belowMinimum");
            }
            if r.max
                .as_ref()
                .is_some_and(|n| compare_numbers(v, n).is_ok_and(|o| o.is_gt()))
            {
                return Some("aboveMaximum");
            }
        }
    }
    None
}
fn typed_key(row: &Row, fields: &[(usize, String)]) -> Result<Option<Vec<u8>>> {
    if fields.iter().any(|(i, _)| row[*i].is_none()) {
        return Ok(None);
    }
    let values = fields
        .iter()
        .map(|(i, kind)| {
            row[*i]
                .as_ref()
                .map(|value| dataset::canonical(kind, value))
                .transpose()
        })
        .collect::<Result<Row>>()?;
    dataset::key(&values, &(0..values.len()).collect::<Vec<_>>())
}
pub fn quality(
    source: &str,
    keys: &[String],
    rules: &[Rule],
    references: &[Reference],
    work: &str,
) -> Result<Value> {
    let mut data = Dataset::open(source)?;
    let ids = data.indices(keys)?;
    let db = index(work)?;
    for rule in rules {
        data.indices(std::slice::from_ref(&rule.column))?;
        if rule.kind.as_ref().is_some_and(|k| {
            ![
                "integer", "decimal", "float", "date", "datetime", "boolean", "text", "binary",
                "json",
            ]
            .contains(&k.as_str())
        }) {
            return Err("Invalid destination type rule".into());
        }
        if rule
            .precision
            .is_some_and(|p| p == 0 || p > 1000 || rule.scale.unwrap_or(0) > p)
        {
            return Err("Invalid decimal rule".into());
        }
        for v in [&rule.min, &rule.max].into_iter().flatten() {
            dataset::decimal(v)?;
        }
    }
    let mut reference_indices = vec![];
    if references.len() > 32 {
        return Err("Too many reference checks".into());
    }
    for (r, reference) in references.iter().enumerate() {
        if reference.columns.is_empty() || reference.columns.len() != reference.parent_columns.len()
        {
            return Err("Reference column counts must match".into());
        }
        let child = data.indices(&reference.columns)?;
        let mut parent = Dataset::open(&reference.parent)?;
        let parent_ids = parent.indices(&reference.parent_columns)?;
        let parent_fields = parent_ids
            .iter()
            .map(|&i| (i, parent.columns[i].kind.clone()))
            .collect::<Vec<_>>();
        while let Some(row) = parent.next()? {
            if let Some(key) = typed_key(&row, &parent_fields)? {
                sql(db.execute(
                    "INSERT OR IGNORE INTO rows(side,k,v,n) VALUES(?1,?2,X'',?3)",
                    params![r as i64 + 1, key, parent.row as i64],
                ))?;
            }
            checkpoint(&db, parent.row)?;
        }
        reference_indices.push(
            child
                .into_iter()
                .zip(parent_fields.iter().map(|(_, kind)| kind.clone()))
                .collect::<Vec<_>>(),
        );
    }
    let (mut issues, mut duplicates, mut orphans) = (0u64, 0u64, 0u64);
    let mut samples = vec![];
    while let Some(row) = data.next()? {
        for (c, v) in data.columns.iter().zip(&row) {
            let rule = rules.iter().find(|r| r.column == c.name);
            if let Some(kind) = violation(c, v, rule) {
                issues += 1;
                sample(&mut samples, kind, data.row, std::slice::from_ref(&c.name));
            }
        }
        let normalized: Row = data
            .columns
            .iter()
            .zip(&row)
            .map(|(c, v)| {
                v.as_ref()
                    .map(|v| dataset::canonical(&c.kind, v).unwrap_or_else(|_| v.clone()))
            })
            .collect();
        if !ids.is_empty() {
            if let Some(key) = dataset::key(&normalized, &ids)? {
                if sql(db.execute(
                    "INSERT OR IGNORE INTO rows(side,k,v,n) VALUES(0,?1,X'',?2)",
                    params![key, data.row as i64],
                ))? == 0
                {
                    duplicates += 1;
                    issues += 1;
                    sample(&mut samples, "duplicateKey", data.row, keys);
                }
            } else {
                issues += 1;
                sample(&mut samples, "nullKey", data.row, keys);
            }
        }
        for (r, indices) in reference_indices.iter().enumerate() {
            let key = match typed_key(&row, indices) {
                Ok(key) => key,
                Err(_) => {
                    issues += 1;
                    sample(
                        &mut samples,
                        "invalidReferenceValue",
                        data.row,
                        &references[r].columns,
                    );
                    continue;
                }
            };
            if let Some(key) = key {
                let exists = sql(db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM rows WHERE side=?1 AND k=?2)",
                    params![r as i64 + 1, key],
                    |r| r.get::<_, bool>(0),
                ))?;
                if !exists {
                    orphans += 1;
                    issues += 1;
                    sample(&mut samples, "orphan", data.row, &references[r].columns);
                }
            }
        }
        checkpoint(&db, data.row)?;
    }
    sql(db.execute_batch("COMMIT"))?;
    Ok(
        json!({"operation":"quality","rows":data.row,"issues":issues,"duplicateKeys":duplicates,"orphans":orphans,"passed":issues==0,"samples":samples,"samplesTruncated":issues>samples.len() as u64,"checks":{"primaryKey":!ids.is_empty(),"foreignKeys":references.len(),"destinationRules":rules.len()},"warnings":if ids.is_empty(){vec!["No key columns selected; duplicate key detection was not run."]}else{vec![]}}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_bounds() {
        assert!(compare_numbers("9007199254740993", "9007199254740992")
            .unwrap()
            .is_gt());
        assert!(compare_numbers("-1.01", "-1.001").unwrap().is_lt());
        assert!(compare_numbers("0.1", "0.10").unwrap().is_eq());
    }
}

use super::Result;
use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs::File,
    io::{BufRead, BufReader, Read},
};
pub const MAX_ROW: usize = 64 * 1024 * 1024;
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Column {
    pub name: String,
    pub kind: String,
    pub nullable: bool,
    pub precision: Option<u32>,
    pub scale: Option<i32>,
    #[serde(default)]
    pub primary_key: bool,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Header {
    pub columns: Vec<Column>,
}
pub type Row = Vec<Option<String>>;
pub struct Dataset {
    pub columns: Vec<Column>,
    reader: BufReader<File>,
    pub row: u64,
}
fn line(reader: &mut BufReader<File>) -> Result<Option<String>> {
    let mut line = String::new();
    let n = reader
        .by_ref()
        .take((MAX_ROW + 1) as u64)
        .read_line(&mut line)
        .map_err(|_| "Could not read a UTF-8 dataset row")?;
    if n == 0 {
        return Ok(None);
    }
    if n > MAX_ROW {
        return Err("A dataset row exceeds 64 MiB".into());
    }
    if !line.ends_with('\n') {
        return Err("Dataset ended inside a row".into());
    }
    Ok(Some(line))
}
impl Dataset {
    pub fn open(path: &str) -> Result<Self> {
        let file = File::open(path).map_err(|_| "Could not open dataset")?;
        if !file
            .metadata()
            .map_err(|_| "Could not inspect dataset")?
            .is_file()
        {
            return Err("Expected a regular dataset file".into());
        }
        let mut reader = BufReader::new(file);
        let header: Header =
            serde_json::from_str(&line(&mut reader)?.ok_or("Dataset has no header")?)
                .map_err(|_| "Invalid dataset header")?;
        let mut names = HashSet::new();
        if header.columns.is_empty() || header.columns.len() > 512 {
            return Err("A dataset must have 1 to 512 columns".into());
        }
        for c in &header.columns {
            if c.name.is_empty()
                || c.name.contains('\0')
                || c.name.len() > 1024
                || !names.insert(&c.name)
                || ![
                    "text", "boolean", "integer", "decimal", "float", "date", "datetime", "binary",
                    "json",
                ]
                .contains(&c.kind.as_str())
            {
                return Err("Invalid or duplicate dataset column".into());
            }
        }
        Ok(Self {
            columns: header.columns,
            reader,
            row: 0,
        })
    }
    pub fn next(&mut self) -> Result<Option<Row>> {
        let Some(text) = line(&mut self.reader)? else {
            return Ok(None);
        };
        self.row += 1;
        let row: Row =
            serde_json::from_str(&text).map_err(|_| format!("Invalid dataset row {}", self.row))?;
        if row.len() != self.columns.len() {
            return Err(format!("Wrong column count at row {}", self.row));
        }
        Ok(Some(row))
    }
    pub fn indices(&self, names: &[String]) -> Result<Vec<usize>> {
        let mut seen = HashSet::new();
        names
            .iter()
            .map(|name| {
                if !seen.insert(name) {
                    return Err("Duplicate key column".into());
                }
                self.columns
                    .iter()
                    .position(|c| &c.name == name)
                    .ok_or_else(|| format!("Unknown column: {name}"))
            })
            .collect()
    }
}
// Exact decimal normalization: no floating point and no rounding, including exponent notation.
pub fn decimal(text: &str) -> Result<String> {
    if text.len() > 10000 {
        return Err("Numeric value is too long".into());
    }
    let (negative, body) = match text.as_bytes().first() {
        Some(b'-') => (true, &text[1..]),
        Some(b'+') => (false, &text[1..]),
        _ => (false, text),
    };
    let pieces: Vec<_> = body.split(['e', 'E']).collect();
    if pieces.len() > 2 {
        return Err("Invalid number".into());
    }
    let exp: i32 = if pieces.len() == 2 {
        pieces[1].parse().map_err(|_| "Invalid numeric exponent")?
    } else {
        0
    };
    if exp.unsigned_abs() > 10000 {
        return Err("Numeric exponent exceeds the exact value limit".into());
    }
    let parts: Vec<_> = pieces[0].split('.').collect();
    if parts.len() > 2
        || parts.iter().all(|s| s.is_empty())
        || parts.iter().any(|s| !s.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err("Invalid number".into());
    }
    let whole = parts[0];
    let fraction = parts.get(1).copied().unwrap_or("");
    let digits = format!("{whole}{fraction}");
    let point = whole.len() as i32 + exp;
    let expanded = if point <= 0 {
        format!("0.{}{}", "0".repeat((-point) as usize), digits)
    } else if point as usize >= digits.len() {
        format!("{}{}", digits, "0".repeat(point as usize - digits.len()))
    } else {
        format!(
            "{}.{}",
            &digits[..point as usize],
            &digits[point as usize..]
        )
    };
    let (whole, fraction) = expanded.split_once('.').unwrap_or((&expanded, ""));
    let whole = whole.trim_start_matches('0');
    let fraction = fraction.trim_end_matches('0');
    let whole = if whole.is_empty() { "0" } else { whole };
    Ok(format!(
        "{}{}{}{}",
        if negative && (whole != "0" || !fraction.is_empty()) {
            "-"
        } else {
            ""
        },
        whole,
        if fraction.is_empty() { "" } else { "." },
        fraction
    ))
}
pub fn bytes(text: &str) -> Result<Vec<u8>> {
    let text = text
        .strip_prefix("0x")
        .or_else(|| text.strip_prefix("\\x"))
        .unwrap_or(text);
    if !text.len().is_multiple_of(2) {
        return Err("Invalid hexadecimal binary value".into());
    }
    text.as_bytes()
        .chunks(2)
        .map(|pair| {
            std::str::from_utf8(pair)
                .ok()
                .and_then(|s| u8::from_str_radix(s, 16).ok())
                .ok_or_else(|| "Invalid hexadecimal binary value".into())
        })
        .collect()
}
pub fn datetime(text: &str) -> Result<String> {
    let text = text.replace(' ', "T");
    if let Ok(date) = DateTime::parse_from_rfc3339(&text) {
        return Ok(date
            .with_timezone(&chrono::Utc)
            .to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true));
    }
    if let Ok(time) = NaiveTime::parse_from_str(&text, "%H:%M:%S%.f") {
        return Ok(time.format("%H:%M:%S%.f").to_string());
    }
    NaiveDateTime::parse_from_str(&text, "%Y-%m-%dT%H:%M:%S%.f")
        .map(|d| d.format("%Y-%m-%dT%H:%M:%S%.f").to_string())
        .map_err(|_| "Invalid date or timestamp".into())
}
fn canonical_json(value: serde_json::Value) -> Result<serde_json::Value> {
    use serde_json::{json, Value};
    Ok(match value {
        Value::Null => json!(["null"]),
        Value::Bool(b) => json!(["boolean", b]),
        Value::String(s) => json!(["string", s]),
        Value::Number(n) => json!(["number", decimal(&n.to_string())?]),
        Value::Array(values) => json!([
            "array",
            values
                .into_iter()
                .map(canonical_json)
                .collect::<Result<Vec<_>>>()?
        ]),
        Value::Object(values) => {
            let sorted = values
                .into_iter()
                .collect::<std::collections::BTreeMap<_, _>>();
            let pairs = sorted
                .into_iter()
                .map(|(k, v)| canonical_json(v).map(|v| json!([k, v])))
                .collect::<Result<Vec<_>>>()?;
            json!(["object", pairs])
        }
    })
}
pub fn canonical(kind: &str, value: &str) -> Result<String> {
    match kind {
        "integer" => {
            let n = decimal(value)?;
            if n.contains('.') {
                Err("Non-integer value".into())
            } else {
                Ok(n)
            }
        }
        "decimal" => decimal(value),
        "float" => {
            let f: f64 = value.parse().map_err(|_| "Invalid floating point value")?;
            if !f.is_finite() {
                Err("Non-finite floating point value".into())
            } else {
                Ok(if f == 0.0 { "0".into() } else { f.to_string() })
            }
        }
        "boolean" => match value.to_ascii_lowercase().as_str() {
            "true" | "1" | "t" => Ok("true".into()),
            "false" | "0" | "f" => Ok("false".into()),
            _ => Err("Invalid boolean".into()),
        },
        "date" => NaiveDate::parse_from_str(value, "%Y-%m-%d")
            .map(|d| d.format("%Y-%m-%d").to_string())
            .map_err(|_| "Invalid date".into()),
        "datetime" => datetime(value),
        "binary" => bytes(value).map(|b| b.iter().map(|x| format!("{x:02x}")).collect()),
        "json" => {
            let value =
                serde_json::from_str::<serde_json::Value>(value).map_err(|_| "Invalid JSON")?;
            serde_json::to_string(&canonical_json(value)?)
                .map_err(|_| "Could not normalize JSON".into())
        }
        _ => Ok(value.into()),
    }
}
pub fn normalize(columns: &[Column], row: &Row) -> Result<Row> {
    columns
        .iter()
        .zip(row)
        .map(|(c, v)| {
            v.as_ref()
                .map(|v| canonical(&c.kind, v))
                .transpose()
                .map_err(|_| format!("Value cannot be normalized in column {}", c.name))
        })
        .collect()
}
pub fn key(row: &Row, indices: &[usize]) -> Result<Option<Vec<u8>>> {
    if indices.iter().any(|&i| row[i].is_none()) {
        return Ok(None);
    }
    serde_json::to_vec(&indices.iter().map(|&i| &row[i]).collect::<Vec<_>>())
        .map(Some)
        .map_err(|_| "Could not encode composite key".into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_numbers() {
        for (a, b) in [
            ("+0001.2300", "1.23"),
            ("-0.00", "0"),
            ("9007199254740993", "9007199254740993"),
            ("1.2e3", "1200"),
            ("1e-3", "0.001"),
        ] {
            assert_eq!(decimal(a).unwrap(), b);
        }
        for s in ["", "1.2.3", "NaN", "1e10000000"] {
            assert!(decimal(s).is_err());
        }
    }
    #[test]
    fn typed_values() {
        assert_eq!(
            canonical("datetime", "2024-01-01T02:00:00+02:00").unwrap(),
            "2024-01-01T00:00:00Z"
        );
        assert!(canonical("date", "2024-02-30").is_err());
        assert_eq!(canonical("binary", "0x00FF").unwrap(), "00ff");
        assert!(bytes("0x0").is_err());
        assert_eq!(
            key(&vec![Some("a|b".into()), Some("c".into())], &[0, 1])
                .unwrap()
                .unwrap(),
            br#"["a|b","c"]"#
        );
    }
}

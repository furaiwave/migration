use super::{
    dataset::{self, Column, Dataset, Row},
    Result,
};
use parquet::{
    basic::{ConvertedType, Repetition, Type as Physical},
    data_type::{BoolType, ByteArray, ByteArrayType, DoubleType},
    file::{properties::WriterProperties, writer::SerializedFileWriter},
    schema::types::Type,
};
use serde_json::{json, Value};
use std::{
    fs::{File, OpenOptions},
    io::{BufWriter, Write},
    sync::Arc,
};
fn failure<E>(_: E) -> String {
    "Export failed; check values, output storage and free space".into()
}
fn file(path: &str) -> Result<File> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(failure)
}
fn schema(columns: &[Column]) -> Result<Arc<Type>> {
    let fields = columns
        .iter()
        .map(|c| {
            let physical = match c.kind.as_str() {
                "boolean" => Physical::BOOLEAN,
                "float" => Physical::DOUBLE,
                _ => Physical::BYTE_ARRAY,
            };
            let converted = if c.kind == "binary" || physical != Physical::BYTE_ARRAY {
                ConvertedType::NONE
            } else {
                ConvertedType::UTF8
            };
            Type::primitive_type_builder(&c.name, physical)
                .with_repetition(Repetition::OPTIONAL)
                .with_converted_type(converted)
                .build()
                .map(Arc::new)
                .map_err(failure)
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(Arc::new(
        Type::group_type_builder("data")
            .with_fields(fields)
            .build()
            .map_err(failure)?,
    ))
}
fn group(writer: &mut SerializedFileWriter<File>, columns: &[Column], rows: &[Row]) -> Result<()> {
    let mut group = writer.next_row_group().map_err(failure)?;
    for (i, c) in columns.iter().enumerate() {
        let mut column = group
            .next_column()
            .map_err(failure)?
            .ok_or("Missing Parquet column")?;
        let defs = rows
            .iter()
            .map(|r| if r[i].is_some() { 1i16 } else { 0 })
            .collect::<Vec<_>>();
        let values = rows
            .iter()
            .filter_map(|r| r[i].as_deref())
            .collect::<Vec<_>>();
        match c.kind.as_str() {
            "boolean" => {
                let values = values
                    .into_iter()
                    .map(|v| dataset::canonical("boolean", v).map(|s| s == "true"))
                    .collect::<Result<Vec<_>>>()?;
                column
                    .typed::<BoolType>()
                    .write_batch(&values, Some(&defs), None)
                    .map_err(failure)?;
            }
            "float" => {
                let values = values
                    .into_iter()
                    .map(|v| {
                        dataset::canonical("float", v)
                            .and_then(|s| s.parse::<f64>().map_err(|_| "Invalid float".into()))
                    })
                    .collect::<Result<Vec<_>>>()?;
                column
                    .typed::<DoubleType>()
                    .write_batch(&values, Some(&defs), None)
                    .map_err(failure)?;
            }
            _ => {
                let values = values
                    .into_iter()
                    .map(|v| {
                        if c.kind == "binary" {
                            dataset::bytes(v).map(ByteArray::from)
                        } else {
                            Ok(ByteArray::from(v))
                        }
                    })
                    .collect::<Result<Vec<_>>>()?;
                column
                    .typed::<ByteArrayType>()
                    .write_batch(&values, Some(&defs), None)
                    .map_err(failure)?;
            }
        }
        column.close().map_err(failure)?;
    }
    group.close().map_err(failure)?;
    Ok(())
}
pub fn export(source: &str, output: &str, format: &str) -> Result<Value> {
    if !["csv", "parquet"].contains(&format) {
        return Err("Choose CSV or Parquet export".into());
    }
    let mut data = Dataset::open(source)?;
    let output_file = file(output)?;
    let result = (|| {
        if format == "csv" {
            let mut out = BufWriter::new(output_file);
            // Every non-null field is quoted; only NULL is the unquoted \\N token.
            let field = |out: &mut BufWriter<File>, value: Option<&str>| -> Result<()> {
                if let Some(value) = value {
                    out.write_all(b"\"").map_err(failure)?;
                    out.write_all(value.replace('\"', "\"\"").as_bytes())
                        .map_err(failure)?;
                    out.write_all(b"\"").map_err(failure)?;
                } else {
                    out.write_all(b"\\N").map_err(failure)?;
                }
                Ok(())
            };
            for (i, c) in data.columns.iter().enumerate() {
                if i > 0 {
                    out.write_all(b",").map_err(failure)?;
                }
                field(&mut out, Some(&c.name))?;
            }
            out.write_all(b"\r\n").map_err(failure)?;
            while let Some(row) = data.next()? {
                for (i, v) in row.iter().enumerate() {
                    if i > 0 {
                        out.write_all(b",").map_err(failure)?;
                    }
                    field(&mut out, v.as_deref())?;
                }
                out.write_all(b"\r\n").map_err(failure)?;
            }
            out.flush().map_err(failure)?;
        } else {
            let metadata=vec![parquet::file::metadata::KeyValue{key:"data-migrator.columns".into(),value:Some(serde_json::to_string(&data.columns).map_err(failure)?)},parquet::file::metadata::KeyValue{key:"data-migrator.exact-text".into(),value:Some("Integer, decimal, date and timestamp values retain their original exact text; binary uses BYTE_ARRAY.".into())}];
            let properties = Arc::new(
                WriterProperties::builder()
                    .set_key_value_metadata(Some(metadata))
                    .build(),
            );
            let mut out =
                SerializedFileWriter::new(output_file, schema(&data.columns)?, properties)
                    .map_err(failure)?;
            let mut batch = vec![];
            let mut bytes = 0usize;
            while let Some(row) = data.next()? {
                bytes += row.iter().flatten().map(String::len).sum::<usize>();
                batch.push(row);
                if batch.len() >= 1024 || bytes >= 8 * 1024 * 1024 {
                    group(&mut out, &data.columns, &batch)?;
                    batch.clear();
                    bytes = 0;
                }
            }
            if !batch.is_empty() {
                group(&mut out, &data.columns, &batch)?;
            }
            out.close().map_err(failure)?;
        }
        Ok(
            json!({"operation":"export","format":format,"rows":data.row,"bytes":std::fs::metadata(output).map_err(failure)?.len(),"columns":data.columns,"warnings":if format=="csv"{vec!["NULL is unquoted \\N; empty text and the literal \\N are quoted. Binary values are hexadecimal."]}else{vec!["Integers, decimals, dates and timestamps use exact UTF-8 text with logical source types in file metadata. Binary remains native BYTE_ARRAY."]}}),
        )
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(output);
    }
    result
}

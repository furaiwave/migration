pub mod analysis;
pub mod dataset;
pub mod export;
pub mod integrity;
pub mod schema;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{fs::File, io::Read, time::Instant};
pub type Result<T> = std::result::Result<T, String>;
#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum Manifest {
    Integrity {
        files: Vec<integrity::InputFile>,
    },
    Reconcile {
        source: String,
        target: String,
        keys: Vec<String>,
        work: String,
    },
    Quality {
        source: String,
        #[serde(default)]
        keys: Vec<String>,
        #[serde(default)]
        rules: Vec<analysis::Rule>,
        #[serde(default)]
        references: Vec<analysis::Reference>,
        work: String,
    },
    Export {
        source: String,
        output: String,
        format: String,
    },
}
pub fn run(path: &str) -> Result<Value> {
    let mut text = String::new();
    File::open(path)
        .map_err(|_| "Could not open tool manifest")?
        .take(262145)
        .read_to_string(&mut text)
        .map_err(|_| "Could not read tool manifest")?;
    if text.len() > 262144 {
        return Err("Tool manifest is too large".into());
    }
    let request: Manifest = serde_json::from_str(&text).map_err(|_| "Invalid tool manifest")?;
    let started = Instant::now();
    let mut report = match request {
        Manifest::Integrity { files } => integrity::check(&files)?,
        Manifest::Reconcile {
            source,
            target,
            keys,
            work,
        } => analysis::reconcile(&source, &target, &keys, &work)?,
        Manifest::Quality {
            source,
            keys,
            rules,
            references,
            work,
        } => analysis::quality(&source, &keys, &rules, &references, &work)?,
        Manifest::Export {
            source,
            output,
            format,
        } => export::export(&source, &output, &format)?,
    };
    report["connector"] = json!("rust");
    report["elapsedMs"] = json!(started.elapsed().as_millis() as u64);
    Ok(report)
}

#[cfg(test)]
mod tests;

mod connection;
mod dbf_write;
#[cfg(test)]
mod dbf_write_tests;
mod diagnostics;
mod diagram;
#[cfg(test)]
mod diagram_tests;
mod discovery;
mod query;
mod schema;
mod sqlite;
#[cfg(test)]
mod sqlite_tests;
mod tools;
mod wipe;
use serde::{Deserialize, Serialize};
use std::io::{self, Read};
use std::time::Duration;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Redis,
    Mysql,
    Mongo,
    Postgres,
    Mssql,
    Sqlite,
}
impl Engine {
    pub fn port(self) -> u16 {
        match self {
            Self::Redis => 6379,
            Self::Mysql => 3306,
            Self::Mongo => 27017,
            Self::Postgres => 5432,
            Self::Mssql => 1433,
            Self::Sqlite => 0,
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::Redis => "Redis",
            Self::Mysql => "MySQL / MariaDB",
            Self::Mongo => "MongoDB",
            Self::Postgres => "PostgreSQL",
            Self::Mssql => "Microsoft SQL Server",
            Self::Sqlite => "SQLite",
        }
    }
}
#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Discover,
    Tools {
        manifest: String,
    },
    SchemaCompare {
        source: connection::Connection,
        target: connection::Connection,
        #[serde(rename = "sourceSchema")]
        source_schema: Option<String>,
        #[serde(rename = "targetSchema")]
        target_schema: Option<String>,
    },
    Test {
        connection: connection::Connection,
    },
    Catalog {
        connection: connection::Connection,
    },
    Diagnose {
        endpoint: diagnostics::Endpoint,
    },
    Inspect {
        connection: connection::Connection,
    },
    /// Tables, primary and foreign keys for the ER diagram; `schema` narrows PostgreSQL/SQL Server.
    Diagram {
        connection: connection::Connection,
        #[serde(default)]
        schema: Option<String>,
    },
    Query {
        connection: connection::Connection,
        sql: String,
        #[serde(rename = "maxRows")]
        max_rows: usize,
    },
    /// Write one DBF record under the record locks of the programs that share the table.
    DbfWrite {
        path: String,
        #[serde(rename = "headerLength")]
        header_length: u64,
        #[serde(rename = "recordLength")]
        record_length: u64,
        #[serde(default)]
        recno: Option<u32>,
        /// Base64 of the record as the editor read it.
        #[serde(default)]
        expected: Option<String>,
        /// Base64 of the record to write.
        data: String,
        date: [u8; 3],
    },
    /// Overwrite and delete temporary data inside the gateway's marked temporary folder.
    Wipe {
        root: String,
        targets: Vec<String>,
    },
}

fn main() {
    let Ok(runtime) = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    else {
        println!(
            "{}",
            serde_json::json!({"ok":false,"error":"Native runtime could not start"})
        );
        return;
    };
    runtime.block_on(handle_request());
    // DNS resolution uses blocking OS calls. Do not let a timed-out resolver delay a ready response.
    runtime.shutdown_timeout(Duration::from_millis(100));
}
async fn handle_request() {
    // One request per process: secrets travel only through stdin, never command arguments or files.
    let mut input = String::new();
    let result = if io::stdin().take(262145).read_to_string(&mut input).is_err()
        || input.len() > 262144
    {
        serde_json::json!({ "ok": false, "error": "Invalid connector request" })
    } else {
        match serde_json::from_str::<Request>(&input) {
            Ok(Request::Tools { manifest }) => match tools::run(&manifest) {
                Ok(result) => serde_json::json!({"ok":true,"result":result}),
                Err(error) => serde_json::json!({"ok":false,"error":error}),
            },
            Ok(Request::SchemaCompare {
                source,
                target,
                source_schema,
                target_schema,
            }) => {
                match tools::schema::compare(source, target, source_schema, target_schema).await {
                    Ok(result) => serde_json::json!({"ok":true,"result":result}),
                    Err(error) => serde_json::json!({"ok":false,"error":error}),
                }
            }
            Ok(Request::Discover) => {
                match tokio::time::timeout(Duration::from_secs(15), discovery::discover()).await {
                    Ok(result) => serde_json::json!({"ok":true,"result":result}),
                    Err(_) => {
                        serde_json::json!({"ok":false,"error":"Local database discovery timed out"})
                    }
                }
            }
            Ok(Request::Test { connection }) => {
                match tokio::time::timeout(Duration::from_secs(12), connection::test(connection))
                    .await
                {
                    Ok(Ok(result)) => serde_json::json!({"ok":true,"result":result}),
                    Ok(Err(message)) => serde_json::json!({"ok":false,"error":message}),
                    Err(_) => {
                        serde_json::json!({"ok":false,"error":"Database connection timed out"})
                    }
                }
            }
            Ok(Request::Catalog { connection }) => {
                match tokio::time::timeout(Duration::from_secs(12), connection::catalog(connection))
                    .await
                {
                    Ok(Ok(result)) => serde_json::json!({"ok":true,"result":result}),
                    Ok(Err(message)) => serde_json::json!({"ok":false,"error":message}),
                    Err(_) => {
                        serde_json::json!({"ok":false,"error":"Database catalog request timed out"})
                    }
                }
            }
            Ok(Request::Inspect { connection }) => {
                match tokio::time::timeout(Duration::from_secs(12), schema::inspect(connection))
                    .await
                {
                    Ok(Ok(result)) => serde_json::json!({"ok":true,"result":result}),
                    Ok(Err(message)) => serde_json::json!({"ok":false,"error":message}),
                    Err(_) => {
                        serde_json::json!({"ok":false,"error":"Database structure inspection timed out"})
                    }
                }
            }
            Ok(Request::Diagram { connection, schema }) => {
                match tokio::time::timeout(
                    Duration::from_secs(20),
                    diagram::read(connection, schema),
                )
                .await
                {
                    Ok(Ok(result)) => serde_json::json!({"ok":true,"result":result}),
                    Ok(Err(message)) => serde_json::json!({"ok":false,"error":message}),
                    Err(_) => {
                        serde_json::json!({"ok":false,"error":"Reading the database diagram timed out"})
                    }
                }
            }
            Ok(Request::Query {
                connection,
                sql,
                max_rows,
            }) => match query::execute(connection, sql, max_rows).await {
                Ok(result) => serde_json::json!({"ok":true,"result":result}),
                Err(message) => serde_json::json!({"ok":false,"error":message}),
            },
            Ok(Request::DbfWrite {
                path,
                header_length,
                record_length,
                recno,
                expected,
                data,
                date,
            }) => {
                use base64::Engine as _;
                let decode =
                    |text: &str| base64::engine::general_purpose::STANDARD.decode(text).ok();
                let change = decode(&data).and_then(|data| {
                    let expected = match expected.as_deref() {
                        Some(text) => Some(decode(text)?),
                        None => None,
                    };
                    Some(dbf_write::Change {
                        path: path.into(),
                        header_length,
                        record_length,
                        recno,
                        expected,
                        data,
                        date,
                    })
                });
                match change
                    .map(|change| dbf_write::write(&change, std::time::Duration::from_millis(1500)))
                {
                    Some(Ok(recno)) => serde_json::json!({"ok":true,"result":{"recno":recno}}),
                    Some(Err(message)) => serde_json::json!({"ok":false,"error":message}),
                    None => serde_json::json!({"ok":false,"error":"Invalid connector request"}),
                }
            }
            Ok(Request::Wipe { root, targets }) => match wipe::run(&root, &targets) {
                Ok(result) => serde_json::json!({"ok":true,"result":result}),
                Err(error) => serde_json::json!({"ok":false,"error":error}),
            },
            Ok(Request::Diagnose { endpoint }) => match diagnostics::diagnose(endpoint).await {
                Ok(result) => serde_json::json!({"ok":true,"result":result}),
                Err(message) => serde_json::json!({"ok":false,"error":message}),
            },
            Err(_) => serde_json::json!({"ok":false,"error":"Invalid connector request"}),
        }
    };
    // Driver errors can contain passwords, URIs and data. Only static sanitized messages leave this process.
    println!("{result}");
}

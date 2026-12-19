//! SQLite files opened in place. The gateway resolves the desktop app's file token to `file`;
//! the connector never creates files and, when read-only, refuses any statement that writes.
use crate::connection::Connection;
use rusqlite::OpenFlags;
use std::path::Path;
use std::time::Duration;

#[cfg(not(test))]
pub(crate) const BUSY: Duration = Duration::from_secs(5);
#[cfg(test)]
pub(crate) const BUSY: Duration = Duration::from_millis(200);

pub(crate) const MISSING: &str = "The SQLite file is missing";
pub(crate) const READ_ONLY: &str = "Read-only connection: the statement changes data or structure";
pub(crate) const BUSY_TEXT: &str = "The SQLite file is busy: another program is writing to it";

pub(crate) fn validate(c: &Connection) -> Result<(), &'static str> {
    if c.file.is_empty()
        || c.file.len() > 4096
        || c.file.contains('\0')
        || !Path::new(&c.file).is_absolute()
    {
        return Err("Invalid SQLite file");
    }
    Ok(())
}

pub(crate) fn open(c: &Connection) -> Result<rusqlite::Connection, &'static str> {
    validate(c)?;
    if !Path::new(&c.file).is_file() {
        return Err(MISSING);
    }
    let access = if c.read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    };
    let db =
        rusqlite::Connection::open_with_flags(&c.file, access | OpenFlags::SQLITE_OPEN_NO_MUTEX)
            .map_err(|_| "The SQLite file could not be opened")?;
    db.busy_timeout(BUSY)
        .map_err(|_| "The SQLite file could not be opened")?;
    if c.read_only {
        db.execute_batch("PRAGMA query_only = ON")
            .map_err(|_| "The SQLite file could not be opened")?;
    }
    Ok(db)
}

/// `("SQLite 3.x.y", ["main"])`: a file holds one database.
pub(crate) fn info(c: &Connection) -> Result<(String, Vec<String>), &'static str> {
    let db = open(c)?;
    let version: String = db
        .query_row("SELECT sqlite_version()", [], |row| row.get(0))
        .map_err(|_| "The SQLite file could not be read")?;
    // Reading the schema proves the file is a database, not just any file.
    db.query_row("SELECT count(*) FROM sqlite_schema", [], |row| {
        row.get::<_, i64>(0)
    })
    .map_err(|_| "The file is not a SQLite database")?;
    Ok((format!("SQLite {version}"), vec!["main".into()]))
}

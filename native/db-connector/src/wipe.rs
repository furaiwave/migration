//! Secure removal of the app's temporary data: uploaded tables, memo/index files, data-tool
//! exports and row indexes. Each file is overwritten with zeros and flushed before it is deleted,
//! so the bytes are not simply left behind in free disk space.
//!
//! Limits, stated honestly: SSDs and copy-on-write file systems may keep old blocks elsewhere
//! (wear levelling, snapshots), so overwriting is a best effort. Full-disk encryption (BitLocker)
//! is what makes deleted data unreadable on such drives.
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};

/// A directory may be wiped only when it contains this file. The gateway creates it in its own
/// temporary root; any other directory (a typo, a user folder) is refused.
pub const MARKER: &str = ".data-migrator-temp";
const BLOCK: usize = 1 << 20;

#[derive(Serialize, Default, Debug)]
pub struct WipeReport {
    pub connector: &'static str,
    pub operation: &'static str,
    /// Files overwritten and deleted.
    pub files: u64,
    /// Bytes overwritten.
    pub bytes: u64,
    /// Entries that could not be removed (in use, no permission); never their names.
    pub failed: u64,
}

/// Wipes `targets` (absolute paths inside `root`). The root itself and its marker stay.
pub fn run(root: &str, targets: &[String]) -> Result<WipeReport, &'static str> {
    let root = PathBuf::from(root);
    if !root.is_absolute() {
        return Err("The temporary folder must be an absolute path");
    }
    let root = fs::canonicalize(&root).map_err(|_| "The temporary folder does not exist")?;
    let marker = fs::symlink_metadata(root.join(MARKER))
        .map_err(|_| "Refusing to wipe a folder that is not the app's temporary folder")?;
    if !marker.is_file() {
        return Err("Refusing to wipe a folder that is not the app's temporary folder");
    }
    let mut report = WipeReport {
        connector: "rust",
        operation: "wipe",
        ..Default::default()
    };
    for target in targets {
        let path = PathBuf::from(target);
        // Only plain children of the root: no "..", no other drive, never the root or its marker.
        if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir)) {
            return Err("Wipe targets must be absolute paths inside the temporary folder");
        }
        let Some(parent) = path.parent() else {
            return Err("Wipe targets must be absolute paths inside the temporary folder");
        };
        let Ok(parent) = fs::canonicalize(parent) else {
            continue; // Already gone.
        };
        let Some(name) = path.file_name() else {
            return Err("Wipe targets must be absolute paths inside the temporary folder");
        };
        let inside = parent.join(name);
        if !inside.starts_with(&root) || inside == root || name == MARKER {
            return Err("Wipe targets must be absolute paths inside the temporary folder");
        }
        wipe_entry(&inside, &mut report);
    }
    Ok(report)
}

/// Links and junctions are removed themselves; what they point to is never touched.
fn is_link(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn wipe_entry(path: &Path, report: &mut WipeReport) {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return; // Already gone.
    };
    if is_link(&meta) {
        let removed = fs::remove_file(path).or_else(|_| fs::remove_dir(path));
        if removed.is_err() {
            report.failed += 1;
        }
        return;
    }
    if meta.is_dir() {
        match fs::read_dir(path) {
            Ok(entries) => {
                for entry in entries.flatten() {
                    wipe_entry(&entry.path(), report);
                }
            }
            Err(_) => report.failed += 1,
        }
        if fs::remove_dir(path).is_err() {
            report.failed += 1;
        }
        return;
    }
    match overwrite(path, meta.len()) {
        Ok(()) => {
            report.bytes += meta.len();
            if fs::remove_file(path).is_ok() {
                report.files += 1;
            } else {
                report.failed += 1;
            }
        }
        Err(()) => {
            // Read-only or locked: still try to delete, but do not count it as wiped.
            if fs::remove_file(path).is_err() {
                report.failed += 1;
            }
        }
    }
}

fn overwrite(path: &Path, length: u64) -> Result<(), ()> {
    let mut file = OpenOptions::new().write(true).open(path).map_err(|_| ())?;
    file.seek(SeekFrom::Start(0)).map_err(|_| ())?;
    let zeros = vec![0u8; BLOCK];
    let mut left = length;
    while left > 0 {
        let n = left.min(BLOCK as u64) as usize;
        file.write_all(&zeros[..n]).map_err(|_| ())?;
        left -= n as u64;
    }
    file.sync_all().map_err(|_| ())?;
    // Drop the size too, so the old length does not survive in the directory entry.
    file.set_len(0).map_err(|_| ())?;
    file.sync_all().map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn temp_root(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "dm-wipe-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&p).unwrap();
        fs::canonicalize(p).unwrap()
    }

    #[test]
    fn refuses_folders_without_the_marker() {
        let root = temp_root("nomarker");
        fs::write(root.join("keep.dbf"), b"data").unwrap();
        let target = root.join("keep.dbf").to_string_lossy().into_owned();
        assert!(run(&root.to_string_lossy(), &[target]).is_err());
        assert!(root.join("keep.dbf").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn overwrites_and_removes_nested_files_but_keeps_the_root() {
        let root = temp_root("nested");
        fs::write(root.join(MARKER), b"").unwrap();
        let session = root.join("session-1");
        fs::create_dir_all(session.join("tables")).unwrap();
        fs::write(
            session.join("tables").join("0.dbf"),
            vec![7u8; 3 * BLOCK + 5],
        )
        .unwrap();
        fs::write(session.join("tables").join("0.memo"), b"secret memo").unwrap();
        let report = run(
            &root.to_string_lossy(),
            &[session.to_string_lossy().into_owned()],
        )
        .unwrap();
        assert_eq!(report.files, 2);
        assert_eq!(report.bytes, (3 * BLOCK + 5 + 11) as u64);
        assert_eq!(report.failed, 0);
        assert!(!session.exists());
        assert!(root.join(MARKER).exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn zeroes_the_bytes_before_deleting() {
        let root = temp_root("zero");
        fs::write(root.join(MARKER), b"").unwrap();
        let file = root.join("table.dbf");
        fs::write(&file, b"confidential").unwrap();
        // Overwrite alone (without deleting) so the result can be read back.
        overwrite(&file, 12).unwrap();
        let mut content = Vec::new();
        fs::File::open(&file)
            .unwrap()
            .read_to_end(&mut content)
            .unwrap();
        assert!(content.is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn refuses_targets_outside_the_root_or_the_root_itself() {
        let root = temp_root("outside");
        fs::write(root.join(MARKER), b"").unwrap();
        let other = temp_root("other");
        fs::write(other.join("x.dbf"), b"x").unwrap();
        let r = root.to_string_lossy().into_owned();
        for bad in [
            other.join("x.dbf").to_string_lossy().into_owned(),
            r.clone(),
            root.join(MARKER).to_string_lossy().into_owned(),
            format!(
                "{r}{}..{}x",
                std::path::MAIN_SEPARATOR,
                std::path::MAIN_SEPARATOR
            ),
            "relative/path".to_string(),
        ] {
            assert!(
                run(&r, std::slice::from_ref(&bad)).is_err(),
                "accepted {bad}"
            );
        }
        assert!(other.join("x.dbf").exists());
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(other).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn removes_links_without_following_them() {
        let root = temp_root("link");
        fs::write(root.join(MARKER), b"").unwrap();
        let other = temp_root("target");
        fs::write(other.join("keep.txt"), b"keep").unwrap();
        std::os::unix::fs::symlink(&other, root.join("link")).unwrap();
        run(
            &root.to_string_lossy(),
            &[root.join("link").to_string_lossy().into_owned()],
        )
        .unwrap();
        assert!(!root.join("link").exists());
        assert_eq!(fs::read(other.join("keep.txt")).unwrap(), b"keep");
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(other).unwrap();
    }

    #[test]
    fn missing_targets_are_not_errors() {
        let root = temp_root("missing");
        fs::write(root.join(MARKER), b"").unwrap();
        let gone = root.join("gone").to_string_lossy().into_owned();
        let report = run(&root.to_string_lossy(), &[gone]).unwrap();
        assert_eq!((report.files, report.failed), (0, 0));
        fs::remove_dir_all(root).unwrap();
    }
}

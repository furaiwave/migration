// Writing DBF records under the record locks of Clipper, Harbour, FoxPro and Visual FoxPro.
// The "other program" is a second handle on the same file: Windows byte-range locks and Linux
// open-file-description locks both conflict between handles, as between processes.
#![cfg(any(windows, target_os = "linux"))]

use crate::dbf_write::{self, Change, APPENDING, CONFLICT, LOCKED, TABLE_LOCKED};
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::Duration;

const HEADER: u64 = 65; // 32-byte header + one field descriptor + 0x0D
const RECORD: u64 = 6; // deletion flag + C(5)

fn table(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("db-connector-dbf-write-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(name);
    let mut bytes = vec![0u8; HEADER as usize];
    bytes[0] = 0x03;
    bytes[4..8].copy_from_slice(&2u32.to_le_bytes());
    bytes[8..10].copy_from_slice(&(HEADER as u16).to_le_bytes());
    bytes[10..12].copy_from_slice(&(RECORD as u16).to_le_bytes());
    bytes[32..36].copy_from_slice(b"NAME");
    bytes[43] = b'C';
    bytes[48] = 5;
    bytes[64] = 0x0D;
    bytes.extend_from_slice(b" alpha beta ");
    bytes.push(0x1A);
    std::fs::write(&path, bytes).unwrap();
    path
}

fn other_program(path: &Path) -> File {
    OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .unwrap()
}

fn update(path: &Path, recno: u32, expected: &[u8], data: &[u8]) -> Change {
    Change {
        path: path.to_path_buf(),
        header_length: HEADER,
        record_length: RECORD,
        recno: Some(recno),
        expected: Some(expected.to_vec()),
        data: data.to_vec(),
        date: [126, 12, 19],
    }
}

fn append(path: &Path, data: &[u8]) -> Change {
    Change {
        path: path.to_path_buf(),
        header_length: HEADER,
        record_length: RECORD,
        recno: None,
        expected: None,
        data: data.to_vec(),
        date: [126, 12, 19],
    }
}

const NOW: Duration = Duration::ZERO;

#[test]
fn lock_offsets_follow_each_program_family() {
    // Clipper/COMIX 1e9 + n, Clipper 5.3 and Harbour 4e9 + n, FoxPro at 0x40000000 + the record's
    // offset, Visual FoxPro with a structural index downwards from 0x7ffffffe.
    assert_eq!(
        dbf_write::record_locks(2, HEADER, RECORD),
        vec![
            1_000_000_002,
            0x4000_0000 + HEADER + RECORD,
            0x7fff_fffc,
            4_000_000_002
        ]
    );
    assert_eq!(
        dbf_write::HEADER_LOCKS,
        [1_000_000_000, 0x4000_0000, 0x7fff_fffe, 4_000_000_000]
    );
}

#[test]
fn an_update_is_written_and_its_locks_are_released() {
    let path = table("update.dbf");
    assert_eq!(
        dbf_write::write(&update(&path, 2, b" beta ", b" BETA "), NOW),
        Ok(2)
    );
    let bytes = std::fs::read(&path).unwrap();
    assert_eq!(
        &bytes[(HEADER + RECORD) as usize..(HEADER + 2 * RECORD) as usize],
        b" BETA "
    );
    assert_eq!(&bytes[1..4], &[126, 12, 19]);
    let other = other_program(&path);
    for offset in dbf_write::record_locks(2, HEADER, RECORD) {
        assert!(
            dbf_write::try_lock(&other, offset).unwrap(),
            "lock {offset} was released"
        );
    }
}

#[test]
fn a_record_another_program_has_locked_is_not_written() {
    for offset in dbf_write::record_locks(2, HEADER, RECORD) {
        let path = table(&format!("locked-{offset}.dbf"));
        let other = other_program(&path);
        assert!(dbf_write::try_lock(&other, offset).unwrap());
        assert_eq!(
            dbf_write::write(&update(&path, 2, b" beta ", b" BETA "), NOW),
            Err(LOCKED),
            "lock at {offset}"
        );
        assert!(
            std::fs::read(&path)
                .unwrap()
                .windows(6)
                .any(|w| w == b" beta "),
            "unchanged"
        );
        dbf_write::unlock(&other, offset).unwrap();
        assert_eq!(
            dbf_write::write(&update(&path, 2, b" beta ", b" BETA "), NOW),
            Ok(2),
            "free again"
        );
    }
}

#[test]
fn a_lock_on_another_record_does_not_stop_the_write() {
    let path = table("neighbour.dbf");
    let other = other_program(&path);
    for offset in dbf_write::record_locks(1, HEADER, RECORD) {
        assert!(dbf_write::try_lock(&other, offset).unwrap());
    }
    assert_eq!(
        dbf_write::write(&update(&path, 2, b" beta ", b" BETA "), NOW),
        Ok(2)
    );
}

#[test]
fn a_record_changed_since_it_was_read_is_a_conflict() {
    let path = table("conflict.dbf");
    assert_eq!(
        dbf_write::write(&update(&path, 2, b" BETA ", b" gamma"), NOW),
        Err(CONFLICT)
    );
    assert!(std::fs::read(&path)
        .unwrap()
        .windows(6)
        .any(|w| w == b" beta "));
}

#[test]
fn an_append_counts_the_record_and_marks_the_end() {
    let path = table("append.dbf");
    assert_eq!(dbf_write::write(&append(&path, b" gamma"), NOW), Ok(3));
    let bytes = std::fs::read(&path).unwrap();
    assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 3);
    assert_eq!(&bytes[(HEADER + 2 * RECORD) as usize..], b" gamma\x1A");
}

#[test]
fn an_append_waits_for_no_one_holding_the_header() {
    for offset in dbf_write::HEADER_LOCKS {
        let path = table(&format!("header-{offset}.dbf"));
        let other = other_program(&path);
        assert!(dbf_write::try_lock(&other, offset).unwrap());
        assert_eq!(
            dbf_write::write(&append(&path, b" gamma"), NOW),
            Err(TABLE_LOCKED),
            "lock at {offset}"
        );
        assert_eq!(
            std::fs::metadata(&path).unwrap().len(),
            HEADER + 2 * RECORD + 1
        );
    }
}

#[test]
fn an_append_while_another_program_is_appending_is_refused() {
    let path = table("half.dbf");
    let mut bytes = std::fs::read(&path).unwrap();
    bytes.pop();
    bytes.extend_from_slice(b" half");
    std::fs::write(&path, bytes).unwrap();
    assert_eq!(
        dbf_write::write(&append(&path, b" gamma"), NOW),
        Err(APPENDING)
    );
}

#[test]
fn a_lock_held_briefly_is_waited_for() {
    let path = table("brief.dbf");
    let other = other_program(&path);
    let offset = dbf_write::record_locks(2, HEADER, RECORD)[0];
    assert!(dbf_write::try_lock(&other, offset).unwrap());
    let release = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(150));
        dbf_write::unlock(&other, offset).unwrap();
        other
    });
    assert_eq!(
        dbf_write::write(
            &update(&path, 2, b" beta ", b" BETA "),
            Duration::from_secs(2)
        ),
        Ok(2)
    );
    release.join().unwrap();
}

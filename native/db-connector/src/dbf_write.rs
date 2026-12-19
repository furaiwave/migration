//! Writes one DBF record the way the programs sharing the table expect: while holding the record
//! locks they take before they change a record, so an old program that has the record open for
//! editing makes the write wait or fail instead of losing one of the two changes.
//!
//! Each program family locks a different byte far past the end of the file (the addresses are
//! Harbour's, which follows the originals): Clipper and COMIX at 1 000 000 000 + n, Clipper 5.3
//! and Harbour at 4 000 000 000 + n, FoxPro at 0x40000000 + the record's offset, and Visual
//! FoxPro with a structural index downwards from 0x7FFFFFFE. Which family owns a table cannot be
//! told from the file, so every write takes all of them; the header byte of each family is taken
//! for an append. Locks are held for the few milliseconds of the write.

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::thread::sleep;
use std::time::{Duration, Instant};

pub const LOCKED: &str =
    "The record is locked by another program. Try again when it is released there.";
pub const TABLE_LOCKED: &str =
    "Another program has locked the table or is adding a record. Try again in a moment.";
pub const CONFLICT: &str = "The record was changed by another program. Reload it.";
pub const APPENDING: &str =
    "Another program is adding records to this table. Try again in a moment.";
pub const EXCLUSIVE: &str = "The table is open exclusively in another program";
pub const READ_ONLY: &str = "The table is read-only";
const MISSING: &str = "The table file is missing";
const UNREADABLE: &str = "The table cannot be opened";
const BEYOND: &str = "The record is beyond the end of the file";
const INVALID: &str = "Invalid record";
const FAILED: &str = "The table could not be written";

pub struct Change {
    pub path: PathBuf,
    pub header_length: u64,
    pub record_length: u64,
    /// The record to replace; `None` appends one.
    pub recno: Option<u32>,
    /// The record as the editor read it: the write is refused when the file holds anything else.
    pub expected: Option<Vec<u8>>,
    pub data: Vec<u8>,
    /// YY (years since 1900), MM, DD of the last update, as the header stores it.
    pub date: [u8; 3],
}

pub const HEADER_LOCKS: [u64; 4] = [1_000_000_000, 0x4000_0000, 0x7fff_fffe, 4_000_000_000];

/// The bytes the program families lock for record `recno` (from 1), sorted, without repeats.
pub fn record_locks(recno: u32, header_length: u64, record_length: u64) -> Vec<u64> {
    let n = u64::from(recno);
    let mut offsets = vec![
        1_000_000_000 + n,
        4_000_000_000 + n,
        0x4000_0000 + (n - 1) * record_length + header_length,
    ];
    if let Some(offset) = 0x7fff_fffe_u64.checked_sub(n) {
        offsets.push(offset);
    }
    offsets.sort_unstable();
    offsets.dedup();
    offsets
}

/// Locks held on one handle, released on drop.
struct Held<'a> {
    file: &'a File,
    offsets: Vec<u64>,
}

impl Drop for Held<'_> {
    fn drop(&mut self) {
        for &offset in &self.offsets {
            let _ = unlock(self.file, offset);
        }
    }
}

/// Takes every lock or none: a lock another program holds is retried until `wait` runs out
/// (programs hold their own locks briefly while they write), then the write gives up with `busy`.
fn take<'a>(
    file: &'a File,
    offsets: &[u64],
    wait: Duration,
    busy: &'static str,
) -> Result<Held<'a>, &'static str> {
    let started = Instant::now();
    loop {
        let mut held = Held {
            file,
            offsets: Vec::with_capacity(offsets.len()),
        };
        let mut free = true;
        for &offset in offsets {
            match try_lock(file, offset) {
                Ok(true) => held.offsets.push(offset),
                Ok(false) => {
                    free = false;
                    break;
                }
                Err(_) => return Err(FAILED),
            }
        }
        if free {
            return Ok(held);
        }
        drop(held);
        if started.elapsed() >= wait {
            return Err(busy);
        }
        sleep(Duration::from_millis(25));
    }
}

fn open(path: &Path) -> Result<File, &'static str> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .map_err(|error| {
            match (error.kind(), error.raw_os_error()) {
                // ERROR_SHARING_VIOLATION: opened with FileShare.None / EXCLUSIVE.
                (_, Some(32)) if cfg!(windows) => EXCLUSIVE,
                (io::ErrorKind::PermissionDenied, _) | (io::ErrorKind::ReadOnlyFilesystem, _) => {
                    READ_ONLY
                }
                (io::ErrorKind::NotFound, _) => MISSING,
                _ => UNREADABLE,
            }
        })
}

fn write_at(mut file: &File, position: u64, bytes: &[u8]) -> Result<(), &'static str> {
    file.seek(SeekFrom::Start(position)).map_err(|_| FAILED)?;
    file.write_all(bytes).map_err(|_| FAILED)
}

fn read_at(mut file: &File, position: u64, length: usize) -> Result<Vec<u8>, &'static str> {
    let mut out = vec![0; length];
    file.seek(SeekFrom::Start(position)).map_err(|_| FAILED)?;
    file.read_exact(&mut out).map_err(|_| BEYOND)?;
    Ok(out)
}

/// Writes `change`, waiting up to `wait` for locks other programs hold. Returns the record number.
pub fn write(change: &Change, wait: Duration) -> Result<u32, &'static str> {
    if change.data.len() as u64 != change.record_length
        || change.record_length == 0
        || change.header_length < 33
    {
        return Err(INVALID);
    }
    let file = open(&change.path)?;
    let recno = match change.recno {
        Some(recno) => {
            if recno == 0 {
                return Err(INVALID);
            }
            let locks = take(
                &file,
                &record_locks(recno, change.header_length, change.record_length),
                wait,
                LOCKED,
            )?;
            let position = change.header_length + u64::from(recno - 1) * change.record_length;
            let current = read_at(&file, position, change.data.len())?;
            if change.expected.as_deref() != Some(current.as_slice()) {
                return Err(CONFLICT);
            }
            write_at(&file, position, &change.data)?;
            write_at(&file, 1, &change.date)?;
            file.sync_data().map_err(|_| FAILED)?;
            drop(locks);
            recno
        }
        None => {
            let header = take(&file, &HEADER_LOCKS, wait, TABLE_LOCKED)?;
            let count = u32::from_le_bytes(read_at(&file, 4, 4)?.try_into().map_err(|_| FAILED)?);
            let recno = count.checked_add(1).ok_or(INVALID)?;
            let position = change.header_length + u64::from(count) * change.record_length;
            // Another program part-way through its own append leaves more bytes than the count says.
            let size = file.metadata().map_err(|_| FAILED)?.len();
            if size != position && size != position + 1 {
                return Err(APPENDING);
            }
            let record = take(
                &file,
                &record_locks(recno, change.header_length, change.record_length),
                wait,
                LOCKED,
            )?;
            let mut bytes = change.data.clone();
            bytes.push(0x1A);
            write_at(&file, position, &bytes)?;
            write_at(&file, 4, &recno.to_le_bytes())?;
            write_at(&file, 1, &change.date)?;
            file.sync_data().map_err(|_| FAILED)?;
            drop(record);
            drop(header);
            recno
        }
    };
    Ok(recno)
}

/// Tries to lock one byte for this handle alone. `Ok(false)`: someone else holds it.
#[cfg(windows)]
pub fn try_lock(file: &File, offset: u64) -> io::Result<bool> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        LockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
    };
    let mut overlapped = overlapped(offset);
    // SAFETY: a valid handle owned by `file` and a zeroed OVERLAPPED that outlives the call.
    let done = unsafe {
        LockFileEx(
            file.as_raw_handle(),
            LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
            0,
            1,
            0,
            &mut overlapped,
        )
    };
    if done != 0 {
        return Ok(true);
    }
    let error = io::Error::last_os_error();
    // ERROR_LOCK_VIOLATION
    if error.raw_os_error() == Some(33) {
        Ok(false)
    } else {
        Err(error)
    }
}

#[cfg(windows)]
pub fn unlock(file: &File, offset: u64) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::UnlockFileEx;
    let mut overlapped = overlapped(offset);
    // SAFETY: as in `try_lock`.
    let done = unsafe { UnlockFileEx(file.as_raw_handle(), 0, 1, 0, &mut overlapped) };
    if done != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn overlapped(offset: u64) -> windows_sys::Win32::System::IO::OVERLAPPED {
    // SAFETY: OVERLAPPED is plain data; all zeros is its documented initial state.
    let mut overlapped: windows_sys::Win32::System::IO::OVERLAPPED = unsafe { std::mem::zeroed() };
    overlapped.Anonymous.Anonymous.Offset = offset as u32;
    overlapped.Anonymous.Anonymous.OffsetHigh = (offset >> 32) as u32;
    overlapped
}

/// Linux uses open-file-description locks, which conflict between handles of one process as well;
/// other Unix systems have process-wide POSIX locks.
#[cfg(unix)]
fn fcntl_lock(file: &File, offset: u64, kind: libc::c_int) -> io::Result<bool> {
    use std::os::unix::io::AsRawFd;
    // SAFETY: flock is plain data; zeroed is valid (l_pid must be 0 for OFD locks).
    let mut lock: libc::flock = unsafe { std::mem::zeroed() };
    lock.l_type = kind as _;
    lock.l_whence = libc::SEEK_SET as _;
    lock.l_start = offset as libc::off_t;
    lock.l_len = 1;
    #[cfg(target_os = "linux")]
    let command = libc::F_OFD_SETLK;
    #[cfg(not(target_os = "linux"))]
    let command = libc::F_SETLK;
    // SAFETY: a valid descriptor owned by `file` and a flock that outlives the call.
    if unsafe { libc::fcntl(file.as_raw_fd(), command, &mut lock) } == 0 {
        return Ok(true);
    }
    let error = io::Error::last_os_error();
    match error.raw_os_error() {
        Some(libc::EACCES) | Some(libc::EAGAIN) => Ok(false),
        _ => Err(error),
    }
}

#[cfg(unix)]
pub fn try_lock(file: &File, offset: u64) -> io::Result<bool> {
    fcntl_lock(file, offset, libc::F_WRLCK)
}

#[cfg(unix)]
pub fn unlock(file: &File, offset: u64) -> io::Result<()> {
    fcntl_lock(file, offset, libc::F_UNLCK).map(|_| ())
}

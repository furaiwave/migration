use super::Result;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs::File,
    io::{Read, Seek, SeekFrom},
};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputFile {
    pub name: String,
    pub path: String,
}
struct Disk {
    file: File,
    len: u64,
}
impl Disk {
    fn open(path: &str) -> Result<Self> {
        let file = File::open(path).map_err(|_| "Could not open integrity input")?;
        let m = file
            .metadata()
            .map_err(|_| "Could not inspect integrity input")?;
        if !m.is_file() {
            return Err("Expected a regular input file".into());
        }
        Ok(Self { file, len: m.len() })
    }
    fn read(&mut self, at: u64, n: usize) -> Result<Vec<u8>> {
        if at.checked_add(n as u64).is_none_or(|end| end > self.len) {
            return Err("Read outside file".into());
        }
        let mut bytes = vec![0; n];
        self.file
            .seek(SeekFrom::Start(at))
            .and_then(|_| self.file.read_exact(&mut bytes))
            .map_err(|_| "Could not read input file")?;
        Ok(bytes)
    }
}
fn u16le(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}
fn u32le(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(b[at..at + 4].try_into().unwrap())
}
fn u32be(b: &[u8], at: usize) -> u32 {
    u32::from_be_bytes(b[at..at + 4].try_into().unwrap())
}
#[derive(Clone)]
struct Field {
    name: String,
    kind: u8,
    at: usize,
    len: usize,
    null: Option<usize>,
}
struct Findings {
    issues: Vec<Value>,
    errors: u64,
    warnings: u64,
}
impl Findings {
    fn add(
        &mut self,
        file: &str,
        code: &str,
        offset: u64,
        row: Option<u64>,
        field: Option<&str>,
        warning: bool,
    ) {
        if warning {
            self.warnings += 1
        } else {
            self.errors += 1
        }
        if self.issues.len() < 200 {
            self.issues.push(json!({"file":file,"code":code,"offset":offset,"record":row,"field":field,"severity":if warning{"warning"}else{"error"}}));
        }
    }
}
fn memo_pointer(value: &[u8]) -> Result<u64> {
    if value.len() == 4 {
        return Ok(u32le(value, 0) as u64);
    }
    let text = std::str::from_utf8(value)
        .map_err(|_| "Invalid memo pointer")?
        .trim_matches([' ', '\0']);
    if text.is_empty() {
        Ok(0)
    } else {
        text.parse().map_err(|_| "Invalid memo pointer".into())
    }
}
fn memo_check(disk: &mut Disk, format: &str, block: u64) -> Result<u64> {
    let head = disk.read(0, 512)?;
    let size = if format == "fpt" {
        let n = u16::from_be_bytes([head[6], head[7]]) as u64;
        if n == 0 {
            512
        } else {
            n
        }
    } else {
        let n = u16le(&head, 20) as u64;
        if n > 0 && n.is_multiple_of(64) {
            n
        } else {
            512
        }
    };
    let at = block.checked_mul(size).ok_or("Memo offset overflow")?;
    if at < 512 || at >= disk.len {
        return Err("memoPointerOutsideFile".into());
    }
    if format == "fpt" {
        let block = disk.read(at, 8).map_err(|_| "memoHeaderTruncated")?;
        let kind = u32be(&block, 0);
        let len = u32be(&block, 4) as u64;
        if kind > 2 {
            return Err("memoBlockType".into());
        }
        if len > 64 * 1024 * 1024 {
            return Err("memoValueLimit".into());
        }
        if at + 8 + len > disk.len {
            return Err("memoPayloadTruncated".into());
        }
    } else {
        if at + 8 <= disk.len {
            let block = disk.read(at, 8)?;
            if u32le(&block, 0) == 0x0008ffff {
                let len = u32le(&block, 4) as u64;
                if len < 8 || at + len > disk.len {
                    return Err("memoPayloadTruncated".into());
                }
                if len > 64 * 1024 * 1024 + 8 {
                    return Err("memoValueLimit".into());
                }
                return Ok(at);
            }
        }
        let mut cursor = at;
        let end = disk.len.min(at + 64 * 1024 * 1024);
        loop {
            let n = (end - cursor).min(65536) as usize;
            if n == 0 {
                return Err("memoTerminatorMissing".into());
            }
            if disk.read(cursor, n)?.contains(&0x1a) {
                break;
            }
            cursor += n as u64;
        }
    }
    Ok(at)
}
fn cdx_tree(
    disk: &mut Disk,
    root: u64,
    key_len: usize,
    directory: bool,
    records: u64,
) -> Result<Vec<(Vec<u8>, u64)>> {
    if key_len == 0 || key_len > 240 {
        return Err("indexKeyLength".into());
    }
    let mut seen = HashSet::new();
    let mut stack = vec![root];
    let mut entries = vec![];
    while let Some(at) = stack.pop() {
        if at < 1024
            || at % 512 != 0
            || at + 512 > disk.len
            || !seen.insert(at)
            || seen.len() > 1_000_000
        {
            return Err(format!("indexTreePointer@{at}"));
        }
        let node = disk.read(at, 512)?;
        let count = u16le(&node, 2) as usize;
        for sibling in [u32le(&node, 4), u32le(&node, 8)] {
            let s = sibling as u64;
            if sibling != 0
                && sibling != u32::MAX
                && (s < 1024 || !s.is_multiple_of(512) || s + 512 > disk.len)
            {
                return Err(format!("indexSiblingPointer@{}", at + 4));
            }
        }
        if u16le(&node, 0) & 2 != 0 {
            if count == 0 {
                continue;
            }
            let width = node[23] as usize;
            let rec_bits = node[20] as u32;
            let dup_bits = node[21] as u32;
            if width == 0
                || width > 8
                || 24 + count * width > 512
                || rec_bits + dup_bits + node[22] as u32 > width as u32 * 8
                || rec_bits + dup_bits >= 64
            {
                return Err(format!("indexLeafLayout@{at}"));
            }
            let mut end = 512usize;
            let mut previous = vec![b' '; key_len];
            for i in 0..count {
                let mut packed = 0u64;
                for b in 0..width {
                    packed |= (node[24 + i * width + b] as u64) << (b * 8);
                }
                let rec = packed & u32le(&node, 14) as u64;
                let dup = ((packed >> rec_bits) & node[18] as u64) as usize;
                let trail = ((packed >> (rec_bits + dup_bits)) & node[19] as u64) as usize;
                if dup + trail > key_len || end < key_len - dup - trail {
                    return Err(format!("indexLeafKey@{at}"));
                }
                let fresh = key_len - dup - trail;
                end -= fresh;
                if end < 24 + count * width {
                    return Err(format!("indexLeafOverlap@{at}"));
                }
                let mut key = previous[..dup].to_vec();
                key.extend_from_slice(&node[end..end + fresh]);
                key.extend(std::iter::repeat_n(b' ', trail));
                previous = key.clone();
                if directory {
                    if entries.len() >= 10000 {
                        return Err("indexTagLimit".into());
                    }
                    entries.push((key, rec));
                } else if rec == 0 || rec > records {
                    return Err(format!(
                        "indexRecordOutsideTable@{}",
                        at + 24 + (i * width) as u64
                    ));
                }
            }
        } else {
            let width = key_len + 8;
            if count == 0 || 12 + count * width > 512 {
                return Err(format!("indexBranchLayout@{at}"));
            }
            for i in 0..count {
                let child = u32be(&node, 12 + i * width + key_len + 4);
                stack.push(child as u64);
            }
        }
    }
    Ok(entries)
}
fn cdx_check(disk: &mut Disk, records: u64) -> Result<()> {
    if disk.len < 1024 || !disk.len.is_multiple_of(512) {
        return Err("indexFileLength@0".into());
    }
    let header = disk.read(0, 1024)?;
    if header[14] & 0x20 == 0 {
        return Err("indexFormatUnsupported@14".into());
    }
    let entries = cdx_tree(
        disk,
        u32le(&header, 0) as u64,
        u16le(&header, 12) as usize,
        true,
        records,
    )?;
    let mut headers = HashSet::new();
    for (_, at) in entries {
        if at < 1024 || at % 512 != 0 || at + 1024 > disk.len || !headers.insert(at) {
            return Err(format!("indexTagPointer@{at}"));
        }
        let tag = disk.read(at, 1024)?;
        let expression = u16le(&tag, 510) as usize;
        let filter = u16le(&tag, 506) as usize;
        if expression > 512 || expression + filter > 512 {
            return Err(format!("indexExpressionLength@{}", at + 510));
        }
        cdx_tree(
            disk,
            u32le(&tag, 0) as u64,
            u16le(&tag, 12) as usize,
            false,
            records,
        )?;
    }
    Ok(())
}
fn dbf_check(input: &InputFile, files: &[InputFile], findings: &mut Findings) -> Result<Value> {
    let mut disk = Disk::open(&input.path)?;
    let name = &input.name;
    if disk.len < 32 {
        findings.add(name, "headerTruncated", 0, None, None, false);
        return Ok(json!({"file":name,"recordsScanned":0}));
    }
    let header = disk.read(0, 32)?;
    let version = header[0];
    let vfp = [0x30, 0x31, 0x32].contains(&version);
    let d2 = version == 2;
    let d7 = [4, 0x8c].contains(&version);
    if ![
        2, 3, 4, 5, 0x30, 0x31, 0x32, 0x43, 0x63, 0x83, 0x8b, 0x8c, 0xcb, 0xf5, 0xfb,
    ]
    .contains(&version)
    {
        findings.add(name, "unsupportedDbfVersion", 0, None, None, false);
        return Ok(json!({"file":name,"recordsScanned":0}));
    }
    let count = if d2 {
        u16le(&header, 1) as u64
    } else {
        u32le(&header, 4) as u64
    };
    let start = if d2 { 521 } else { u16le(&header, 8) as u64 };
    let record_len = if d2 {
        u16le(&header, 6) as usize
    } else {
        u16le(&header, 10) as usize
    };
    let (fields_at, width, name_len, type_at, len_at, offset_at) = if d2 {
        (8usize, 16usize, 11usize, 11usize, 12usize, None)
    } else if d7 {
        (68, 48, 32, 32, 33, None)
    } else {
        (32, 32, 11, 11, 16, Some(12usize))
    };
    if start < fields_at as u64 + 1 || start > disk.len || record_len < 1 {
        findings.add(name, "invalidRecordLayout", 8, None, None, false);
        return Ok(json!({"file":name,"declaredRecords":count,"recordsScanned":0}));
    }
    let descriptors = disk.read(0, start as usize)?;
    let mut fields = vec![];
    let mut pos = fields_at;
    let mut offset = 1;
    let mut null_bit = 0;
    let mut names = HashSet::new();
    while pos < descriptors.len() && descriptors[pos] != 0x0d {
        if pos + width > descriptors.len() {
            break;
        }
        let descriptor = &descriptors[pos..pos + width];
        let end = descriptor[..name_len]
            .iter()
            .position(|&b| b == 0)
            .unwrap_or(name_len);
        let field = String::from_utf8_lossy(&descriptor[..end])
            .trim()
            .to_owned();
        let len = descriptor[len_at] as usize;
        let kind = descriptor[type_at];
        let nullable = vfp && descriptor[18] & 2 != 0;
        let null = if nullable {
            let bit = null_bit;
            null_bit += 1;
            Some(bit)
        } else {
            None
        };
        if vfp && b"VQ".contains(&kind) {
            null_bit += 1;
        }
        if field.is_empty() || !names.insert(field.to_ascii_lowercase()) || len == 0 {
            findings.add(
                name,
                "invalidFieldDescriptor",
                pos as u64,
                None,
                Some(&field),
                false,
            );
        }
        if vfp {
            if let Some(at) = offset_at {
                let declared = u32le(descriptor, at) as usize;
                if declared != 0 && declared != offset {
                    findings.add(
                        name,
                        "fieldOffsetMismatch",
                        (pos + at) as u64,
                        None,
                        Some(&field),
                        false,
                    );
                }
            }
        }
        fields.push(Field {
            name: field,
            kind,
            at: offset,
            len,
            null,
        });
        offset += len;
        pos += width;
    }
    if pos >= descriptors.len() || descriptors[pos] != 0x0d {
        findings.add(
            name,
            "fieldTerminatorMissing",
            pos as u64,
            None,
            None,
            false,
        );
    }
    if offset != record_len {
        findings.add(name, "recordLengthMismatch", 10, None, None, false);
        return Ok(json!({"file":name,"declaredRecords":count,"recordsScanned":0}));
    }
    let null_field = fields.iter().find(|f| f.kind == b'0');
    if null_bit > 0 && null_field.is_none_or(|f| f.len * 8 < null_bit) {
        findings.add(name, "nullFlagsMissing", start, None, None, false);
    }
    let null_field = null_field.filter(|f| f.len * 8 >= null_bit);
    let stem = name.rsplit_once('.').map(|(s, _)| s).unwrap_or(name);
    let companion = files.iter().find(|f| {
        f.name.rsplit_once('.').is_some_and(|(s, e)| {
            s.eq_ignore_ascii_case(stem)
                && ["fpt", "dbt"].contains(&e.to_ascii_lowercase().as_str())
        })
    });
    let mut memo = companion.map(|f| Disk::open(&f.path)).transpose()?;
    if memo.as_ref().is_some_and(|m| m.len < 512) {
        findings.add(
            &companion.unwrap().name,
            "memoHeaderTruncated",
            0,
            None,
            None,
            false,
        );
        memo = None;
    }
    let memos = fields
        .iter()
        .filter(|f| b"MGP".contains(&f.kind) || f.kind == b'B' && !vfp)
        .collect::<Vec<_>>();
    let expected = start + count * record_len as u64;
    let physical = (disk.len - start) / record_len as u64;
    let available = count.min(physical);
    if disk.len < expected {
        findings.add(
            name,
            "recordsTruncated",
            disk.len,
            Some(available + 1),
            None,
            false,
        );
    }
    if disk.len > expected + 1 {
        findings.add(
            name,
            "recordCountMismatch",
            expected,
            Some(count + 1),
            None,
            false,
        );
    } else if disk.len == expected + 1 && disk.read(expected, 1)?[0] != 0x1a {
        findings.add(name, "unexpectedTrailingByte", expected, None, None, true);
    }
    let (mut live, mut deleted) = (0u64, 0u64);
    for row in 0..available {
        let at = start + row * record_len as u64;
        let record = disk.read(at, record_len)?;
        match record[0] {
            b' ' => live += 1,
            b'*' => deleted += 1,
            _ => findings.add(name, "invalidDeletionFlag", at, Some(row + 1), None, false),
        }
        for field in &memos {
            if field.null.is_some_and(|bit| {
                null_field.is_some_and(|f| record[f.at + bit / 8] & (1 << (bit % 8)) != 0)
            }) {
                continue;
            }
            let location = at + field.at as u64;
            let pointer = match memo_pointer(&record[field.at..field.at + field.len]) {
                Ok(n) => n,
                Err(_) => {
                    findings.add(
                        name,
                        "invalidMemoPointer",
                        location,
                        Some(row + 1),
                        Some(&field.name),
                        false,
                    );
                    continue;
                }
            };
            if pointer == 0 {
                continue;
            }
            if let (Some(memo), Some(companion)) = (&mut memo, companion) {
                let format = companion
                    .name
                    .rsplit('.')
                    .next()
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if let Err(code) = memo_check(memo, &format, pointer) {
                    findings.add(
                        name,
                        &code,
                        location,
                        Some(row + 1),
                        Some(&field.name),
                        false,
                    );
                }
            } else {
                findings.add(
                    name,
                    "memoFileMissing",
                    location,
                    Some(row + 1),
                    Some(&field.name),
                    false,
                );
            }
        }
    }
    if let Some(index) = files
        .iter()
        .find(|f| f.name.eq_ignore_ascii_case(&format!("{stem}.cdx")))
    {
        let mut disk = Disk::open(&index.path)?;
        if let Err(error) = cdx_check(&mut disk, count) {
            let (code, offset) = error
                .rsplit_once('@')
                .map(|(c, n)| (c, n.parse().unwrap_or(0)))
                .unwrap_or((&error, 0));
            findings.add(&index.name, code, offset, None, None, false);
        }
    } else if header[28] & 1 != 0 {
        findings.add(name, "structuralIndexMissing", 28, None, None, true);
    }
    Ok(
        json!({"file":name,"declaredRecords":count,"recordsScanned":available,"liveRecords":live,"deletedRecords":deleted,"recordLength":record_len,"firstRecordOffset":start,"memoReferencesChecked":!memos.is_empty()}),
    )
}
pub fn check(files: &[InputFile]) -> Result<Value> {
    if files.is_empty() || files.len() > 120 {
        return Err("Choose 1 to 120 DBF and companion files".into());
    }
    let mut names = HashSet::new();
    for f in files {
        if !names.insert(f.name.to_lowercase()) {
            return Err("Duplicate integrity filename".into());
        }
    }
    let mut findings = Findings {
        issues: vec![],
        errors: 0,
        warnings: 0,
    };
    let mut tables = vec![];
    for file in files
        .iter()
        .filter(|f| f.name.to_lowercase().ends_with(".dbf"))
    {
        tables.push(dbf_check(file, files, &mut findings)?);
    }
    if tables.is_empty() {
        return Err("Choose at least one DBF file".into());
    }
    for f in files
        .iter()
        .filter(|f| !f.name.to_lowercase().ends_with(".dbf"))
    {
        let stem = f.name.rsplit_once('.').map(|(s, _)| s).unwrap_or(&f.name);
        if !files
            .iter()
            .any(|f| f.name.eq_ignore_ascii_case(&format!("{stem}.dbf")))
        {
            findings.add(&f.name, "companionWithoutTable", 0, None, None, true);
        }
    }
    Ok(
        json!({"operation":"integrity","passed":findings.errors==0,"tables":tables,"errors":findings.errors,"warnings":findings.warnings,"issues":findings.issues,"issuesTruncated":findings.errors+findings.warnings>findings.issues.len()as u64,"scope":"DBF record layout and referenced memo blocks; compact CDX tree structure and record bounds. Index key expressions are not evaluated."}),
    )
}

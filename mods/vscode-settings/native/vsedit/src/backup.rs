//! Hot exit (backup.cjs): unsaved text kept in <herdr home>/mods/vscode-viewer/.backups/<path hash>.json when the
//! editor is closed from outside, offered back the next time the file opens. Same format and folder as the JS editor:
//! { path, text, cursor: { line, col (UTF-16) }, time (ms), mtimeMs, size }.

use crate::file::disk_stamp;
use crate::settings::herdr_home;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

pub fn backup_dir() -> PathBuf {
    std::env::var_os("VSEDIT_BACKUPS").map(PathBuf::from).unwrap_or_else(|| herdr_home().join("mods/vscode-viewer/.backups"))
}

/// djb2-xor over UTF-16 units in base 36 (main.js's hash).
pub fn path_hash(s: &str) -> String {
    let mut h: u32 = 5381;
    for u in s.encode_utf16() {
        h = h.wrapping_mul(33) ^ u as u32;
    }
    let mut out = vec![];
    loop {
        out.push(std::char::from_digit(h % 36, 36).unwrap());
        h /= 36;
        if h == 0 {
            break;
        }
    }
    out.iter().rev().collect()
}

pub fn backup_file(file: &Path) -> PathBuf {
    backup_dir().join(format!("{}.json", path_hash(&file.to_string_lossy())))
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

/// Synchronous: it runs right before the process ends. `cursor` is (line, UTF-16 col).
pub fn write(file: &Path, text: &str, cursor: (usize, usize)) -> std::io::Result<()> {
    use std::io::Write;
    let st = disk_stamp(file);
    let dir = backup_dir();
    fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    }
    let out = dir.join(format!("{}.json", path_hash(&file.to_string_lossy())));
    let tmp = out.with_extension(format!("json.{}.{}.tmp", std::process::id(), crate::file::random_suffix()));
    let v = json!({ "path": file.to_string_lossy(), "text": text, "cursor": { "line": cursor.0, "col": cursor.1 }, "time": now_ms() as u64,
        "mtimeMs": st.map(|s| s.mtime_ms), "size": st.map(|s| s.size) });
    let result = (|| {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(v.to_string().as_bytes())?;
        drop(f);
        fs::rename(&tmp, &out)
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

pub struct Backup {
    pub text: String,
    pub cursor: Option<(usize, usize)>,
    pub time: f64,
    mtime_ms: Option<f64>,
    size: Option<u64>,
}

/// The backup for this exact path.
pub fn read(file: &Path) -> Option<Backup> {
    let v: Value = serde_json::from_str(&fs::read_to_string(backup_file(file)).ok()?).ok()?;
    if v.get("path").and_then(Value::as_str) != Some(&*file.to_string_lossy()) {
        return None;
    }
    let cursor = v.get("cursor").and_then(|c| Some((c.get("line")?.as_u64()? as usize, c.get("col")?.as_u64()? as usize)));
    Some(Backup {
        text: v.get("text")?.as_str()?.to_string(),
        cursor,
        time: v.get("time").and_then(Value::as_f64).unwrap_or(0.0),
        mtime_ms: v.get("mtimeMs").and_then(Value::as_f64),
        size: v.get("size").and_then(Value::as_u64),
    })
}

pub fn remove(file: &Path) {
    let _ = fs::remove_file(backup_file(file));
}

/// True when the file on disk is no longer what it was when the backup was written (to the second).
pub fn changed_since(b: &Backup, file: &Path) -> bool {
    let st = disk_stamp(file);
    match (b.mtime_ms, st) {
        (None, st) => st.is_some(),
        (Some(_), None) => true,
        (Some(m), Some(s)) => (s.mtime_ms / 1000.0).floor() != (m / 1000.0).floor() || Some(s.size) != b.size,
    }
}

/// "2026-11-06 14:03" in local time.
pub fn stamp_text(ms: f64) -> String {
    let tm = crate::term::local_time((ms / 1000.0) as libc::time_t);
    format!("{}-{:02}-{:02} {:02}:{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hash_matches_main_js() {
        // node -e 'let h=5381;for(const c of "/tmp/a.txt")h=(h*33^c.charCodeAt(0))>>>0;console.log(h.toString(36))'
        assert_eq!(path_hash("/tmp/a.txt"), "1c9ga7v");
    }

    #[test]
    fn write_uses_restricted_permissions_for_dir_and_file() {
        let _ = crate::editor::tests::scratch();
        let _env = crate::inline::test_env_lock();
        let dir = std::env::temp_dir().join(format!("vsedit-backup-perm-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let prev = std::env::var_os("VSEDIT_BACKUPS");
        std::env::set_var("VSEDIT_BACKUPS", &dir);
        let target = dir.join("unsaved.txt");
        write(&target, "secret draft", (0, 3)).unwrap();
        let b = read(&target).unwrap();
        assert_eq!(b.text, "secret draft");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
            assert_eq!(fs::metadata(backup_file(&target)).unwrap().permissions().mode() & 0o777, 0o600);
        }
        match prev {
            Some(v) => std::env::set_var("VSEDIT_BACKUPS", v),
            None => std::env::remove_var("VSEDIT_BACKUPS"),
        }
        let _ = fs::remove_dir_all(&dir);
    }
}

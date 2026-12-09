//! User settings (settings.cjs): <herdr home>/vscode-settings.json with VS Code's names, files.autoSaveDelay in
//! seconds. A missing file is created with the defaults; unknown keys are kept when a setting is written back.

use crate::file::{self, Stamp};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

pub fn herdr_home() -> PathBuf {
    std::env::var_os("HERDR_APP_HOME").map(PathBuf::from).unwrap_or_else(|| home_dir().join(".config/herdr-app"))
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

pub fn settings_file() -> PathBuf {
    std::env::var_os("VSEDIT_SETTINGS").map(PathBuf::from).unwrap_or_else(|| herdr_home().join("vscode-settings.json"))
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum AutoSave {
    Off,
    AfterDelay,
    OnFocusChange,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    pub auto_save: AutoSave,
    pub auto_save_delay: f64,
    pub tab_size: usize,
    pub insert_spaces: bool,
    pub format_on_save: bool,
    pub trim_trailing_whitespace: bool,
    pub insert_final_newline: bool,
    pub breadcrumbs: bool,
    /// editor.hover.enabled: the hover after the pointer rests on a word
    pub hover: bool,
    /// editor.inlineSuggest.* (not written into a new file)
    pub inline: crate::inline::InlineSettings,
    /// extensions.ignoreRecommendations: no status bar offer to install a missing language server
    pub ignore_recommendations: bool,
    /// editor.codeLens: "N references" above declarations while a language server runs
    pub code_lens: bool,
    /// editor.find.seedSearchStringFromSelection: "never" | "always" | "selection"
    pub find_seed: &'static str,
    /// editor.find.autoFindInSelection: "never" | "always" | "multiline"
    pub find_in_selection: &'static str,
    /// editor.cursorStyle: "line" | "block" | "underline" | "line-thin" | "underline-thin" | "block-outline"
    pub cursor_style: &'static str,
    /// editor.cursorBlinking: "blink" | "smooth" | "phase" | "expand" | "solid"
    pub cursor_blinking: &'static str,
    /// editor.wordWrap: "off" | "on" | "wordWrapColumn" | "bounded" (wrap.rs)
    pub word_wrap: &'static str,
    /// editor.wordWrapColumn: 1-500
    pub word_wrap_column: usize,
    /// editor.wrappingIndent: "none" | "same" | "indent" | "deepIndent"
    pub wrapping_indent: &'static str,
    /// workbench.statusBar.visible (not written into a new file): false hides the status bar (vscode-memo's)
    pub status_bar: bool,
    /// workbench.colorTheme: "auto" | "dark" | "light"
    pub color_theme: String,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            auto_save: AutoSave::Off,
            auto_save_delay: 1.0,
            tab_size: 4,
            insert_spaces: true,
            format_on_save: false,
            trim_trailing_whitespace: false,
            insert_final_newline: false,
            breadcrumbs: true,
            hover: true,
            inline: crate::inline::InlineSettings::default(),
            ignore_recommendations: false,
            code_lens: true,
            find_seed: "always",
            find_in_selection: "never",
            cursor_style: "line",
            cursor_blinking: "blink",
            word_wrap: "off",
            word_wrap_column: 80,
            wrapping_indent: "same",
            status_bar: true,
            color_theme: "auto".into(),
        }
    }
}

fn defaults_json() -> Value {
    json!({
        "files.autoSave": "off", "files.autoSaveDelay": 1, "editor.tabSize": 4, "editor.insertSpaces": true,
        "editor.formatOnSave": false, "files.trimTrailingWhitespace": false, "files.insertFinalNewline": false,
        "breadcrumbs.enabled": true, "editor.hover.enabled": true, "extensions.ignoreRecommendations": false, "editor.codeLens": true,
        "editor.find.seedSearchStringFromSelection": "always", "editor.find.autoFindInSelection": "never",
        "editor.cursorStyle": "line", "editor.cursorBlinking": "blink",
        "editor.wordWrap": "off", "editor.wordWrapColumn": 80, "editor.wrappingIndent": "same",
    })
}

/// A raw object -> every setting with a valid value (invalid ones fall back to the default).
pub fn normalize(raw: &Value) -> Settings {
    let auto_save = match raw.get("files.autoSave").and_then(Value::as_str) {
        Some("afterDelay") => AutoSave::AfterDelay,
        Some("onFocusChange") => AutoSave::OnFocusChange,
        _ => AutoSave::Off,
    };
    let mut v = Settings { auto_save, ..Settings::default() };
    let num = |k: &str| match raw.get(k) {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok().or(if s.trim().is_empty() { Some(0.0) } else { None }),
        Some(Value::Bool(b)) => Some(*b as u8 as f64),
        _ => None,
    };
    if let Some(d) = num("files.autoSaveDelay").filter(|d| d.is_finite()) {
        v.auto_save_delay = d.clamp(0.1, 3600.0);
    }
    if let Some(t) = num("editor.tabSize").filter(|t| t.fract() == 0.0) {
        v.tab_size = t.clamp(1.0, 16.0) as usize;
    }
    let flag = |k: &str, d: bool| raw.get(k).and_then(Value::as_bool).unwrap_or(d);
    v.insert_spaces = flag("editor.insertSpaces", true);
    v.format_on_save = flag("editor.formatOnSave", false);
    v.trim_trailing_whitespace = flag("files.trimTrailingWhitespace", false);
    v.insert_final_newline = flag("files.insertFinalNewline", false);
    v.breadcrumbs = flag("breadcrumbs.enabled", true);
    v.hover = flag("editor.hover.enabled", true);
    v.inline = crate::inline::normalize(raw);
    v.ignore_recommendations = flag("extensions.ignoreRecommendations", false);
    v.code_lens = flag("editor.codeLens", true);
    v.status_bar = flag("workbench.statusBar.visible", true);
    let pick = |k: &str, of: &[&'static str], d: &'static str| raw.get(k).and_then(Value::as_str).and_then(|s| of.iter().find(|o| **o == s).copied()).unwrap_or(d);
    v.find_seed = pick("editor.find.seedSearchStringFromSelection", &["never", "always", "selection"], "always");
    v.find_in_selection = pick("editor.find.autoFindInSelection", &["never", "always", "multiline"], "never");
    v.cursor_style = pick("editor.cursorStyle", &["line", "block", "underline", "line-thin", "underline-thin", "block-outline"], "line");
    v.cursor_blinking = pick("editor.cursorBlinking", &["blink", "smooth", "phase", "expand", "solid"], "blink");
    v.word_wrap = pick("editor.wordWrap", crate::wrap::MODES, "off");
    v.wrapping_indent = pick("editor.wrappingIndent", crate::wrap::INDENTS, "same");
    v.color_theme = pick("workbench.colorTheme", &["auto", "dark", "light"], "auto").into();
    if let Some(c) = num("editor.wordWrapColumn").filter(|c| c.fract() == 0.0) {
        v.word_wrap_column = c.clamp(1.0, 500.0) as usize;
    }
    v
}

impl Settings {
    /// DECSCUSR for the cursor settings. Terminals have no thin variants, so line-thin is the bar and underline-thin
    /// the underline; only "solid" is steady, every other blinking value blinks.
    pub fn cursor_seq(&self) -> String {
        let shape = match self.cursor_style {
            "block" | "block-outline" => 1,
            "underline" | "underline-thin" => 3,
            _ => 5,
        };
        format!("\x1b[{} q", shape + (self.cursor_blinking == "solid") as u8)
    }

    pub fn resolved_theme_file(&self) -> &'static str {
        match self.color_theme.as_str() {
            "light" => "theme-light.json",
            "dark" => "theme.json",
            _ => if read_appearance() == "light" { "theme-light.json" } else { "theme.json" },
        }
    }

    pub(crate) fn resolved_theme_file_from(&self, shared: &Path) -> &'static str {
        match self.color_theme.as_str() {
            "light" => "theme-light.json",
            "dark" => "theme.json",
            _ => if read_appearance_from(shared) == "light" { "theme-light.json" } else { "theme.json" },
        }
    }
}

pub(crate) fn read_appearance_from(shared: &Path) -> &'static str {
    let light = fs::read_to_string(shared)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("vscode.appearance").and_then(Value::as_str).map(|s| s == "light"))
        .unwrap_or(false);
    if light { "light" } else { "dark" }
}

pub fn read_appearance() -> &'static str {
    read_appearance_from(&herdr_home().join("shared.json"))
}

pub fn read_raw(file: &Path) -> Map<String, Value> {
    fs::read_to_string(file).ok().and_then(|t| vscode_textmate::parse_jsonc(&t).ok()).and_then(|v| v.as_object().cloned()).unwrap_or_default()
}

/// The settings and the file's stamp; creates the file with the defaults when it doesn't exist.
pub fn load(file: &Path) -> (Settings, Option<Stamp>) {
    if !file.exists() {
        if let Some(dir) = file.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let _ = file::save(file, &(serde_json::to_string_pretty(&defaults_json()).unwrap_or_default() + "\n"));
    }
    (normalize(&Value::Object(read_raw(file))), file::disk_stamp(file))
}

/// Writes one setting, keeping the file's other keys (comments are not kept).
pub fn update(file: &Path, key: &str, value: Value) -> std::io::Result<(Settings, Option<Stamp>)> {
    let mut raw = read_raw(file);
    raw.insert(key.into(), value);
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    file::save(file, &(serde_json::to_string_pretty(&Value::Object(raw))? + "\n"))?;
    Ok(load(file))
}

/// A number as JavaScript prints it (1, 0.3).
pub fn js_number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

fn seconds(s: f64) -> String {
    let r = (s * 1000.0).round() / 1000.0;
    if r.fract() == 0.0 {
        format!("{}s", r as i64)
    } else {
        format!("{r}s")
    }
}

/// "Auto Save: after 1s" / "Auto Save: on focus change" / "Auto Save: off".
pub fn auto_save_label(v: &Settings) -> String {
    match v.auto_save {
        AutoSave::AfterDelay => format!("Auto Save: after {}", seconds(v.auto_save_delay)),
        AutoSave::OnFocusChange => "Auto Save: on focus change".into(),
        AutoSave::Off => "Auto Save: off".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_values_fall_back_and_numbers_are_clamped() {
        let v = normalize(&json!({ "files.autoSave": "sometimes", "files.autoSaveDelay": 99999, "editor.tabSize": 2.5, "breadcrumbs.enabled": false }));
        assert_eq!(v.auto_save, AutoSave::Off);
        assert_eq!(v.auto_save_delay, 3600.0);
        assert_eq!(v.tab_size, 4);
        assert!(!v.breadcrumbs);
        assert!(v.status_bar && !normalize(&json!({ "workbench.statusBar.visible": false })).status_bar);
        assert!(normalize(&json!({ "workbench.statusBar.visible": "no" })).status_bar);
        assert_eq!(auto_save_label(&normalize(&json!({ "files.autoSave": "afterDelay", "files.autoSaveDelay": 0.3 }))), "Auto Save: after 0.3s");
    }

    #[test]
    fn code_lens_and_find_settings_take_known_values_only() {
        let d = normalize(&json!({}));
        assert_eq!((d.code_lens, d.find_seed, d.find_in_selection), (true, "always", "never"));
        let v = normalize(&json!({ "editor.codeLens": false, "editor.find.seedSearchStringFromSelection": "selection", "editor.find.autoFindInSelection": "bogus" }));
        assert_eq!((v.code_lens, v.find_seed, v.find_in_selection), (false, "selection", "never"));
    }

    #[test]
    fn cursor_settings_map_to_decscusr() {
        let seq = |s: &str, b: &str| normalize(&json!({ "editor.cursorStyle": s, "editor.cursorBlinking": b })).cursor_seq();
        assert_eq!(normalize(&json!({})).cursor_seq(), "\x1b[5 q");
        assert_eq!((seq("line", "solid"), seq("block", "blink"), seq("block", "solid")), ("\x1b[6 q".into(), "\x1b[1 q".into(), "\x1b[2 q".into()));
        assert_eq!((seq("underline", "phase"), seq("underline-thin", "solid"), seq("line-thin", "smooth")), ("\x1b[3 q".into(), "\x1b[4 q".into(), "\x1b[5 q".into()));
        assert_eq!(seq("fat", "bogus"), "\x1b[5 q");
    }

    #[test]
    fn update_keeps_unknown_keys() {
        let dir = std::env::temp_dir().join(format!("vsedit-settings-{}", std::process::id()));
        let file = dir.join("vscode-settings.json");
        fs::create_dir_all(&dir).unwrap();
        fs::write(&file, "// mine\n{ \"keep.me\": 1, }").unwrap();
        let (v, _) = update(&file, "files.autoSave", json!("afterDelay")).unwrap();
        assert_eq!(v.auto_save, AutoSave::AfterDelay);
        assert_eq!(read_raw(&file).get("keep.me"), Some(&json!(1)));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn color_theme_resolves_explicit_and_auto_from_shared_json() {
        let dir = std::env::temp_dir().join(format!("vsedit-theme-{}", std::process::id()));
        let shared = dir.join("shared.json");
        fs::create_dir_all(&dir).unwrap();

        let auto = normalize(&json!({}));
        assert_eq!(auto.color_theme, "auto");
        assert_eq!(auto.resolved_theme_file_from(&shared), "theme.json");

        fs::write(&shared, r#"{"vscode.appearance":"light"}"#).unwrap();
        assert_eq!(auto.resolved_theme_file_from(&shared), "theme-light.json");

        fs::write(&shared, r#"{"vscode.appearance":"dark"}"#).unwrap();
        assert_eq!(auto.resolved_theme_file_from(&shared), "theme.json");

        let light = normalize(&json!({ "workbench.colorTheme": "light" }));
        assert_eq!(light.resolved_theme_file_from(&shared), "theme-light.json");

        fs::write(&shared, r#"{"vscode.appearance":"light"}"#).unwrap();
        let dark = normalize(&json!({ "workbench.colorTheme": "dark" }));
        assert_eq!(dark.resolved_theme_file_from(&shared), "theme.json");

        let invalid = normalize(&json!({ "workbench.colorTheme": "sepia" }));
        assert_eq!(invalid.color_theme, "auto");
        assert_eq!(invalid.resolved_theme_file_from(&shared), "theme-light.json");

        fs::remove_dir_all(dir).unwrap();
    }
}

//! Text model (buffer.cjs): lines plus edits with undo/redo. Positions are (line, byte offset in the line).

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug, Default, Hash)]
pub struct Pos {
    pub line: usize,
    pub col: usize,
}

pub const fn pos(line: usize, col: usize) -> Pos {
    Pos { line, col }
}

/// A selection; collapsed when anchor == head.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub struct Sel {
    pub anchor: Pos,
    pub head: Pos,
}

pub fn caret(p: Pos) -> Sel {
    Sel { anchor: p, head: p }
}

impl Sel {
    pub fn range(&self) -> (Pos, Pos) {
        ordered(self.anchor, self.head)
    }
    pub fn is_empty(&self) -> bool {
        self.anchor == self.head
    }
}

pub fn ordered(a: Pos, b: Pos) -> (Pos, Pos) {
    if a <= b {
        (a, b)
    } else {
        (b, a)
    }
}

/// Where `text` ends when inserted at `start`.
pub fn end_of(start: Pos, text: &str) -> Pos {
    match text.rfind('\n') {
        None => pos(start.line, start.col + text.len()),
        Some(k) => pos(start.line + text.matches('\n').count(), text.len() - k - 1),
    }
}

/// One edit: [start, end) replaced by text (\n line breaks).
pub struct Edit {
    pub start: Pos,
    pub end: Pos,
    pub text: String,
}

pub fn edit(start: Pos, end: Pos, text: impl Into<String>) -> Edit {
    Edit { start, end, text: text.into() }
}

pub fn insert_at(at: Pos, text: impl Into<String>) -> Edit {
    Edit { start: at, end: at, text: text.into() }
}

/// Classification of an edit operation for natural undo grouping (VS Code / rscode style).
#[allow(dead_code)]
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum EditKind {
    #[default]
    Other,
    DeletingLeft,
    DeletingRight,
    TypingOther,
    TypingFirstSpace,
    TypingConsecutiveSpace,
}

/// Returns true when an undo boundary should be placed between two consecutive edit kinds.
pub fn stop_between(prev: EditKind, next: EditKind) -> bool {
    !matches!(
        (prev, next),
        (EditKind::TypingOther, EditKind::TypingOther | EditKind::TypingFirstSpace)
            | (EditKind::TypingConsecutiveSpace, EditKind::TypingConsecutiveSpace)
            | (EditKind::DeletingLeft, EditKind::DeletingLeft)
            | (EditKind::DeletingRight, EditKind::DeletingRight)
    )
}

struct Record {
    start: Pos,
    old: String,
    new: String,
}

struct Step {
    records: Vec<Record>,
    before: Option<Sel>,
    after: Option<Sel>,
    kind: EditKind,
    sealed: bool,
    before_alt_version: u64,
    after_alt_version: u64,
}

/// Lines [start, start+removed) became `inserted` lines (what buffer.cjs's listeners get).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Change {
    pub start: usize,
    pub removed: usize,
    pub inserted: usize,
}

pub struct Buffer {
    pub lines: Vec<String>,
    undo: Vec<Step>,
    redo: Vec<Step>,
    pub version: u64,
    pub saved_version: Option<u64>,
    pub alternative_version_id: u64,
    pub saved_alternative_version_id: Option<u64>,
    /// Line changes since the editor last took them (`take_changes`).
    changes: Vec<Change>,
}

impl Buffer {
    pub fn new(lines: Vec<String>) -> Buffer {
        let lines = if lines.is_empty() { vec![String::new()] } else { lines };
        Buffer {
            lines,
            undo: vec![],
            redo: vec![],
            version: 0,
            saved_version: Some(0),
            alternative_version_id: 0,
            saved_alternative_version_id: Some(0),
            changes: vec![],
        }
    }

    pub fn dirty(&self) -> bool {
        self.saved_version.is_none() || self.saved_alternative_version_id != Some(self.alternative_version_id)
    }
    pub fn mark_saved(&mut self) {
        self.saved_version = Some(self.version);
        self.saved_alternative_version_id = Some(self.alternative_version_id);
        self.seal();
    }
    pub fn take_changes(&mut self) -> Vec<Change> {
        std::mem::take(&mut self.changes)
    }

    /// A position inside the text on a character boundary.
    pub fn clamp(&self, p: Pos) -> Pos {
        let line = p.line.min(self.lines.len().saturating_sub(1));
        let t = &self.lines[line];
        let mut col = p.col.min(t.len());
        while !t.is_char_boundary(col) {
            col -= 1;
        }
        pos(line, col)
    }

    pub fn text(&self, a: Pos, b: Pos) -> String {
        let (s, e) = ordered(self.clamp(a), self.clamp(b));
        if s.line == e.line {
            return self.lines[s.line][s.col..e.col].to_string();
        }
        let mut out = self.lines[s.line][s.col..].to_string();
        for l in s.line + 1..e.line {
            out.push('\n');
            out.push_str(&self.lines[l]);
        }
        out.push('\n');
        out.push_str(&self.lines[e.line][..e.col]);
        out
    }

    pub fn all_text(&self) -> String {
        self.lines.join("\n")
    }

    fn replace(&mut self, a: Pos, b: Pos, text: &str) -> Record {
        let (s, e) = ordered(self.clamp(a), self.clamp(b));
        let old = self.text(s, e);
        let head = &self.lines[s.line][..s.col];
        let tail = &self.lines[e.line][e.col..];
        let mut parts: Vec<String> = text.split('\n').map(str::to_string).collect();
        parts[0] = format!("{head}{}", parts[0]);
        let last = parts.len() - 1;
        parts[last].push_str(tail);
        let inserted = parts.len();
        self.lines.splice(s.line..=e.line, parts);
        self.version += 1;
        self.changes.push(Change { start: s.line, removed: e.line - s.line + 1, inserted });
        Record { start: s, old, new: text.to_string() }
    }

    /// Applies edits in order as one undo step; typing merges with the previous typing step when it continues where
    /// that one ended and `stop_between` allows grouping.
    pub fn edit(&mut self, edits: Vec<Edit>, before: Option<Sel>, after: Option<Sel>, typing: bool) {
        let kind = if typing
            && edits.len() == 1
            && edits[0].start == edits[0].end
            && !edits[0].text.is_empty()
            && !edits[0].text.contains('\n')
        {
            if edits[0].text.chars().all(|c| c == ' ' || c == '\t') {
                let prev_space = self
                    .undo
                    .last()
                    .is_some_and(|last| !last.sealed && matches!(last.kind, EditKind::TypingFirstSpace | EditKind::TypingConsecutiveSpace));
                if prev_space { EditKind::TypingConsecutiveSpace } else { EditKind::TypingFirstSpace }
            } else {
                EditKind::TypingOther
            }
        } else {
            EditKind::Other
        };
        self.edit_with_kind(edits, before, after, kind);
    }

    /// Applies edits in order with an explicit [`EditKind`] for undo-group boundary decisions.
    pub fn edit_with_kind(&mut self, edits: Vec<Edit>, before: Option<Sel>, after: Option<Sel>, kind: EditKind) {
        if edits.is_empty() {
            return;
        }
        let before_alt_version = self.alternative_version_id;
        let records: Vec<Record> = edits.iter().map(|e| self.replace(e.start, e.end, &e.text)).collect();
        self.alternative_version_id = self.version;
        let after_alt_version = self.alternative_version_id;

        let merged = if records.len() == 1 {
            if let Some(last) = self.undo.last_mut() {
                if !last.sealed && !stop_between(last.kind, kind) && last.records.len() == 1 {
                    let r = &records[0];
                    let prev = &mut last.records[0];
                    match kind {
                        EditKind::TypingOther | EditKind::TypingFirstSpace | EditKind::TypingConsecutiveSpace
                            if r.old.is_empty()
                                && !r.new.contains('\n')
                                && prev.old.is_empty()
                                && end_of(prev.start, &prev.new) == r.start =>
                        {
                            prev.new.push_str(&r.new);
                            last.after = after;
                            last.kind = kind;
                            last.after_alt_version = after_alt_version;
                            true
                        }
                        EditKind::DeletingLeft
                            if r.new.is_empty()
                                && !r.old.contains('\n')
                                && prev.new.is_empty()
                                && end_of(r.start, &r.old) == prev.start =>
                        {
                            prev.start = r.start;
                            prev.old.insert_str(0, &r.old);
                            last.after = after;
                            last.kind = kind;
                            last.after_alt_version = after_alt_version;
                            true
                        }
                        EditKind::DeletingRight
                            if r.new.is_empty() && !r.old.contains('\n') && prev.new.is_empty() && r.start == prev.start =>
                        {
                            prev.old.push_str(&r.old);
                            last.after = after;
                            last.kind = kind;
                            last.after_alt_version = after_alt_version;
                            true
                        }
                        _ => false,
                    }
                } else {
                    false
                }
            } else {
                false
            }
        } else {
            false
        };

        if !merged {
            self.undo.push(Step { records, before, after, kind, sealed: false, before_alt_version, after_alt_version });
        }
        self.redo.clear();
    }

    /// Ends the current typing group.
    pub fn seal(&mut self) {
        if let Some(last) = self.undo.last_mut() {
            last.sealed = true;
        }
    }

    pub fn undo(&mut self) -> Option<Sel> {
        let mut step = self.undo.pop()?;
        for r in step.records.iter().rev() {
            let end = end_of(r.start, &r.new);
            let old = r.old.clone();
            self.replace(r.start, end, &old);
        }
        self.alternative_version_id = step.before_alt_version;
        step.sealed = true;
        let sel = step.before.unwrap_or_else(|| caret(step.records.first().map_or(pos(0, 0), |r| r.start)));
        self.redo.push(step);
        Some(sel)
    }

    pub fn redo(&mut self) -> Option<Sel> {
        let step = self.redo.pop()?;
        for r in &step.records {
            let end = end_of(r.start, &r.old);
            let new = r.new.clone();
            self.replace(r.start, end, &new);
        }
        self.alternative_version_id = step.after_alt_version;
        let sel = step.after.unwrap_or_else(|| caret(step.records.last().map_or(pos(0, 0), |r| end_of(r.start, &r.new))));
        self.undo.push(step);
        Some(sel)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn buf(text: &str) -> Buffer {
        Buffer::new(text.split('\n').map(str::to_string).collect())
    }

    #[test]
    fn an_edit_across_lines_joins_them_and_undo_restores_them() {
        let mut b = buf("one\ntwo\nthree");
        b.edit(vec![edit(pos(0, 1), pos(2, 2), "X")], None, None, false);
        assert_eq!(b.lines, ["oXree"]);
        assert!(b.dirty());
        b.undo();
        assert_eq!(b.all_text(), "one\ntwo\nthree");
        assert!(!b.dirty(), "undoing back to the saved state clears dirty");
        b.redo();
        assert_eq!(b.all_text(), "oXree");
        assert!(b.dirty(), "redoing moves away from the saved state");
    }

    #[test]
    fn dirty_tracks_alternative_version_across_undo_redo_and_branches() {
        let mut b = buf("hello");
        assert!(!b.dirty());
        let saved_alt = b.alternative_version_id;

        // Edit -> Undo back to saved -> Redo
        b.edit(vec![insert_at(pos(0, 5), "!")], None, None, false);
        let edited_alt = b.alternative_version_id;
        assert_ne!(edited_alt, saved_alt);
        assert!(b.dirty());

        b.undo();
        assert_eq!(b.alternative_version_id, saved_alt);
        assert!(!b.dirty());

        b.redo();
        assert_eq!(b.alternative_version_id, edited_alt);
        assert!(b.dirty());

        // Save at edited state, undo away (dirty), then branch with new edit (still dirty even if same text)
        b.mark_saved();
        assert!(!b.dirty());
        b.undo();
        assert!(b.dirty());
        b.edit(vec![insert_at(pos(0, 5), "?")], None, None, false);
        assert!(b.dirty());
        assert_ne!(b.alternative_version_id, edited_alt);
        assert_ne!(b.alternative_version_id, saved_alt);
        // Undoing back to original is still dirty because saved_alt was on the discarded redo branch
        b.undo();
        assert!(b.dirty());

        // Clearing saved_version (e.g. untitled/recovered buffer) keeps dirty true
        let mut unsaved = buf("draft");
        unsaved.saved_version = None;
        assert!(unsaved.dirty());
        unsaved.mark_saved();
        assert!(!unsaved.dirty());
    }

    #[test]
    fn edit_kind_splits_undo_groups_on_word_and_space_transitions() {
        let mut b = buf("");
        for (i, ch) in "hi  yo".chars().enumerate() {
            b.edit(vec![insert_at(pos(0, i), ch.to_string())], None, None, true);
        }
        assert_eq!(b.all_text(), "hi  yo");
        // "yo" -> TypingOther after TypingConsecutiveSpace starts a new group
        b.undo();
        assert_eq!(b.all_text(), "hi  ");
        // second space -> TypingConsecutiveSpace after TypingFirstSpace starts a new group
        b.undo();
        assert_eq!(b.all_text(), "hi ");
        // "hi " -> TypingOther + TypingFirstSpace grouped together
        b.undo();
        assert_eq!(b.all_text(), "");
        assert!(!b.dirty());
    }

    #[test]
    fn edit_with_kind_groups_deleting_left_and_right_and_ignores_empty_edits() {
        let mut b = buf("abcdef");
        let v0 = b.version;
        b.edit(vec![], None, None, false);
        assert_eq!(b.version, v0);
        assert!(!b.dirty());

        // DeletingLeft groups consecutive backspaces
        b.edit_with_kind(vec![edit(pos(0, 5), pos(0, 6), "")], None, None, EditKind::DeletingLeft);
        b.edit_with_kind(vec![edit(pos(0, 4), pos(0, 5), "")], None, None, EditKind::DeletingLeft);
        assert_eq!(b.all_text(), "abcd");
        // Switching to DeletingRight starts a new group
        b.edit_with_kind(vec![edit(pos(0, 0), pos(0, 1), "")], None, None, EditKind::DeletingRight);
        b.edit_with_kind(vec![edit(pos(0, 0), pos(0, 1), "")], None, None, EditKind::DeletingRight);
        assert_eq!(b.all_text(), "cd");

        b.undo();
        assert_eq!(b.all_text(), "abcd");
        b.undo();
        assert_eq!(b.all_text(), "abcdef");
        assert!(!b.dirty());
    }

    #[test]
    fn large_buffer_edit_and_undo_performance_regression() {
        let lines: Vec<String> = (0..10_000).map(|i| format!("line {i:05} some sample code value = {i};")).collect();
        let mut b = Buffer::new(lines);
        let start = std::time::Instant::now();
        for step in 0..200 {
            let line = (step * 47) % b.lines.len();
            b.edit(vec![insert_at(pos(line, 0), "// ")], None, None, false);
        }
        assert_eq!(b.lines.len(), 10_000);
        assert!(b.dirty());
        for _ in 0..200 {
            b.undo();
        }
        let elapsed = start.elapsed();
        assert!(!b.dirty());
        assert_eq!(b.lines[0], "line 00000 some sample code value = 0;");
        assert!(elapsed.as_millis() < 2_000, "10,000-line edit+undo loop took too long: {elapsed:?}");
    }

    #[test]
    fn typing_in_a_row_is_one_undo_step_until_sealed() {
        let mut b = buf("");
        for (i, ch) in ["a", "b", "c"].iter().enumerate() {
            b.edit(vec![insert_at(pos(0, i), *ch)], None, None, true);
        }
        b.seal();
        b.edit(vec![insert_at(pos(0, 3), "d")], None, None, true);
        b.undo();
        assert_eq!(b.lines, ["abc"]);
        b.undo();
        assert_eq!(b.lines, [""]);
    }

    #[test]
    fn changes_report_the_lines_each_edit_touched() {
        let mut b = buf("a\nb");
        b.edit(vec![insert_at(pos(0, 1), "\nx\ny")], None, None, false);
        assert_eq!(b.take_changes(), [Change { start: 0, removed: 1, inserted: 3 }]);
        assert!(b.take_changes().is_empty());
    }

    #[test]
    fn clamp_keeps_positions_on_character_boundaries() {
        let b = buf("한");
        assert_eq!(b.clamp(pos(5, 2)), pos(0, 0));
        assert_eq!(b.clamp(pos(0, 9)), pos(0, 3));
        assert_eq!(end_of(pos(1, 2), "ab\ncde"), pos(2, 3));
    }
}

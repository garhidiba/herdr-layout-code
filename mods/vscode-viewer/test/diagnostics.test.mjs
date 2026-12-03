import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { diagnose, formatDiagnostic, nextDiagnosticIndex } from "../diagnostics.js";

test("returns empty array for valid JSON, JSONC, and JSONL", () => {
  assert.deepEqual(diagnose('{"a": 1, "b": [true, false, null, "hi", -3.5e+2]}', "source.json"), []);
  assert.deepEqual(
    diagnose('{\n  // line comment\n  "a": [1, 2,], /* block */\n}', "source.json.comments"),
    []
  );
  assert.deepEqual(
    diagnose('{"id": 1}\n\n{"id": 2}\r\n  \r\n{"id": 3}\n', "source.json.lines"),
    []
  );
});

test("returns empty array for unsupported scopes or non-string input", () => {
  assert.deepEqual(diagnose("{bad", "source.ts"), []);
  assert.deepEqual(diagnose("{bad", null), []);
  assert.deepEqual(diagnose("{bad", undefined), []);
  assert.deepEqual(diagnose(null, "source.json"), []);
  assert.deepEqual(diagnose(123, "source.json"), []);
});

test("detects trailing commas in arrays and objects with exact comma span", () => {
  const arrText = '{\n  "items": [\n    "one",\n    "two",\n  ]\n}';
  const arrDiags = diagnose(arrText, "source.json");
  assert.equal(arrDiags.length, 1);
  assert.equal(arrDiags[0].line, 4);
  assert.equal(arrDiags[0].col, 10);
  assert.equal(arrText.slice(arrDiags[0].start, arrDiags[0].end), ",");
  assert.match(arrDiags[0].message, /trailing comma/i);

  const objText = '{\n  "a": 1,\n}';
  const objDiags = diagnose(objText, "source.json");
  assert.equal(objDiags.length, 1);
  assert.equal(objDiags[0].line, 2);
  assert.equal(objDiags[0].col, 9);
  assert.equal(objText.slice(objDiags[0].start, objDiags[0].end), ",");
  assert.match(objDiags[0].message, /trailing comma/i);
});

test("rejects comments in strict JSON and unterminated block comments in JSONC", () => {
  const text = '{\n  // comment\n  "a": /* inline */ 1\n}';
  const diags = diagnose(text, "source.json");
  assert.equal(diags.length, 2);
  assert.equal(text.slice(diags[0].start, diags[0].end), "// comment");
  assert.equal(diags[0].line, 2);
  assert.equal(diags[0].col, 3);
  assert.equal(text.slice(diags[1].start, diags[1].end), "/* inline */");
  assert.match(diags[0].message, /comment/i);

  const unclosed = '{"a": 1} /* unclosed';
  assert.equal(diagnose(unclosed, "source.json.comments").length, 1);
});

test("detects missing commas, missing colons, unclosed containers, and unclosed strings", () => {
  const missingComma = '{\n  "a": 1\n  "b": 2\n}';
  const d1 = diagnose(missingComma, "source.json");
  assert.equal(d1.length, 1);
  assert.equal(d1[0].line, 3);
  assert.match(d1[0].message, /expected ',' or '}'/i);

  const missingColon = '{"a" 1}';
  const d2 = diagnose(missingColon, "source.json");
  assert.equal(d2.length, 1);
  assert.match(d2[0].message, /expected ':'/i);

  const unclosedArr = "[1, 2";
  assert.equal(diagnose(unclosedArr, "source.json").length, 1);

  const unclosedObj = '{"a": 1';
  assert.equal(diagnose(unclosedObj, "source.json").length, 1);

  const unclosedStr = '{"a": "hello\n}';
  const d5 = diagnose(unclosedStr, "source.json");
  assert.ok(d5.length >= 1);
  assert.match(d5[0].message, /unterminated string/i);
});

test("detects single-quoted strings, unquoted keys, invalid numbers, invalid escapes, control chars, and trailing content", () => {
  assert.match(diagnose("{'a': 1}", "source.json")[0].message, /double-quoted/i);
  assert.match(diagnose("{foo: 1}", "source.json")[0].message, /double-quoted/i);
  assert.match(diagnose("['a']", "source.json")[0].message, /single-quoted/i);

  assert.match(diagnose("01", "source.json")[0].message, /leading zero/i);
  assert.match(diagnose("1.", "source.json")[0].message, /trailing decimal/i);
  assert.match(diagnose(".5", "source.json")[0].message, /leading decimal/i);
  assert.match(diagnose("1e+", "source.json")[0].message, /exponent/i);

  assert.match(diagnose('"\\x"', "source.json")[0].message, /escape/i);
  assert.match(diagnose('"\\u12"', "source.json")[0].message, /unicode escape/i);
  assert.match(diagnose('"a\tb"', "source.json")[0].message, /control character/i);

  assert.match(diagnose('{"a": 1} {"b": 2}', "source.json")[0].message, /trailing content/i);
  assert.match(diagnose("", "source.json")[0].message, /unexpected end/i);
});

test("preserves UTF-16 offsets and line/col with BOM, CRLF, Korean, and emoji", () => {
  const text = '\uFEFF{\r\n  "이름": "😀테스트",\r\n  "값": 1,\r\n}';
  const diags = diagnose(text, "source.json");
  assert.equal(diags.length, 1);
  assert.equal(diags[0].line, 3);
  assert.equal(diags[0].col, 9);
  assert.equal(text.slice(diags[0].start, diags[0].end), ",");
});

test("reports file-wide UTF-16 offsets and line numbers for JSONL", () => {
  const text = '{"ok": true}\n{"bad": 01}\r\n{"also": "ok"}';
  const diags = diagnose(text, "source.json.lines");
  assert.equal(diags.length, 1);
  assert.equal(diags[0].line, 2);
  assert.equal(diags[0].col, 9);
  assert.equal(text.slice(diags[0].start, diags[0].end), "01");
});

test("collects multiple diagnostics up to 20 and cycles with formatDiagnostic and nextDiagnosticIndex", () => {
  const many = Array.from({ length: 25 }, (_, i) => `{"k${i}": 01}`).join("\n");
  const diags = diagnose(many, "source.json.lines");
  assert.equal(diags.length, 20);

  assert.equal(formatDiagnostic([], 0), null);
  assert.equal(nextDiagnosticIndex([], 0), 0);

  const single = formatDiagnostic([{ line: 2, col: 5, start: 10, end: 11, message: "Trailing comma" }], 0);
  assert.equal(single.count, 1);
  assert.equal(single.index, 0);
  assert.equal(single.label, "✕ 1  Ln 2, Col 5: Trailing comma");

  const multi = [
    { line: 1, col: 2, start: 1, end: 2, message: "First\n  error" },
    { line: 3, col: 4, start: 10, end: 11, message: "x".repeat(80) },
  ];
  const f0 = formatDiagnostic(multi, 0);
  assert.equal(f0.label, "✕ 2 (1/2)  Ln 1, Col 2: First error");
  const next = nextDiagnosticIndex(multi, 0);
  assert.equal(next, 1);
  const f1 = formatDiagnostic(multi, next);
  assert.equal(f1.index, 1);
  assert.match(f1.label, /^✕ 2 \(2\/2\)  Ln 3, Col 4: x{71}…$/);
  assert.equal(nextDiagnosticIndex(multi, next), 0);
});

test("maps vscode-settings.json and vscode-keybindings.json to source.json.comments and allows comments", () => {
  const index = JSON.parse(fs.readFileSync(new URL("../vscode/index.json", import.meta.url), "utf8"));
  assert.equal(index.files["vscode-settings.json"], "source.json.comments");
  assert.equal(index.files["vscode-keybindings.json"], "source.json.comments");

  const sample = '{\n  // editor settings\n  "editor.tabSize": 2,\n  /* trailing comma allowed in jsonc */\n}\n';
  assert.deepEqual(diagnose(sample, index.files["vscode-settings.json"]), []);
});

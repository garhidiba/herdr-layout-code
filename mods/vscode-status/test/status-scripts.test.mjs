// node --test mods/vscode-status/test/status-scripts.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { refreshMinutesOf, usageConfigOf } from "../refresh.js";

const STATUS_MAIN = fileURLToPath(new URL("../main.js", import.meta.url));
const TAP_SH = fileURLToPath(new URL("../claude-usage-tap.sh", import.meta.url));

test("refresh.js loose() preserves ,} and ,] inside string literals", () => {
  const jsonc = `{
    // comment
    "note": "hello, } and [1,]",
    "statusBar.usageRefreshMinutes": 12,
    "statusBar.usage.claude.weekly": false,
  }`;
  assert.equal(refreshMinutesOf(jsonc), 12);
  assert.equal(usageConfigOf(jsonc).show.claude.weekly, false);
});

test("claude-usage-tap.sh writes atomically via unique temp file and leaves no temp files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-tap-test-"));
  try {
    const runTap = (payload) => new Promise((resolve, reject) => {
      const p = spawn("sh", [TAP_SH], { env: { ...process.env, HERDR_APP_HOME: dir }, stdio: ["pipe", "pipe", "pipe"] });
      p.on("error", reject);
      p.on("close", (code) => resolve(code));
      p.stdin.end(payload);
    });

    // Run multiple concurrent invocations
    const codes = await Promise.all([10, 25, 40, 55].map((pct) =>
      runTap(JSON.stringify({ rate_limits: { five_hour: { used_percentage: pct } } }))));
    assert.deepEqual(codes, [0, 0, 0, 0]);

    const files = fs.readdirSync(dir);
    assert.deepEqual(files, ["claude-usage.json"], "only final file remains, no .tmp files");
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "claude-usage.json"), "utf8"));
    assert.equal(typeof saved.at, "number");
    assert.ok([10, 25, 40, 55].includes(saved.rate_limits.five_hour.used_percentage));

    // Malformed JSON containing "rate_limits" should not fail or leave temp files
    assert.equal(await runTap('{"rate_limits": broken'), 0);
    assert.deepEqual(fs.readdirSync(dir), ["claude-usage.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CODEX_SCRIPT handles $HOME containing spaces", () => {
  const src = fs.readFileSync(STATUS_MAIN, "utf8");
  const m = src.match(/const CODEX_SCRIPT = ('(?:[^'\\]|\\.)*');/);
  assert.ok(m, "CODEX_SCRIPT literal found");
  const script = new Function(`return ${m[1]};`)();

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-codex-home "));
  try {
    const sessionDir = path.join(root, ".codex", "sessions", "2026", "12", "06");
    fs.mkdirSync(sessionDir, { recursive: true });
    const line = JSON.stringify({ payload: { rate_limits: { primary: { used_percent: 42 } } } });
    fs.writeFileSync(path.join(sessionDir, "rollout-1.jsonl"), `{"other":1}\n${line}\n`, "utf8");

    const out = execFileSync("sh", ["-c", script], {
      env: { ...process.env, HOME: root },
      encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(out.trim()), JSON.parse(line));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLAUDE_API does not expose OAuth token in curl argv", () => {
  const src = fs.readFileSync(STATUS_MAIN, "utf8");
  const block = src.slice(src.indexOf("const CLAUDE_API"), src.indexOf("const userExec"));
  assert.doesNotMatch(block, /curl\b.*Bearer/);
  assert.match(block, /urllib\.request/);
  assert.match(block, /timeout=10/);
});

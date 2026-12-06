// AI inline suggestions (VS Code's inline completions, as Copilot / Windsurf show them): the settings, which files and
// positions get one, the request context, the ghost text's rules (typing through it, accept next word), each provider's
// request and reply, the reply checks that pause a misbehaving provider, and the daily usage file (requests, approximate
// tokens, latency). Shared rules with the Rust editor's inline.rs. The editor (vsedit.cjs) owns timers, keys and drawing.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const PROVIDERS = ["ollama", "lmstudio", "codestral", "mercury", "off"];
// Providers no longer offered, read as "off" (DeepSeek: its request limits); their stored keys are left alone.
const RETIRED = ["deepseek"];
const LABELS = { ollama: "Ollama", lmstudio: "LM Studio", codestral: "Codestral", mercury: "Mercury", off: "Inline Suggestions" };
const MODELS = { ollama: "qwen2.5-coder:1.5b-base", lmstudio: "qwen2.5-coder-1.5b", codestral: "codestral-latest", mercury: "mercury-edit-2" };
const ENDPOINTS = { ollama: "http://127.0.0.1:11434", lmstudio: "http://127.0.0.1:1234", codestral: "https://api.mistral.ai/v1/fim/completions",
  mercury: "https://api.inceptionlabs.ai/v1/fim/completions" };
// Hosted FIM APIs, one adapter (POST {model, prompt, suffix, max_tokens, stop, stream} with a Bearer key): the key's
// environment variable and the price in USD per million input / output tokens (editor.inlineSuggest.price overrides).
const HOSTED = { codestral: { env: "MISTRAL_API_KEY", price: [0.3, 0.9] }, mercury: { env: "INCEPTION_API_KEY", price: [0.25, 0.75] } };
// A local server's optional key (a proxy or a protected server in front of it): its environment variable.
const LOCAL_KEY_ENV = { ollama: "HERDR_OLLAMA_API_KEY", lmstudio: "HERDR_LMSTUDIO_API_KEY" };
const keyEnv = (provider) => HOSTED[provider]?.env ?? LOCAL_KEY_ENV[provider];
const HOSTED_LIMIT = 2000; // requests a day by default for a paid provider (Ollama: unlimited)
const MAX_FILE_CHARS = 1_000_000; // no suggestions in bigger files
const TIMEOUT = 20000;
// Never sent to a provider (file names, or paths when the pattern has a "/"); editor.inlineSuggest.exclude adds to it.
const EXCLUDE = [".env", ".env.*", "*.env", ".envrc", "*.pem", "*.key", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.kdbx", "*.asc", "*.gpg",
  "id_rsa*", "id_dsa*", "id_ecdsa*", "id_ed25519*", "*.ppk", ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".htpasswd",
  "credentials", "credentials.*", "secrets.*", "*.secret", "*.secrets", "vscode-secrets.json", "*-secrets.json",
  "**/.ssh/**", "**/.aws/**", "**/.gnupg/**", "**/github-copilot/**"];

const P = "editor.inlineSuggest.";
const DEFAULTS = {
  [P + "enabled"]: null,           // null: on when the provider can run here (Ollama installed, …)
  [P + "provider"]: "ollama",      // "ollama" | "lmstudio" | "codestral" | "mercury" | "off"
  [P + "model"]: "",               // "": the provider's default (Ollama: qwen2.5-coder:1.5b-base)
  [P + "endpoint"]: "",            // "": the provider's default (ENDPOINTS: Ollama's server, the hosted APIs' FIM URL)
  // editor.inlineSuggest.<provider>.model / .endpoint: that provider's own, over the two above (the Settings dialog's)
  [P + "trigger"]: "auto",         // "auto" (after typing pauses) | "manual" (Trigger Inline Suggestion only)
  [P + "multiline"]: true,         // true: a block (cut where it ends: blockCut); false: one line ("\n" stops the reply)
  [P + "debounce"]: 250,           // ms typing must pause before a request
  [P + "maxTokens"]: 256,
  [P + "prefixChars"]: 4000,       // text sent before the cursor
  [P + "suffixChars"]: 300,        // and after it (re-read on every request: Qwen's FIM puts it after the prefix)
  [P + "stopAfter"]: 5,            // errors in a row that pause the provider for this session (4x as many dropped replies)
  [P + "dailyRequestLimit"]: null, // requests a day before suggestions stop until tomorrow; 0: unlimited; null: 2,000 for a paid provider, Ollama 0
  [P + "price"]: null,             // { input, output } USD per million tokens for the cost estimate; null: HOSTED's
  [P + "keepAlive"]: "30m",        // Ollama: how long the model stays loaded after a request
  [P + "exclude"]: [],             // more file patterns never sent (on top of EXCLUDE)
};
const NUMBERS = { debounce: [0, 5000], maxTokens: [1, 2048], prefixChars: [0, 100000], suffixChars: [0, 100000], stopAfter: [1, 100], dailyRequestLimit: [0, 1e7] };

// Raw settings object -> the inline settings with valid values (invalid ones are the default).
function normalize(raw = {}) {
  const v = { ...DEFAULTS };
  const get = (k) => raw[P + k];
  if (typeof get("enabled") === "boolean") v[P + "enabled"] = get("enabled");
  if (PROVIDERS.includes(get("provider"))) v[P + "provider"] = get("provider");
  else if (RETIRED.includes(get("provider"))) v[P + "provider"] = "off";
  for (const k of ["model", "endpoint", "keepAlive"]) if (typeof get(k) === "string") v[P + k] = get(k).trim();
  for (const k of ["model", "endpoint"]) { const own = get(`${v[P + "provider"]}.${k}`); if (typeof own === "string" && own.trim()) v[P + k] = own.trim(); }
  if (["auto", "manual"].includes(get("trigger"))) v[P + "trigger"] = get("trigger");
  if (typeof get("multiline") === "boolean") v[P + "multiline"] = get("multiline");
  for (const [k, [lo, hi]] of Object.entries(NUMBERS)) {
    const n = get(k);
    if (typeof n === "number" && Number.isFinite(n)) v[P + k] = Math.round(Math.max(lo, Math.min(hi, n)));
  }
  if (Array.isArray(get("exclude"))) v[P + "exclude"] = get("exclude").filter(s => typeof s === "string" && s.trim());
  const price = get("price");
  if ([price?.input, price?.output].every(n => typeof n === "number" && n >= 0)) v[P + "price"] = { input: price.input, output: price.output };
  return v;
}

// Settings values -> what the editor runs with. usable(cfg): whether the provider can run here (the default of `enabled`).
function config(values, usable = () => true) {
  const v = (k) => values[P + k];
  const provider = v("provider");
  // LM Studio's address as its Developer tab shows it ends in /v1: the requests add their own
  const endpoint = (v("endpoint") || ENDPOINTS[provider] || "").replace(/\/+$/, "");
  const cfg = {
    provider, label: LABELS[provider], model: v("model") || MODELS[provider] || "", endpoint: provider === "lmstudio" ? endpoint.replace(/\/v1$/, "") : endpoint,
    customEndpoint: !!v("endpoint"), trigger: v("trigger"), multiline: v("multiline"), debounce: v("debounce"), maxTokens: v("maxTokens"),
    prefixChars: v("prefixChars"), suffixChars: v("suffixChars"), stopAfter: v("stopAfter"), keepAlive: v("keepAlive") || "30m",
    exclude: [...EXCLUDE, ...v("exclude")],
  };
  cfg.hosted = !!HOSTED[provider];
  cfg.limit = v("dailyRequestLimit") ?? (cfg.hosted ? HOSTED_LIMIT : 0);
  const price = v("price") ?? (cfg.hosted ? { input: HOSTED[provider].price[0], output: HOSTED[provider].price[1] } : null);
  cfg.price = price;
  cfg.key = `${provider}:${cfg.model}`;
  cfg.enabled = provider !== "off" && (v("enabled") ?? !!usable(cfg));
  return cfg;
}

// ---------- a remote editor's suggestions come from the desktop typing in it (VS Code Remote's way) ----------
// On a remote machine (VSEDIT_DESKTOPS: the bundle root's desktops/, remote-vsedit.sh) the editor never asks a provider
// itself: the desktop whose window last focused a remote editor there marks itself `active`, and its tunnel (link.cjs)
// is announced as <id>.json {port, token}. Its provider, model and key are used, the key never leaving that desktop.
// None (no tunnel, another desktop's gone): suggestions are quietly off, said once.
const NO_DESKTOP = "Inline suggestions are off here: they come from the Herdr desktop you type on, and none is connected to this machine";
const desktopsDir = () => process.env.VSEDIT_DESKTOPS || null;
// The active desktop's tunnel: { port, token } | null.
function desktop(dir = desktopsDir()) {
  if (!dir) return null;
  try {
    const id = fs.readFileSync(path.join(dir, "active"), "utf8").trim();
    if (!/^[0-9a-f]{1,64}$/.test(id)) return null;
    const { port, token } = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), "utf8"));
    return Number.isInteger(port) && port > 0 && port < 65536 && /^[0-9a-f]{16,128}$/.test(token) ? { port, token } : null;
  } catch { return null; }
}
// A remote editor's config: the desktop's proxy instead of the provider (its address comes per request from desktop()).
// On unless the provider is off or suggestions were turned off (`enabled`: the editor.inlineSuggest.enabled setting).
const viaDesktop = (cfg, enabled) => ({ ...cfg, provider: "desktop", label: "Desktop", model: "", endpoint: "", customEndpoint: false, hosted: false,
  limit: 0, price: null, key: "desktop", enabled: cfg.provider !== "off" && enabled !== false });

// ---------- which files and positions ----------
// A glob (*, ?, ** across folders) -> RegExp, case-insensitive.
function globRe(p) {
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === "*" && p[i + 1] === "*") { re += ".*"; i++; if (p[i + 1] === "/") i++; }
    else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}
// True when the file matches a deny pattern: a name pattern against the file name, a path pattern against the path.
function denied(file, patterns) {
  const full = String(file).replace(/\\/g, "/"), base = full.slice(full.lastIndexOf("/") + 1);
  return patterns.some(p => (p.includes("/") ? globRe(p.startsWith("/") || p.startsWith("**") ? p : "**/" + p).test(full) : globRe(p).test(base)));
}
// VS Code's rule: a suggestion only where the rest of the line is blank or closing characters (not inside a word).
const CLOSERS = /^[\s)\]}>"'`;,.:]*$/;
const atSuggestable = (lineText, col) => CLOSERS.test(lineText.slice(col));
// A blank line after a blank line with nothing below it: no suggestion after typing there (Alt+\ still asks).
const quietEnd = (lines, line) => line > 0 && !lines[line - 1].trim() && lines.slice(line).every(l => !l.trim());

// The text around the cursor: { prefix, suffix, nextLine } within the configured character caps. The prefix starts at
// a line start (only the cursor line itself is ever cut), so typing on doesn't shift its start and the provider's
// prompt cache (Ollama's) keeps everything before the cursor. nextLine: the cursor ends a finished statement (`;` `{` `}` `)` `,` `:` before it, nothing
// after), so a one-line suggestion may be the next line.
function contextAt(lines, line, col, prefixChars, suffixChars) {
  const nextLine = /[;{}),:]\s*$/.test(lines[line].slice(0, col)) && !lines[line].slice(col).trim();
  let prefix = lines[line].slice(0, col);
  for (let l = line - 1; l >= 0 && prefix.length + lines[l].length + 1 <= prefixChars; l--) prefix = lines[l] + "\n" + prefix;
  let suffix = lines[line].slice(col);
  for (let l = line + 1; l < lines.length && suffix.length < suffixChars; l++) suffix += "\n" + lines[l];
  return { prefix: prefix.slice(Math.max(0, prefix.length - prefixChars)), suffix: suffix.slice(0, suffixChars), nextLine };
}

// ---------- the ghost text ----------
// Typing `text` where a suggestion shows: the suggestions that start with it, less it; null when none does (the
// suggestion goes) or nothing would be left.
function typeThrough(items, text) {
  const left = items.filter(s => s.startsWith(text) && s.length > text.length).map(s => s.slice(text.length));
  return left.length ? left : null;
}
// How much of `text` Accept Next Word takes (VS Code's): a line break with the next line's indent, else spaces and one
// word or one run of punctuation.
function nextWordLength(text) {
  const m = /^(?:\r?\n[\t ]*|[\t ]*[\p{L}\p{N}_$]+|[\t ]*[^\s\p{L}\p{N}_$]+|[\t ]+)/u.exec(text);
  return m ? m[0].length : text.length;
}
// How much of `text` Accept Next Line takes: up to its next line break (a leading one with the line after it).
function nextLineLength(text) {
  const i = text.indexOf("\n", text.startsWith("\n") ? 1 : 0);
  return i < 0 ? text.length : i;
}
// The suggestion less the end of the line it would repeat (`)` an auto-closed pair already put after the cursor).
function trimLineSuffix(text, lineSuffix) {
  const s = lineSuffix.trimEnd();
  if (!s) return text;
  const lines = text.split("\n"), last = lines[lines.length - 1].trimEnd();
  if (last.endsWith(s)) lines[lines.length - 1] = last.slice(0, last.length - s.length);
  return lines.join("\n");
}

// ---------- replies ----------
// Template tokens of the FIM models (Qwen, StarCoder, DeepSeek, Codestral, Code Llama) that never belong in a reply.
const FIM_TOKENS = ["<|fim_prefix|>", "<|fim_suffix|>", "<|fim_middle|>", "<|fim_pad|>", "<|endoftext|>", "<|file_sep|>", "<|repo_name|>",
  "<|im_start|>", "<|im_end|>", "<fim_prefix>", "<fim_suffix>", "<fim_middle>", "<file_sep>", "<｜fim▁begin｜>", "<｜fim▁hole｜>", "<｜fim▁end｜>",
  "<｜end▁of▁sentence｜>", "[PREFIX]", "[SUFFIX]", "[MIDDLE]", "<PRE>", "<SUF>", "<MID>", "<EOT>"];
const firstToken = (text) => Math.min(...FIM_TOKENS.map(t => text.indexOf(t)).filter(i => i >= 0));
// Prose and markup files, where sentences and Markdown fences are what the user writes.
const proseFile = (file) => /\.(md|markdown|mdx|txt|text|rst|adoc|asciidoc|org|tex|html?|xml)$/i.test(file) || /(^|[\\/])COMMIT_EDITMSG$/.test(file);
// A chat model's answer instead of code: "Here's …", "This file defines …", or a sentence: a capitalized word and 3+
// more words (no code characters) up to one ending in . : ! or ?.
const PROSE = /^(?:here(?:'s| is| are)\b|this (?:file|code|script|docker|compose|function|config|configuration|is|will|defines?)\b|the (?:following|above|code|file)\b|sure\b|certainly\b|i(?:'m|'ll| am| will| have)\b|let's\b|note:|explanation:)/i;
function sentence(line) {
  const words = line.split(/ +/), k = words.findIndex(w => /[.:!?]$/.test(w));
  return k >= 3 && /^[A-Z][a-z]+$/.test(words[0]) && words.slice(0, k + 1).every(w => /[A-Za-z]/.test(w) && !/[=;{}()<>$[\]]/.test(w));
}
// The cursor is in a comment or a string (a sentence may belong there): the line starts a comment, a quote on it is
// open, or a Python docstring is.
function inText(prefix) {
  const line = prefix.slice(prefix.lastIndexOf("\n") + 1);
  return /^\s*(?:#|\/\/|\/\*|\*|--|<!--)/.test(line) || ['"', "'", "`"].some(q => line.split(q).length % 2 === 0) ||
    ['"""', "'''"].some(q => prefix.split(q).length % 2 === 0);
}
// Where a block suggestion ends (VS Code / Copilot's rules), over the lines complete so far (all when `final`): before a
// line less indented than the block's first line, before one closing a bracket opened before the cursor, after the line
// closing a bracket the first line opened, before two blank lines, before the line the text after the cursor goes on
// with. At the end of the file a closing line (`}`) ends the block with it. -> { text, done: a rule cut it }
function blockCut(text, { prefix, suffix }, final = true) {
  const lines = text.split("\n"), n = final ? lines.length : lines.length - 1;
  const lead = prefix.slice(prefix.lastIndexOf("\n") + 1), next = suffix.split("\n").map(l => l.trim()).find(Boolean);
  const indent = (l) => /^[ \t]*/.exec(l)[0].length;
  const upTo = (k) => ({ text: lines.slice(0, k).join("\n").trimEnd(), done: true });
  let base = -1, depth = 0, opener = false, blanks = 0;
  for (let i = 0; i < n; i++) {
    const t = lines[i].trim();
    if (!t) { if (i && ++blanks === 2) return upTo(i - 1); continue; }
    blanks = 0;
    const before = depth;
    let low = depth;
    for (const c of lines[i]) if ("([{".includes(c)) depth++; else if (")]}".includes(c)) low = Math.min(low, --depth);
    if (base < 0) { base = indent(i ? lines[i] : lead + lines[i]); depth = Math.max(depth, 0); opener = depth > 0; continue; }
    if (indent(lines[i]) < base || low < 0) return upTo(!suffix.trim() && /^[)\]}]/.test(t) ? i + 1 : i);
    if (opener && before > 0 && depth === 0) return upTo(i + 1);
    if (before === 0 && t === next) return upTo(i);
  }
  return { text: lines.slice(0, n).join("\n"), done: false };
}
// The suggestion up to the loop a small model can fall into: before the first block of 1-8 lines (not all blank) written
// again right after itself (the first copy stays, lines compared without trailing spaces), and less a last line that is
// the line the text after the cursor goes on with, indent and all (a FIM model writes it again). The text itself when
// nothing is cut.
function cutRepeats(text, suffix) {
  const lines = text.split("\n"), key = lines.map(l => l.trimEnd()), n = lines.length;
  const repeats = (i, p) => key.slice(i, i + p).some(Boolean) && key.slice(i, i + p).every((l, j) => l === key[i + p + j]);
  let end = n;
  for (let i = 0; i < n && end === n; i++) for (let p = 1; p <= 8 && i + 2 * p <= n; p++) if (repeats(i, p)) { end = i + p; break; }
  const next = suffix.split("\n").map(l => l.trimEnd()).find(Boolean);
  let last = end - 1;
  while (last > 0 && !key[last]) last--;
  if (last > 0 && key[last] === next) end = last;
  return end === n ? text : lines.slice(0, end).join("\n");
}
// A provider's raw text -> { text (null when nothing is left), anomaly: null | "fim" (template tokens: pause now) |
// "prose" (sentences, not code) | "fence" (a Markdown fence alone) | "echo" (the text before or after the cursor
// repeated) | "empty" }. Cuts what follows a FIM token, Markdown fences (a leading one with its language), a repeat of
// the text after the cursor, a loop (cutRepeats), and the end of a block (blockCut) or, in one-line mode, the first line
// break — after the next line's text when nextLine. Prose files (`prose`) keep sentences and fences.
function clean(raw, { prefix, suffix, multiline, nextLine = false, prose = false }) {
  let text = String(raw ?? "").replace(/\r\n?/g, "\n"), anomaly = null;
  const fim = firstToken(text);
  if (fim !== Infinity) { text = text.slice(0, fim); anomaly = "fim"; }
  if (!prose) {
    const fence = /^\s*```[\w+.#-]*[ \t]*(?:\n|$)/.exec(text), end = (fence ? text.slice(fence[0].length) : text).search(/^[ \t]*```/m);
    if (fence) text = text.slice(fence[0].length);
    if (end >= 0) text = text.slice(0, end);
    if ((fence || end >= 0) && !text.trim()) return { text: null, anomaly: "fence" };
    const first = text.trim().split("\n")[0];
    if (!inText(prefix) && (PROSE.test(first) || sentence(first))) return { text: null, anomaly: "prose" };
  }
  if (!multiline) { const m = nextLine && /^\n+([^\n]*)/.exec(text); text = m ? "\n" + m[1] : text.split("\n")[0]; }
  else text = blockCut(text, { prefix, suffix }).text;
  const tail = prefix.slice(prefix.lastIndexOf("\n") + 1).trim();
  if (tail.length >= 4 && text.trimStart().startsWith(tail)) { text = text.trimStart().slice(tail.length); anomaly ??= "echo"; }
  // the text after the cursor written again: a run of its first lines (4 characters at least) from a line of the reply
  // (blocks: blockCut stops at it)
  const after = multiline ? [] : suffix.split("\n").map(l => l.trim()).filter(Boolean).slice(0, 3), lines = text.split("\n");
  for (let k = 0; k < lines.length; k++) {
    let j = 0, n = 0;
    while (j < after.length && k + j < lines.length && lines[k + j].trim() === after[j]) n += after[j++].length;
    if (j && (n >= 4 || k + j === lines.length && j === after.length)) { text = lines.slice(0, k).join("\n"); if (!text.trim()) anomaly ??= "echo"; break; }
  }
  text = trimLineSuffix(cutRepeats(text, suffix).trimEnd(), suffix.split("\n")[0]);
  if (text.trim() && suffix.trimStart().startsWith(text.trim())) return { text: null, anomaly: "echo" }; // only the text after the cursor
  if (!text.trim()) return { text: null, anomaly: anomaly ?? "empty" };
  return { text, anomaly };
}

// Why a reply was dropped, for the status bar's tooltip.
const DROPPED = { echo: "it repeated the text around the cursor", prose: "it was prose, not code", fence: "it was a Markdown code fence" };
// Pauses a provider that keeps misbehaving: FIM tokens at once, `limit` errors in a row, 4 × `limit` dropped replies
// (prose, fences, repeats) in a row. An empty reply (nothing fits there) counts for nothing. `note`: what happened last.
class Health {
  constructor(limit) { this.limit = limit; this.errors = 0; this.dropped = 0; this.paused = null; this.note = null; }
  record(anomaly, error = null) {
    if (anomaly === "fim") return (this.paused = "the reply had FIM template tokens (wrong model or template?)");
    if (error) {
      this.note = error;
      if (++this.errors >= this.limit) this.paused = `${this.errors} errors in a row: ${error}`;
      return this.paused;
    }
    this.errors = 0;
    if (!DROPPED[anomaly]) { this.note = anomaly === "empty" ? "the last reply was empty (nothing to suggest there)" : null; if (!anomaly) this.dropped = 0; return null; }
    this.note = `the last reply was dropped: ${DROPPED[anomaly]}`;
    if (++this.dropped >= this.limit * 4) this.paused = `${this.dropped} replies in a row were dropped (the last: ${DROPPED[anomaly]}); a base model does better`;
    return this.paused;
  }
}

// ---------- providers ----------
// FIM prompts per model family, sent raw (Ollama's `suffix` falls back to the chat template when the text after the
// cursor is empty, and a chat model answers in prose there). spm: the suffix goes first. Other models use `suffix`.
const TEMPLATES = [
  { re: /qwen[\d.]*-?coder|codeqwen/i, pre: "<|fim_prefix|>", mid: "<|fim_suffix|>", end: "<|fim_middle|>",
    stop: ["<|endoftext|>", "<|fim_prefix|>", "<|fim_suffix|>", "<|fim_middle|>", "<|fim_pad|>", "<|file_sep|>", "<|repo_name|>", "<|im_start|>", "<|im_end|>", "<|cursor|>"] },
  { re: /codestral/i, spm: true, pre: "[SUFFIX]", mid: "[PREFIX] ", end: "", stop: ["[INST]", "[/INST]", "[PREFIX]", "[SUFFIX]", "[MIDDLE]", "</s>"] },
  { re: /deepseek-coder/i, pre: "<｜fim▁begin｜>", mid: "<｜fim▁hole｜>", end: "<｜fim▁end｜>", stop: ["<｜fim▁begin｜>", "<｜fim▁hole｜>", "<｜fim▁end｜>", "<｜end▁of▁sentence｜>", "<|EOT|>"] },
  { re: /starcoder/i, pre: "<fim_prefix>", mid: "<fim_suffix>", end: "<fim_middle>", stop: ["<fim_prefix>", "<fim_suffix>", "<fim_middle>", "<|endoftext|>", "<file_sep>"] },
];
const template = (model) => TEMPLATES.find(t => t.re.test(model)) ?? null;
const fimPrompt = (t, prefix, suffix) => t.spm ? t.pre + suffix + t.mid + prefix + t.end : t.pre + prefix + t.mid + suffix + t.end;
// Keeps a local model from looping on the same lines (Ollama's options; LM Studio takes repeat_penalty): over the last
// 128 tokens, about 8 lines (the hosted FIM APIs take no such field).
const REPEAT_PENALTY = { repeat_penalty: 1.1, repeat_last_n: 128 };
const JSON_HEADERS = { "Content-Type": "application/json" };
// A request's headers: a Bearer key only when there is one.
const headers = (key = "") => key ? { ...JSON_HEADERS, Authorization: `Bearer ${key}` } : JSON_HEADERS;
// A short stable id of a file (FNV-1a), Codestral's prompt_cache_key: the same file reuses the provider's prompt cache.
function cacheKey(file) {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(file)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return `vsedit-${h.toString(16).padStart(8, "0")}`;
}
// The HTTP request for a suggestion: { url, headers, body } (stream: Ollama's NDJSON lines or the hosted APIs' SSE
// events, read by postStream). key: the provider's API key (optional for a local server: "" sends none).
function request(cfg, ctx, stream = false, key = "") {
  // the desktop's proxy (key: its token) builds the provider's request itself
  if (cfg.provider === "desktop") return { url: `${cfg.endpoint}/fim`, headers: headers(key),
    body: { prefix: ctx.prefix, suffix: ctx.suffix, nextLine: !!ctx.nextLine, file: ctx.file ?? "", stream } };
  if (cfg.hosted) {
    const stop = cfg.multiline || ctx.nextLine ? [] : ["\n"];
    return { url: cfg.endpoint, headers: headers(key),
      body: { model: cfg.model, prompt: ctx.prefix, suffix: ctx.suffix, max_tokens: cfg.maxTokens, stream, ...(stop.length ? { stop } : {}),
        ...(cfg.provider === "codestral" && ctx.file ? { prompt_cache_key: cacheKey(ctx.file) } : {}) } };
  }
  const t = template(cfg.model), stop = [...(t?.stop ?? []), ...(cfg.multiline || ctx.nextLine ? [] : ["\n"])];
  if (cfg.provider === "ollama") {
    const prompt = t ? { prompt: fimPrompt(t, ctx.prefix, ctx.suffix), raw: true } : { prompt: ctx.prefix, suffix: ctx.suffix };
    return { url: `${cfg.endpoint}/api/generate`, headers: headers(key),
      body: { model: cfg.model, ...prompt, stream, keep_alive: cfg.keepAlive, options: { num_predict: cfg.maxTokens, temperature: 0.2, ...REPEAT_PENALTY, ...(stop.length ? { stop } : {}) } } };
  }
  // LM Studio's OpenAI-compatible /v1/completions applies no prompt template, so the FIM prompt goes as is; its docs
  // name no `suffix`, sent only for a model without a known template.
  if (cfg.provider === "lmstudio") {
    const prompt = t ? { prompt: fimPrompt(t, ctx.prefix, ctx.suffix) } : { prompt: ctx.prefix, suffix: ctx.suffix };
    return { url: `${cfg.endpoint}/v1/completions`, headers: headers(key),
      body: { model: cfg.model, ...prompt, max_tokens: cfg.maxTokens, temperature: 0.2, repeat_penalty: REPEAT_PENALTY.repeat_penalty, stream, ...(stop.length ? { stop } : {}) } };
  }
  throw new Error(`Unknown inline suggestion provider: ${cfg.provider}`);
}
// Loads the model ahead of the first suggestion (Ollama keeps it keepAlive): null when the provider needs none.
function warmup(cfg, key = "") {
  if (cfg.provider !== "ollama") return null;
  return { url: `${cfg.endpoint}/api/generate`, headers: headers(key),
    body: { model: cfg.model, prompt: "", stream: false, keep_alive: cfg.keepAlive, options: { num_predict: 1 } } };
}
// Asks Ollama about the model (/api/show), before the warm-up: null when the provider has nothing to ask.
const show = (cfg, key = "") => cfg.provider === "ollama" ? { url: `${cfg.endpoint}/api/show`, headers: headers(key), body: { model: cfg.model } } : null;
// show's reply -> { missing: not pulled, chat: a chat template (.Messages) } | null (the server didn't say).
function modelInfo(status, json) {
  if (status === 404 || /not found/i.test(json?.error ?? "")) return { missing: true, chat: false };
  if (status >= 400 || typeof json?.template !== "string") return null;
  return { missing: false, chat: /\.Messages\b/.test(json.template) };
}
// Whether to recommend a base model: the template says chat, or (Ollama said nothing) the name has no "base".
const chatModel = (cfg, info) => info === undefined ? false : info ? info.chat : !/base/i.test(cfg.model);
// How to get a missing model, per local provider.
const GET_MODEL = { ollama: (m) => `run: ollama pull ${m}`, lmstudio: (m) => `download and load it in LM Studio, or run: lms get ${m}` };
const missingText = (cfg) => `${cfg.label}: model ${cfg.model} not found (${(GET_MODEL[cfg.provider] ?? GET_MODEL.ollama)(cfg.model)})`;
const chatHint = (cfg) => `${cfg.model} is a chat model and often answers in prose; a base model completes code (ollama pull ${MODELS.ollama}, then set editor.inlineSuggest.model)`;
// The text of one reply or streamed event: Ollama's `response`, a completion's `choices[0].text`, a chat-shaped one's
// `delta.content` / `message.content` (Mistral's FIM).
const replyText = (j) => { const c = j?.choices?.[0]; return j?.response ?? c?.text ?? c?.delta?.content ?? c?.message?.content ?? null; };
// An error body's message: OpenAI's {error: {message}}, Ollama's {error}, Mistral's {message} / {detail}.
const errorText = (j) => { const e = j?.error?.message ?? j?.error ?? (j?.object === "error" || j?.detail ? j?.message ?? j?.detail : null);
  return e == null ? null : typeof e === "string" ? e : JSON.stringify(e); };
// A reply (status, parsed JSON) -> the suggestion texts; throws a message for the status bar.
function reply(cfg, status, json) {
  const err = errorText(json);
  if (status >= 400 || err) {
    if (GET_MODEL[cfg.provider] && /not found|invalid model/i.test(err ?? "")) throw new Error(missingText(cfg));
    if (status === 401 || status === 403) throw new Error(refused(cfg, status));
    throw new Error(`${cfg.label}: ${err ? err.slice(0, 160) : `HTTP ${status}`}`);
  }
  return [replyText(json) ?? ""];
}
// Nothing answers at the provider's address.
const START = { ollama: "start it: ollama serve", lmstudio: "start its server: the Developer tab, or lms server start" };
const notRunning = (cfg) => START[cfg.provider] ? `${cfg.label} is not running at ${cfg.endpoint} (${START[cfg.provider]})` : `${cfg.label}: nothing answers at ${cfg.endpoint}`;
// A failed connection -> the status bar's words.
function failure(cfg, e) {
  if (e?.name === "AbortError") return null;
  // the desktop's tunnel gone (its own errors come back as replies, which start with the label)
  if (cfg.provider === "desktop" && !e?.message?.startsWith(cfg.label)) return NO_DESKTOP;
  const code = e?.cause?.code ?? e?.code;
  if (["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"].includes(code)) return notRunning(cfg);
  return e?.message?.startsWith(cfg.label) || e?.message?.startsWith("Ollama") ? e.message : `${cfg.label}: ${e?.message ?? e}`;
}

// Sends a request with fetch (POST unless req.method); `signal` aborts it. Resolves { status, json }.
async function post(req, signal) {
  const timeout = AbortSignal.timeout(TIMEOUT);
  const res = await fetch(req.url, { method: req.method ?? "POST", headers: req.headers, body: req.body === undefined ? undefined : JSON.stringify(req.body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json };
}
// POSTs a streaming request: reads Ollama's NDJSON lines or SSE `data:` events, calling onText(the text so far) after
// each chunk; onText returning true stops reading (the block is complete) and closes the connection. Resolves
// { status, json } like post, json.response holding the text read (or the error body).
async function postStream(req, signal, onText) {
  const stop = new AbortController();
  const res = await fetch(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(req.body),
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(TIMEOUT), ...(signal ? [signal] : [])]) });
  const dec = new TextDecoder();
  let text = "", rest = "", error = null;
  const take = (line) => {
    let j = null;
    try { j = JSON.parse(line.replace(/^data:\s*/, "")); } catch {}
    if (errorText(j)) error = j; else if (typeof replyText(j) === "string") text += replyText(j);
  };
  try {
    for await (const chunk of res.body) {
      const lines = (rest + dec.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop();
      lines.forEach(take);
      if (!error && onText(text)) { stop.abort(); rest = ""; break; }
    }
  } catch (e) { if (!stop.signal.aborted) throw e; }
  if (rest.trim()) take(rest);
  return { status: res.status, json: error ?? { response: text } };
}

// ---------- API keys: the macOS keychain, then <herdr home>/vscode-secrets.json (mode 600), then the environment ----------
const herdrHome = () => process.env.HERDR_APP_HOME ?? path.join(os.homedir(), ".config", "herdr-app");
const secretsFile = () => process.env.VSEDIT_SECRETS ?? path.join(herdrHome(), "vscode-secrets.json");
const securityBin = () => process.env.VSEDIT_SECURITY ?? (process.platform === "darwin" ? "/usr/bin/security" : null);
const service = (provider) => `herdr-vscode-${provider}`;
// How to give a provider its key, for the status bar.
const keyHow = (provider) => `security add-generic-password -U -s ${service(provider)} -a herdr -w <key> ` +
  `(or Settings › Inline Suggestions; elsewhere ${secretsFile()} with {"${provider}": "<key>"}, chmod 600; or ${keyEnv(provider)})`;
const keyHelp = (provider) => `no API key: ${keyHow(provider)}`;
// HTTP 401 / 403: a hosted API refused the key; a local server (behind a proxy, or protected) wants one or refused it.
const refused = (cfg, status) => cfg.hosted ? `${cfg.label}: the API key was refused (HTTP ${status}); ${keyHelp(cfg.provider)}`
  : `${cfg.label}: the server needs an API key or refused it (HTTP ${status}); add one: ${keyHow(cfg.provider)}`;
// The provider's key: { key, from: "keychain" | "file" | "env" } | { key: null, loose: the file is readable by others }.
// The file is read only when no one else may read it.
function apiKey(provider) {
  const sec = securityBin();
  if (sec) {
    const r = spawnSync(sec, ["find-generic-password", "-s", service(provider), "-w"], { encoding: "utf8", timeout: 5000 });
    if (r.status === 0 && r.stdout.trim()) return { key: r.stdout.trim(), from: "keychain" };
  }
  let loose = false;
  try {
    if (fs.statSync(secretsFile()).mode & 0o077) loose = true;
    else { const k = JSON.parse(fs.readFileSync(secretsFile(), "utf8"))?.[provider]; if (typeof k === "string" && k.trim()) return { key: k.trim(), from: "file" }; }
  } catch {}
  const env = process.env[keyEnv(provider)];
  return env?.trim() ? { key: env.trim(), from: "env" } : { key: null, loose };
}
// The key with its middle hidden, for the Settings dialog: "sk-a…9xQz".
const maskKey = (key) => (key.length > 12 ? `${key.slice(0, 4)}…${key.slice(-4)}` : "••••");
// Stores a key: the keychain (`security -i` reads the command on stdin, so the key is in no process's arguments), else
// the 600 file. -> where it went.
function saveKey(provider, key) {
  if (!/^[\x21-\x7e]+$/.test(key) || /["\\]/.test(key)) throw new Error("the key has characters an API key doesn't (spaces, quotes or backslashes)");
  const sec = securityBin();
  if (sec && spawnSync(sec, ["-i"], { input: `add-generic-password -U -s ${service(provider)} -a herdr -w "${key}"\n`, timeout: 5000 }).status === 0) return "keychain";
  const file = secretsFile();
  let all = {};
  try { all = JSON.parse(fs.readFileSync(file, "utf8")) ?? {}; } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...all, [provider]: key }, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return "file";
}
// Removes the provider's key from the keychain and the file.
function removeKey(provider) {
  const sec = securityBin();
  if (sec) spawnSync(sec, ["delete-generic-password", "-s", service(provider), "-a", "herdr"], { timeout: 5000 });
  try {
    const file = secretsFile(), all = JSON.parse(fs.readFileSync(file, "utf8"));
    if (all && provider in all) { delete all[provider]; fs.writeFileSync(file, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 }); }
  } catch {}
}

// ---------- usage: <herdr home>/.vscode-inline-usage.json, per local date and provider:model ----------
const usageFile = () => process.env.VSEDIT_INLINE_USAGE ?? path.join(herdrHome(), ".vscode-inline-usage.json");
const today = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const KEEP_DAYS = 14, KEEP_MS = 200;
function readUsage(file = usageFile()) { try { const o = JSON.parse(fs.readFileSync(file, "utf8")); return o && typeof o === "object" ? o : {}; } catch { return {}; } }
// Today's { requests, inChars, outChars, ms: [latencies] } for `key`.
const usageOf = (key, file = usageFile(), day = today()) => ({ requests: 0, inChars: 0, outChars: 0, ms: [], ...readUsage(file)[day]?.[key] });
// Adds one request (a failed one has no ms); keeps the last KEEP_DAYS dates.
function recordUsage(key, { inChars, outChars = 0, ms = null }, file = usageFile(), day = today()) {
  const all = readUsage(file), d = (all[day] ??= {}), u = (d[key] ??= { requests: 0, inChars: 0, outChars: 0, ms: [] });
  u.requests++; u.inChars += inChars; u.outChars += outChars;
  if (ms != null) u.ms = [...(u.ms ?? []), Math.round(ms)].slice(-KEEP_MS);
  for (const k of Object.keys(all).sort().slice(0, -KEEP_DAYS)) delete all[k];
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(all)); } catch {}
  return u;
}
const percentile = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
const tokens = (chars) => { const t = Math.round(chars / 4); return t >= 1000 ? `${(t / 1000).toFixed(1)}k` : String(t); };
// "Ollama qwen2.5-coder:7b · today 12 requests (limit 2000) · ~3.1k in / 40 out tokens · p50 140 ms, p95 900 ms"
// Today's approximate cost in USD (tokens: characters ÷ 4) at cfg.price; null for a free provider.
const cost = (cfg, u) => cfg.price ? (u.inChars / 4 * cfg.price.input + u.outChars / 4 * cfg.price.output) / 1e6 : null;
function usageText(cfg, u) {
  const p50 = percentile(u.ms ?? [], 50), p95 = percentile(u.ms ?? [], 95), usd = cost(cfg, u);
  return `${cfg.label} ${cfg.model} · today ${u.requests} request${u.requests === 1 ? "" : "s"}${cfg.limit ? ` (limit ${cfg.limit})` : ""}` +
    ` · ~${tokens(u.inChars)} in / ${tokens(u.outChars)} out tokens` + (usd == null ? "" : ` · ~$${usd.toFixed(usd < 0.1 ? 4 : 2)}`) +
    (p50 == null ? "" : ` · p50 ${p50} ms, p95 ${p95} ms`);
}

// ---------- the desktop's proxy: a remote editor's requests, through link.cjs's tunnel ----------
// POST /fim with `Authorization: Bearer <token>` and { prefix, suffix, nextLine, file }: a suggestion from this
// desktop's settings, provider and key (read here, never sent back), with its limit, exclusions and usage, streamed as
// NDJSON {response} lines and a last {response: "", done} — or {error} (status 502 when nothing was sent yet). The
// caller binds it to 127.0.0.1. `values`: the settings (settings.cjs normalize'd).
function proxy({ token, values = () => require("./settings.cjs").load().values }) {
  const http = require("http"), crypto = require("crypto");
  const want = Buffer.from(`Bearer ${token}`), ND = { "Content-Type": "application/x-ndjson" };
  const authorized = (h) => { const got = Buffer.from(String(h ?? "")); return got.length === want.length && crypto.timingSafeEqual(got, want); };
  return http.createServer((req, res) => {
    const send = (status, o) => { if (!res.headersSent) res.writeHead(status, ND); res.end(JSON.stringify(o) + "\n"); };
    if (req.method !== "POST" || req.url !== "/fim") return send(404, { error: "not found" });
    if (!authorized(req.headers.authorization)) return send(401, { error: "unauthorized" });
    let data = "";
    req.setEncoding("utf8");
    req.on("data", d => { data += d; if (data.length > 2e6) req.destroy(); });
    req.on("end", async () => {
      let body = null;
      try { body = JSON.parse(data); } catch {}
      const str = (s) => (typeof s === "string" ? s : "");
      const ctx = { prefix: str(body?.prefix), suffix: str(body?.suffix), nextLine: body?.nextLine === true, file: str(body?.file) }, inChars = ctx.prefix.length + ctx.suffix.length;
      const cfg = config(values(), () => true), key = cfg.provider === "off" ? null : apiKey(cfg.provider).key;
      if (!cfg.enabled) return send(502, { error: "inline suggestions are off on the desktop" });
      if (ctx.file && denied(ctx.file, cfg.exclude)) return send(502, { error: "the desktop's editor.inlineSuggest.exclude leaves this file out" });
      if (cfg.limit && usageOf(cfg.key).requests >= cfg.limit) return send(502, { error: `${cfg.label}: today's limit of ${cfg.limit} requests is reached on the desktop` });
      if (cfg.hosted && !key) return send(502, { error: `${cfg.label}: ${keyHelp(cfg.provider)}` });
      const ac = new AbortController(), t0 = Date.now();
      res.on("close", () => ac.abort());
      let sent = 0;
      const write = (text) => {
        if (text.length <= sent) return;
        if (!res.headersSent) res.writeHead(200, ND);
        res.write(JSON.stringify({ response: text.slice(sent) }) + "\n");
        sent = text.length;
      };
      try {
        const { status, json } = await postStream(request(cfg, ctx, true, key ?? ""), ac.signal, (text) => { write(text); return false; });
        const text = reply(cfg, status, json)[0];
        write(text);
        recordUsage(cfg.key, { inChars, outChars: text.length, ms: Date.now() - t0 });
        send(200, { response: "", done: true });
      } catch (e) {
        const error = failure(cfg, e);
        if (error === null) return res.destroy(); // the remote editor stopped reading
        recordUsage(cfg.key, { inChars });
        send(502, { error });
      }
    });
  });
}

module.exports = { PROVIDERS, MODELS, DEFAULTS, EXCLUDE, MAX_FILE_CHARS, NO_DESKTOP, desktop, desktopsDir, viaDesktop, proxy, normalize, config, globRe, denied, atSuggestable, quietEnd, contextAt,
  typeThrough, nextWordLength, nextLineLength, trimLineSuffix, proseFile, blockCut, cutRepeats, clean, Health, template, request, warmup, show, modelInfo,
  chatModel, missingText, chatHint, reply, failure, post, postStream, HOSTED, apiKey, keyHelp, maskKey, saveKey, removeKey, cacheKey, cost,
  usageFile, today, usageOf, recordUsage, percentile, usageText };

// ---------- the Settings dialog's helper: node inline.cjs <command> <provider> … (a key is never an argument) ----------
// --key P: {from, masked} | {from: null, help}; --save-key P <file>: stores the key the file holds, deletes the file;
// --remove-key P; --test P [model] [endpoint]: one short FIM request, {ok, ms} | {ok: false, error};
// --models P [endpoint]: {models, recommended, pulled} (a local server's models, the FIM ones recommended; pulled: null
// when the server didn't answer). A local server's key is optional: --test and --models send it only when one is stored.
const CATALOG = { codestral: ["codestral-latest", "codestral-2508"], mercury: ["mercury-edit-2"] };
// Local servers: where they list their models, the names in that reply, the models recommended without asking, and
// which listed ones to recommend (a FIM template, and not a chat / instruct model).
const LOCAL = {
  ollama: { list: "/api/tags", names: (j) => j?.models?.map(m => m.name), recommended: [MODELS.ollama], fim: (m) => /base/i.test(m) },
  lmstudio: { list: "/v1/models", names: (j) => j?.data?.map(m => m.id).filter(m => !/embed/i.test(m)),
    recommended: [MODELS.lmstudio, "qwen2.5-coder-7b", "deepseek-coder-6.7b-base", "starcoder2-3b"], fim: (m) => !/instruct|chat/i.test(m) },
};
const FIM_HELP = "pick a Qwen2.5-Coder, DeepSeek Coder, StarCoder or Codestral base model";
// One short completion: {ok, ms} | {ok: false, error: nothing answers / model not found / FIM not supported / …}.
async function testRequest(cfg, key = "") {
  const unsupported = (why) => ({ ok: false, error: `${cfg.label}: FIM not supported: ${why} (${FIM_HELP})` });
  const ctx = { prefix: "def add(a, b):\n    return", suffix: "\n", file: "test.py" }, t0 = Date.now();
  try {
    const { status, json } = await post(request(cfg, ctx, false, key));
    if (clean(reply(cfg, status, json)[0], { ...ctx, multiline: false }).anomaly === "fim") return unsupported("the reply had template tokens");
    // LM Studio answers a model without a FIM template too, from the text before the cursor alone
    if (cfg.provider === "lmstudio" && !template(cfg.model)) return unsupported(`${cfg.model} has no fill-in-the-middle template here`);
    return { ok: true, ms: Date.now() - t0 };
  } catch (e) {
    const error = failure(cfg, e);
    return /does not support insert/i.test(error) ? unsupported(`${cfg.model} does not support insert`) : { ok: false, error };
  }
}
async function cli([cmd, provider, ...args]) {
  if (!PROVIDERS.includes(provider) || provider === "off") throw new Error(`unknown provider: ${provider}`);
  const cfg = config(normalize({ [P + "provider"]: provider, [P + "model"]: args[0] ?? "", [P + "endpoint"]: (cmd === "--models" ? args[0] : args[1]) ?? "", [P + "multiline"]: false, [P + "maxTokens"]: 16 }));
  if (cmd === "--models") {
    const local = LOCAL[provider];
    if (!local) return { models: CATALOG[provider], recommended: [MODELS[provider]] };
    const { json } = await post({ url: `${cfg.endpoint}${local.list}`, method: "GET", headers: headers(apiKey(provider).key ?? "") }).catch(() => ({ json: null }));
    const listed = local.names(json), pulled = Array.isArray(listed) ? listed.filter(m => typeof m === "string" && m) : null; // null: the server is off
    const recommended = [...new Set([...local.recommended, ...(pulled ?? []).filter(m => local.fim(m) && template(m))])];
    return { models: [...new Set([...recommended, ...(pulled ?? [])])], recommended, pulled };
  }
  if (cmd === "--test" && LOCAL[provider]) return testRequest(cfg, apiKey(provider).key ?? "");
  if (cmd === "--key") { const k = apiKey(provider); return k.key ? { from: k.from, masked: maskKey(k.key) } : { from: null, help: keyHelp(provider), loose: k.loose }; }
  if (cmd === "--save-key") {
    const file = args[0], key = fs.readFileSync(file, "utf8").trim();
    fs.rmSync(file, { force: true });
    try { fs.rmdirSync(path.dirname(file)); } catch {}
    return { from: saveKey(provider, key), masked: maskKey(key) };
  }
  if (cmd === "--remove-key") { removeKey(provider); return { removed: true }; }
  if (cmd === "--test") {
    const k = apiKey(provider);
    return k.key ? testRequest(cfg, k.key) : { ok: false, error: keyHelp(provider) };
  }
  throw new Error(`unknown command: ${cmd}`);
}
if (require.main === module) {
  cli(process.argv.slice(2)).then(o => process.stdout.write(JSON.stringify(o) + "\n"),
    e => { process.stdout.write(JSON.stringify({ error: e.message }) + "\n"); process.exitCode = 1; });
}

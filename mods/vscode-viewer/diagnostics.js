const MAX_DIAGNOSTICS = 20;

const SCOPES = {
  "source.json": { allowComments: false, allowTrailingCommas: false, lines: false },
  "source.json.comments": { allowComments: true, allowTrailingCommas: true, lines: false },
  "source.json.lines": { allowComments: false, allowTrailingCommas: false, lines: true },
};

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (text.charCodeAt(i + 1) === 10) i++;
      starts.push(i + 1);
    } else if (ch === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function posToLineCol(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIdx = Math.max(0, hi);
  return { line: lineIdx + 1, col: offset - lineStarts[lineIdx] + 1 };
}

function clamp(n, min, max) {
  return n < min ? min : n > max ? max : n;
}

function isHexDigit(ch) {
  return (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 70) || (ch >= 97 && ch <= 102);
}

function isDigit(ch) {
  return ch >= 48 && ch <= 57;
}

function isIdentStart(ch) {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36;
}

function isIdentPart(ch) {
  return isIdentStart(ch) || isDigit(ch);
}

function isWhitespace(ch) {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13;
}

class Scanner {
  constructor(text, allowComments, allowBom, report) {
    this.text = text;
    this.len = text.length;
    this.pos = allowBom && text.charCodeAt(0) === 0xfeff ? 1 : 0;
    this.allowComments = allowComments;
    this.report = report;
  }

  nextToken() {
    while (this.pos < this.len) {
      const ch = this.text.charCodeAt(this.pos);
      if (isWhitespace(ch)) {
        this.pos++;
        continue;
      }
      if (ch === 47 /* / */) {
        const next = this.text.charCodeAt(this.pos + 1);
        if (next === 47 /* // */) {
          const start = this.pos;
          this.pos += 2;
          while (this.pos < this.len) {
            const c = this.text.charCodeAt(this.pos);
            if (c === 10 || c === 13) break;
            this.pos++;
          }
          if (!this.allowComments) {
            this.report(start, this.pos, "Comments are not permitted in JSON");
          }
          continue;
        }
        if (next === 42 /* /* */) {
          const start = this.pos;
          this.pos += 2;
          let closed = false;
          while (this.pos < this.len) {
            if (this.text.charCodeAt(this.pos) === 42 && this.text.charCodeAt(this.pos + 1) === 47) {
              this.pos += 2;
              closed = true;
              break;
            }
            this.pos++;
          }
          if (!closed) {
            this.report(start, this.len, "Unterminated block comment");
          } else if (!this.allowComments) {
            this.report(start, this.pos, "Comments are not permitted in JSON");
          }
          continue;
        }
      }
      break;
    }

    if (this.pos >= this.len) {
      return { type: "EOF", start: this.len, end: this.len, value: "" };
    }

    const start = this.pos;
    const ch = this.text.charCodeAt(this.pos);

    switch (ch) {
      case 123: /* { */ this.pos++; return { type: "{", start, end: this.pos, value: "{" };
      case 125: /* } */ this.pos++; return { type: "}", start, end: this.pos, value: "}" };
      case 91:  /* [ */ this.pos++; return { type: "[", start, end: this.pos, value: "[" };
      case 93:  /* ] */ this.pos++; return { type: "]", start, end: this.pos, value: "]" };
      case 58:  /* : */ this.pos++; return { type: ":", start, end: this.pos, value: ":" };
      case 44:  /* , */ this.pos++; return { type: ",", start, end: this.pos, value: "," };
      case 34:  /* " */ return this.scanString(34, "STRING");
      case 39:  /* ' */ return this.scanString(39, "SINGLE_QUOTE_STRING");
    }

    if (ch === 45 /* - */ || isDigit(ch) || (ch === 46 /* . */ && isDigit(this.text.charCodeAt(this.pos + 1)))) {
      return this.scanNumber();
    }

    if (isIdentStart(ch)) {
      this.pos++;
      while (this.pos < this.len && isIdentPart(this.text.charCodeAt(this.pos))) {
        this.pos++;
      }
      const value = this.text.slice(start, this.pos);
      if (value === "true" || value === "false" || value === "null") {
        return { type: "LITERAL", start, end: this.pos, value };
      }
      return { type: "IDENT", start, end: this.pos, value };
    }

    this.pos++;
    return { type: "UNKNOWN", start, end: this.pos, value: this.text.slice(start, this.pos) };
  }

  scanString(quoteChar, type) {
    const start = this.pos;
    this.pos++; // skip opening quote
    let closed = false;
    while (this.pos < this.len) {
      const ch = this.text.charCodeAt(this.pos);
      if (ch === quoteChar) {
        this.pos++;
        closed = true;
        break;
      }
      if (ch === 10 || ch === 13) {
        break;
      }
      if (ch === 92 /* \ */) {
        const escStart = this.pos;
        this.pos++;
        if (this.pos >= this.len) break;
        const esc = this.text.charCodeAt(this.pos);
        if (esc === 10 || esc === 13) break;
        this.pos++;
        if (esc === 117 /* u */) {
          let hexOk = true;
          for (let i = 0; i < 4; i++) {
            if (this.pos >= this.len || !isHexDigit(this.text.charCodeAt(this.pos))) {
              hexOk = false;
              break;
            }
            this.pos++;
          }
          if (!hexOk) {
            this.report(escStart, this.pos, "Invalid Unicode escape sequence");
          }
        } else if (
          esc !== 34 && esc !== 92 && esc !== 47 &&
          esc !== 98 && esc !== 102 && esc !== 110 && esc !== 114 && esc !== 116
        ) {
          this.report(escStart, this.pos, "Invalid escape sequence");
        }
        continue;
      }
      if (ch < 0x20) {
        this.report(this.pos, this.pos + 1, "Unescaped control character in string");
      }
      this.pos++;
    }
    if (!closed) {
      this.report(start, this.pos, "Unterminated string");
    }
    return { type, start, end: this.pos, value: this.text.slice(start, this.pos) };
  }

  scanNumber() {
    const start = this.pos;
    let error = null;

    if (this.text.charCodeAt(this.pos) === 45 /* - */) {
      this.pos++;
      if (this.pos >= this.len || (!isDigit(this.text.charCodeAt(this.pos)) && this.text.charCodeAt(this.pos) !== 46)) {
        this.report(start, this.pos, "Invalid number");
        return { type: "NUMBER", start, end: this.pos, value: this.text.slice(start, this.pos) };
      }
    }

    if (this.text.charCodeAt(this.pos) === 46 /* . */) {
      error = "Invalid number: leading decimal point";
      this.pos++;
      while (this.pos < this.len && isDigit(this.text.charCodeAt(this.pos))) this.pos++;
    } else if (this.text.charCodeAt(this.pos) === 48 /* 0 */) {
      this.pos++;
      if (this.pos < this.len && isDigit(this.text.charCodeAt(this.pos))) {
        error = "Invalid number: leading zero";
        while (this.pos < this.len && isDigit(this.text.charCodeAt(this.pos))) this.pos++;
      }
    } else {
      while (this.pos < this.len && isDigit(this.text.charCodeAt(this.pos))) this.pos++;
    }

    if (this.pos < this.len && this.text.charCodeAt(this.pos) === 46 /* . */) {
      this.pos++;
      if (this.pos >= this.len || !isDigit(this.text.charCodeAt(this.pos))) {
        error = error ?? "Invalid number: trailing decimal point";
      } else {
        while (this.pos < this.len && isDigit(this.text.charCodeAt(this.pos))) this.pos++;
      }
    }

    if (this.pos < this.len) {
      const exp = this.text.charCodeAt(this.pos);
      if (exp === 101 /* e */ || exp === 69 /* E */) {
        this.pos++;
        if (this.pos < this.len) {
          const sign = this.text.charCodeAt(this.pos);
          if (sign === 43 /* + */ || sign === 45 /* - */) this.pos++;
        }
        if (this.pos >= this.len || !isDigit(this.text.charCodeAt(this.pos))) {
          error = error ?? "Invalid number: missing exponent digits";
        } else {
          while (this.pos < this.len && isDigit(this.text.charCodeAt(this.pos))) this.pos++;
        }
      }
    }

    if (error) {
      this.report(start, this.pos, error);
    }
    return { type: "NUMBER", start, end: this.pos, value: this.text.slice(start, this.pos) };
  }
}

function isValueStart(type) {
  return (
    type === "{" || type === "[" || type === "STRING" || type === "NUMBER" ||
    type === "LITERAL" || type === "SINGLE_QUOTE_STRING" || type === "IDENT"
  );
}

class Parser {
  constructor(text, options, allowBom, report) {
    this.scanner = new Scanner(text, options.allowComments, allowBom, report);
    this.allowTrailingCommas = options.allowTrailingCommas;
    this.report = report;
    this.len = text.length;
    this.tok = this.scanner.nextToken();
    this.stopped = false;
  }

  advance() {
    this.tok = this.scanner.nextToken();
    return this.tok;
  }

  parse() {
    if (this.tok.type === "EOF") {
      this.report(this.len, this.len, "Unexpected end of input");
      return;
    }
    this.parseValue();
    if (!this.stopped && this.tok.type !== "EOF") {
      this.report(this.tok.start, this.tok.end, "Trailing content after root value");
    }
  }

  parseValue() {
    if (this.stopped) return;
    const t = this.tok;
    switch (t.type) {
      case "{":
        this.parseObject();
        return;
      case "[":
        this.parseArray();
        return;
      case "STRING":
      case "NUMBER":
      case "LITERAL":
        this.advance();
        return;
      case "SINGLE_QUOTE_STRING":
        this.report(t.start, t.end, "Single-quoted strings are not valid JSON");
        this.advance();
        return;
      case "IDENT":
        this.report(t.start, t.end, `Unexpected token '${t.value}'`);
        this.advance();
        return;
      case "EOF":
        this.report(this.len, this.len, "Unexpected end of input");
        return;
      default:
        this.report(t.start, t.end, `Unexpected token '${t.value}'`);
        this.advance();
    }
  }

  parseObject() {
    this.advance(); // consume '{'
    if (this.tok.type === "}") {
      this.advance();
      return;
    }

    while (!this.stopped && this.tok.type !== "EOF") {
      const before = this.scanner.pos;
      const key = this.tok;

      if (key.type === "}") {
        this.advance();
        return;
      }

      if (key.type === ",") {
        this.report(key.start, key.end, "Unexpected comma");
        this.advance();
        continue;
      }

      if (key.type === "STRING") {
        this.advance();
      } else if (key.type === "SINGLE_QUOTE_STRING" || key.type === "IDENT") {
        this.report(key.start, key.end, "Property names must be double-quoted");
        this.advance();
      } else if (key.type === "]") {
        this.report(key.start, key.end, "Expected '}'");
        return;
      } else {
        this.report(key.start, key.end, "Expected property name");
        this.advance();
        if (this.tok.type === "}") {
          this.advance();
          return;
        }
        continue;
      }

      if (this.tok.type === ":") {
        this.advance();
      } else if (this.tok.type === "EOF") {
        this.report(this.len, this.len, "Expected ':'");
        return;
      } else {
        this.report(this.tok.start, this.tok.end, "Expected ':'");
        if (this.tok.type === "}") {
          this.advance();
          return;
        }
        if (this.tok.type === ",") {
          this.advance();
          if (this.tok.type === "}") {
            this.advance();
            return;
          }
          continue;
        }
      }

      if (this.tok.type === "," || this.tok.type === "}") {
        this.report(this.tok.start, this.tok.end, "Expected value");
      } else {
        this.parseValue();
      }

      if (this.tok.type === ",") {
        const comma = this.tok;
        this.advance();
        if (this.tok.type === "}") {
          if (!this.allowTrailingCommas) {
            this.report(comma.start, comma.end, "Trailing comma");
          }
          this.advance();
          return;
        }
        if (this.tok.type === "EOF") {
          this.report(this.len, this.len, "Unexpected end of input");
          return;
        }
        continue;
      }

      if (this.tok.type === "}") {
        this.advance();
        return;
      }

      if (this.tok.type === "EOF") {
        this.report(this.len, this.len, "Expected '}'");
        return;
      }

      this.report(this.tok.start, this.tok.end, "Expected ',' or '}'");
      if (this.tok.type !== "STRING" && this.tok.type !== "SINGLE_QUOTE_STRING" && this.tok.type !== "IDENT") {
        this.advance();
      } else if (this.scanner.pos === before) {
        this.advance();
      }
    }
  }

  parseArray() {
    this.advance(); // consume '['
    if (this.tok.type === "]") {
      this.advance();
      return;
    }

    while (!this.stopped && this.tok.type !== "EOF") {
      const before = this.scanner.pos;

      if (this.tok.type === "]") {
        this.advance();
        return;
      }

      if (this.tok.type === ",") {
        this.report(this.tok.start, this.tok.end, "Unexpected comma");
        this.advance();
        continue;
      }

      if (this.tok.type === "}") {
        this.report(this.tok.start, this.tok.end, "Expected ']'");
        return;
      }

      this.parseValue();

      if (this.tok.type === ",") {
        const comma = this.tok;
        this.advance();
        if (this.tok.type === "]") {
          if (!this.allowTrailingCommas) {
            this.report(comma.start, comma.end, "Trailing comma");
          }
          this.advance();
          return;
        }
        if (this.tok.type === "EOF") {
          this.report(this.len, this.len, "Unexpected end of input");
          return;
        }
        continue;
      }

      if (this.tok.type === "]") {
        this.advance();
        return;
      }

      if (this.tok.type === "EOF") {
        this.report(this.len, this.len, "Expected ']'");
        return;
      }

      this.report(this.tok.start, this.tok.end, "Expected ',' or ']'");
      if (!isValueStart(this.tok.type) || this.scanner.pos === before) {
        this.advance();
      }
    }
  }
}

function diagnoseSingle(text, options, out, baseOffset, lineStarts) {
  const parser = new Parser(text, options, baseOffset === 0, (start, end, message) => {
    if (out.length >= MAX_DIAGNOSTICS) {
      parser.stopped = true;
      return;
    }
    const absStart = clamp(baseOffset + start, baseOffset, baseOffset + text.length);
    const absEnd = clamp(baseOffset + end, absStart, baseOffset + text.length);
    const { line, col } = posToLineCol(lineStarts, absStart);
    out.push({ line, col, start: absStart, end: absEnd, message });
    if (out.length >= MAX_DIAGNOSTICS) {
      parser.stopped = true;
    }
  });
  parser.parse();
}

export function diagnose(text, scope) {
  if (typeof text !== "string") return [];
  const options = SCOPES[scope];
  if (!options) return [];

  const lineStarts = buildLineStarts(text);
  const out = [];

  if (!options.lines) {
    diagnoseSingle(text, options, out, 0, lineStarts);
    return out;
  }

  for (let i = 0; i < lineStarts.length && out.length < MAX_DIAGNOSTICS; i++) {
    const start = lineStarts[i];
    let end = i + 1 < lineStarts.length ? lineStarts[i + 1] : text.length;
    if (end > start && text.charCodeAt(end - 1) === 10) end--;
    if (end > start && text.charCodeAt(end - 1) === 13) end--;
    const lineText = text.slice(start, end);
    if (lineText.trim() === "") continue;
    diagnoseSingle(lineText, options, out, start, lineStarts);
  }

  return out;
}

export function formatDiagnostic(diagnostics, index = 0) {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return null;
  const count = diagnostics.length;
  const i = ((index % count) + count) % count;
  const d = diagnostics[i];
  const rawMsg = String(d?.message ?? "").replace(/\s+/g, " ").trim();
  const msg = rawMsg.length > 72 ? `${rawMsg.slice(0, 71)}…` : rawMsg;
  const prefix = count > 1 ? `✕ ${count} (${i + 1}/${count})` : "✕ 1";
  const label = `${prefix}  Ln ${d.line}, Col ${d.col}: ${msg}`;
  return { count, index: i, diagnostic: d, label };
}

export function nextDiagnosticIndex(diagnostics, currentIndex = 0) {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return 0;
  const count = diagnostics.length;
  return (((currentIndex % count) + count) % count + 1) % count;
}

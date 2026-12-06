import { claudeWindows, barWindows, surfaceShares } from "./claude-windows.js";
import { agyWindows } from "./agy-windows.js";
import { usageConfigOf, filterProviderWindows } from "./refresh.js";
import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, HoverCard } from "gpui-base";
import { spaces, agents, theme, run, window, keys, exec, readTextFile, appHome, nextCommand, openOverlay, notify } from "herdr";
// Herdr starts with PATH=/usr/bin:/bin, so Homebrew/user tools (node, code, codex, trash) are looked up here too.
const CLAUDE_API =
  'security find-generic-password -s "Claude Code-credentials" -w 2>/dev/null | ' +
  `/usr/bin/python3 -c 'import sys,json,urllib.request; tok=json.load(sys.stdin).get("claudeAiOauth",{}).get("accessToken"); tok and sys.stdout.write(urllib.request.urlopen(urllib.request.Request("https://api.anthropic.com/api/oauth/usage", headers={"Authorization": "Bearer " + tok, "anthropic-beta": "oauth-2025-04-20"}), timeout=10).read().decode())' 2>/dev/null`;
const userExec = (cmd, args, opts) => exec("sh", ["-c", 'PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"; exec "$0" "$@"', cmd, ...args], opts);

// Newest Codex rollout log that has a rate_limits event (local file, no network or token).
const CODEX_SCRIPT = 'ls -t "$HOME"/.codex/sessions/*/*/*/rollout-*.jsonl 2>/dev/null | head -8 | while IFS= read -r f; do l=$(grep -- \'"rate_limits"\' "$f" 2>/dev/null | tail -1); [ -n "$l" ] && { printf "%s\\n" "$l"; break; }; done';

// A window whose reset time has passed is back to 0%.
const pad = (n) => String(n).padStart(2, "0");
const clock = (ms) => { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

function windowLabel(w) {
  if (!w) return null;
  const base = w.window_minutes >= 10080 ? "Weekly" : `${Math.round(w.window_minutes / 60)}-hour session`;
  const title = w.title ?? (w.model ? `${w.model} ${base.toLowerCase()}` : base), model = w.model ?? null;
  const extra = { key: w.key ?? null, weekly: w.window_minutes >= 10080, model, severity: w.severity, share: w.share };
  if (w.resets_at == null) return { used: Math.round(w.used_percent), name: "", title, ...extra, reset: "starts on next use" };
  const ms = w.resets_at * 1000 - Date.now();
  if (!(ms > 0)) return { used: 0, name: "", title, ...extra, reset: "window has reset" };
  const mins = Math.ceil(ms / 60000);
  const hours = Math.floor(mins / 60);
  // Weekly window: days + hours (hours + minutes once under a day); session window: hours + minutes.
  const name = w.window_minutes >= 10080 && hours >= 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h` : `${hours}h ${mins % 60}m`;
  return { used: Math.round(w.used_percent), name, title, ...extra, reset: `resets ${clock(w.resets_at * 1000)} (${name} left)` };
}

// Bar colour: the API's severity when it says so, else by used %.
const tint = (t, w) => w.severity === "critical" || w.used >= 90 ? t.ansi1 : w.severity === "warning" || w.used >= 70 ? t.ansi3 : t.ansi2;

// 29412.43 -> "29,412"
const credits = (b) => `${Math.round(Number(b)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;

const RESET_PAGES = { Claude: "https://claude.ai/settings/usage", Codex: "https://chatgpt.com/codex/settings/usage" };

// Codex limits and limit resets through `codex app-server` (see codex-limits.mjs).
const limitsHelper = () => `${appHome()}/mods/vscode-status/codex-limits.mjs`;
const agyLimitsHelper = () => `${appHome()}/mods/vscode-status/agy-limits.mjs`;
const uuid = () => globalThis.crypto?.randomUUID?.() ?? "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
  const r = Math.floor(Math.random() * 16); return (ch === "x" ? r : (r & 3) | 8).toString(16);
});
// The available credit that expires first (no expiry last); null when Codex lists none.
const nextCredit = (resets) => (resets?.credits ?? []).filter(c => c.status === "available")
  .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))[0] ?? null;
const OUTCOMES = {
  reset: ["success", "Codex limits reset", "The 5-hour and weekly limits are restored."],
  nothingToReset: ["info", "Nothing to reset", "No Codex limit window can be reset right now."],
  noCredit: ["warning", "No limit resets left", "This Codex account has no reset credits available."],
  alreadyRedeemed: ["success", "Reset already used", "This reset attempt had already gone through."],
};

export default class WorkspaceStatus extends View {
  init(_props, cx) {
    this.codex = null; this.claude = null; this.agy = null; this.agyRaw = null; this.agyError = null; this.agyBusy = false;
    this.usageCfg = usageConfigOf(null);
    this.refreshMs = this.usageCfg.refreshMs;
    this.lastRefreshAt = 0;
    this.pollClaude(cx);
    this.loadConfig(cx);
    this.refreshProviders(cx);
    cx.timer.every(2000, cx => this.loadConfig(cx));
    cx.timer.every(10000, cx => {
      this.pollClaude(cx);
      if (this.agyRaw) this.showAgy();
      if (Date.now() - this.lastRefreshAt >= this.refreshMs) this.refreshProviders(cx);
    });
    // The confirm dialog runs vscode-status.consume-reset.
    cx.spawn(async cx => { for (;;) { if (await nextCommand() === "consume-reset") this.consumeReset(cx); } });
  }

  loadConfig(cx) {
    cx.spawn(async cx => {
      const text = await readTextFile(`${appHome()}/vscode-settings.json`).catch(() => null);
      const next = usageConfigOf(text);
      const changed = JSON.stringify(next) !== JSON.stringify(this.usageCfg);
      const prevRefreshMs = this.refreshMs;
      this.usageCfg = next;
      this.refreshMs = next.refreshMs;
      if (next.refreshMs < prevRefreshMs) { this.agyPause = 0; this.apiPause = 0; }
      if (Date.now() - this.lastRefreshAt >= this.refreshMs) this.refreshProviders(cx);
      if (changed) cx.notify();
    });
  }

  refreshProviders(cx) {
    this.lastRefreshAt = Date.now();
    this.poll(cx);
    this.pollClaudeApi(cx);
    this.pollLimits(cx);
    this.pollAgy(cx);
  }

  // claude-usage.json is written by claude-usage-tap.sh (Claude Code's statusLine); until then "–".
  pollClaude(cx) {
    cx.spawn(async cx => {
      let wins = null;
      try {
        const text = await readTextFile(`${appHome()}/claude-usage.json`);
        const saved = text ? JSON.parse(text) : null, rl = saved?.rate_limits;
        this.claudeAt = saved?.at ? saved.at * 1000 : null;
        wins = claudeWindows(rl).map(w => windowLabel(w));
      } catch {}
      this.claude = wins?.length ? wins : [{ name: "", used: null }];
      // The usage API is what claude.ai shows; the statusLine file lags behind it, so a fresh API read wins.
      if (this.api && Date.now() - this.api.at < this.refreshMs * 2) { this.claude = this.api.wins; this.claudeAt = this.api.at; }
      cx.notify();
    });
  }

  // Claude's usage API (token read from the Keychain inside sh, never kept). Follows refreshMs; pauses 3x when refused.
  pollClaudeApi(cx) {
    if (Date.now() < (this.apiPause ?? 0)) return;
    cx.spawn(async cx => {
      try {
        const r = await exec("sh", ["-c", CLAUDE_API]);
        const u = r.code === 0 && r.stdout.trim() ? JSON.parse(r.stdout) : null;
        const wins = u && !u.error ? claudeWindows(u).map(w => windowLabel(w)) : [];
        if (!wins.length) { this.apiPause = Date.now() + this.refreshMs * 3; return; }
        this.surfaces = surfaceShares(u);
        this.api = { at: Date.now(), wins }; this.claude = wins; this.claudeAt = this.api.at;
        cx.notify();
      } catch { this.apiPause = Date.now() + this.refreshMs * 3; }
    });
  }

  // Bars and credits: the app-server's numbers when its last read worked, else the newest rollout log.
  showCodex() {
    const rl = this.appLimits ?? this.logLimits;
    this.codex = rl ? [windowLabel(rl.primary), windowLabel(rl.secondary)].filter(Boolean) : null;
    const c = rl?.credits;
    this.codexCredits = c?.has_credits && !c.unlimited && c.balance != null ? credits(c.balance) : null;
  }

  poll(cx) {
    cx.spawn(async cx => {
      try {
        const r = await exec("sh", ["-c", CODEX_SCRIPT]);
        this.logLimits = r.code === 0 && r.stdout.trim() ? JSON.parse(r.stdout.trim()).payload?.rate_limits ?? null : null;
      } catch { this.logLimits = null; }
      this.showCodex();
      cx.notify();
    });
  }

  pollLimits(cx) {
    cx.spawn(async cx => {
      let out = null, missing = false;
      try {
        const r = await userExec("node", [limitsHelper(), "read"]);
        missing = r.code === 3;
        if (r.code === 0) out = JSON.parse(r.stdout.trim());
      } catch {}
      this.appLimits = out?.rate_limits ?? null; this.resets = out?.resets ?? null; this.codexMissing = missing;
      this.showCodex();
      cx.notify();
    });
  }

  showAgy() {
    this.agy = this.agyRaw ? this.agyRaw.map(w => windowLabel(w)).filter(Boolean) : null;
  }

  agyNote() {
    const updated = this.agyAt ? `Updated ${clock(this.agyAt)}` : null;
    const failed = this.agyError ? `Refresh failed (${this.agyError})` : null;
    return [updated, failed].filter(Boolean).join(" · ") || null;
  }

  // Antigravity (agy) quota via Keychain token (see agy-limits.mjs). Follows refreshMs; pauses up to 5 min on error.
  pollAgy(cx) {
    if (this.agyBusy || Date.now() < (this.agyPause ?? 0)) return;
    this.agyBusy = true;
    const pauseMs = () => Math.min(this.refreshMs * 3, 300000);
    cx.spawn(async cx => {
      try {
        const r = await userExec("node", [agyLimitsHelper()], { timeout: 35000 });
        if (r.code === 3) {
          this.agyRaw = null; this.agy = null; this.agyAt = null; this.agyError = null;
          cx.notify(); return;
        }
        const out = r.code === 0 && r.stdout.trim() ? JSON.parse(r.stdout.trim()) : null;
        const raw = out ? agyWindows(out) : [];
        if (!raw.length) {
          this.agyError = r.code !== 0
            ? (r.stderr.trim().replace(/^agy-limits:\s*/, "") || `exit ${r.code}`)
            : "no quota windows";
          this.agyPause = Date.now() + pauseMs();
          cx.notify();
          return;
        }
        this.agyRaw = raw;
        this.agyAt = out.at ? out.at * 1000 : Date.now();
        this.agyError = null;
        this.agyPause = 0;
        this.showAgy();
        cx.notify();
      } catch (e) {
        this.agyError = e?.message || "helper failed";
        this.agyPause = Date.now() + pauseMs();
        cx.notify();
      } finally {
        this.agyBusy = false;
      }
    });
  }

  askReset() {
    const n = this.resets?.availableCount ?? 0;
    if (this.redeeming || n < 1) return;
    openOverlay({ mod: "confirm", kind: "dialog", width: 420, height: 180, props: {
      title: "Use a Codex limit reset?",
      detail: `Restores the 5-hour and weekly limits now. ${n - 1} left after this; it cannot be undone.`,
      command: { name: "vscode-status.consume-reset", args: {} },
    } });
  }

  // One redemption at a time. A failed attempt keeps its idempotency key, so retrying it can't spend twice.
  consumeReset(cx) {
    if (this.redeeming || !(this.resets?.availableCount > 0)) return;
    const id = nextCredit(this.resets)?.id ?? "";
    if (this.attempt?.id !== id) this.attempt = { id, key: uuid() };
    this.redeeming = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const r = await userExec("node", [limitsHelper(), "consume", id, this.attempt.key]);
        if (r.code !== 0) throw new Error(r.stderr.trim().replace(/^codex-limits: /, "") || `exit ${r.code}`);
        const outcome = JSON.parse(r.stdout.trim()).outcome;
        this.attempt = null;
        const [level, title, body] = OUTCOMES[outcome] ?? ["info", "Codex limit reset", `Outcome: ${outcome}`];
        notify({ title, body, level });
      } catch (e) {
        notify({ title: "Codex limit reset failed", body: `${e.message}. Trying again retries the same attempt.`, level: "error" });
      }
      this.redeeming = false;
      this.pollLimits(cx);
      cx.notify();
    });
  }

  // The palette key as actually bound, not a hardcoded one; without a
  // binding the hint stays useful ("commands") instead of lying.
  hint(t) {
    const mac = window()?.platform === "macos";
    const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const parts = b && b.keys.endsWith("--") ? [...b.keys.slice(0, -2).split("-"), "-"] : b?.keys.split("-");
    const key = parts && parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join("");
    return key ? `${key}  commands` : "commands";
  }

  // A full-width card button; `onClick` null draws it disabled.
  button(t, id, label, onClick) {
    return div().id(id).h(26).flex().items_center().justify_center().rounded(6).bg(t.chrome).border_1().border_color(t.border).text_size(11.5)
      .when(Boolean(onClick), el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click(onClick))
      .when(!onClick, el => el.text_color(t.dim)).child(label);
  }

  // Claude (and Codex without the codex CLI): the provider's usage page, where resets are redeemed on the web.
  resetLink(t, title) {
    return this.button(t, `reset-${title}`, "Reset limits ↗", () => exec("open", [RESET_PAGES[title]]).catch(() => {}));
  }

  // Codex: saved limit resets, redeemed through the app-server after the confirm dialog.
  codexResets(t) {
    if (this.codexMissing) return this.resetLink(t, "Codex");
    const r = this.resets;
    if (!r) return null;
    const n = r.availableCount ?? 0;
    return v_flex().gap(4)
      .child(h_flex().justify_between().child(div().text_color(t.muted).child("Limit resets")).child(div().child(`${n} available`)))
      .children((r.credits ?? []).filter(c => c.status === "available").map(c =>
        div().text_size(11).text_color(t.dim).child(c.expiresAt ? `expires ${clock(c.expiresAt * 1000)}` : "no expiry")))
      .child(this.button(t, "reset-Codex", this.redeeming ? "Redeeming…" : "Use a reset", n > 0 && !this.redeeming ? () => this.askReset() : null));
  }

  // The hover card for one provider: every window with its bar, usage and reset time, then `footer` (limit resets).
  card(t, title, wins, extra, note, footer, surfaces) {
    const bar = (used, color) => div().w_full().h(6).rounded(3).bg(t.border).overflow_hidden().child(div().w(Math.max(2, Math.round(220 * used / 100))).h(6).rounded(3).bg(color));
    return v_flex().w(250).p(12).gap(10).rounded(8).bg(t.popover).border_1().border_color(t.border).text_size(12).text_color(t.foreground)
      .child(div().font_semibold().child(title))
      .children(wins.filter(w => w.used !== null).map(w => {
        const color = tint(t, w);
        return v_flex().gap(4)
          .child(h_flex().justify_between().child(div().child(w.title)).child(div().text_color(color).child(`${w.used}% used`)))
          .child(bar(w.used, color))
          .child(div().text_size(11).text_color(t.dim).child(w.reset))
          .when(Boolean(w.share), el => el.child(div().text_size(11).text_color(t.dim).child(`${w.share.used}% of weekly · allowance ${w.share.allowance}%`)));
      }))
      .when(wins.every(w => w.used === null) && !note, el => el.child(div().text_color(t.dim).child("No data yet. It appears once a session refreshes its status line.")))
      .when(Boolean(surfaces), el => el.child(div().text_size(11).text_color(t.dim).child(`This week by surface: ${surfaces}`)))
      .when(Boolean(extra), el => el.child(h_flex().justify_between().child(div().text_color(t.muted).child("Credits")).child(div().child(extra))))
      .when(Boolean(note), el => el.child(div().text_size(11).text_color(t.dim).child(note)))
      .when(Boolean(footer), el => el.child(footer));
  }

  render() {
    const t = theme();
    const space = spaces().find(s => s.active);
    const list = agents();
    const needs = list.filter(a => a.status === "blocked").length;
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(text);
    return h_flex().size_full().px(14).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), el => el.child(label("branch", space.branch)))
      .child(h_flex().gap(6).items_center().child(div().size(6).rounded(3).bg(t.dim)).child(`${list.length} agents`)
        .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`· ${needs} needs you`))))
      .child(div().flex_1())
      .children([
        ["claude", "Claude", filterProviderWindows("claude", this.claude, this.usageCfg.show), this.claudeCredits, this.claudeAt ? `Updated ${clock(this.claudeAt)}` : null, this.resetLink(t, "Claude"), this.surfaces],
        ["codex", "Codex", filterProviderWindows("codex", this.codex, this.usageCfg.show), this.usageCfg.show.codex.credits ? this.codexCredits : null, null, this.codexResets(t), null],
        ["agy", "Antigravity", filterProviderWindows("agy", this.agy?.length ? this.agy : (this.agyError ? [{ name: "", used: null }] : null), this.usageCfg.show), null, this.agyNote(), null, null],
      ].filter(([, , w, extra]) => w?.length || extra).map(([name, title, wins, extra, note, footer, surfaces]) =>
        HoverCard.new(`usage-${name}`).anchor("bottom_center").open_delay(200).trigger(
        h_flex().gap(6).items_center().child(image(`mods/vscode-status/${name}.svg`).w(13).h(13).flex_none())
          .children((name === "agy" ? wins : (wins.some(w => !w.model) ? barWindows(wins) : wins)).map(w => {
            if (w.used === null) return div().text_color(t.dim).child("–");
            const color = tint(t, w);
            const text = name === "agy" && w.model ? `${w.model} ${w.name || (w.weekly ? "7d" : "5h")}` : (w.name ? (w.model ?? w.name) : "");
            return h_flex().gap(5).items_center()
              .when(Boolean(text), el => el.child(div().text_color(t.dim).child(text)))
              .child(div().w(40).h(5).rounded(3).bg(t.border).overflow_hidden().child(div().w(Math.max(2, Math.round(40 * w.used / 100))).h(5).rounded(3).bg(color)))
              .child(div().text_color(w.used >= 90 ? t.ansi1 : t.muted).child(`${w.used}%`));
          }))
          .when(Boolean(extra), el => el.child(div().text_color(t.dim).child(extra))))
        .content(this.card(t, title, wins, extra, note, footer, surfaces))))
      .child(div().id("settings").flex().items_center().text_color(t.dim).cursor_pointer().hover(s => s.text_color(t.foreground))
        .tooltip("Settings").accessibility_label("Settings").on_click(() => run("mod.open", { name: "vscode-settings" }))
        .child(svg("mods/workspace-chrome/settings.svg").size(13)))
      .child(div().id("palette").text_color(t.dim).on_click(() => run("app.palette")).child(this.hint(t)));
  }
}

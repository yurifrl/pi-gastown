/**
 * pi-gastown — Gas Town integration for pi.
 *
 * Two halves:
 *  1. Orchestration (runs everywhere, incl. inside tmux rigs where workers
 *     live): primes/steers the session from `gt prime --hook`, injects
 *     `gt mail`, and records costs on shutdown for autonomous roles.
 *  2. UI (skipped inside tmux, which pi-gastown's footer is meant to replace):
 *     rig-status footer, `/gt` CLI proxy, and the `/gt:panel` overlay.
 *
 * Modes:
 *   --gt                    General / global gastown info (default).
 *                           Footer: "🏘️ Gas Town | <rig dots>" from
 *                           `gt rig list --json`. No tmux/attached pretense.
 *   --gt-mayor-attach       Simulate the mayor's tmux status line; runs
 *                           `gt status-line` (with GT_ROLE=mayor + GT_TOWN_SOCKET
 *                           auto-detected from /tmp/tmux-<uid>/gt-*).
 *   PI_GASTOWN=1 env, or cwd inside a gastown workspace → same as --gt.
 *
 * Env:
 *   GT_ROLE=polecat|witness|refinery|deacon   enable autonomous-role hooks.
 *   GASTOWN_DEBUG=1                            opt-in [gastown] logging.
 *
 * Slash commands:
 *   /gt <subcommand> [args]    Proxy any `gt` CLI subcommand. Output rendered
 *                              into the chat as a custom message.
 *   /gastown:panel             Toggle the rig-overview panel above the editor.
 *   /gastown:refresh           Force a refetch + redraw.
 */
import type { ExtensionAPI, ExecResult } from "@mariozechner/pi-coding-agent";
import type { AutocompleteItem, Component, Focusable, TUI } from "@mariozechner/pi-tui";
import { fuzzyFilter, matchesKey, Key, truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";

const REFRESH_MS = 15_000;
const EXEC_TIMEOUT_MS = 6_000;
const CACHE_PATH = join(homedir(), ".cache", "pi-gastown", "workspaces.json");
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const GASTOWN_MESSAGE_TYPE = "pi-gastown";
const AUTONOMOUS_ROLES = new Set(["polecat", "witness", "refinery", "deacon"]);
const GT_ROLE = (process.env.GT_ROLE || "").toLowerCase();
const GASTOWN_DEBUG = process.env.GASTOWN_DEBUG === "1";
// ponytail: role/debug come from env only; the module's per-hook config
// toggles were dropped — role gating + empty-prime no-op already self-limit.

function gtLog(...args: unknown[]): void {
  if (GASTOWN_DEBUG) console.error("[gastown]", ...args);
}

function isAutonomousRole(role: string): boolean {
  return AUTONOMOUS_ROLES.has(role.toLowerCase());
}

// Detached fire-and-forget spawn — returns immediately, child lives on.
function spawnDetached(cmd: string, args: string[]): void {
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.unref();
  } catch {
    // ignore
  }
}

type Rig = {
  name: string;
  beads_prefix: string;
  status: string;
  witness: string;
  refinery: string;
  polecats: number;
  crew: number;
};

type Mode = "general" | "mayor-attach";

type State = {
  mode: Mode;
  rigs: Rig[];
  hasDeacon: boolean;
  fetchedAt: number;
  error: string | null;
};

const initialState: State = {
  mode: "general",
  rigs: [],
  hasDeacon: false,
  fetchedAt: 0,
  error: null,
};

function envOn(name: string): boolean {
  const v = (process.env[name] || "").toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

type Cache = { workspaces?: Record<string, { ws: boolean; at: number }> };

function readCache(): Cache {
  try {
    if (!existsSync(CACHE_PATH)) return {};
    return JSON.parse(readFileSync(CACHE_PATH, "utf8")) as Cache;
  } catch { return {}; }
}

function writeCacheFile(c: Cache): void {
  try {
    mkdirSync(dirname(CACHE_PATH), { recursive: true });
    writeFileSync(CACHE_PATH, JSON.stringify(c));
  } catch {}
}

function cachedWorkspace(cwd: string): boolean | undefined {
  const e = readCache().workspaces?.[cwd];
  if (!e) return undefined;
  if (Date.now() - e.at > CACHE_TTL_MS) return undefined;
  return e.ws;
}

function setCachedWorkspace(cwd: string, ws: boolean): void {
  const c = readCache();
  const workspaces = { ...(c.workspaces || {}), [cwd]: { ws, at: Date.now() } };
  writeCacheFile({ ...c, workspaces });
}

function isGastownWorkspace(cwd: string): boolean {
  const cached = cachedWorkspace(cwd);
  if (cached !== undefined) return cached;
  let dir = cwd;
  for (let i = 0; i < 12; i++) {
    if (
      existsSync(join(dir, ".events.jsonl")) ||
      existsSync(join(dir, ".runtime")) ||
      existsSync(join(dir, ".dolt-data"))
    ) {
      setCachedWorkspace(cwd, true);
      return true;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  setCachedWorkspace(cwd, false);
  return false;
}

/**
 * Best-effort: discover GT_TOWN_SOCKET by listing /tmp/tmux-<uid>/gt-* sockets.
 * If exactly one is present, return it. Multi-town setups would need explicit
 * GT_TOWN_SOCKET; we just leave it unset and gt falls back to its default.
 */
function discoverTownSocket(): string | undefined {
  const fromEnv = process.env.GT_TOWN_SOCKET;
  if (fromEnv) return fromEnv;
  try {
    const uid = process.getuid?.();
    if (uid === undefined) return undefined;
    const dir = `/tmp/tmux-${uid}`;
    if (!existsSync(dir)) return undefined;
    const candidates = readdirSync(dir).filter((n) => n.startsWith("gt-"));
    if (candidates.length === 1) return candidates[0];
    return undefined;
  } catch { return undefined; }
}

async function safeExec(
  cmd: string,
  args: string[],
  env?: Record<string, string>,
): Promise<ExecResult | null> {
  return await new Promise<ExecResult | null>((resolve) => {
    let resolved = false;
    const finish = (r: ExecResult | null) => { if (!resolved) { resolved = true; resolve(r); } };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        cwd: process.cwd(),
        env: { ...process.env, ...(env || {}) },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      finish(null);
      return;
    }
    let stdout = "";
    let stderr = "";
    let killed = false;
    const t = setTimeout(() => { killed = true; child.kill("SIGKILL"); }, EXEC_TIMEOUT_MS);
    t.unref?.();
    child.stdout?.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr?.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (e) => {
      clearTimeout(t);
      if ((e as any).code === "ENOENT") finish(null);
      else finish({ stdout, stderr, code: 1, killed });
    });
    child.on("close", (code) => {
      clearTimeout(t);
      finish({ stdout, stderr, code: code ?? 0, killed });
    });
  });
}

/**
 * Module-level cache of the most recent rig list. Updated by every
 * successful `fetchRigs()` call.
 */
let latestRigs: Rig[] = [];

async function fetchRigs(): Promise<Rig[]> {
  const res = await safeExec("gt", ["rig", "list", "--json"]);
  if (!res?.stdout) return latestRigs; // fall back to cache when this call fails
  try {
    const arr = JSON.parse(res.stdout) as Rig[];
    if (Array.isArray(arr) && arr.length > 0) {
      latestRigs = arr;
      return arr;
    }
    // Empty array (transient race in pi's spawn): keep last known good list.
    return latestRigs;
  } catch { return latestRigs; }
}

/**
 * Detect whether a deacon tmux session is alive on the gastown socket.
 * Used to render the standalone 🐺 chip in mayor-attach mode (matches the
 * real `runMayorStatusLine` behavior).
 */
async function detectDeacon(sock: string | undefined): Promise<boolean> {
  if (!sock) return false;
  const res = await safeExec("tmux", ["-L", sock, "list-sessions", "-F", "#{session_name}"]);
  if (!res || res.code !== 0) return false;
  const names = (res.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return names.some((n) => /(^|-)deacon(-|$)/.test(n) || n === "hq-deacon");
}

function isTtyAttachSubcommand(argv: string[]): boolean {
  // gt subcommands that need a real TTY — they’ll fail with "not a terminal"
  // when run via pipe. Route these through a fresh cmux workspace.
  if (argv.length === 0) return false;
  const head = argv[0];
  const tail = argv[1] ?? "";
  if (head === "mayor" && tail === "attach") return true;
  if (head === "deacon" && tail === "attach") return true;
  if (head === "witness" && tail === "attach") return true;
  if (head === "refinery" && tail === "attach") return true;
  if (head === "crew" && tail === "attach") return true;
  if (head === "feed" && (tail === "" || tail === "--window")) return true;
  if (head === "agents" && tail === "menu") return true;
  return false;
}

async function spawnInCmuxWorkspace(name: string, command: string): Promise<{ ok: boolean; output: string }> {
  // cmux is on PATH inside cmux/ghostty (CMUX_BUNDLED_CLI_PATH).
  const res = await safeExec("cmux", [
    "new-workspace",
    "--name", name,
    "--cwd", process.cwd(),
    "--command", command,
    "--focus", "true",
  ]);
  if (!res) return { ok: false, output: "cmux not found on PATH" };
  const out = (res.stdout + res.stderr).trim();
  return { ok: res.code === 0, output: out };
}

function rigDot(r: Rig): string {
  const w = r.witness === "running";
  const f = r.refinery === "running";
  if (w && f) return "🟢";
  if (w || f) return "🟡";
  return "⚫";
}

/**
 * Parse `gt [subcmd ...] --help` output. Cobra prints groups like:
 *   Work Management:
 *     assign         Create a bead and hook it to a crew member
 *     bead           Bead management utilities
 * Returns flat list of {name, description}.
 */
function parseHelpSubcommands(help: string): { name: string; description: string }[] {
  const out: { name: string; description: string }[] = [];
  let inCommands = false;
  for (const line of help.split(/\r?\n/)) {
    // Group headers like "Available Commands:", "Work Management:", etc.
    if (/^[A-Z][^:]*:$/.test(line.trim()) && !line.startsWith("  ")) {
      inCommands = /(Commands?|Management|Diagnostics|Configuration|Resources?|Workspaces?|Coordination|Crews?):$/i.test(line.trim());
      continue;
    }
    if (line.trim() === "") { inCommands = false; continue; }
    if (!inCommands) continue;
    const m = line.match(/^\s{2,}([a-zA-Z][a-zA-Z0-9_-]*)\s+(.+?)\s*$/);
    if (m) {
      const [, name, description] = m;
      if (name === "help" || /^-/.test(name)) continue;
      if (!out.find((x) => x.name === name)) out.push({ name, description });
    }
  }
  return out;
}

const helpCache = new Map<string, { items: { name: string; description: string }[]; at: number }>();
const HELP_TTL_MS = 10 * 60 * 1000; // 10 minutes

async function getSubcommands(parents: string[]): Promise<{ name: string; description: string }[]> {
  const key = parents.join(" ");
  const cached = helpCache.get(key);
  if (cached && Date.now() - cached.at < HELP_TTL_MS) return cached.items;
  const res = await safeExec("gt", [...parents, "--help"]);
  const items = res?.stdout ? parseHelpSubcommands(res.stdout) : [];
  helpCache.set(key, { items, at: Date.now() });
  return items;
}

/**
 * Dynamic argument completers — when a `gt <subcommand>` expects a value
 * argument (rig name, etc.) rather than another subcommand, we resolve it
 * by querying the live state. Each rule matches on a parent path and
 * returns the candidate values.
 */
type DynamicArgRule = {
  matches: (path: string[]) => boolean;
  provide: () => Promise<{ name: string; description?: string }[]>;
};

const RIG_NAME_SUBS = new Set([
  "boot", "park", "reboot", "remove", "reset", "restart",
  "shutdown", "start", "stop", "status", "undock", "unpark",
  "config", "settings", "dock",
]);

const dynamicArgRules: DynamicArgRule[] = [
  // `gt rig <sub> <rig>` — list rigs as candidates.
  {
    matches: (p) => p[0] === "rig" && p.length === 2 && RIG_NAME_SUBS.has(p[1]),
    provide: async () => {
      const rigs = latestRigs.length > 0 ? latestRigs : await fetchRigs();
      return rigs.map((r) => ({
        name: r.name,
        description: `${rigDot(r)} ${r.beads_prefix} · W=${r.witness} R=${r.refinery} pol=${r.polecats} crew=${r.crew}`,
      }));
    },
  },
  // `gt rig add --adopt <rig>` — same as above (rough; flag ordering varies).
  {
    matches: (p) => p[0] === "rig" && p[1] === "add",
    provide: async () => {
      const rigs = latestRigs.length > 0 ? latestRigs : await fetchRigs();
      return rigs.map((r) => ({
        name: r.name,
        description: `${rigDot(r)} ${r.beads_prefix}`,
      }));
    },
  },
];

async function resolveDynamicArgs(path: string[]): Promise<{ name: string; description?: string }[] | null> {
  for (const rule of dynamicArgRules) {
    if (rule.matches(path)) {
      try {
        return await rule.provide();
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function gtCompletions(argumentPrefix: string): Promise<AutocompleteItem[] | null> {
  // Pi's autocomplete passes the FULL argument text after `/gt ` (e.g. "rig
  // l") and replaces that entire string with the picked `value` on apply.
  // So `value` must always carry the complete replacement, not just the leaf.
  const trailingSpace = /\s$/.test(argumentPrefix);
  const tokens = argumentPrefix.split(/\s+/).filter(Boolean);
  const path = trailingSpace ? tokens : tokens.slice(0, -1);
  const leaf = trailingSpace ? "" : (tokens[tokens.length - 1] ?? "");

  const subs = await getSubcommands(path);

  // If gt <path> has subcommands, complete those (static). Otherwise check
  // for a dynamic arg rule (rig name, etc.).
  let candidates: { name: string; description?: string }[];
  if (subs.length > 0) {
    candidates = subs;
  } else {
    const dynamic = await resolveDynamicArgs(path);
    if (!dynamic || dynamic.length === 0) return null;
    candidates = dynamic;
  }

  const matched = leaf
    ? fuzzyFilter(candidates, leaf, (s) => s.name)
    : candidates;
  if (matched.length === 0) return null;

  return matched.map((s) => {
    const fullValue = [...path, s.name].join(" ");
    return {
      value: fullValue,
      label: s.name,
      description: s.description,
    };
  });
}

async function gtPrime(): Promise<string> {
  const res = await safeExec("gt", ["prime", "--hook"]);
  return res?.stdout?.trim() ? res.stdout : "";
}

async function gtMailCheck(): Promise<string> {
  const res = await safeExec("gt", ["mail", "check", "--inject"]);
  return res?.stdout?.trim() ? res.stdout : "";
}

export default function (pi: ExtensionAPI) {
  // --- Gastown orchestration: prime/steer + autonomous-role hooks. Runs
  // everywhere, incl. inside tmux rigs where workers live, so it must be
  // registered before the TMUX early-return below. safeExec returns null
  // when `gt` is missing, so gtPrime()/gtMailCheck() no-op off-gastown. ---
  let lastPrimeText = "";
  let cachedMail: { text: string; at: number } | null = null;
  const MAIL_CACHE_MS = 5000;
  const getMail = async (): Promise<string> => {
    if (cachedMail && Date.now() - cachedMail.at < MAIL_CACHE_MS) return cachedMail.text;
    const text = await gtMailCheck();
    cachedMail = { text, at: Date.now() };
    return text;
  };

  pi.on("session_start", async (_event, ctx) => {
    const cwd = (typeof (ctx as any).cwd === "function" ? (ctx as any).cwd() : (ctx as any).cwd) ?? process.cwd();
    if (!isGastownWorkspace(cwd) && !isAutonomousRole(GT_ROLE)) return;
    const primeText = await gtPrime();
    if (!primeText) return;
    const mailText = await getMail();
    const content = mailText ? `${primeText}\n\n${mailText}` : primeText;
    if (content === lastPrimeText) {
      gtLog("session_start: duplicate prime, skipping");
      return;
    }
    lastPrimeText = content;
    pi.sendMessage(
      { customType: GASTOWN_MESSAGE_TYPE, content, display: true },
      { deliverAs: "steer", triggerTurn: true },
    );
  });

  pi.on("before_agent_start", async () => {
    if (!isAutonomousRole(GT_ROLE)) return undefined;
    const mailText = await getMail();
    if (!mailText) return undefined;
    return { message: { customType: GASTOWN_MESSAGE_TYPE, content: mailText, display: true } };
  });

  pi.on("session_compact", async () => {
    const primeText = await gtPrime();
    if (!primeText) return;
    pi.sendMessage(
      { customType: GASTOWN_MESSAGE_TYPE, content: primeText, display: true },
      { deliverAs: "followUp", triggerTurn: true },
    );
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (!isAutonomousRole(GT_ROLE)) return;
    const sessionId = (ctx as any).sessionManager?.getSessionId?.();
    if (!sessionId) return;
    // Fire-and-forget so shutdown doesn't block on gt.
    spawnDetached("gt", ["costs", "record", "--session", sessionId]);
  });

  // --- UI/footer below: pi-gastown replaces tmux's status line, so it has
  // nothing to render inside tmux. Orchestration above already ran. ---
  if (process.env.TMUX) {
    return;
  }

  pi.registerFlag("gt", {
    description: "Enable pi-gastown footer + commands (general view)",
    type: "boolean",
    default: false,
  });
  pi.registerFlag("gt-mayor-attach", {
    description: "Render the mayor's status-line in the footer (simulates `gt mayor attach`)",
    type: "boolean",
    default: false,
  });

  // Helper: skip non-error toasts when --quiet is set. The flag is
  // registered by pi-extensions; we cannot pi.getFlag it across packages, so
  // we read it straight from process.argv (set before any extension loads).
  const isQuiet = () => process.argv.includes("--quiet");
  function notify(ctx: any, msg: string, level: "info" | "warning" | "error" = "info") {
    if (level !== "error" && isQuiet()) return;
    ctx.ui.notify(msg, level);
  }

  let state: State = { ...initialState };
  let footerCtx: any = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let footerInvalidate: (() => void) | null = null;
  let panelRefresh: (() => void) | null = null;

  function rerender() {
    renderWidget();
    try { footerInvalidate?.(); } catch {}
    try { panelRefresh?.(); } catch {}
  }

  /**
   * Open the rig overview as a real overlay (ctx.ui.custom). Modeled on
   * pi-btw / pi-extmgr / guardrails-onboarding: bordered modal with
   * keyboard control. Closes on Esc/q. Auto-refreshes via panelRefresh hook.
   */
  async function openPanel(ctx: any): Promise<void> {
    return await (ctx.ui as any).custom(
      (tui: TUI, theme: any, _kb: any, done: (r?: void) => void) => {
        let selected = 0;
        const component: Component & Focusable = {
          focused: true,
          handleInput(data: string) {
            if (matchesKey(data, Key.escape) || data === "q" || data === "Q") {
              done();
              return;
            }
            if (data === "r" || data === "R") {
              void refresh();
              return;
            }
            if (matchesKey(data, Key.up) || data === "k") {
              if (state.rigs.length > 0) selected = (selected - 1 + state.rigs.length) % state.rigs.length;
              tui.requestRender();
              return;
            }
            if (matchesKey(data, Key.down) || data === "j") {
              if (state.rigs.length > 0) selected = (selected + 1) % state.rigs.length;
              tui.requestRender();
              return;
            }
          },
          invalidate() {},
          render(width: number): string[] {
            const inner = Math.max(20, width - 2);
            const pad = (s: string, n: number) =>
              s + " ".repeat(Math.max(0, n - visibleWidth(s)));

            const lines: string[] = [];
            const title = `─ ${state.mode === "mayor-attach" ? "🎩 Mayor view" : "🏘️  Gas Town"} ─`;
            const titlePad = inner - visibleWidth(title);
            const left = Math.max(0, Math.floor(titlePad / 2));
            const right = Math.max(0, titlePad - left);
            lines.push(theme.fg("accent", "┌" + "─".repeat(left) + title + "─".repeat(right) + "┐"));

            // Header: counts.
            const rigs = state.rigs;
            const wRunning = rigs.filter((r) => r.witness === "running").length;
            const fRunning = rigs.filter((r) => r.refinery === "running").length;
            const totalPolecats = rigs.reduce((a, r) => a + (r.polecats || 0), 0);
            const totalCrew = rigs.reduce((a, r) => a + (r.crew || 0), 0);
            const headerL = `${theme.fg("muted", "witness:")} ${theme.fg(wRunning === rigs.length ? "success" : "warning", `${wRunning}/${rigs.length}`)} 🦉  ${theme.fg("muted", "refinery:")} ${theme.fg(fRunning === rigs.length ? "success" : "warning", `${fRunning}/${rigs.length}`)} 🏭`;
            const headerR = `${theme.fg("muted", "polecats:")} ${theme.fg("accent", String(totalPolecats))}  ${theme.fg("muted", "crew:")} ${theme.fg("accent", String(totalCrew))}`;
            const headerLine = `${headerL}   ${headerR}`;
            lines.push(theme.fg("accent", "│") + " " + truncateToWidth(headerLine, inner - 2) + pad("", inner - 1 - visibleWidth(truncateToWidth(headerLine, inner - 2))) + theme.fg("accent", "│"));
            lines.push(theme.fg("accent", "├" + "─".repeat(inner) + "┤"));

            // Rig list.
            if (rigs.length === 0) {
              lines.push(theme.fg("accent", "│") + " " + pad(theme.fg("dim", "(no rigs / gt unavailable)"), inner - 1) + theme.fg("accent", "│"));
            } else {
              for (let i = 0; i < rigs.length; i++) {
                const r = rigs[i];
                const wOk = r.witness === "running";
                const fOk = r.refinery === "running";
                const dot = rigDot(r);
                const isSel = i === selected;
                const cursor = isSel ? theme.fg("accent", "› ") : "  ";
                const name = (r.beads_prefix || r.name).padEnd(7, " ");
                const w = theme.fg(wOk ? "success" : "error", "W");
                const f = theme.fg(fOk ? "success" : "error", "R");
                const fullName = theme.fg("dim", `(${r.name})`);
                const row = `${cursor}${dot} ${theme.fg(isSel ? "accent" : "text", name)}  ${w}${theme.fg("dim", "/")}${f}  ${theme.fg("muted", `pol=${r.polecats}  crew=${r.crew}`)}  ${fullName}`;
                const tr = truncateToWidth(row, inner - 2);
                lines.push(theme.fg("accent", "│") + " " + tr + pad("", inner - 1 - visibleWidth(tr)) + theme.fg("accent", "│"));
              }
            }

            // Footer.
            lines.push(theme.fg("accent", "├" + "─".repeat(inner) + "┤"));
            const updatedTxt = theme.fg("dim", `updated ${new Date(state.fetchedAt).toLocaleTimeString()}`);
            const helpTxt = theme.fg("dim", "↑↓ j/k navigate · r refresh · Esc/q close");
            const footerInner = `${updatedTxt}   ${helpTxt}`;
            const ftr = truncateToWidth(footerInner, inner - 2);
            lines.push(theme.fg("accent", "│") + " " + ftr + pad("", inner - 1 - visibleWidth(ftr)) + theme.fg("accent", "│"));
            lines.push(theme.fg("accent", "└" + "─".repeat(inner) + "┘"));

            return lines;
          },
        };
        // Wire panelRefresh so periodic state updates re-render this overlay.
        panelRefresh = () => tui.requestRender();
        return component;
      },
      {
        overlay: true,
        overlayOptions: {
          width: "75%",
          minWidth: 60,
          maxHeight: "80%",
          anchor: "top-center",
          margin: { top: 1, left: 2, right: 2 },
        },
      },
    ).finally(() => {
      panelRefresh = null;
    });
  }

  async function refresh() {
    const rigs = await fetchRigs();
    let hasDeacon = false;
    if (state.mode === "mayor-attach") {
      hasDeacon = await detectDeacon(discoverTownSocket());
    }
    state = { ...state, rigs, hasDeacon, fetchedAt: Date.now(), error: null };
    rerender();
  }

  function startTimer() {
    if (timer) clearInterval(timer);
    timer = setInterval(() => { void refresh(); }, REFRESH_MS);
    timer?.unref?.();
  }

  // Render gastown status as an `aboveEditor` widget rather than overriding
  // the footer. This leaves pi's footer (model/tokens/cwd/branch + AWS/kube
  // from custom-footer.ts) untouched and just appends a gastown row above
  // the editor.
  function renderWidget() {
    if (!footerCtx) return;
    footerCtx.ui.setWidget(
      "gastown",
      (tui: any, theme: any) => {
        footerInvalidate = () => tui?.requestRender?.();
        return {
          dispose() { footerInvalidate = null; },
          invalidate() {},
          render(width: number): string[] {
          // Gastown line.
          const sep = theme.fg("dim", " | ");
          let gastownLine: string;

          if (state.mode === "mayor-attach") {
            // Synthesize the mayor's tmux status line from rig data + tmux
            // session listing. Format mirrors gastown's `runMayorStatusLine`:
            //   🎩 Mayor | <wRunning>/<wTotal> 🦉 <fRunning>/<fTotal> 🏭 | 🐺 | <led> <rig> ...
            const rigs = state.rigs;
            const wTotal = rigs.length;
            const wRunning = rigs.filter((r) => r.witness === "running").length;
            const fTotal = rigs.length;
            const fRunning = rigs.filter((r) => r.refinery === "running").length;
            const head = theme.fg("accent", `🎩 Mayor`);
            const witnessChip = `${theme.fg(wRunning === wTotal ? "success" : "warning", `${wRunning}/${wTotal}`)} 🦉`;
            const refineryChip = `${theme.fg(fRunning === fTotal ? "success" : "warning", `${fRunning}/${fTotal}`)} 🏭`;
            const counts = `${witnessChip} ${refineryChip}`;
            const deaconChip = state.hasDeacon ? `${sep}🐺` : "";
            const sortedRigs = [...rigs].sort((a, b) => {
              const ar = (a.witness === "running" || a.refinery === "running") ? 0 : 1;
              const br = (b.witness === "running" || b.refinery === "running") ? 0 : 1;
              if (ar !== br) return ar - br;
              return (a.beads_prefix || a.name).localeCompare(b.beads_prefix || b.name);
            });
            const dots = sortedRigs.map((r) =>
              `${rigDot(r)} ${theme.fg("accent", r.beads_prefix || r.name)}`,
            );
            gastownLine = rigs.length === 0
              ? `${head}${sep}${theme.fg("dim", "(no rigs / gt unavailable)")}`
              : `${head}${sep}${counts}${deaconChip}${sep}${dots.join(" ")}`;
          } else {
            // General view — just rig dots from `gt rig list --json`.
            const head = theme.fg("accent", `🏘️  Gas Town`);
            const dots = state.rigs.map((r) =>
              `${rigDot(r)} ${theme.fg("accent", r.beads_prefix || r.name)}`,
            );
            const summary = theme.fg("muted", `${state.rigs.length} rigs`);
            const body = state.rigs.length === 0
              ? theme.fg("dim", "(no rigs / gt unavailable)")
              : `${summary}${sep}${dots.join(" ")}`;
            gastownLine = `${head}${sep}${body}`;
          }

          return [truncateToWidth(gastownLine, width)];
        },
      };
    },
      { placement: "aboveEditor" },
    );
  }

  function renderPanel() { /* unused — panel is now a real overlay (see openPanel) */ }

  pi.on("session_start", async (_event, ctx) => {
    const cwd = (typeof (ctx as any).cwd === "function" ? (ctx as any).cwd() : (ctx as any).cwd) ?? process.cwd();
    const flagGt = pi.getFlag("gt") === true;
    const flagAttach = pi.getFlag("gt-mayor-attach") === true;
    const env = envOn("PI_GASTOWN");
    const enabled = flagGt || flagAttach || env || isGastownWorkspace(cwd);
    if (!enabled) return;

    state.mode = flagAttach ? "mayor-attach" : "general";
    footerCtx = ctx;
    renderWidget();
    await refresh();
    startTimer();
  });

  pi.registerCommand("gt:panel", {
    description: "Open the Gas Town status overlay (Esc to close, r to refresh)",
    handler: async (_args, ctx) => {
      await refresh();
      await openPanel(ctx);
    },
  });

  pi.registerCommand("gt:refresh", {
    description: "Force a Gas Town status refetch + redraw",
    handler: async (_args, ctx) => {
      await refresh();
      notify(ctx,
        state.error
          ? `gt:refresh: ${state.error}`
          : `gt: mode=${state.mode}, ${state.rigs.length} rigs`,
        state.error ? "error" : "info",
      );
    },
  });

  pi.registerCommand("gt", {
    description: "Run any gt subcommand and render output (e.g. `/gt rig list`, `/gt mail check`)",
    getArgumentCompletions: async (argumentPrefix: string) => {
      try {
        return await gtCompletions(argumentPrefix);
      } catch {
        return null;
      }
    },
    handler: async (rawArgs, ctx) => {
      const argsStr = (rawArgs ?? "").trim();
      if (!argsStr) {
        notify(ctx, "usage: /gt <subcommand> [args] — e.g. /gt rig list", "warning");
        return;
      }
      const argv = argsStr.split(/\s+/);

      // TTY subcommands (mayor attach, etc.) — route through a fresh cmux workspace.
      if (isTtyAttachSubcommand(argv)) {
        const wsName = `🎩 gt ${argv.slice(0, 2).join(" ")}`;
        const cmd = `gt ${argv.join(" ")}`;
        const r = await spawnInCmuxWorkspace(wsName, cmd);
        notify(ctx,
          r.ok ? `Spawned in cmux workspace: ${wsName}` : `Failed to spawn cmux workspace: ${r.output}`,
          r.ok ? "info" : "error",
        );
        return;
      }

      // Non-TTY: run inline and render output as a message.
      const env: Record<string, string> = {};
      const sock = discoverTownSocket();
      if (sock) env.GT_TOWN_SOCKET = sock;
      const res = await safeExec("gt", argv, env);
      if (!res) {
        notify(ctx, `gt ${argv.join(" ")}: not found / timed out`, "error");
        return;
      }
      const stdout = (res.stdout || "").trim();
      const stderr = (res.stderr || "").trim();
      const body = [
        `$ gt ${argv.join(" ")}`,
        `[exit ${res.code}]`,
        stdout ? `\nstdout:\n${stdout}` : "",
        stderr ? `\nstderr:\n${stderr}` : "",
      ].filter(Boolean).join("\n");
      pi.sendMessage(
        { customType: GASTOWN_MESSAGE_TYPE, content: body, display: true },
        { deliverAs: "followUp", triggerTurn: false },
      );
    },
  });
}

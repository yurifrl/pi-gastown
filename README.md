# pi-gastown

Pi extension that brings Gas Town (`gt`) into pi: a status footer, a rig
overview panel, a `/gt` slash command with autocomplete for every gt
subcommand, and a TTY-aware spawner that opens `gt mayor attach`-style
commands in a fresh cmux workspace.

This is a **proof of concept**. The footer is sourced from `gt rig list
--json`; the autocomplete is parsed live from `gt --help` and `gt <sub>
--help` (cached 10 minutes per subcommand path).

## Modes

Two footer modes:

### `--gt` — General view (default)

```
🏘️  Gas Town | 9 rigs | 🟢 bbt 🟢 dtt 🟢 rsml 🟢 otb 🟢 pi 🟢 re 🟢 rsp 🟢 syscd 🟡 rslt
```

Sourced from `gt rig list --json`. LED color computed from each rig's
witness/refinery state: 🟢 both running, 🟡 only one, ⚫ neither.
Rigs labelled by their `beads_prefix`.

### `--gt-mayor-attach` — Simulated mayor view

```
🎩 Mayor | 9/9 🦉 8/9 🏭 | 🐺 | 🟢 bbt 🟢 dtt 🟢 otb 🟢 pi 🟢 re 🟡 rslt 🟢 rsml 🟢 rsp 🟢 syscd
```

**Behaves like the attached mayor's status line — does not actually open
a tmux session.** Format mirrors gastown's `runMayorStatusLine`:

- `<wRunning>/<wTotal> 🦉` — witnesses running / total registered
- `<fRunning>/<fTotal> 🏭` — refineries running / total
- `🐺` — shown only if a deacon tmux session exists on the gastown socket
- LED chip per rig, sorted running-first then alphabetical

Note: numerator semantics differ slightly from the real status. Real
counts panes with `✨` visible ("actively working"); we count *presence*
(running). To match exactly you'd need to capture each tmux pane's
content.

## Slash commands

| Command | What it does |
|---|---|
| `/gt <subcommand> [args...]` | Run any gt subcommand. Output rendered as a chat message. **Autocompletes** every subcommand and nested subcommand from `gt --help`. TTY-only commands (any `attach`, `feed`, `agents menu`) are routed through a new cmux workspace. |
| `/gt:panel` | Toggle a multi-line rig overview above the editor (witness/refinery state, polecat + crew counts per rig). |
| `/gt:refresh` | Force a refetch + redraw. |

Examples:

- `/gt rig list` → renders the same output as `gt rig list` in the chat.
- `/gt mayor attach` → opens a new cmux workspace named `🎩 gt mayor attach`
  running the attach command (since attach needs a real TTY).
- `/gt mail check` → inline output.

## CLI flags

- `--gt` — enable footer (general view) + commands.
- `--gt-mayor-attach` — enable, footer renders the simulated mayor view.
  Does not actually attach to a tmux session.

## Activation

Loaded globally, but only spawns the footer + commands when **one** of these
holds (otherwise pi looks normal):

- `--gt` or `--gt-mayor-attach` flag
- `PI_GASTOWN=1` env (also `true`/`yes`/`on`)
- cwd is inside a gastown workspace — detected by walking up looking for
  `.events.jsonl`, `.runtime/`, or `.dolt-data/`. Cached 24h at
  `~/.cache/pi-gastown/workspaces.json`.

No JSON config needed.

## Wiring

`~/.pi/agent/settings.json`:

```jsonc
{
  "packages": [
    { "source": "./pi-gastown" }
  ]
}
```

`./pi-gastown` is a symlink at `~/.pi/agent/pi-gastown` pointing at this
package directory.

## Notes / known limits

- `gt status-line` (the real tmux mayor status) consistently returns
  empty stdout when spawned from pi's child process — works fine via
  vanilla `node -e`/`spawn` and from a normal shell. Reason wasn't
  identified during the POC. mayor-attach mode therefore *synthesizes*
  the status line from `gt rig list --json` + a `tmux -L <socket>
  list-sessions` for deacon detection, instead of shelling out to `gt
  status-line`.
- The `1:[tmux]*` part of the real status (`#S #I:#W#F`) comes from
  tmux's own `status-left`. Pi isn't inside tmux when running this, so
  that prefix is omitted.
- Numerator semantics differ from the real status: real shows
  `working/total` (panes with `✨`); mine shows `running/total`
  (presence).
- `/gt` argument splitter is naive (whitespace only). Quoted args won't
  survive; for those, fall back to a real shell.
- Polling, not event-driven. Refresh interval = 15s.

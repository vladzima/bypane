# bypane

**Anything beyond the chat, right beside it.**

A companion terminal pane for coding agents. Agents project interactive UIs, docs, code, charts, approval prompts, and custom [`tui-sdk`](https://tui-sdk.dev) apps beside your chat — you click, drag-quote, tune, or approve, and structured feedback lands straight back in your prompt.

![bypane running beside a coding agent in Rex — left pane shows pushed code review feedback and prompt, right pane shows the live Rollout Tuner generative UI](assets/hero.jpg)

```bash
npx @bypane/cli setup    # install CLI, skills, MCP servers, and activity hooks in one step
npx @bypane/cli --demo   # try the live demo workspace without configuring anything
```

---

## See how it works

Instead of dumping walls of Markdown, tables, or numbered choices into scrolling chat, your agent splits a `bypane` tab beside you automatically.

### 1. Tune parameters with a generative UI (`bypane ui`)

> **You in chat:** *"Help me tune the canary rollout — replicas, traffic split, region, and projected p99."*

**Agent opens in `bypane`:** A live **Rollout Tuner** composed from sliders, a segmented region picker, an auto-rollback toggle, reactive cost/p99 cards, and a braille latency curve that redraws as you drag.

<img src="assets/rollout-tuner.png" alt="bypane Rollout Tuner generative UI with sliders, segmented region picker, reactive KPI cards, and braille latency curve" width="500" />

**You interact:** Drag `Replicas → 9` (`$342/mo`, `30 ms` p99) and click **Apply Rollout**.

**Lands straight in your chat composer:**
```text
[bypane · Rollout (ui)]
State: replicas=9, canaryPct=20, region="us-east", autoRollback=true
Submitted action: apply
```

### 2. Drag-to-quote comments on plans, docs, and code (`show` / `md`)

> **You in chat:** *"Open selection.ts for review so I can comment on the click-tracking fields."*

**Agent opens in `bypane`:** Rendered Markdown with interactive `- [ ]` checkboxes or syntax-numbered code files.

<img src="assets/drag-to-quote.png" alt="bypane drag-to-quote code selection highlighting lines 11 to 14 in selection.ts" width="500" />

**You interact:** Drag-select lines `11–14` with your mouse, press `n`, type a comment, and hit `Enter`.

**Lands straight in your chat composer:**
```text
[bypane · selection (file)]
File: /repo/src/selection.ts:11-14
Quote: "/** Timestamp + position of last press for double-click word selection. */ lastClickAt?: number lastClickRow?: number lastClickCol?: number"
Note: collapse these into a single lastClick object
```

### 3. Arbitrary custom `tui-sdk` apps (`bypane app`)

> **You in chat:** *"Let's dial in the spring physics for the drawer animation."*

**Agent opens in `bypane`:** A live 30 fps **Spring Studio** running in an isolated worker with a shader motion stage, a braille response curve, and physics sliders (`examples/spring-studio.ts`).

<img src="assets/spring-studio.png" alt="bypane custom tui-sdk Spring Studio app with shader motion stage, braille response curve, and physics sliders" width="500" />

**You interact:** Click the stage to test bounce, pick **Bouncy** (`k=260, d=12, m=1.0`), and click **Apply Spring**.

**Lands straight in your chat composer:**
```text
[bypane · Spring (app)]
Summary: stiffness=260, damping=12, mass=1.0 (Bouncy, 940ms)
State: stiffness=260, damping=12, mass=1, zeta=0.37, overshootPct=27, settleMs=940, feel="Bouncy", preset="bouncy"
Submitted action: apply
```

### 4. Tables, screenshots, binary QuickLook, and human-only gates

> **You in chat:** *"Compare the runtime benchmarks and ask me which rollout channel to ship first."*

**Agent opens in `bypane`:** A live filterable (`/`), sortable (`r`) **table**, inline **PNG previews** (press `o` on any image, PDF, or video to open locally via `rex open` / `open`), and a strictly **human-only decision gate (`ask`)** where the agent can pre-highlight a default while only your keypress or click can submit.

<table>
  <tr>
    <td><img src="assets/benchmarks-table.png" alt="bypane filterable and sortable benchmark comparison table" width="420" /></td>
    <td><img src="assets/deploy-gate.png" alt="bypane human-only decision prompt showing Staging selected" width="420" /></td>
  </tr>
</table>

### 5. Live agent activity rail (`bypane activity` & zero-token hooks)

> **You in chat:** Work normally — no prompt needed.

**Opens automatically in `bypane`:** On the first file edit, test run, or subagent in a session, `bypane` splits beside your chat without stealing focus and folds raw tool calls into a phase rail (`EXPLORE → BUILD → VERIFY → FIX → SHIP`) with `+N -M` file diff chips, branching subagent lanes, and a command/file inspector.

<img src="assets/activity-rail.png" alt="bypane live Activity rail showing Build and Verify phases, coalesced file diffs, test status chips, and bottom inspector" width="500" />

- **Zero-config hybrid capture:** `bypane setup` (or `bypane hooks setup`) installs lightweight lifecycle hooks for **Claude Code**, **Codex**, **Antigravity (`agy`)**, and **OpenCode** so tool calls stream at 0 LLM tokens. Other harnesses (Pi, DeepSeek, custom agents) automatically push coarse milestones via `bypane_activity` / `bypane activity`.
- **Interactive, not read-only:** Press `v` to switch between **`Milestones`**, deduplicated **`Files`**, and **`All`**; `Space` to expand a file group or command inline; `Enter` to open any touched file or full command detail tab; `/` to filter; or `n` to quote a specific step straight back to chat.
- **Stay in control:** Dismissing with `q` keeps the pane closed for the rest of that session. Prefer manual-only? Tell your agent *"don't auto-open activity"* (`bypane_activity({ autoOpen: false })`) or run `bypane hooks auto-open off`.

---

## Why bypane

- **Live folded activity without chat scrollback noise:** Coalesces repetitive `Read`/`Edit` bursts into per-file `+N -M` summaries, promotes tests/errors/subagents, and stays one keypress (`Enter` / `n`) away from opening a file or commenting on a step.
- **Generative terminal UIs on demand:** Agents compose sliders, toggles, segmented pickers, meters, Gantt/step timelines, and reactive `{{expr}}` formulas with `bypane ui`, or run full custom TypeScript/JavaScript `tui-sdk` apps (shaders, canvases, animations, mouse drag) in isolated workers with `bypane app`.
- **Precision push-back with zero copy-paste (`n`, `s`):** Drag or double-click text in Markdown or code to attach a quoted comment (`Quote:` + `:start-end`), or leave notes scoped to a specific slider state or timeline stage. Submit buttons push immediately, and already-sent notes are never duplicated.
- **Human-only gates (`ask`, `--wait`):** Decisions and submit buttons stay strictly human-gated so agents can propose defaults while you keep final approval.
- **Instant, terminal-native footprint:** Built on `tui-sdk` with zero extra runtime dependencies (~2 ms startup / ~4 MB RAM as a ~2 MB native binary via `scriptc`, or direct Node.js 24 execution with 60 fps cell-diff rendering).

## Quick Start

Requires Node.js 24+.

### Option 1: Interactive setup wizard

```bash
npx @bypane/cli setup
```

Installs `bypane` on your `PATH`, adds the `bypane` skill to your agent folders, registers `bypane mcp` in detected agents (Claude Code, Codex, Antigravity, OpenCode, Cursor), installs zero-token Activity Log hooks (Claude Code, Codex, Antigravity, OpenCode), sets your preferred Rex/Herdr/tmux/Ghostty split layout, and offers to open a live demo pane.

### Option 2: Let your coding agent set it up

Paste into Claude Code, Codex, OpenCode, or Antigravity:

> Run `npx -y @bypane/cli setup --yes` so `bypane`, its agent skill, and MCP server are configured, then run `bypane demo` so I can try it.

### Try the demos immediately

```bash
# Built-in workspace (plan checklist, code review, Rollout Tuner, Spring Studio, Timeline, table, decision gate)
npx @bypane/cli --demo

# Custom tui-sdk app example (30 fps shader stage + braille spring curve + sliders)
bypane app examples/spring-studio.ts --id spring --title "Spring Studio"
```

## phux integration

Run `bypane setup` from a [phux](https://github.com/no-phux/phux) pane, or run
`bypane md 'Review this plan'` to try auto-dock directly. Keep `phux` and `node`
on the pane's `PATH`. New surfaces open a companion to the right or below the
origin without moving client focus. Panes in one phux session share the companion;
other sessions and local phux server sockets are isolated. `--session` still
explicitly overrides automatic grouping.

Feedback goes back through `phux paste --untrusted` to the recorded origin, not the
focused pane. It is pasted on a single line (line breaks become ` · `); Enter is
never sent. Feedback is refused if the originating pane is gone or its process
has changed. Use your phux client's pane controls to return to the origin: `g`
cannot choose a phux client to focus. In Rune mobile builds with companion
support, turn on **Settings → Labs → bypane companion** for a one-tap shortcut
to open bypane and return to its launch pane. Inside
bypane, tap **Note** or **Paste to origin** in the footer. Auto-dock does not
support left or above.

## Smooth Rex, Herdr, tmux & Ghostty Integration

`bypane` works in any terminal and integrates natively with [Rex](https://superlogical.com/rex), [Herdr](https://herdr.dev), tmux, and [Ghostty](https://ghostty.org) on macOS:

- **Zero-setup auto-docking:** Splits a companion pane beside your chat (`rex split --focus=false`, `herdr pane split --no-focus`, `tmux split-window -d`, or a Ghostty AppleScript `split`) the first time an agent pushes a tab, without stealing focus.
- **One-key remote open (`o`):** On a remote Linux devbox over Rex, pressing `o` on a PDF, screenshot, or video runs `rex open` to open it in your Mac's native app (falls back to `open`/`xdg-open` elsewhere).
- **Direct push-back (`n`, `s`) and origin jump (`g`):** Each tab remembers which pane pushed it — feedback injects via `rex send`, `herdr pane send-text`, `tmux send-keys`, or Ghostty `input text` (delivered as a bracketed paste, so nothing auto-submits), and `g` jumps focus back (`rex focus`, `herdr agent/pane focus`, `tmux select-pane`, Ghostty `focus`).
- **Per-window/tab isolation:** Each Rex window, Herdr tab, tmux window, or Ghostty tab gets its own `bypane` session automatically.
- **Ghostty notes:** Needs Ghostty 1.3+ on macOS (its AppleScript dictionary); macOS may ask once to let your terminal control Ghostty. bypane finds the agent's surface by briefly tagging its tty title, then restores it. Ghostty splits open 50/50 (`splitRatio` is not applied). Set `BYPANE_GHOSTTY=0` to opt out.

## Keyboard Shortcuts

| Key | Action |
| :--- | :--- |
| `Drag` / `Double-click` | Highlight a text fragment in Markdown or code (`n` comment, `y` copy, `Esc` clear) |
| `n` or `Ctrl+E` | Add a state- or quote-scoped note (`Enter` saves and sends immediately to chat) |
| `s` or `Ctrl+S` | Push current state and any unsent notes straight into the agent pane |
| `o` or `Ctrl+O` | Open the current file or image on your local machine (`rex open` / `open`) |
| `g` | Jump focus back to the Rex, Herdr, tmux, or Ghostty pane that pushed the current tab |
| `1–9` / `[` `]` | Switch tabs (or click with mouse) |
| `Tab` / `Shift+Tab` | Cycle focus across controls, checklists, filters, custom app widgets, and tabs |
| `←` `→` / `↑` `↓` | Adjust sliders and segmented controls, step timeline stages, or scroll |
| `Space` / `Enter` | Toggle checkboxes/switches, expand Activity groups/commands, open files/details, or submit a decision |
| `v` / `e` | Activity rail: cycle `Milestones → Files → All` / expand or collapse all groups |
| `/` or `Ctrl+F` | Filter table rows, log lines, or Activity items |
| `r` | Cycle column sort (tables) |
| `y` | Copy the highlighted fragment, selected row, file path, or full summary |
| `w` or `Ctrl+W` | Close the current tab (and stop any attached app worker) |
| `?` | Show or hide shortcuts |

---

## Technical Details

### Architecture & Performance

`bypane` has zero third-party runtime dependencies beyond [`tui-sdk`](https://tui-sdk.dev). The live TUI pane, CLI commands, and MCP server communicate over a per-window Unix domain socket (scoped by Herdr tab, Rex window, tmux window, Ghostty tab, working directory, or `--session <name>`).

Custom apps (`bypane app`) run in isolated Node 24 child processes with native TypeScript support and a module hook that resolves `"tui"`, `"tui/*"`, and `"bypane/primitives"` from any path or inline code string. Workers stream binary `Cells` buffers and incremental style tables over Node IPC, pause animation timers when inactive (0% background CPU), hot-reload on code changes, accept live state patches without restarting, and trap errors inside their own tab.

| Runtime | Startup | Peak RAM | Size |
| :--- | ---: | ---: | ---: |
| Native binary (`scriptc`) | ~2 ms | ~4 MB | ~2 MB |
| Node.js 24 (`npx @bypane/cli`) | ~90 ms | ~96 MB | Node runtime |

Every frame is diffed cell-by-cell so idle panes use zero CPU and scrolling, filtering, and animations stay responsive up to 60 fps. To compile a standalone native binary locally (requires `clang` + `lld`):

```bash
npm run build:native
```

### Authoring a Custom App (`bypane app`)

Export a default factory receiving `ctx` (or named `view` / `keys` exports):

```ts
import { drawShader, rgb, split } from "tui"
import { Slider } from "bypane/primitives"

export default function (ctx) {
  let gain = Number(ctx.state.gain ?? 50)
  return {
    fps: 30,
    hints: ["←/→ tune", "Enter apply"],
    summary: () => `gain=${gain}%`,
    view(frame) {
      const [stage, controls] = split(frame.rect, "rows", [-1, 4], 1)
      drawShader(frame, stage, (x, y, t) => rgb(0.1, gain / 120, 0.4 + 0.2 * Math.sin(x * 0.1 - t)))
      Slider.Root(
        frame,
        { id: "gain", label: "Gain", min: 0, max: 100, step: 5, unit: "%", value: gain, onValueChange: (v) => { gain = v; ctx.setState({ gain }) } },
        (r) => Slider.Track(r, controls),
      )
    },
    keys(key) {
      if (key.name === "enter") {
        ctx.submit("apply", { gain })
        return true
      }
      return false
    },
  }
}
```

See [`examples/spring-studio.ts`](examples/spring-studio.ts) for a complete example combining `drawShader`, `createCanvas("braille")`, `Slider`, `Button`, live `ctx.onState(...)` streaming, and mouse clicks.

### CLI Reference

```bash
# Show Markdown, highlighted code ranges, PNG images, or binary QuickLook
bypane show PLAN.md
bypane show src/ui.ts:1-60
bypane show screenshot.png --caption "After layout polish"
bypane show report.pdf

# Pipe JSON, CSV, or TSV into a filterable, sortable table
cat rows.json | bypane table --title "Results"

# Render a braille chart or live log
bypane chart --title "Latency" --unit ms --series p50:12,14,11,10 --series p99:42,38,31,29
tail -n 200 app.log | bypane log --title "App Log"

# Present a human-only decision prompt (blocks until submitted)
bypane ask --title "Deploy" --prompt "Choose rollout" --option canary --option prod

# Compose a declarative generative UI (sliders, timelines, reactive stats/charts)
cat tuner.json | bypane ui --id tuner --title "Rollout Tuner" --wait

# Run a custom tui-sdk TypeScript app (or stream live state without restarting)
bypane app examples/spring-studio.ts --id spring --title "Spring Studio"
bypane app --id spring --state '{"stiffness":420,"damping":14}'

# Open the live Activity rail (in-place in an interactive terminal, or --dock to split)
bypane activity
bypane activity --demo

# Push a phase, milestone, or note from any CLI-only harness
bypane activity "Build" --kind phase
bypane activity "Switched Herdr resize math" --kind note --detail "Uses (100 - splitRatio)/100"

# Read current tab state (checked items, notes, selected row, UI/app state)
bypane state

# Manage installed agent skills, MCP registrations, and Activity Log hooks
bypane skill setup | status | show | remove
bypane mcp setup | status | remove
bypane hooks setup | status | remove | auto-open <on|off>
```

### MCP Server

`bypane setup` (or `bypane mcp setup`) registers `bypane mcp` automatically in detected agents (Claude Code, Codex, Antigravity, OpenCode, Cursor) so `bypane_*` tools appear directly in the agent's tool list:

- `bypane_present`: create or update `markdown`, `file`, `image`, `table`, `chart`, `log`, `ui`, `app`, or `activity` tabs
- `bypane_activity`: push semantic phases/milestones/notes (auto-negotiates with hooks via `hooksActive`), open the rail (`open: true`), or toggle `autoOpen: false|true` in config
- `bypane_ui`: compose a declarative generative UI tree with `{{expr}}` formulas and optional `wait: true` human submission
- `bypane_app`: run arbitrary TypeScript/JavaScript `tui` SDK code (`path` or inline `code`) in an isolated worker, stream live `state` patches, or block with `wait: true`
- `bypane_append_log`: append lines to an open log tab
- `bypane_ask`: show a human-gated `select`, `multiselect`, `text`, or `confirm` prompt
- `bypane_list`, `bypane_state`, `bypane_close`: inspect open tabs, read user edits, or close tabs
- `bypane_snapshot`, `bypane_act`: inspect live UI components or run non-destructive UI actions via `tui/agent`

### Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

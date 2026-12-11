import { existsSync, readFileSync } from "node:fs"
import {
  type ActivityArtifact,
  type ActivityEvent,
  type ActivityKind,
  type ActivityStatus,
  appendActivitySpool,
  hasHookActivityInSpool,
} from "./activity.ts"
import { loadConfig, saveConfig } from "./config.ts"
import { sendIpc, socketPathFor } from "./ipc.ts"
import { detectCallerOrigin } from "./multiplexer.ts"
import type { IpcRequest, PresentAppInput, PresentAskInput, PresentInput, PresentUiInput, UiNode } from "./types.ts"

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: string
    }
    return typeof pkg.version === "string" ? pkg.version : "0.6.0"
  } catch {
    return "0.6.0"
  }
}

const SERVER_VERSION = readPackageVersion()

interface McpToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
}

const TOOLS: McpToolDef[] = [
  {
    name: "bypane_present",
    description:
      "Show or update a visual surface in the user's companion bypane terminal pane (auto-opens a split pane in phux, Rex, Herdr, tmux, or Ghostty if not running). Supports markdown (with interactive checkboxes), file (code/text/binary QuickLook), image (inline PNG), table, chart (braille), log, and ui (declarative composable generative TUI with sliders, timelines, meters, toggles, charts, and reactive state).",
    inputSchema: {
      type: "object",
      required: ["kind"],
      properties: {
        id: { type: "string", description: "Stable surface ID to update an existing tab in place." },
        kind: { type: "string", enum: ["markdown", "file", "image", "table", "chart", "log", "ui", "app"] },
        title: { type: "string", description: "Short tab title." },
        focus: { type: "boolean", description: "Whether to focus this tab (default true for new tabs)." },
        content: { type: "string", description: "Markdown or inline text content (for kind=markdown or file)." },
        path: { type: "string", description: "File, image, or .ts/.js app module path (for kind=file, image, or app)." },
        code: { type: "string", description: "Inline TypeScript/JavaScript tui-sdk app source (for kind=app)." },
        caption: { type: "string", description: "Optional caption (for kind=image or chart)." },
        highlightStart: { type: "number", description: "1-based start line to highlight (for kind=file)." },
        highlightEnd: { type: "number", description: "1-based end line to highlight (for kind=file)." },
        columns: {
          type: "array",
          description: "Table columns as strings or { key, label, width?, align? } (for kind=table).",
          items: {},
        },
        rows: {
          type: "array",
          description: "Table rows as string arrays or objects keyed by column key (for kind=table).",
          items: {},
        },
        series: {
          type: "array",
          description: "Chart series [{ name, values: number[], color? }] (for kind=chart).",
          items: {
            type: "object",
            required: ["name", "values"],
            properties: {
              name: { type: "string" },
              values: { type: "array", items: { type: "number" } },
              color: { type: "string" },
            },
          },
        },
        unit: { type: "string", description: "Unit suffix for chart values (e.g. 'ms', '%')." },
        min: { type: "number" },
        max: { type: "number" },
        lines: { type: "array", items: { type: "string" }, description: "Log lines (for kind=log)." },
        append: { type: "boolean", description: "Append lines instead of replacing (for kind=log)." },
        root: {
          type: "object",
          description:
            "Declarative UiNode tree (for kind=ui). Containers: col, row, box, divider. Display: text, badge, stat, markdown, meter, sparkline, chart, canvas, table. Controls: slider, toggle, segmented, select, checkboxes, input, timeline (steps|gantt), button.",
        },
        state: {
          type: "object",
          description: "Initial reactive state map referenced by control `bind` keys and `{{expr}}` formulas (for kind=ui).",
        },
        preserveState: { type: "boolean", description: "Preserve user-edited state when updating same id (default true)." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "bypane_ui",
    description:
      "Render a custom generative terminal UI in bypane using composable tui-sdk primitives: layout (col, row, box, divider), visuals (text, badge, stat, markdown, meter, sparkline, chart, canvas, table), and interactive controls (slider, toggle, segmented, select, checkboxes, input, timeline [steps|gantt], button). Supports safe reactive `{{expr}}` templates and formula-driven charts/meters. Set `wait: true` with a `submit: true` button for human-gated submission.",
    inputSchema: {
      type: "object",
      required: ["title", "root"],
      properties: {
        id: { type: "string", description: "Stable surface ID to update in place." },
        title: { type: "string", description: "Short tab title." },
        root: {
          type: "object",
          description:
            "Root UiNode tree (e.g. `{ type: 'col', gap: 1, children: [...] }`). Controls bind to `state[bind]`; text/stat/meter/chart support `{{expr}}` expressions (math: min, max, clamp, round, sqrt, fixed, sin, cos).",
        },
        state: { type: "object", description: "Initial state values bound to interactive controls." },
        preserveState: { type: "boolean", description: "Preserve user edits on in-place updates (default true)." },
        wait: {
          type: "boolean",
          description: "Block until the human presses a `submit: true` button or cancels (default false).",
        },
        timeoutMs: { type: "number", description: "Optional wait timeout in milliseconds." },
        focus: { type: "boolean", description: "Focus this tab (default true)." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "bypane_app",
    description:
      "Run a custom agent-authored TypeScript/JavaScript `tui` SDK view inside an isolated companion worker process (for arbitrary canvases, shaders, physics/spring visualizers, custom interactive timelines, multi-pane layouts, or games). Module may import anything from `\"tui\"` (drawBox, drawShader, drawCanvas, createCanvas, createChart, createSpring, Listbox, Table, Input, ScrollArea, split, inset, rgb, …) and `\"bypane/primitives\"` (Slider, Toggle, Segmented, Timeline, Button). Export `default function (ctx) { return { view(frame) {}, keys?(key, frame) {}, fps?, hints?, captureKeys?, summary?, dispose? } }` or named `export function view(frame, ctx)`. `ctx` provides `{ id, title, state, setState(patch), submit(action, patch?), send(msg, patch?), toast(msg, tone?), redraw(), onState(fn) }`. Omit `path`/`code` with an existing `id` and `state` to stream live data into a running app without restarting it.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Stable surface ID (reuse to hot-reload code or stream live state)." },
        title: { type: "string", description: "Short tab title." },
        path: { type: "string", description: "Path to a .ts/.js/.mjs module exporting a bypane app." },
        code: { type: "string", description: "Inline TypeScript/JavaScript module source." },
        state: { type: "object", description: "Initial state (or live state patch when omitting path/code)." },
        wait: {
          type: "boolean",
          description: "Block until the human triggers `ctx.submit(...)` or cancels (default false).",
        },
        timeoutMs: { type: "number", description: "Optional wait timeout in milliseconds." },
        focus: { type: "boolean", description: "Focus this tab (default true)." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "bypane_append_log",
    description: "Append one or more lines to an existing bypane log surface.",
    inputSchema: {
      type: "object",
      required: ["surfaceId", "lines"],
      properties: {
        surfaceId: { type: "string" },
        lines: { type: "array", items: { type: "string" } },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "bypane_activity",
    description:
      "Record semantic milestones, phases, notes, or subagent updates in bypane's Activity rail (folded by phase with file diff chips and branching subagent lanes). Zero-config hybrid mode: when harness hooks are installed (`hooksActive: true` in the response), hooks already capture file reads/edits/commands at 0 tokens — only emit optional high-level `phase` or `note` callouts. When hooks are inactive (e.g. unsupported harness or hooks removed), push coarse milestones (`phase`, `milestone`, `edit`, `test`, `git`, `subagent`, `note`). Set `open: true` to open/focus the Activity pane; omit `open` to record silently without interrupting chat.",
    inputSchema: {
      type: "object",
      properties: {
        surfaceId: { type: "string", description: "Activity surface ID (default 'activity')." },
        tabTitle: { type: "string", description: "Optional tab title (default 'Activity')." },
        kind: {
          type: "string",
          enum: ["phase", "milestone", "note", "edit", "read", "command", "test", "git", "subagent", "error"],
          description: "Event kind for a single pushed event.",
        },
        title: { type: "string", description: "Short summary of the step or phase name." },
        phase: { type: "string", description: "Optional phase bucket (e.g. 'Explore', 'Plan', 'Build', 'Verify', 'Ship')." },
        status: { type: "string", enum: ["running", "done", "error"] },
        detail: { type: "string", description: "Optional collapsible note, reasoning, or command output excerpt." },
        path: { type: "string", description: "Optional file path so the user can press Enter to open it in bypane." },
        startLine: { type: "number" },
        endLine: { type: "number" },
        added: { type: "number" },
        removed: { type: "number" },
        command: { type: "string" },
        exitCode: { type: "number" },
        branchId: { type: "string", description: "Subagent lane identifier for parallel work." },
        branchLabel: { type: "string", description: "Subagent display name." },
        callId: { type: "string", description: "Stable ID to update a running event in place." },
        artifacts: {
          type: "array",
          description: "Optional artifact chips [{ kind, label, path?, tone? }].",
          items: { type: "object" },
        },
        events: {
          type: "array",
          description: "Batch of activity events (alternative to single top-level fields).",
          items: { type: "object" },
        },
        open: {
          type: "boolean",
          description: "When true, auto-dock bypane if not running and focus the Activity tab (default false).",
        },
        focus: { type: "boolean", description: "Focus the Activity tab when already open (default matches `open`)." },
        autoOpen: {
          type: "boolean",
          description:
            "Persistently enable or disable automatic opening of the Activity pane on first file edit/test/subagent (`~/.config/bypane/config.json`). Set `autoOpen: false` when the user asks not to auto-open activity by itself.",
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "bypane_ask",
    description:
      "Present an interactive human-only decision prompt (select, multiselect, text, or confirm) in bypane. By default waits until the user submits or cancels; agents cannot submit on the user's behalf.",
    inputSchema: {
      type: "object",
      required: ["mode", "prompt"],
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        mode: { type: "string", enum: ["select", "multiselect", "text", "confirm"] },
        prompt: { type: "string", description: "Clear question for the user." },
        context: { type: "string", description: "Optional Markdown context shown above the prompt." },
        options: {
          type: "array",
          description: "Choices as strings or { value, label } (for select/multiselect).",
          items: {},
        },
        defaultValue: { description: "Default option value (string) or values (string[])." },
        placeholder: { type: "string" },
        confirmLabel: { type: "string" },
        cancelLabel: { type: "string" },
        wait: { type: "boolean", description: "Block until human submits (default true)." },
        timeoutMs: { type: "number", description: "Optional wait timeout in milliseconds." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "bypane_list",
    description: "List all open surfaces/tabs in the user's bypane workspace.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "bypane_state",
    description:
      "Read the current interactive state of a surface (or the entire active workspace): checked Markdown tasks, human-added notes, selected table rows, active filters, and ask answers.",
    inputSchema: {
      type: "object",
      properties: {
        surfaceId: { type: "string", description: "Optional surface ID; omits to return workspace + active surface." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "bypane_close",
    description: "Close a surface tab by ID (or the currently active tab).",
    inputSchema: {
      type: "object",
      properties: {
        surfaceId: { type: "string" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "bypane_snapshot",
    description: "Read the live rendered TUI screen and interactive component tree via tui/agent.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "bypane_act",
    description:
      "Perform non-destructive UI actions on visible bypane components (e.g. open tab, scroll, filter, pre-highlight). Human-gated ask submissions and notes are strictly blocked.",
    inputSchema: {
      type: "object",
      required: ["steps"],
      properties: {
        steps: {
          type: "array",
          items: {
            type: "object",
            required: ["ref", "action"],
            properties: {
              ref: { type: "string" },
              action: { type: "string" },
              args: { type: "array", items: { type: "string" } },
            },
          },
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
]

type JsonObj = Record<string, unknown>

function isObj(v: unknown): v is JsonObj {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function buildAgentActivityEvent(obj: JsonObj, cwd?: string): ActivityEvent {
  const kindRaw = typeof obj.kind === "string" ? obj.kind : "milestone"
  const validKinds = new Set<ActivityKind>([
    "phase",
    "read",
    "edit",
    "command",
    "test",
    "git",
    "subagent",
    "milestone",
    "note",
    "error",
  ])
  const kind: ActivityKind = validKinds.has(kindRaw as ActivityKind) ? (kindRaw as ActivityKind) : "milestone"
  const statusRaw = typeof obj.status === "string" ? obj.status : undefined
  const status: ActivityStatus | undefined =
    statusRaw === "running" || statusRaw === "done" || statusRaw === "error" ? statusRaw : undefined
  const artifacts = Array.isArray(obj.artifacts)
    ? (obj.artifacts.filter((a) => isObj(a) && typeof a.label === "string") as unknown as ActivityArtifact[])
    : undefined

  return {
    id:
      typeof obj.id === "string" && obj.id
        ? obj.id
        : `ag-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    ts: typeof obj.ts === "number" ? obj.ts : Date.now(),
    source: "agent",
    harness: typeof obj.harness === "string" ? obj.harness : "agent",
    kind,
    status,
    phase: typeof obj.phase === "string" ? obj.phase : undefined,
    title: typeof obj.title === "string" && obj.title ? obj.title : typeof obj.phase === "string" ? obj.phase : kind,
    detail: typeof obj.detail === "string" ? obj.detail : undefined,
    path: typeof obj.path === "string" ? obj.path : undefined,
    startLine: typeof obj.startLine === "number" ? obj.startLine : undefined,
    endLine: typeof obj.endLine === "number" ? obj.endLine : undefined,
    added: typeof obj.added === "number" ? obj.added : undefined,
    removed: typeof obj.removed === "number" ? obj.removed : undefined,
    command: typeof obj.command === "string" ? obj.command : undefined,
    exitCode: typeof obj.exitCode === "number" ? obj.exitCode : undefined,
    branchId: typeof obj.branchId === "string" ? obj.branchId : undefined,
    branchLabel: typeof obj.branchLabel === "string" ? obj.branchLabel : undefined,
    callId: typeof obj.callId === "string" ? obj.callId : undefined,
    cwd: typeof obj.cwd === "string" ? obj.cwd : cwd,
    artifacts,
  }
}

export async function handleMcpToolCall(
  session: string,
  toolName: string,
  rawArgs: unknown,
  autoDock = true,
): Promise<{ text: string; isError: boolean }> {
  const args = isObj(rawArgs) ? rawArgs : {}
  const reqId = `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const origin = detectCallerOrigin("mcp")

  let ipcReq: IpcRequest
  if (toolName === "bypane_present") {
    const payload = { ...args, origin } as unknown as PresentInput
    ipcReq = { id: reqId, op: "present", payload }
  } else if (toolName === "bypane_ui") {
    const root = (args.root ?? args.body) as UiNode | undefined
    const payload: PresentUiInput = {
      id: typeof args.id === "string" ? args.id : undefined,
      kind: "ui",
      title: typeof args.title === "string" ? args.title : "Interactive UI",
      root,
      state: isObj(args.state) ? args.state : undefined,
      preserveState: typeof args.preserveState === "boolean" ? args.preserveState : undefined,
      wait: Boolean(args.wait),
      origin,
      focus: args.focus !== false,
    }
    if (args.wait === true) {
      ipcReq = {
        id: reqId,
        op: "ui_wait",
        payload,
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
      }
    } else {
      ipcReq = { id: reqId, op: "present", payload }
    }
  } else if (toolName === "bypane_app") {
    const payload: PresentAppInput = {
      id: typeof args.id === "string" ? args.id : undefined,
      kind: "app",
      title: typeof args.title === "string" ? args.title : undefined,
      path: typeof args.path === "string" ? args.path : undefined,
      code: typeof args.code === "string" ? args.code : undefined,
      state: isObj(args.state) ? args.state : undefined,
      wait: Boolean(args.wait),
      origin,
      focus: args.focus !== false,
    }
    if (args.wait === true) {
      ipcReq = {
        id: reqId,
        op: "app_wait",
        payload,
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
      }
    } else {
      ipcReq = { id: reqId, op: "present", payload }
    }
  } else if (toolName === "bypane_append_log") {
    const surfaceId = String(args.surfaceId ?? "")
    const lines = Array.isArray(args.lines) ? args.lines.map((l) => String(l)) : []
    ipcReq = { id: reqId, op: "append_log", surfaceId, lines }
  } else if (toolName === "bypane_activity") {
    const surfaceId = typeof args.surfaceId === "string" ? args.surfaceId : "activity"
    const tabTitle = typeof args.tabTitle === "string" ? args.tabTitle : undefined
    const wantOpen = args.open === true
    const wantFocus = typeof args.focus === "boolean" ? args.focus : wantOpen
    let savedConfigPath: string | undefined
    if (typeof args.autoOpen === "boolean") {
      const cfg = loadConfig()
      cfg.activityAutoDock = args.autoOpen
      savedConfigPath = saveConfig(cfg)
    }
    const activityAutoDock = loadConfig().activityAutoDock
    const events: ActivityEvent[] = []
    if (Array.isArray(args.events)) {
      for (const item of args.events) {
        if (isObj(item)) events.push(buildAgentActivityEvent(item, origin.cwd))
      }
    } else if (typeof args.kind === "string" || typeof args.title === "string" || typeof args.phase === "string") {
      events.push(buildAgentActivityEvent(args, origin.cwd))
    }

    if (events.length > 0) {
      appendActivitySpool(session, events)
    }

    const spoolHooks = hasHookActivityInSpool(session)
    const sockExists = existsSync(socketPathFor(session))

    // Pure config toggle (e.g. `bypane_activity({ autoOpen: false })`) without opening or pushing events.
    if (savedConfigPath && events.length === 0 && !wantOpen) {
      return {
        text: JSON.stringify(
          {
            ok: true,
            activityAutoDock,
            configPath: savedConfigPath,
            hooksActive: spoolHooks.active,
            activityMode: spoolHooks.active ? "hooks" : "agent",
          },
          null,
          2,
        ),
        isError: false,
      }
    }

    // Never auto-pop a companion pane unless the caller explicitly passed open: true.
    if (!sockExists && !wantOpen) {
      const hooksActive = spoolHooks.active
      return {
        text: JSON.stringify(
          {
            ok: true,
            id: surfaceId,
            deliveredLive: false,
            buffered: events.length,
            activityAutoDock,
            ...(savedConfigPath ? { configPath: savedConfigPath } : {}),
            hooksActive,
            hookHarnesses: spoolHooks.harnesses,
            activityMode: hooksActive ? "hooks" : "agent",
            ...(hooksActive
              ? {
                  hint: "Harness hooks are actively capturing file/command/subagent events; only push optional phase/note highlights.",
                }
              : {}),
          },
          null,
          2,
        ),
        isError: false,
      }
    }

    try {
      const res = await sendIpc(
        session,
        {
          id: reqId,
          op: "activity_event",
          surfaceId,
          title: tabTitle,
          events,
          origin,
          focus: wantFocus,
        },
        { autoDock: autoDock && wantOpen },
      )
      if (!res.ok) {
        return { text: res.error || "bypane error", isError: true }
      }
      const data = isObj(res.data) ? res.data : {}
      const hooksActive = Boolean(data.hooksActive) || spoolHooks.active
      return {
        text: JSON.stringify(
          {
            ...data,
            deliveredLive: true,
            hooksActive,
            activityMode: hooksActive ? "hooks" : "agent",
            ...(hooksActive
              ? {
                  hint: "Harness hooks are actively capturing file/command/subagent events; only push optional phase/note highlights.",
                }
              : {}),
          },
          null,
          2,
        ),
        isError: false,
      }
    } catch (err) {
      return { text: (err as Error).message, isError: true }
    }
  } else if (toolName === "bypane_ask") {
    const payload: PresentAskInput = {
      id: typeof args.id === "string" ? args.id : undefined,
      kind: "ask",
      title: typeof args.title === "string" ? args.title : "Decision",
      mode: (args.mode as PresentAskInput["mode"]) || "select",
      prompt: String(args.prompt ?? ""),
      context: typeof args.context === "string" ? args.context : undefined,
      options: Array.isArray(args.options) ? (args.options as PresentAskInput["options"]) : undefined,
      defaultValue: args.defaultValue as PresentAskInput["defaultValue"],
      placeholder: typeof args.placeholder === "string" ? args.placeholder : undefined,
      confirmLabel: typeof args.confirmLabel === "string" ? args.confirmLabel : undefined,
      cancelLabel: typeof args.cancelLabel === "string" ? args.cancelLabel : undefined,
      origin,
      focus: true,
    }
    const wait = args.wait !== false
    if (wait) {
      ipcReq = {
        id: reqId,
        op: "ask_wait",
        payload,
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
      }
    } else {
      ipcReq = { id: reqId, op: "present", payload }
    }
  } else if (toolName === "bypane_list") {
    ipcReq = { id: reqId, op: "list" }
  } else if (toolName === "bypane_state") {
    ipcReq = {
      id: reqId,
      op: "get_state",
      surfaceId: typeof args.surfaceId === "string" ? args.surfaceId : undefined,
    }
  } else if (toolName === "bypane_close") {
    ipcReq = {
      id: reqId,
      op: "close",
      surfaceId: typeof args.surfaceId === "string" ? args.surfaceId : undefined,
    }
  } else if (toolName === "bypane_snapshot") {
    ipcReq = { id: reqId, op: "snapshot" }
  } else if (toolName === "bypane_act") {
    const steps = Array.isArray(args.steps)
      ? args.steps.map((s) => {
          const obj = isObj(s) ? s : {}
          return {
            ref: String(obj.ref ?? ""),
            action: String(obj.action ?? ""),
            args: Array.isArray(obj.args) ? obj.args.map((a) => String(a)) : [],
          }
        })
      : []
    ipcReq = { id: reqId, op: "act", steps }
  } else {
    return { text: `Unknown tool "${toolName}"`, isError: true }
  }

  try {
    const res = await sendIpc(session, ipcReq, {
      autoDock:
        autoDock &&
        (toolName === "bypane_present" ||
          toolName === "bypane_ui" ||
          toolName === "bypane_app" ||
          toolName === "bypane_ask"),
    })
    if (!res.ok) {
      return { text: res.error || "bypane error", isError: true }
    }
    return { text: JSON.stringify(res.data ?? { ok: true }, null, 2), isError: false }
  } catch (err) {
    return { text: (err as Error).message, isError: true }
  }
}

export function serveMcpStdio(session: string): void {
  const send = (msg: string) => process.stdout.write(`${msg}\n`)
  const reply = (id: unknown, result: unknown) =>
    send(JSON.stringify({ jsonrpc: "2.0", id, result }))
  const fail = (id: unknown, code: number, message: string) =>
    send(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }))

  const decoder = new TextDecoder()
  let buf = ""

  process.stdin.on("data", (chunk: Buffer | Uint8Array) => {
    buf += decoder.decode(chunk, { stream: true })
    let nl = buf.indexOf("\n")
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) void onMessage(line)
      nl = buf.indexOf("\n")
    }
  })

  async function onMessage(line: string) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      fail(null, -32700, "Invalid JSON")
      return
    }
    if (!isObj(parsed) || typeof parsed.method !== "string") return
    const method = parsed.method
    const id = parsed.id ?? null
    const params = isObj(parsed.params) ? parsed.params : {}
    if (id === null) return

    if (method === "initialize") {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : ""
      const version = PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0]!
      reply(id, {
        protocolVersion: version,
        capabilities: { tools: {} },
        serverInfo: { name: "bypane", title: "bypane", version: SERVER_VERSION },
        instructions:
          "bypane is a companion terminal pane beside the user's chat (auto-splits in phux/Rex/Herdr/tmux/Ghostty). Proactively push to bypane instead of dumping walls of text or numbered choices into chat, then write a 1-3 sentence pointer in chat: use bypane_present for 3+ step plans/checklists (markdown), docs/READMEs/code ranges for drag-to-quote review (file/markdown), 3+ row comparisons (table), metrics (chart), screenshots/binaries (image/file), or logs; bypane_ask for multi-option choices or approvals (human-only gate); bypane_ui for interactive sliders/toggles/timelines/meters with {{expr}} formulas; bypane_app for arbitrary TypeScript/JavaScript tui-sdk apps in an isolated worker; bypane_activity for folded session activity milestones (auto-negotiates with harness hooks: if hooksActive is true, only push optional phase/note highlights); and bypane_state to read back edits and notes. Reuse stable `id` values to update tabs in place.",
      })
    } else if (method === "ping") {
      reply(id, {})
    } else if (method === "tools/list") {
      reply(id, { tools: TOOLS })
    } else if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : ""
      const result = await handleMcpToolCall(session, toolName, params.arguments)
      reply(id, {
        content: [{ type: "text", text: result.text }],
        isError: result.isError,
      })
    } else {
      fail(id, -32601, `Unknown method "${method}"`)
    }
  }
}

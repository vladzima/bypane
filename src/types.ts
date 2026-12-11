import type { ActivityEvent, ActivityViewMode } from "./activity.ts"
import type { SeriesValuesSpec } from "./expr.ts"
import type { TimelineItem } from "./primitives.ts"

export type SurfaceKind = "markdown" | "file" | "image" | "table" | "chart" | "log" | "ask" | "ui" | "app" | "activity"

export interface SurfaceOrigin {
  /** Multiplexer kind where the surface was pushed from. */
  mux?: "phux" | "rex" | "herdr" | "tmux" | "ghostty" | "standalone"
  /** Originating phux pane, Rex block ID (REX_BLOCK), Herdr pane ID (HERDR_PANE_ID), tmux pane ID (TMUX_PANE), or Ghostty terminal surface ID. */
  paneId?: string
  /** Local phux route and the observed process instance, for feedback only. */
  phux?: { socket: string; paneKey: string; instance: string }
  /** Optional human-readable label (e.g. "codex", "claude", "shell"). */
  label?: string
  /** Working directory of the caller. */
  cwd?: string
}

export interface SurfaceNote {
  id: string
  text: string
  /** Snapshot of the active state / selection when this note was recorded. */
  context?: string
  /** Timestamp when this note was transmitted to the originating agent pane. */
  sentAt?: number
  createdAt: number
}

export interface ChecklistItem {
  index: number
  line: number
  text: string
  checked: boolean
}

export interface SurfaceBase {
  id: string
  kind: SurfaceKind
  title: string
  origin?: SurfaceOrigin
  notes: SurfaceNote[]
  unread: boolean
  updatedAt: number
  createdAt: number
}

export interface TextSelection {
  /** Extracted highlighted text fragment. */
  text: string
  /** Optional 1-based start line (for file surfaces). */
  startLine?: number
  /** Optional 1-based end line (for file surfaces). */
  endLine?: number
}

export interface MarkdownSurface extends SurfaceBase {
  kind: "markdown"
  content: string
  checklist: ChecklistItem[]
  /** Active user-highlighted fragment in the Markdown preview. */
  selection?: TextSelection
}

export interface FileSurface extends SurfaceBase {
  kind: "file"
  path: string
  content?: string
  binary: boolean
  sizeBytes?: number
  mimeHint?: string
  highlightStart?: number
  highlightEnd?: number
  /** Active user-highlighted fragment in the code/text preview. */
  selection?: TextSelection
}

export interface ImageSurface extends SurfaceBase {
  kind: "image"
  path: string
  width?: number
  height?: number
  sizeBytes?: number
  caption?: string
  error?: string
  /** Decoded RGBA bytes kept in memory only inside the TUI process (not serialized over IPC). */
  rgba?: Uint8Array
}

export interface TableColumnDef {
  key: string
  label: string
  width?: number
  align?: "left" | "right"
}

export interface TableSurface extends SurfaceBase {
  kind: "table"
  columns: TableColumnDef[]
  rows: { id: string; cells: string[] }[]
  filter: string
  sortColumn: number
  sortDir: "asc" | "desc"
  selectedRowId: string
  highlightedRowId: string
}

export interface ChartSeriesDef {
  name: string
  values: number[]
  color?: string
}

export interface ChartSurface extends SurfaceBase {
  kind: "chart"
  series: ChartSeriesDef[]
  unit?: string
  min?: number
  max?: number
  caption?: string
}

export interface LogSurface extends SurfaceBase {
  kind: "log"
  lines: string[]
  filter: string
  stickToEnd: boolean
}

export type AskMode = "select" | "multiselect" | "text" | "confirm"

export interface AskOption {
  value: string
  label: string
}

export type AskAnswer =
  | { status: "pending" }
  | { status: "submitted"; value: string | string[] | boolean; submittedAt: number }
  | { status: "cancelled"; submittedAt: number }

export interface AskSurface extends SurfaceBase {
  kind: "ask"
  mode: AskMode
  prompt: string
  context?: string
  options: AskOption[]
  defaultValue?: string | string[]
  placeholder?: string
  confirmLabel?: string
  cancelLabel?: string
  /** Current draft state before human submits. */
  draftSelect: string
  draftMulti: string[]
  draftText: string
  answer: AskAnswer
}

export type UiCanvasShape =
  | { kind: "line"; x0: number | string; y0: number | string; x1: number | string; y1: number | string; color?: string }
  | { kind: "rect"; x: number | string; y: number | string; width: number | string; height: number | string; color?: string }
  | { kind: "circle"; x: number | string; y: number | string; radius: number | string; color?: string }
  | { kind: "dot"; x: number | string; y: number | string; color?: string }

export interface UiOption {
  value: string
  label: string
}

export interface UiNodeBase {
  /** Positive cells (rows in col / cols in row) or negative flex weight (-1, -2). Omit for intrinsic sizing. */
  size?: number
  /** Optional boolean or {{expr}} condition to show/hide this node reactively. */
  visible?: boolean | string
}

export type UiNode =
  | (UiNodeBase & { type: "col"; gap?: number; children: UiNode[] })
  | (UiNodeBase & { type: "row"; gap?: number; children: UiNode[] })
  | (UiNodeBase & { type: "box"; title?: string; padding?: number; child?: UiNode; children?: UiNode[] })
  | (UiNodeBase & { type: "divider"; label?: string })
  | (UiNodeBase & { type: "text"; content: string; tone?: string; bold?: boolean })
  | (UiNodeBase & { type: "badge"; label: string; tone?: string })
  | (UiNodeBase & { type: "stat"; label: string; value: string; delta?: string; tone?: string })
  | (UiNodeBase & { type: "markdown"; content: string; rows?: number })
  | (UiNodeBase & {
      type: "meter"
      label?: string
      value: number | string
      min?: number
      max?: number
      format?: string
      tone?: string
    })
  | (UiNodeBase & {
      type: "sparkline"
      label?: string
      values: SeriesValuesSpec
      tone?: string
      rows?: number
    })
  | (UiNodeBase & {
      type: "chart"
      title?: string
      series: { name: string; color?: string; values: SeriesValuesSpec }[]
      unit?: string
      min?: number
      max?: number
      rows?: number
    })
  | (UiNodeBase & {
      type: "canvas"
      mode?: "braille" | "blocks"
      rows?: number
      shapes: UiCanvasShape[]
    })
  | (UiNodeBase & {
      type: "table"
      columns: (string | TableColumnDef)[]
      rows: (string[] | Record<string, unknown>)[]
      bind?: string
      rowsHeight?: number
    })
  | (UiNodeBase & {
      type: "slider"
      bind: string
      label: string
      min: number
      max: number
      step?: number
      unit?: string
    })
  | (UiNodeBase & {
      type: "toggle"
      bind: string
      label: string
      onLabel?: string
      offLabel?: string
      description?: string
    })
  | (UiNodeBase & {
      type: "segmented"
      bind: string
      label?: string
      options: (string | UiOption)[]
    })
  | (UiNodeBase & {
      type: "select"
      bind: string
      label?: string
      options: (string | UiOption)[]
      rows?: number
    })
  | (UiNodeBase & {
      type: "checkboxes"
      bind: string
      label?: string
      options: (string | UiOption)[]
      rows?: number
    })
  | (UiNodeBase & {
      type: "input"
      bind: string
      label?: string
      placeholder?: string
    })
  | (UiNodeBase & {
      type: "timeline"
      bind?: string
      label?: string
      mode?: "steps" | "gantt"
      items: TimelineItem[]
      min?: number
      max?: number
      unit?: string
      rows?: number
    })
  | (UiNodeBase & {
      type: "button"
      action: string
      label: string
      variant?: "primary" | "default" | "danger"
      submit?: boolean
      set?: Record<string, unknown>
    })

export type UiSubmission =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "submitted"; action: string; state: Record<string, unknown>; submittedAt: number }
  | { status: "cancelled"; submittedAt: number }

export interface UiSurface extends SurfaceBase {
  kind: "ui"
  root: UiNode
  state: Record<string, unknown>
  /** Last non-submit button action clicked by the human. */
  lastAction?: { action: string; at: number }
  submission: UiSubmission
}

export interface AppSurface extends SurfaceBase {
  kind: "app"
  /** Absolute path to a .ts/.js/.mjs module, if loaded from disk. */
  entryPath?: string
  /** Inline TypeScript/JavaScript source, if provided directly. */
  code?: string
  /** Incremented whenever entryPath or code changes so the isolated worker reloads cleanly. */
  revision: number
  /** Incremented whenever the agent pushes a live state update to a running app. */
  stateRevision: number
  /** Reported reactive state from initial input + `ctx.setState(...)` (used for notes & push-back). */
  state: Record<string, unknown>
  /** Optional custom single-line summary override from the app's `summary()`. */
  customSummary?: string
  /** Optional footer keybind hints reported by the app. */
  hints?: string[]
  /** When true, single-letter workspace hotkeys (n/s/w/g/y/q) pass through to the app instead of bypane. */
  captureKeys?: boolean
  /** Human-triggered submission via `ctx.submit(action, state?)`. */
  submission: UiSubmission
  /** Current worker lifecycle status. */
  runtimeStatus: "starting" | "running" | "error" | "exited"
  /** Last compile or runtime error message from the isolated worker. */
  runtimeError?: string
}

export interface ActivitySurface extends SurfaceBase {
  kind: "activity"
  events: ActivityEvent[]
  viewMode: ActivityViewMode
  filter: string
  highlightedId: string
  expandedIds: string[]
  stickToEnd: boolean
}

export type Surface =
  | MarkdownSurface
  | FileSurface
  | ImageSurface
  | TableSurface
  | ChartSurface
  | LogSurface
  | AskSurface
  | UiSurface
  | AppSurface
  | ActivitySurface

/** Wire payloads accepted by `present` / `update` / `ask` over IPC & MCP. */
export interface PresentMarkdownInput {
  id?: string
  kind: "markdown"
  title: string
  content: string
  origin?: SurfaceOrigin
  focus?: boolean
}

export interface PresentFileInput {
  id?: string
  kind: "file"
  title?: string
  path: string
  content?: string
  highlightStart?: number
  highlightEnd?: number
  origin?: SurfaceOrigin
  focus?: boolean
}

export interface PresentImageInput {
  id?: string
  kind: "image"
  title?: string
  path: string
  caption?: string
  origin?: SurfaceOrigin
  focus?: boolean
}

export interface PresentTableInput {
  id?: string
  kind: "table"
  title: string
  columns: (string | TableColumnDef)[]
  rows: (string[] | Record<string, unknown>)[]
  origin?: SurfaceOrigin
  focus?: boolean
}

export interface PresentChartInput {
  id?: string
  kind: "chart"
  title: string
  series: ChartSeriesDef[]
  unit?: string
  min?: number
  max?: number
  caption?: string
  origin?: SurfaceOrigin
  focus?: boolean
}

export interface PresentLogInput {
  id?: string
  kind: "log"
  title: string
  lines: string[]
  append?: boolean
  origin?: SurfaceOrigin
  focus?: boolean
}

export interface PresentAskInput {
  id?: string
  kind: "ask"
  title: string
  mode: AskMode
  prompt: string
  context?: string
  options?: (string | AskOption)[]
  defaultValue?: string | string[]
  placeholder?: string
  confirmLabel?: string
  cancelLabel?: string
  origin?: SurfaceOrigin
  focus?: boolean
}

export interface PresentUiInput {
  id?: string
  kind: "ui"
  title: string
  /** Declarative composable UI tree. */
  root?: UiNode
  /** Alias for `root` (ergonomic when passing `{ body: { type: "col", ... } }`). */
  body?: UiNode
  /** Initial reactive state map (e.g. `{ replicas: 4, region: "us-east" }`). */
  state?: Record<string, unknown>
  /** When true, marks this UI as awaiting human submit (e.g. via a `submit: true` button). */
  wait?: boolean
  /** Preserve existing human-edited state keys when updating the same surface ID (default true). */
  preserveState?: boolean
  origin?: SurfaceOrigin
  focus?: boolean
}

export interface PresentAppInput {
  id?: string
  kind: "app"
  title?: string
  /** Path to a .ts/.js/.mjs module exporting a custom bypane tui app. */
  path?: string
  /** Inline TypeScript/JavaScript source exporting a custom bypane tui app. */
  code?: string
  /** Initial state (or live state patch when updating an existing app ID without new path/code). */
  state?: Record<string, unknown>
  /** When true, marks this app as awaiting human `ctx.submit(...)`. */
  wait?: boolean
  origin?: SurfaceOrigin
  focus?: boolean
}

export interface PresentActivityInput {
  id?: string
  kind: "activity"
  title?: string
  events: ActivityEvent[]
  append?: boolean
  viewMode?: ActivityViewMode
  origin?: SurfaceOrigin
  focus?: boolean
}

export type PresentInput =
  | PresentMarkdownInput
  | PresentFileInput
  | PresentImageInput
  | PresentTableInput
  | PresentChartInput
  | PresentLogInput
  | PresentAskInput
  | PresentUiInput
  | PresentAppInput
  | PresentActivityInput

export interface SurfaceSummary {
  id: string
  kind: SurfaceKind
  title: string
  unread: boolean
  active: boolean
  notesCount: number
  updatedAt: number
  origin?: SurfaceOrigin
  status?: string
}

export type IpcRequest =
  | { id: string; op: "ping" }
  | { id: string; op: "present"; payload: PresentInput }
  | {
      id: string
      op: "activity_event"
      surfaceId?: string
      title?: string
      events: ActivityEvent[]
      origin?: SurfaceOrigin
      focus?: boolean
      replace?: boolean
    }
  | { id: string; op: "append_log"; surfaceId: string; lines: string[] }
  | { id: string; op: "ask_wait"; payload: PresentAskInput; timeoutMs?: number }
  | { id: string; op: "ui_wait"; payload: PresentUiInput; timeoutMs?: number }
  | { id: string; op: "app_wait"; payload: PresentAppInput; timeoutMs?: number }
  | { id: string; op: "list" }
  | { id: string; op: "get_state"; surfaceId?: string }
  | { id: string; op: "focus"; surfaceId: string }
  | { id: string; op: "close"; surfaceId?: string }
  | { id: string; op: "snapshot" }
  | { id: string; op: "act"; steps: { ref: string; action: string; args: string[] }[] }

export interface IpcResponse {
  id: string
  ok: boolean
  data?: unknown
  error?: string
}

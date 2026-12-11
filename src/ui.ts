import {
  center,
  CheckboxGroup,
  createCanvas,
  createChart,
  createFilter,
  createImage,
  createMarkdown,
  createSpring,
  defaultTheme,
  Dialog,
  drawBox,
  drawImage,
  drawLines,
  drawMatches,
  drawSparkline,
  type Filter,
  type Frame,
  type Image,
  Input,
  inset,
  type Key,
  Listbox,
  matchesShortcut,
  paint,
  type Rect,
  ScrollArea,
  split,
  type StyleInput,
  Table,
  Tabs,
  text,
  Textarea,
  type Theme,
  truncate,
  widthOf,
  wrap,
} from "tui"
import type { AgentAction } from "tui/agent"
import { aggregateActivity } from "./activity.ts"
import {
  cycleActivityViewMode,
  drawActivitySurface,
  findHighlightedActivityEntry,
  toggleActivityExpandAll,
} from "./activity-surface.ts"
import { AppHostManager } from "./app-host.ts"
import { loadDemoSurfaces } from "./demo.ts"
import { focusOriginPane, openExternally, sendToOriginPane } from "./multiplexer.ts"
import {
  type DragSelection,
  extractSelectionText,
  markdownLineText,
  paintSelectionHighlight,
  wordBoundsAtColumn,
} from "./selection.ts"
import { captureNoteContext, formatBytes, formatFeedbackSummary, sortTableRows, type WorkspaceStore } from "./state.ts"
import type {
  AppSurface,
  AskSurface,
  ChartSurface,
  FileSurface,
  ImageSurface,
  LogSurface,
  MarkdownSurface,
  Surface,
  SurfaceNote,
  TableSurface,
} from "./types.ts"
import { drawUiSurface, uiFooterHints } from "./ui-surface.ts"

const SERIES_COLORS = ["#7aa2ff", "#5fd787", "#f5a623", "#ff7a90", "#bb9af7", "#7dcfff"] as const

export const bypaneTheme: Theme = {
  ...defaultTheme,
  primary: { fg: "#7aa2ff", bold: true },
  success: { fg: "#5fd787", bold: true },
  destructive: { fg: "#ff7a90", bold: true },
  muted: { fg: "#8b93a6" },
  heading: { fg: "#e6edf7", bold: true },
  border: { fg: "#465066" },
  code: { fg: "#7dcfff" },
  link: { fg: "#7aa2ff", underline: true },
  match: { fg: "#10141c", bg: "#f5a623", bold: true },
  selected: { fg: "#5fd787", bold: true },
  highlight: { fg: "#0e131d", bg: "#7aa2ff", bold: true },
}

export interface BypaneUiHooks {
  onOpenExternal?: (target: string) => { ok: boolean; via: string; error?: string }
  onSendFeedback?: (surface: Surface, summary: string) => { ok: boolean; via: string; error?: string }
  onFocusOrigin?: (surface: Surface) => { ok: boolean; via: string; error?: string }
  onQuit?: () => void
}

export interface BypaneUiController {
  view: (frame: Frame) => void
  keys: (key: Key, frame: Frame) => boolean
  /** True when the agent is allowed to execute an `act` step on the given component action. */
  allowAgentStep: (step: AgentAction) => boolean
  /** Terminates all custom app workers and cleans up temporary modules. */
  dispose: () => void
}

export function createBypaneUi(
  store: WorkspaceStore,
  socketPath: string,
  hooks: BypaneUiHooks = {},
): BypaneUiController {
  let noteDialogOpen = false
  let noteDraft = ""
  let helpOpen = false
  let filterFocused = false

  // Per-surface render caches
  const imageCache = new Map<string, { key: string; image: Image }>()
  const chartCache = new Map<string, ReturnType<typeof createChart>>()
  const canvasCache = new Map<string, ReturnType<typeof createCanvas>>()
  const filterCache = new Map<string, Filter>()
  const tabSpring = createSpring(0, { stiffness: 260, damping: 26 })
  let mdEngine: ReturnType<typeof createMarkdown> | null = null
  let lastActiveId = ""
  let lastFrame: Frame | null = null
  const lastWorkerFocus = new Map<string, string>()
  const focusedAppRev = new Map<string, number>()
  const dragSelections = new Map<string, DragSelection>()

  function clearSelection(surface: Surface | undefined): void {
    if (!surface) return
    dragSelections.delete(surface.id)
    if (surface.kind === "markdown" || surface.kind === "file") {
      surface.selection = undefined
    }
  }

  function attachTextSelection(
    frame: Frame,
    surface: MarkdownSurface | FileSurface,
    vpRect: Rect,
    offset: number,
    scrollTo: (next: number) => void,
    plainLines: readonly string[],
    textStartX: number,
    layoutWidth: number,
    joinWrapped: boolean,
    trackLineNumbers: boolean,
  ): void {
    let sel = dragSelections.get(surface.id)
    if (sel && joinWrapped && sel.layoutWidth !== layoutWidth) {
      dragSelections.delete(surface.id)
      surface.selection = undefined
      sel = undefined
    }

    if (sel && (sel.dragging || surface.selection?.text)) {
      paintSelectionHighlight(frame, vpRect, offset, textStartX, sel, plainLines.length)
    }

    if (!frame.mouse || plainLines.length === 0 || vpRect.rows <= 0 || vpRect.columns <= 0) return
    const maxTextCol = Math.max(0, vpRect.x + vpRect.columns - textStartX - 1)

    frame.regions.push({
      rect: vpRect,
      owner: frame.owner,
      trapped: frame.trapDepth > 0,
      press: null,
      mouse: (k) => {
        const m = k.mouse
        if (!m) return false
        // Let ScrollArea handle wheel scrolling cleanly.
        if (
          m.action === "scroll-up" ||
          m.action === "scroll-down" ||
          m.action === "scroll-left" ||
          m.action === "scroll-right"
        ) {
          return false
        }

        const docRow = Math.max(0, Math.min(plainLines.length - 1, offset + (m.y - vpRect.y)))
        const docCol = Math.max(0, Math.min(maxTextCol, m.x - textStartX))
        const cur = dragSelections.get(surface.id)

        if (m.action === "press" && m.button === "left") {
          const now = Date.now()
          const isDouble =
            cur?.lastClickAt !== undefined &&
            now - cur.lastClickAt < 380 &&
            cur.lastClickRow === docRow &&
            Math.abs((cur.lastClickCol ?? -99) - docCol) <= 1

          if (isDouble) {
            const bounds = wordBoundsAtColumn(plainLines[docRow] ?? "", docCol)
            if (bounds) {
              const wordSel: DragSelection = {
                anchorRow: docRow,
                anchorCol: bounds.startCol,
                focusRow: docRow,
                focusCol: bounds.endCol,
                dragging: false,
                layoutWidth,
                lastClickAt: 0,
              }
              dragSelections.set(surface.id, wordSel)
              const extracted = extractSelectionText(plainLines, wordSel, joinWrapped)
              surface.selection = extracted.text
                ? {
                    text: extracted.text,
                    ...(trackLineNumbers
                      ? { startLine: extracted.startRow + 1, endLine: extracted.endRow + 1 }
                      : {}),
                  }
                : undefined
              if (surface.selection) {
                store.setToast("Selected word — press 'n' to comment, 'y' to copy, Esc to clear", "info", 2600)
              }
              return true
            }
          }

          surface.selection = undefined
          dragSelections.set(surface.id, {
            anchorRow: docRow,
            anchorCol: docCol,
            focusRow: docRow,
            focusCol: docCol,
            dragging: true,
            layoutWidth,
            lastClickAt: now,
            lastClickRow: docRow,
            lastClickCol: docCol,
          })
          return true
        }

        if (m.action === "drag" && m.button === "left" && cur?.dragging) {
          if (m.y <= vpRect.y && offset > 0) {
            scrollTo(offset - 1)
          } else if (m.y >= vpRect.y + vpRect.rows - 1 && offset + vpRect.rows < plainLines.length) {
            scrollTo(offset + 1)
          }
          cur.focusRow = docRow
          cur.focusCol = docCol
          const extracted = extractSelectionText(plainLines, cur, joinWrapped)
          surface.selection = extracted.text
            ? {
                text: extracted.text,
                ...(trackLineNumbers
                  ? { startLine: extracted.startRow + 1, endLine: extracted.endRow + 1 }
                  : {}),
              }
            : undefined
          return true
        }

        if (m.action === "release" && cur?.dragging) {
          cur.dragging = false
          if (cur.anchorRow === cur.focusRow && cur.anchorCol === cur.focusCol) {
            surface.selection = undefined
          } else {
            const extracted = extractSelectionText(plainLines, cur, joinWrapped)
            surface.selection = extracted.text
              ? {
                  text: extracted.text,
                  ...(trackLineNumbers
                    ? { startLine: extracted.startRow + 1, endLine: extracted.endRow + 1 }
                    : {}),
                }
              : undefined
            if (surface.selection) {
              store.setToast("Selected fragment — press 'n' to comment, 'y' to copy, Esc to clear", "info", 2600)
            }
          }
          return true
        }

        return false
      },
    })
  }

  const appHost = new AppHostManager(store, {
    onRedraw: () => {
      lastFrame?.redraw()
    },
    onSubmit: (surface) => {
      if (lastFrame && (surface.origin?.paneId || hooks.onSendFeedback)) {
        triggerSendFeedback(lastFrame, surface)
      }
    },
    onSend: (surface, message) => {
      if (!lastFrame) return
      const base = formatFeedbackSummary(surface)
      const payload = message.trim() ? `${base}\n${message.trim()}` : base
      const res = hooks.onSendFeedback
        ? hooks.onSendFeedback(surface, payload)
        : sendToOriginPane(surface.origin, payload)
      if (res.ok) {
        const now = Date.now()
        for (const n of surface.notes) {
          if (n.sentAt === undefined) n.sentAt = now
        }
        store.setToast(`Sent update via ${res.via}`, "success")
      } else {
        lastFrame.copy(payload)
        store.setToast("Copied update to clipboard (no mux origin pane)", "info")
      }
    },
    onCopy: (val) => {
      lastFrame?.copy(val)
      store.setToast("Copied to clipboard", "success", 1800)
    },
  })

  const unsubscribeStore = store.subscribe(() => {
    appHost.reconcile(store.activeSurface()?.id ?? "")
  })

  function getMarkdown(frame: Frame) {
    if (!mdEngine) {
      mdEngine = createMarkdown(frame.styles, frame.theme)
    }
    return mdEngine
  }

  function getFilter(id: string): Filter {
    let f = filterCache.get(id)
    if (!f) {
      f = createFilter()
      filterCache.set(id, f)
    }
    return f
  }

  function getChart(id: string) {
    let c = chartCache.get(id)
    if (!c) {
      c = createChart()
      chartCache.set(id, c)
    }
    return c
  }

  function getImage(surface: ImageSurface): Image | null {
    if (!surface.rgba || !surface.width || !surface.height) return null
    const cacheKey = `${surface.updatedAt}:${surface.width}x${surface.height}`
    const cached = imageCache.get(surface.id)
    if (cached && cached.key === cacheKey) return cached.image
    const img = createImage(surface.rgba, surface.width, surface.height)
    imageCache.set(surface.id, { key: cacheKey, image: img })
    return img
  }

  function rule(frame: Frame, y: number, rect: Rect) {
    if (y < rect.y || y >= rect.y + rect.rows) return
    text(frame, rect.x, y, "─".repeat(Math.max(0, rect.columns)), frame.theme.border, rect)
  }

  function badgeText(surface: Surface): string {
    if (surface.kind === "ask") {
      return surface.answer.status === "pending"
        ? "● "
        : surface.answer.status === "submitted"
          ? "✓ "
          : "× "
    }
    if (surface.kind === "ui" && surface.submission.status !== "idle") {
      return surface.submission.status === "pending"
        ? "● "
        : surface.submission.status === "submitted"
          ? "✓ "
          : "× "
    }
    if (surface.kind === "app") {
      if (surface.runtimeStatus === "error") return "! "
      if (surface.submission.status !== "idle") {
        return surface.submission.status === "pending"
          ? "● "
          : surface.submission.status === "submitted"
            ? "✓ "
            : "× "
      }
    }
    if (surface.kind === "activity") {
      const stats = aggregateActivity(surface.events).stats
      if (stats.running > 0) return "◎ "
      if (stats.errors > 0 && surface.unread) return "! "
    }
    return surface.unread ? "• " : ""
  }

  function computeTabLabels(columns: number): { value: string; label: string; x: number; width: number }[] {
    const count = store.surfaces.length
    if (count === 0) return []
    const avail = Math.max(12, columns - 2)
    // Reserve space for padding (" " + label + " ") and index/badge prefix ("1:• ") so all tabs fit cleanly.
    const perTabBudget = Math.max(7, Math.floor(avail / count))
    const maxTitleChars = Math.max(3, Math.min(20, perTabBudget - 6))
    let x = 1
    return store.surfaces.map((s, i) => {
      const prefix = `${i < 9 ? `${i + 1}:` : ""}${badgeText(s)}`
      const label = `${prefix}${truncate(s.title, maxTitleChars)}`
      const width = widthOf(` ${label} `)
      const out = { value: s.id, label, x, width }
      x += width
      return out
    })
  }

  function drawHeader(frame: Frame, rect: Rect, active: Surface | undefined) {
    const brand = "◈ bypane"
    const accentStyle = frame.theme.primary
    const mutedStyle = frame.theme.muted
    text(frame, rect.x + 1, rect.y, brand, accentStyle, rect)

    const shortSession = store.session.startsWith("phux-")
      ? "phux"
      : store.session.startsWith("rex-")
        ? "rex"
        : store.session.startsWith("herdr-")
          ? "herdr"
          : store.session.startsWith("tmux-")
            ? "tmux"
            : store.session.startsWith("ghostty-")
              ? "ghostty"
              : store.session.length > 16
                ? `${store.session.slice(0, 14)}…`
                : store.session
    const rightTag =
      active?.origin?.label
        ? `${active.origin.label} · ${shortSession}`
        : `${store.surfaces.length} ${store.surfaces.length === 1 ? "surface" : "surfaces"} · ${shortSession}`
    const rightWidth = widthOf(rightTag)
    const brandWidth = widthOf(brand) + 2

    if (rect.columns > brandWidth + rightWidth + 2) {
      text(frame, rect.x + rect.columns - rightWidth - 1, rect.y, rightTag, mutedStyle, rect)
    }

    const ruleY = rect.y + rect.rows - 1
    rule(frame, ruleY, rect)

    if (store.surfaces.length > 0 && rect.columns > 8) {
      const tabs = computeTabLabels(rect.columns)
      const activeTab = tabs.find((t) => t.value === store.activeId) ?? tabs[0]!
      if (store.activeId !== lastActiveId) {
        const isFirst = lastActiveId === ""
        lastActiveId = store.activeId
        if (isFirst) {
          tabSpring.set(activeTab.x)
        } else {
          tabSpring.to(activeTab.x)
        }
        // Reset focus so the newly active surface (e.g. an incoming `ask` gate) takes focus immediately.
        frame.focused = ""
      } else if (tabSpring.target !== activeTab.x) {
        // Pane resized (e.g. Rex zoom) or badge/label width changed: snap immediately to the new tab position.
        tabSpring.set(activeTab.x)
      }
      const springX = Math.round(tabSpring.update(frame))
      const segW = Math.max(3, Math.min(activeTab.width, rect.columns - 1))
      const xStart = Math.max(rect.x, Math.min(rect.x + rect.columns - segW, rect.x + springX))
      text(frame, xStart, ruleY, "━".repeat(segW), accentStyle, rect)
    }
  }

  function drawTabsBar(frame: Frame, rect: Rect) {
    if (store.surfaces.length === 0 || rect.rows < 3) return
    const tabs = computeTabLabels(rect.columns)
    const tabRect: Rect = {
      x: rect.x + 1,
      y: rect.y + 1,
      columns: Math.max(8, rect.columns - 2),
      rows: 1,
    }
    Tabs.Root(
      frame,
      {
        id: "workspace-tabs",
        label: "Surfaces",
        items: tabs.map((t) => ({ value: t.value, label: t.label })),
        value: store.activeId,
        onValueChange: (val) => {
          store.focus(val)
          filterFocused = false
        },
      },
      (root) => Tabs.List(root, tabRect),
    )
  }

  function drawEmptyState(frame: Frame, body: Rect) {
    const pad = inset(body, [1, 2])
    if (pad.rows < 4 || pad.columns < 16) return
    let y = pad.y
    text(frame, pad.x, y++, "Companion workspace ready.", frame.theme.heading, pad)
    text(
      frame,
      pad.x,
      y++,
      "Push docs, images, tables, charts, logs, or decisions from any agent or shell:",
      frame.theme.muted,
      pad,
    )
    y++
    const examples = [
      ["bypane show README.md", "open Markdown or code with line highlights"],
      ["bypane show screenshot.png", "QuickLook PNG inline (or 'o' to open on host)"],
      ["cat rows.json | bypane table", "interactive filterable table"],
      ["bypane ask --select ...", "human-gated decision prompt"],
      ["bypane mcp", "connect any MCP-capable coding agent"],
    ]
    for (const [cmd, desc] of examples) {
      if (y >= pad.y + pad.rows - 3) break
      const col = text(frame, pad.x + 2, y, cmd!, frame.theme.code, pad)
      if (pad.columns > 48) {
        text(frame, Math.max(col + 2, pad.x + 32), y, desc!, frame.theme.muted, pad)
      }
      y++
    }
    y++
    if (y < pad.y + pad.rows - 1) {
      text(frame, pad.x, y++, `Session: ${store.session}`, frame.theme.muted, pad)
      text(frame, pad.x, y++, `Socket:  ${truncate(socketPath, Math.max(10, pad.columns - 10))}`, frame.theme.muted, pad)
    }
    if (y + 1 < pad.y + pad.rows) {
      text(frame, pad.x, y + 1, "Press [d] to load an interactive demo workspace.", frame.theme.primary, pad)
    }
  }

  function drawNotesStrip(frame: Frame, rect: Rect, surface: Surface) {
    if (rect.rows <= 0 || surface.notes.length === 0) return
    rule(frame, rect.y, rect)
    text(frame, rect.x + 1, rect.y, ` Notes (${surface.notes.length}) `, frame.theme.primary, rect)
    const avail = Math.max(8, rect.columns - 4)
    const maxCtx = Math.max(10, Math.floor(avail * 0.45))
    for (let i = 0; i < Math.min(rect.rows - 1, surface.notes.length); i++) {
      const note = surface.notes[surface.notes.length - 1 - i]!
      const bullet = note.sentAt !== undefined ? "✓" : "•"
      const line = note.context ? `[${truncate(note.context, maxCtx)}] ${note.text}` : note.text
      text(
        frame,
        rect.x + 2,
        rect.y + 1 + i,
        `${bullet} ${truncate(line, avail)}`,
        frame.theme.muted,
        rect,
      )
    }
  }

  function drawMarkdownSurface(frame: Frame, body: Rect, surface: MarkdownSurface) {
    const hasChecklist = surface.checklist.length > 0
    const checklistRows = hasChecklist ? Math.min(7, surface.checklist.length + 2) : 0
    const notesRows = surface.notes.length > 0 ? Math.min(4, surface.notes.length + 1) : 0
    const [docArea, checkArea, noteArea] = split(body, "rows", [-1, checklistRows, notesRows])

    if (docArea && docArea.rows > 0) {
      const inner = inset(docArea, [0, 1])
      const layoutWidth = Math.max(10, inner.columns - 1)
      const md = getMarkdown(frame)
      const lines = md.lines(surface.content, layoutWidth)
      const plainLines = lines.map(markdownLineText)
      ScrollArea.Root(
        frame,
        {
          id: `md-scroll-${surface.id}`,
          label: `${surface.title} document`,
          total: lines.length,
        },
        (area) =>
          ScrollArea.Viewport(area, inner, (vp) => {
            const offset = vp.api.offset()
            drawLines(frame, vp.rect, lines, offset)
            attachTextSelection(
              frame,
              surface,
              vp.rect,
              offset,
              (n) => vp.api.scrollTo(n),
              plainLines,
              vp.rect.x,
              layoutWidth,
              true,
              false,
            )
          }),
      )
    }

    if (hasChecklist && checkArea && checkArea.rows >= 2) {
      rule(frame, checkArea.y, checkArea)
      const done = surface.checklist.filter((c) => c.checked).length
      text(
        frame,
        checkArea.x + 1,
        checkArea.y,
        ` Checklist (${done}/${surface.checklist.length}) · Tab to toggle `,
        frame.theme.primary,
        checkArea,
      )
      const listRect: Rect = {
        x: checkArea.x + 1,
        y: checkArea.y + 1,
        columns: Math.max(4, checkArea.columns - 2),
        rows: Math.max(1, checkArea.rows - 1),
      }
      const checkedValues = surface.checklist
        .filter((c) => c.checked)
        .map((c) => String(c.index))
      CheckboxGroup.Root(
        frame,
        {
          id: `md-check-${surface.id}`,
          label: `${surface.title} checklist`,
          items: surface.checklist.map((c) => ({ value: String(c.index), label: c.text })),
          value: checkedValues,
          onValueChange: (vals) => {
            store.updateChecklist(surface.id, vals)
          },
        },
        (root) => CheckboxGroup.Content(root, listRect),
      )
    }

    if (noteArea && notesRows > 0) {
      drawNotesStrip(frame, noteArea, surface)
    }
  }

  function drawFileSurface(frame: Frame, body: Rect, surface: FileSurface) {
    const notesRows = surface.notes.length > 0 ? Math.min(4, surface.notes.length + 1) : 0
    const [metaRow, sepRow, contentArea, noteArea] = split(body, "rows", [1, 1, -1, notesRows])

    if (metaRow) {
      const range =
        surface.highlightStart !== undefined
          ? `  L${surface.highlightStart}${surface.highlightEnd && surface.highlightEnd !== surface.highlightStart ? `–${surface.highlightEnd}` : ""}`
          : ""
      const meta = `${surface.mimeHint ?? "file"}${surface.sizeBytes !== undefined ? ` · ${formatBytes(surface.sizeBytes)}` : ""}${range}`
      text(frame, metaRow.x + 1, metaRow.y, truncate(surface.path, Math.max(10, metaRow.columns - widthOf(meta) - 6)), frame.theme.heading, metaRow)
      text(frame, metaRow.x + metaRow.columns - widthOf(meta) - 1, metaRow.y, meta, frame.theme.muted, metaRow)
    }
    if (sepRow) rule(frame, sepRow.y, sepRow)

    if (contentArea && contentArea.rows > 0) {
      if (surface.binary) {
        const card = center(contentArea, Math.min(58, Math.max(24, contentArea.columns - 4)), Math.min(9, contentArea.rows))
        const inside = drawBox(frame.cells, card, {
          title: "QuickLook · External File",
          style: frame.styles.style(frame.theme.border),
        })
        let y = inside.y
        text(frame, inside.x + 1, y++, truncate(surface.title, inside.columns - 2), frame.theme.heading, inside)
        text(
          frame,
          inside.x + 1,
          y++,
          `${surface.mimeHint ?? "binary"} · ${formatBytes(surface.sizeBytes)}`,
          frame.theme.muted,
          inside,
        )
        y++
        if (y < inside.y + inside.rows) {
          text(frame, inside.x + 1, y++, "Press [o] to open on your host machine", frame.theme.primary, inside)
        }
        if (y < inside.y + inside.rows) {
          text(frame, inside.x + 1, y, truncate(surface.path, inside.columns - 2), frame.theme.muted, inside)
        }
      } else {
        const rawLines = (surface.content ?? "").split(/\r?\n/).map((l) => l.replace(/\t/g, "  "))
        const gutterW = Math.max(3, String(rawLines.length).length) + 2
        const defaultOffset =
          surface.highlightStart !== undefined ? Math.max(0, surface.highlightStart - 4) : 0
        const hiStart = surface.highlightStart ?? -1
        const hiEnd = surface.highlightEnd ?? hiStart

        ScrollArea.Root(
          frame,
          {
            id: `file-scroll-${surface.id}`,
            label: `${surface.title} file`,
            total: rawLines.length,
            defaultOffset,
          },
          (area) =>
            ScrollArea.Viewport(area, inset(contentArea, [0, 1]), (vp) => {
              const offset = vp.api.offset()
              for (let row = 0; row < vp.rect.rows && offset + row < rawLines.length; row++) {
                const lineNum = offset + row + 1
                const isHi = hiStart > 0 && lineNum >= hiStart && lineNum <= hiEnd
                const y = vp.rect.y + row
                if (isHi) {
                  paint(frame, { x: vp.rect.x, y, columns: vp.rect.columns, rows: 1 }, { bg: "#1c2840" })
                }
                const numStr = `${String(lineNum).padStart(gutterW - 2, " ")} ${isHi ? "▎" : "│"}`
                text(frame, vp.rect.x, y, numStr, isHi ? frame.theme.primary : frame.theme.muted, vp.rect)
                const lineText = rawLines[offset + row] ?? ""
                text(
                  frame,
                  vp.rect.x + gutterW + 1,
                  y,
                  lineText,
                  isHi ? { fg: "#e6edf7", bg: "#1c2840" } : 0,
                  vp.rect,
                )
              }
              attachTextSelection(
                frame,
                surface,
                vp.rect,
                offset,
                (n) => vp.api.scrollTo(n),
                rawLines,
                vp.rect.x + gutterW + 1,
                vp.rect.columns,
                false,
                true,
              )
            }),
        )
      }
    }

    if (noteArea && notesRows > 0) drawNotesStrip(frame, noteArea, surface)
  }

  function drawImageSurface(frame: Frame, body: Rect, surface: ImageSurface) {
    const notesRows = surface.notes.length > 0 ? Math.min(4, surface.notes.length + 1) : 0
    const captionRows = surface.caption ? 1 : 0
    const [metaRow, sepRow, imgArea, captionRow, noteArea] = split(body, "rows", [1, 1, -1, captionRows, notesRows])

    if (metaRow) {
      const dims = surface.width && surface.height ? `${surface.width}×${surface.height}` : "image"
      const meta = `${dims}${surface.sizeBytes !== undefined ? ` · ${formatBytes(surface.sizeBytes)}` : ""} · [o] open`
      text(frame, metaRow.x + 1, metaRow.y, truncate(surface.title, Math.max(10, metaRow.columns - widthOf(meta) - 4)), frame.theme.heading, metaRow)
      text(frame, metaRow.x + metaRow.columns - widthOf(meta) - 1, metaRow.y, meta, frame.theme.muted, metaRow)
    }
    if (sepRow) rule(frame, sepRow.y, sepRow)

    if (imgArea && imgArea.rows > 0) {
      const img = getImage(surface)
      if (img) {
        drawImage(frame, inset(imgArea, [0, 1]), img)
      } else {
        const card = center(imgArea, Math.min(62, Math.max(24, imgArea.columns - 4)), Math.min(8, imgArea.rows))
        const inside = drawBox(frame.cells, card, {
          title: "Image QuickLook",
          style: frame.styles.style(frame.theme.border),
        })
        text(frame, inside.x + 1, inside.y, truncate(surface.error || "Unable to decode inline preview", inside.columns - 2), frame.theme.muted, inside)
        if (inside.rows > 2) {
          text(frame, inside.x + 1, inside.y + 2, "Press [o] to open on your host machine", frame.theme.primary, inside)
        }
      }
    }

    if (captionRow && surface.caption) {
      text(frame, captionRow.x + 1, captionRow.y, truncate(surface.caption, captionRow.columns - 2), frame.theme.muted, captionRow)
    }
    if (noteArea && notesRows > 0) drawNotesStrip(frame, noteArea, surface)
  }

  function drawTableSurface(frame: Frame, body: Rect, surface: TableSurface) {
    const notesRows = surface.notes.length > 0 ? Math.min(4, surface.notes.length + 1) : 0
    const showFilterBar = filterFocused || surface.filter.length > 0
    const [filterRow, sepRow, tableArea, noteArea] = split(body, "rows", [showFilterBar ? 1 : 0, showFilterBar ? 1 : 0, -1, notesRows])

    const sorted = sortTableRows(surface)
    const searchable = sorted.map((r) => r.cells.join(" \t "))
    const filter = getFilter(`table-${surface.id}`)
    filter.update(searchable, surface.filter)

    const visibleRows: { value: string; cells: string[] }[] = []
    if (surface.filter.trim().length === 0) {
      for (const r of sorted) visibleRows.push({ value: r.id, cells: r.cells })
    } else {
      for (let i = 0; i < filter.count; i++) {
        const row = sorted[filter.at(i)]
        if (row) visibleRows.push({ value: row.id, cells: row.cells })
      }
    }

    const renderFilter = () => {
      if (!showFilterBar || !filterRow) return
      text(frame, filterRow.x + 1, filterRow.y, "/", frame.theme.primary, filterRow)
      const countText = `${visibleRows.length}/${surface.rows.length}`
      const cw = widthOf(countText)
      text(frame, filterRow.x + filterRow.columns - cw - 1, filterRow.y, countText, frame.theme.muted, filterRow)
      Input.Root(
        frame,
        {
          id: `table-filter-${surface.id}`,
          label: "Filter rows",
          value: surface.filter,
          placeholder: "Filter table rows… (Esc to return)",
          onValueChange: (val) => {
            surface.filter = val
          },
          onSubmit: () => {
            filterFocused = false
            frame.focused = ""
          },
        },
        (root) =>
          Input.Field(root, {
            x: filterRow.x + 3,
            y: filterRow.y,
            columns: Math.max(8, filterRow.columns - cw - 5),
            rows: 1,
          }),
      )
      if (sepRow) rule(frame, sepRow.y, sepRow)
    }

    const renderTable = () => {
      if (!tableArea || tableArea.rows <= 0) return
      const tableInnerW = Math.max(12, tableArea.columns - 2)
      const explicitSum = surface.columns.reduce((acc, c) => acc + (c.width ?? 0), 0)
      const scale = explicitSum > tableInnerW - 10 ? (tableInnerW - 10) / explicitSum : 1
      const cols = surface.columns.map((c, idx) => ({
        label:
          surface.sortColumn === idx
            ? `${c.label} ${surface.sortDir === "asc" ? "↑" : "↓"}`
            : c.label,
        width: c.width ? Math.max(5, Math.floor(c.width * scale)) : undefined,
        align: c.align,
      }))
      if (
        visibleRows.length > 0 &&
        !visibleRows.some((r) => r.value === surface.highlightedRowId)
      ) {
        surface.highlightedRowId = visibleRows[0]!.value
      }
      Table.Root(
        frame,
        {
          id: `table-${surface.id}`,
          label: surface.title,
          columns: cols,
          rows: visibleRows,
          value: surface.selectedRowId,
          highlighted: surface.highlightedRowId,
          onHighlight: (val) => {
            surface.highlightedRowId = val
          },
          onValueChange: (val) => {
            surface.selectedRowId = val
            surface.highlightedRowId = val
            store.setToast("Row selected — press 's' to send or 'y' to copy", "info", 2000)
          },
        },
        (root) => Table.Content(root, inset(tableArea, [0, 1])),
      )
    }

    // Focus filter first while filter mode is active; otherwise focus the table immediately.
    if (filterFocused) {
      renderFilter()
      renderTable()
    } else {
      renderTable()
      renderFilter()
    }

    if (noteArea && notesRows > 0) drawNotesStrip(frame, noteArea, surface)
  }

  function drawChartSurface(frame: Frame, body: Rect, surface: ChartSurface) {
    const notesRows = surface.notes.length > 0 ? Math.min(4, surface.notes.length + 1) : 0
    const legendRows = Math.min(4, Math.max(1, surface.series.length))
    const captionRows = surface.caption ? 1 : 0
    const [legendArea, sepRow, chartArea, sparkRow, captionRow, noteArea] = split(body, "rows", [
      legendRows,
      1,
      -1,
      body.rows >= 14 && surface.series.length === 1 ? 2 : 0,
      captionRows,
      notesRows,
    ])

    if (legendArea) {
      for (let i = 0; i < Math.min(legendArea.rows, surface.series.length); i++) {
        const s = surface.series[i]!
        const color = s.color || SERIES_COLORS[i % SERIES_COLORS.length]!
        const valid = s.values.filter((v) => Number.isFinite(v))
        const min = valid.length ? Math.min(...valid) : 0
        const max = valid.length ? Math.max(...valid) : 0
        const last = valid.length ? valid[valid.length - 1]! : 0
        const unit = surface.unit ? ` ${surface.unit}` : ""
        const y = legendArea.y + i
        const x1 = text(frame, legendArea.x + 1, y, `● ${s.name}`, { fg: color as `#${string}`, bold: true }, legendArea)
        const stats = `  last ${last.toFixed(2)}${unit}  ·  min ${min.toFixed(2)}  ·  max ${max.toFixed(2)}  (${valid.length} pts)`
        text(frame, x1, y, truncate(stats, Math.max(0, legendArea.x + legendArea.columns - x1)), frame.theme.muted, legendArea)
      }
    }
    if (sepRow) rule(frame, sepRow.y, sepRow)

    if (chartArea && chartArea.rows >= 3) {
      const chart = getChart(surface.id)
      chart.draw(frame, inset(chartArea, [0, 1]), {
        series: surface.series.map((s, i) => ({
          values: s.values,
          style: { fg: (s.color || SERIES_COLORS[i % SERIES_COLORS.length]!) as `#${string}` },
        })),
        min: surface.min,
        max: surface.max,
        format: (v) => `${Number(v.toFixed(2))}${surface.unit ? surface.unit : ""}`,
      })
    }

    if (sparkRow && sparkRow.rows >= 1 && surface.series[0]) {
      drawSparkline(frame, inset(sparkRow, [0, 1]), surface.series[0].values, {
        style: { fg: (surface.series[0].color || SERIES_COLORS[0]) as `#${string}` },
      })
    }

    if (captionRow && surface.caption) {
      text(frame, captionRow.x + 1, captionRow.y, truncate(surface.caption, captionRow.columns - 2), frame.theme.muted, captionRow)
    }
    if (noteArea && notesRows > 0) drawNotesStrip(frame, noteArea, surface)
  }

  function drawLogSurface(frame: Frame, body: Rect, surface: LogSurface) {
    const notesRows = surface.notes.length > 0 ? Math.min(4, surface.notes.length + 1) : 0
    const showFilterBar = filterFocused || surface.filter.length > 0
    const [filterRow, sepRow, logArea, noteArea] = split(body, "rows", [
      showFilterBar ? 1 : 0,
      showFilterBar ? 1 : 0,
      -1,
      notesRows,
    ])

    const filter = getFilter(`log-${surface.id}`)
    filter.update(surface.lines, surface.filter)
    const count = surface.filter ? filter.count : surface.lines.length

    const renderFilter = () => {
      if (!showFilterBar || !filterRow) return
      text(frame, filterRow.x + 1, filterRow.y, "/", frame.theme.primary, filterRow)
      const countText = `${count}/${surface.lines.length} lines`
      const cw = widthOf(countText)
      text(frame, filterRow.x + filterRow.columns - cw - 1, filterRow.y, countText, frame.theme.muted, filterRow)
      Input.Root(
        frame,
        {
          id: `log-filter-${surface.id}`,
          label: "Filter log",
          value: surface.filter,
          placeholder: "Filter log lines… (Esc to return)",
          onValueChange: (val) => {
            surface.filter = val
          },
          onSubmit: () => {
            filterFocused = false
            frame.focused = ""
          },
        },
        (root) =>
          Input.Field(root, {
            x: filterRow.x + 3,
            y: filterRow.y,
            columns: Math.max(8, filterRow.columns - cw - 5),
            rows: 1,
          }),
      )
      if (sepRow) rule(frame, sepRow.y, sepRow)
    }

    const renderLog = () => {
      if (!logArea || logArea.rows <= 0) return
      ScrollArea.Root(
        frame,
        {
          id: `log-scroll-${surface.id}`,
          label: `${surface.title} log`,
          total: count,
          stickToEnd: surface.stickToEnd,
        },
        (area) =>
          ScrollArea.Viewport(area, inset(logArea, [0, 1]), (vp) => {
            const offset = vp.api.offset()
            for (let row = 0; row < vp.rect.rows && offset + row < count; row++) {
              const idx = surface.filter ? filter.at(offset + row) : offset + row
              const line = surface.lines[idx] ?? ""
              drawMatches(frame, vp.rect.x, vp.rect.y + row, line, surface.filter, 0, vp.rect)
            }
          }),
      )
    }

    if (filterFocused) {
      renderFilter()
      renderLog()
    } else {
      renderLog()
      renderFilter()
    }

    if (noteArea && notesRows > 0) drawNotesStrip(frame, noteArea, surface)
  }

  function drawAskSurface(frame: Frame, body: Rect, surface: AskSurface) {
    const pad = inset(body, [1, 2])
    if (pad.rows < 4 || pad.columns < 12) return

    const isPending = surface.answer.status === "pending"
    const badge =
      surface.answer.status === "pending"
        ? "● ACTION REQUIRED"
        : surface.answer.status === "submitted"
          ? "✓ ANSWERED"
          : "× CANCELLED"
    const badgeStyle: StyleInput =
      surface.answer.status === "pending"
        ? { fg: "#f5a623", bold: true }
        : surface.answer.status === "submitted"
          ? frame.theme.success
          : frame.theme.destructive

    const md = getMarkdown(frame)
    const contextLines = surface.context ? md.lines(surface.context, pad.columns) : []
    const maxContext = Math.min(contextLines.length, Math.max(0, Math.floor(pad.rows * 0.35)))
    const notesRows = surface.notes.length > 0 ? Math.min(4, surface.notes.length + 1) : 0

    const [badgeRow, promptRow, ctxArea, gapRow, widgetArea, noteArea] = split(pad, "rows", [
      1,
      2,
      maxContext,
      1,
      -1,
      notesRows,
    ])

    if (badgeRow) {
      text(frame, badgeRow.x, badgeRow.y, badge, badgeStyle, badgeRow)
      if (!isPending && surface.answer.status === "submitted") {
        const valText = `  → ${truncate(JSON.stringify(surface.answer.value), Math.max(8, badgeRow.columns - 20))}`
        text(frame, badgeRow.x + widthOf(badge), badgeRow.y, valText, frame.theme.heading, badgeRow)
      }
    }

    if (promptRow) {
      const promptLines = md.lines(`**${surface.prompt}**`, promptRow.columns)
      drawLines(frame, promptRow, promptLines, 0)
    }

    if (ctxArea && maxContext > 0) {
      drawLines(frame, ctxArea, contextLines, 0)
    }
    if (gapRow) rule(frame, gapRow.y, gapRow)

    if (widgetArea && widgetArea.rows > 0) {
      if (surface.mode === "select" || surface.mode === "confirm") {
        const hint = isPending
          ? "↑/↓ move · Enter submit · Esc cancel"
          : "Answered (press Enter again to update)"
        text(frame, widgetArea.x, widgetArea.y, hint, frame.theme.muted, widgetArea)
        const listRect: Rect = {
          x: widgetArea.x,
          y: widgetArea.y + 1,
          columns: widgetArea.columns,
          rows: Math.max(1, widgetArea.rows - 1),
        }
        Listbox.Root(
          frame,
          {
            id: `ask-select-${surface.id}`,
            label: surface.prompt,
            items: surface.options,
            value: surface.draftSelect,
            onHighlight: (val) => {
              surface.draftSelect = val
            },
            onValueChange: (val, details) => {
              // Human-only gate: reject any agent-sourced submission.
              if (details.source === "agent") return
              surface.draftSelect = val
              if (surface.mode === "confirm") {
                store.submitAsk(surface.id, val === "confirm")
              } else {
                store.submitAsk(surface.id, val)
              }
            },
          },
          (root) => Listbox.Content(root, listRect),
        )
      } else if (surface.mode === "multiselect") {
        const hint = "↑/↓ move · Space toggle · Enter submit · Esc cancel"
        text(frame, widgetArea.x, widgetArea.y, hint, frame.theme.muted, widgetArea)
        const listRect: Rect = {
          x: widgetArea.x,
          y: widgetArea.y + 1,
          columns: widgetArea.columns,
          rows: Math.max(1, widgetArea.rows - 1),
        }
        CheckboxGroup.Root(
          frame,
          {
            id: `ask-multi-${surface.id}`,
            label: surface.prompt,
            items: surface.options,
            value: surface.draftMulti,
            onValueChange: (vals, details) => {
              if (details.source === "agent") return
              surface.draftMulti = [...vals]
            },
            onSubmit: (vals, key) => {
              // `key` is null when an agent or imperative code calls submit(); require real human key.
              if (!key) return
              surface.draftMulti = [...vals]
              store.submitAsk(surface.id, [...vals])
            },
          },
          (root) => CheckboxGroup.Content(root, listRect),
        )
      } else {
        const hint = "Type your answer · Enter submit · Shift+Enter newline · Esc cancel"
        text(frame, widgetArea.x, widgetArea.y, hint, frame.theme.muted, widgetArea)
        const boxRect: Rect = {
          x: widgetArea.x,
          y: widgetArea.y + 1,
          columns: widgetArea.columns,
          rows: Math.max(3, Math.min(8, widgetArea.rows - 1)),
        }
        const inside = drawBox(frame.cells, boxRect, { style: frame.styles.style(frame.theme.border) })
        Textarea.Root(
          frame,
          {
            id: `ask-text-${surface.id}`,
            label: surface.prompt,
            value: surface.draftText,
            placeholder: surface.placeholder || "Type response…",
            submitShortcut: "enter",
            onValueChange: (val, details) => {
              if (details.source === "agent") return
              surface.draftText = val
            },
            onSubmit: (val, key) => {
              if (!key) return
              surface.draftText = val
              store.submitAsk(surface.id, val)
            },
          },
          (root) => Textarea.Field(root, inside),
        )
      }
    }

    if (noteArea && notesRows > 0) drawNotesStrip(frame, noteArea, surface)
  }

  function drawAppSurface(frame: Frame, body: Rect, surface: AppSurface) {
    const showStatusRow = surface.submission.status !== "idle"
    const notesRows = surface.notes.length > 0 ? Math.min(4, surface.notes.length + 1) : 0
    const [statusRow, mainArea, noteArea] = split(body, "rows", [showStatusRow ? 1 : 0, -1, notesRows])

    if (showStatusRow && statusRow) {
      const sub = surface.submission
      if (sub.status === "pending") {
        text(frame, statusRow.x + 1, statusRow.y, "● ACTION REQUIRED", { fg: "#f5a623", bold: true }, statusRow)
        text(
          frame,
          statusRow.x + 20,
          statusRow.y,
          "Interact below to submit (Esc cancels)",
          frame.theme.muted,
          statusRow,
        )
      } else if (sub.status === "submitted") {
        const badge = `✓ SUBMITTED (${sub.action})`
        const x1 = text(frame, statusRow.x + 1, statusRow.y, badge, frame.theme.success, statusRow)
        text(frame, x1 + 2, statusRow.y, "Interact and resubmit anytime", frame.theme.muted, statusRow)
      } else if (sub.status === "cancelled") {
        text(frame, statusRow.x + 1, statusRow.y, "× CANCELLED", frame.theme.destructive, statusRow)
      }
    }

    if (mainArea && mainArea.rows > 0 && mainArea.columns > 0) {
      appHost.sync(surface, mainArea.columns, mainArea.rows, true)

      if (surface.runtimeStatus === "error") {
        const card = inset(mainArea, [1, 2])
        if (card.rows >= 4 && card.columns >= 16) {
          const inner = drawBox(frame.cells, card, {
            title: `App Error · ${truncate(surface.title, 28)}`,
            style: frame.styles.style(frame.theme.destructive),
          })
          const pad = inset(inner, [0, 1])
          const errLines = wrap(surface.runtimeError || "Unknown worker error", Math.max(10, pad.columns))
          let y = pad.y
          for (const line of errLines) {
            if (y >= pad.y + pad.rows - 2) break
            text(frame, pad.x, y++, line, frame.theme.destructive, pad)
          }
          if (pad.rows >= 2) {
            text(
              frame,
              pad.x,
              pad.y + pad.rows - 1,
              truncate("Fix the module and re-push with the same --id to hot-reload.", pad.columns),
              frame.theme.muted,
              pad,
            )
          }
        }
      } else {
        const meta = appHost.getFrameMeta(surface.id)
        const slotPrefix = `app-slot:${surface.id}:`
        const viewportId = `app-viewport:${surface.id}`
        const isAppFocused =
          !noteDialogOpen &&
          !helpOpen &&
          (frame.focused === viewportId || frame.focused.startsWith(slotPrefix))

        const blitted = appHost.blit(surface.id, frame, mainArea, isAppFocused)
        if (!blitted) {
          const pad = inset(mainArea, [1, 2])
          text(frame, pad.x, pad.y, `Starting custom tui app (${surface.title})…`, frame.theme.muted, pad)
        } else if (focusedAppRev.get(surface.id) !== surface.revision) {
          focusedAppRev.set(surface.id, surface.revision)
          if (
            !noteDialogOpen &&
            !helpOpen &&
            (frame.focused === "" || frame.focused.startsWith("workspace-tabs"))
          ) {
            frame.focused =
              meta.focusables.length > 0
                ? `${slotPrefix}${meta.focused || meta.focusables[0]!}`
                : viewportId
          }
        }

        const forwardKey = (k: Key): boolean => {
          // Always keep Ctrl shortcuts responsive for bypane workspace chrome.
          if (
            matchesShortcut(k, "ctrl+e") ||
            matchesShortcut(k, "alt+n") ||
            matchesShortcut(k, "ctrl+s") ||
            matchesShortcut(k, "ctrl+w")
          ) {
            return false
          }
          if (k.name === "escape" && surface.submission.status === "pending" && !meta.hasTrap) {
            return false
          }
          if (!meta.textInputFocused && !meta.hasTrap && k.name === "char" && !k.ctrl && !k.alt) {
            const ch = k.text
            if ((ch >= "1" && ch <= "9") || ch === "[" || ch === "]" || ch === "?") {
              return false
            }
            if (!surface.captureKeys && (ch === "n" || ch === "s" || ch === "w" || ch === "g" || ch === "y" || ch === "q")) {
              return false
            }
          }
          appHost.sendKey(surface.id, k)
          return true
        }

        const trapped = frame.trapDepth > 0
        if (meta.focusables.length > 0) {
          for (const wfId of meta.focusables) {
            frame.focusables.push({
              id: `${slotPrefix}${wfId}`,
              trapped,
              keys: forwardKey,
            })
          }
          const prevWorker = lastWorkerFocus.get(surface.id) ?? ""
          if (meta.focused && meta.focused !== prevWorker) {
            // Worker moved focus internally (e.g. via mouse click): mirror to host focus slot.
            lastWorkerFocus.set(surface.id, meta.focused)
            if (!noteDialogOpen && !helpOpen && !frame.focused.startsWith("workspace-tabs")) {
              frame.focused = `${slotPrefix}${meta.focused}`
            }
          } else if (frame.focused.startsWith(slotPrefix)) {
            // Host moved focus via Tab / Shift+Tab: push to worker.
            const targetWf = frame.focused.slice(slotPrefix.length)
            if (targetWf && targetWf !== prevWorker) {
              lastWorkerFocus.set(surface.id, targetWf)
              appHost.sendFocus(surface.id, targetWf)
            }
          } else if (frame.focused === "" && meta.focused) {
            lastWorkerFocus.set(surface.id, meta.focused)
            frame.focused = `${slotPrefix}${meta.focused}`
          }
        } else {
          frame.focusables.push({
            id: viewportId,
            trapped,
            keys: forwardKey,
          })
        }

        if (frame.mouse) {
          const owner =
            meta.focusables.length > 0
              ? `${slotPrefix}${meta.focused || meta.focusables[0]!}`
              : viewportId
          frame.regions.push({
            rect: mainArea,
            owner,
            trapped,
            press: null,
            mouse: (k) => {
              if (!k.mouse) return false
              appHost.sendMouse(
                surface.id,
                {
                  ...k.mouse,
                  x: k.mouse.x - mainArea.x,
                  y: k.mouse.y - mainArea.y,
                },
                k.ctrl,
                k.alt,
                k.shift,
              )
              return true
            },
          })
        }
      }
    }

    if (noteArea && notesRows > 0) drawNotesStrip(frame, noteArea, surface)
  }

  function openNote(frame: Frame) {
    noteDraft = ""
    noteDialogOpen = true
    frame.focused = ""
  }

  function drawPhuxActions(frame: Frame, rect: Rect, active: Surface) {
    const width = Math.floor((rect.columns - 3) / 2)
    const actions = [
      { title: "+ Note", run: () => openNote(frame) },
      { title: active.origin?.phux ? "Paste to origin" : "Copy feedback", run: () => triggerSendFeedback(frame, active) },
    ]
    actions.forEach(({ title, run }, index) => {
      const hit = { x: rect.x + 1 + index * (width + 1), y: rect.y + 1, columns: width, rows: 2 }
      const label = truncate(title, width)
      text(frame, hit.x + Math.floor((width - label.length) / 2), hit.y, label, frame.theme.primary, hit)
      if (frame.mouse) {
        frame.regions.push({ rect: hit, owner: frame.owner, trapped: frame.trapDepth > 0, press: run, mouse: null })
      }
    })
  }

  function drawFooter(frame: Frame, rect: Rect, active: Surface | undefined) {
    rule(frame, rect.y, rect)
    const actions = active?.origin?.mux === "phux" && rect.rows >= 4
    if (actions && active) drawPhuxActions(frame, rect, active)
    const barY = rect.y + (actions ? 3 : 1)
    if (barY >= rect.y + rect.rows) return

    const now = Date.now()
    if (store.toast && store.toast.until > now) {
      const style =
        store.toast.tone === "success"
          ? frame.theme.success
          : store.toast.tone === "error"
            ? frame.theme.destructive
            : frame.theme.primary
      text(frame, rect.x + 1, barY, truncate(store.toast.text, rect.columns - 2), style, rect)
      return
    }

    const hints: string[] = []
    if (!active) {
      hints.push("d demo", "? help", "q quit")
    } else {
      if ((active.kind === "markdown" || active.kind === "file") && active.selection?.text) {
        hints.push("n comment selection", "y copy", "Esc clear")
      } else {
        if (store.surfaces.length > 1) hints.push(`1-${Math.min(9, store.surfaces.length)} tabs`)
        if (active.kind === "table" || active.kind === "log" || active.kind === "activity") hints.push("/ filter")
        if (active.kind === "activity") hints.push("v view", "Space expand", "Enter open")
        if (active.kind === "table") hints.push("r sort", "y copy")
        if (active.kind === "file" || active.kind === "image") hints.push("o open")
        if (active.kind === "markdown" && active.checklist.length > 0) hints.push("Tab checks")
        if (active.kind === "markdown" || (active.kind === "file" && !active.binary)) hints.push("drag select")
        if (active.kind === "ui") hints.push(...uiFooterHints(active.root))
        if (active.kind === "app" && active.hints && active.hints.length > 0) hints.push(...active.hints)
        if (active.kind === "app" && active.captureKeys) {
          hints.push("Ctrl+E note", "Ctrl+S send", "Ctrl+W close", "?")
        } else {
          hints.push("n note", "s send")
          if (active.origin?.paneId && active.origin.mux !== "phux") hints.push("g origin")
          hints.push("w close", "?")
        }
      }
    }
    text(frame, rect.x + 1, barY, truncate(hints.join(" · "), rect.columns - 2), frame.theme.muted, rect)
  }

  function drawOverlays(frame: Frame) {
    if (noteDialogOpen) {
      const active = store.activeSurface()
      const noteCtx = active ? captureNoteContext(active) : undefined
      const dialogRect = center(frame.rect, Math.min(60, Math.max(28, frame.rect.columns - 6)), noteCtx ? 8 : 7)
      Dialog.Root(
        frame,
        {
          id: "note-dialog",
          label: "Add note",
          title: `Note on ${active ? truncate(active.title, 26) : "surface"}`,
          open: noteDialogOpen,
          onOpenChange: (open) => {
            noteDialogOpen = open
          },
        },
        (dlg) =>
          Dialog.Content(dlg, dialogRect, (content) => {
            const inner = inset(content.rect, [0, 1])
            const canAutoSend = Boolean(active && (active.origin?.paneId || hooks.onSendFeedback))
            text(
              frame,
              inner.x,
              inner.y,
              canAutoSend
                ? "Leave feedback for the agent (Enter sends · Esc closes):"
                : "Leave feedback for the agent (Enter saves · Esc closes):",
              frame.theme.muted,
              inner,
            )
            if (noteCtx) {
              const prefixEnd = text(frame, inner.x, inner.y + 1, "Scope: ", frame.theme.primary, inner)
              text(
                frame,
                prefixEnd,
                inner.y + 1,
                truncate(noteCtx, Math.max(6, inner.columns - 7)),
                frame.theme.code,
                inner,
              )
            }
            Input.Root(
              frame,
              {
                id: "note-input",
                label: "Note text",
                value: noteDraft,
                placeholder: "e.g. skip step 3, check p99 spike…",
                onValueChange: (val) => {
                  noteDraft = val
                },
                onSubmit: (val) => {
                  const created = active ? store.addNote(active.id, val) : null
                  if (active && created) {
                    if (active.origin?.paneId || hooks.onSendFeedback) {
                      triggerSendFeedback(frame, active, created)
                    } else {
                      store.setToast("Note saved (press 's' to copy)", "success")
                    }
                    clearSelection(active)
                  }
                  noteDraft = ""
                  noteDialogOpen = false
                },
              },
              (root) =>
                Input.Field(root, {
                  x: inner.x,
                  y: inner.y + (noteCtx ? 3 : 2),
                  columns: Math.max(8, inner.columns),
                  rows: 1,
                }),
            )
          }),
      )
    }

    if (helpOpen) {
      const helpRect = center(frame.rect, Math.min(64, Math.max(34, frame.rect.columns - 6)), Math.min(18, frame.rect.rows - 2))
      Dialog.Root(
        frame,
        {
          id: "help-dialog",
          label: "Keyboard shortcuts",
          title: "bypane · Shortcuts",
          open: helpOpen,
          onOpenChange: (open) => {
            helpOpen = open
          },
        },
        (dlg) =>
          Dialog.Content(dlg, helpRect, (content) => {
            const inner = inset(content.rect, [0, 1])
            const rows: [string, string][] = [
              ["1–9 / [ / ]", "Switch surfaces (or click tabs)"],
              ["Tab", "Cycle focus (body / checklist / filter / tabs)"],
              ["/  or  Ctrl+F", "Filter table, log, or activity live"],
              ["v / Space / Enter", "Activity: switch view, expand group, open file"],
              ["r", "Cycle sort column / direction (tables)"],
              ["n  or  Ctrl+E", "Attach a note to the active surface"],
              ["s  or  Ctrl+S", "Push structured feedback back to agent pane"],
              ["o  or  Ctrl+O", "Open file/image on host (rex open / open)"],
              ["g", "Jump to origin on supported multiplexers"],
              ["y", "Copy selected row / path / feedback to clipboard"],
              ["w  or  Ctrl+W", "Close active surface tab"],
              ["d", "Load interactive demo workspace"],
              ["? / Esc", "Toggle / close dialogs"],
            ]
            for (let i = 0; i < rows.length && i < inner.rows; i++) {
              const [k, desc] = rows[i]!
              text(frame, inner.x, inner.y + i, k, frame.theme.primary, inner)
              text(frame, inner.x + 16, inner.y + i, truncate(desc, Math.max(8, inner.columns - 16)), frame.theme.muted, inner)
            }
          }),
      )
    }
  }

  function view(frame: Frame) {
    lastFrame = frame
    const active = store.activeSurface()
    appHost.reconcile(active?.id ?? "")
    const headerRows = store.surfaces.length > 0 ? 3 : 2
    const footerRows = active?.origin?.mux === "phux" && frame.rect.rows >= 14 && frame.rect.columns >= 20 ? 4 : 2
    const [headerRect, bodyRect, footerRect] = split(frame.rect, "rows", [headerRows, -1, footerRows])

    if (headerRect) drawHeader(frame, headerRect, active)

    // Draw the active surface BEFORE Tabs.List so default keyboard focus lands immediately on the content/ask widget!
    if (bodyRect && bodyRect.rows > 0) {
      if (!active) {
        drawEmptyState(frame, bodyRect)
      } else if (active.kind === "markdown") {
        drawMarkdownSurface(frame, bodyRect, active)
      } else if (active.kind === "file") {
        drawFileSurface(frame, bodyRect, active)
      } else if (active.kind === "image") {
        drawImageSurface(frame, bodyRect, active)
      } else if (active.kind === "table") {
        drawTableSurface(frame, bodyRect, active)
      } else if (active.kind === "chart") {
        drawChartSurface(frame, bodyRect, active)
      } else if (active.kind === "log") {
        drawLogSurface(frame, bodyRect, active)
      } else if (active.kind === "ask") {
        drawAskSurface(frame, bodyRect, active)
      } else if (active.kind === "ui") {
        drawUiSurface(frame, bodyRect, active, store, {
          charts: chartCache,
          canvases: canvasCache,
          getMarkdown,
          drawNotesStrip,
          onUiSubmit: (f, surface) => {
            if (surface.origin?.paneId || hooks.onSendFeedback) {
              triggerSendFeedback(f, surface)
            }
          },
        })
      } else if (active.kind === "app") {
        drawAppSurface(frame, bodyRect, active)
      } else if (active.kind === "activity") {
        drawActivitySurface(frame, bodyRect, active, store, {
          filterFocused,
          onExitFilter: () => {
            filterFocused = false
          },
          drawNotesStrip,
          rule,
        })
      }
    }

    if (headerRect) drawTabsBar(frame, headerRect)
    if (footerRect) drawFooter(frame, footerRect, active)
    drawOverlays(frame)
  }

  function triggerSendFeedback(frame: Frame, active: Surface, singleNote?: SurfaceNote) {
    const summary = formatFeedbackSummary(active, singleNote ? { singleNote } : undefined)
    const res = hooks.onSendFeedback
      ? hooks.onSendFeedback(active, summary)
      : sendToOriginPane(active.origin, summary)
    if (res.ok) {
      const now = Date.now()
      if (singleNote) {
        singleNote.sentAt = now
      } else {
        for (const n of active.notes) {
          if (n.sentAt === undefined) n.sentAt = now
        }
      }
      store.setToast(
        res.via === "phux paste" ? "Pasted in origin · not submitted"
          : singleNote ? `Sent note via ${res.via}` : `Sent feedback via ${res.via}`,
        "success",
      )
    } else {
      frame.copy(summary)
      store.setToast(
        active.origin?.mux === "phux" && active.origin.phux
          ? "Paste not confirmed · feedback copied"
          : "Copied feedback to clipboard (no mux origin pane)",
        "info",
      )
    }
  }

  function triggerOpenExternal(active: Surface) {
    let targetPath: string | undefined
    let targetTitle = active.title
    if (active.kind === "file" || active.kind === "image") {
      targetPath = active.path
    } else if (active.kind === "activity") {
      const { entry } = findHighlightedActivityEntry(active)
      targetPath = entry?.file?.path ?? entry?.child?.path ?? entry?.row?.path
      if (targetPath) targetTitle = entry?.file?.displayPath ?? entry?.child?.displayPath ?? targetPath
    }
    if (!targetPath) {
      store.setToast("Select a file, image, or file activity item to open externally", "info")
      return
    }
    const res = hooks.onOpenExternal ? hooks.onOpenExternal(targetPath) : openExternally(targetPath)
    if (res.ok) {
      store.setToast(`Opened via ${res.via}: ${targetTitle}`, "success")
    } else {
      store.setToast(`Open failed: ${res.error ?? "unknown error"}`, "error")
    }
  }

  function keys(key: Key, frame: Frame): boolean {
    const active = store.activeSurface()

    // Escape exits filter bar or cancels a pending ask if nothing else trapped it.
    if (key.name === "escape") {
      if (filterFocused) {
        filterFocused = false
        frame.focused = ""
        return true
      }
      if (active && (active.kind === "markdown" || active.kind === "file") && active.selection) {
        clearSelection(active)
        return true
      }
      if (active && active.kind === "ask" && active.answer.status === "pending") {
        store.cancelAsk(active.id)
        return true
      }
      if (active && active.kind === "ui" && active.submission.status === "pending") {
        store.cancelUi(active.id)
        return true
      }
      if (active && active.kind === "app" && active.submission.status === "pending") {
        store.cancelApp(active.id)
        return true
      }
      return false
    }

    // Ctrl shortcuts work reliably even from inside Lists / Tables (never collide with typeahead or Ctrl+N/P nav).
    if ((matchesShortcut(key, "ctrl+e") || matchesShortcut(key, "alt+n")) && active) {
      noteDraft = ""
      noteDialogOpen = true
      frame.focused = ""
      return true
    }
    if (matchesShortcut(key, "ctrl+s") && active) {
      triggerSendFeedback(frame, active)
      return true
    }
    if (matchesShortcut(key, "ctrl+o") && active) {
      triggerOpenExternal(active)
      return true
    }
    if (matchesShortcut(key, "ctrl+w") && active) {
      store.close(active.id)
      filterFocused = false
      frame.focused = ""
      return true
    }
    if (matchesShortcut(key, "ctrl+f") && active && (active.kind === "table" || active.kind === "log" || active.kind === "activity")) {
      filterFocused = true
      frame.focused = ""
      return true
    }

    if (key.name !== "char" || key.ctrl || key.alt) {
      return false
    }

    const ch = key.text
    if (ch === "?") {
      helpOpen = !helpOpen
      return true
    }
    if (ch === "[") {
      filterFocused = false
      return store.focusDelta(-1)
    }
    if (ch === "]") {
      filterFocused = false
      return store.focusDelta(1)
    }
    if (ch >= "1" && ch <= "9") {
      const idx = Number(ch) - 1
      if (idx < store.surfaces.length) {
        filterFocused = false
        return store.focusIndex(idx)
      }
    }
    if (ch === "/" && active && (active.kind === "table" || active.kind === "log" || active.kind === "activity")) {
      filterFocused = true
      frame.focused = ""
      return true
    }
    if (ch === "n" && active) {
      openNote(frame)
      return true
    }
    if (ch === "s" && active) {
      triggerSendFeedback(frame, active)
      return true
    }
    if (ch === "o" && active) {
      triggerOpenExternal(active)
      return true
    }
    if (ch === "g" && active?.origin?.paneId) {
      const res = hooks.onFocusOrigin ? hooks.onFocusOrigin(active) : focusOriginPane(active.origin)
      store.setToast(res.ok ? `Focused origin via ${res.via}` : `Focus failed: ${res.error}`, res.ok ? "info" : "error")
      return true
    }
    if (ch === "y" && active) {
      if ((active.kind === "markdown" || active.kind === "file") && active.selection?.text) {
        frame.copy(active.selection.text)
        store.setToast("Copied selected fragment to clipboard", "success", 1800)
        return true
      }
      const activityPath =
        active.kind === "activity"
          ? (() => {
              const { entry } = findHighlightedActivityEntry(active)
              return entry?.file?.path ?? entry?.child?.path ?? entry?.row?.path
            })()
          : undefined
      const textToCopy =
        active.kind === "file" || active.kind === "image"
          ? active.path
          : activityPath ?? formatFeedbackSummary(active, { includeAllNotes: true })
      frame.copy(textToCopy)
      store.setToast("Copied to clipboard", "success", 1800)
      return true
    }
    if (ch === "r" && active?.kind === "table" && active.columns.length > 0) {
      if (active.sortColumn < 0) {
        active.sortColumn = 0
        active.sortDir = "asc"
      } else if (active.sortDir === "asc") {
        active.sortDir = "desc"
      } else {
        active.sortColumn = (active.sortColumn + 1) % active.columns.length
        active.sortDir = "asc"
      }
      const col = active.columns[active.sortColumn]
      store.setToast(`Sorted by ${col?.label ?? ""} (${active.sortDir})`, "info", 1600)
      return true
    }
    if (ch === "v" && active?.kind === "activity") {
      const nextMode = cycleActivityViewMode(active)
      store.setToast(`Activity view: ${nextMode}`, "info", 1400)
      return true
    }
    if (ch === "e" && active?.kind === "activity") {
      const expanded = toggleActivityExpandAll(active)
      store.setToast(expanded ? "Expanded all groups" : "Collapsed all groups", "info", 1400)
      return true
    }
    if (ch === "w" && active) {
      store.close(active.id)
      filterFocused = false
      return true
    }
    if (ch === "d" && store.surfaces.length === 0) {
      loadDemoSurfaces(store)
      store.setToast("Loaded demo workspace", "success", 2000)
      return true
    }
    if (ch === "q" && key.alone) {
      hooks.onQuit?.()
      return true
    }

    return false
  }

  function allowAgentStep(step: AgentAction): boolean {
    // Strictly prevent agents from answering or submitting human-only gates or editing human notes.
    if (step.ref.startsWith("ask-")) {
      return step.action === "highlight" || step.action === "focus"
    }
    if (step.ref.startsWith("ui-submit-")) {
      return step.action === "focus"
    }
    if (step.ref.startsWith("note-") || step.component === "dialog") {
      return false
    }
    // Also block untargeted key presses/typing while a pending ask, ui, or app gate is active.
    const active = store.activeSurface()
    if (
      active?.kind === "app" &&
      active.submission.status === "pending" &&
      (!step.ref || step.ref.startsWith("app-slot:") || step.ref.startsWith("app-viewport:"))
    ) {
      return false
    }
    if (
      !step.ref &&
      ((active?.kind === "ask" && active.answer.status === "pending") ||
        (active?.kind === "ui" && active.submission.status === "pending"))
    ) {
      return false
    }
    return true
  }

  function dispose() {
    unsubscribeStore()
    appHost.disposeAll()
  }

  return { view, keys, allowAgentStep, dispose }
}

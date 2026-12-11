import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, join } from "node:path"
import { fileURLToPath } from "node:url"
import { confirm, multiselect, select, spinner } from "tui/prompt"
import { type BypaneConfig, configPath, loadConfig, saveConfig, type SplitDirection } from "./config.ts"
import {
  discoverHookTargets,
  type HookInstallResult,
  installHookTarget,
  removeHookTarget,
} from "./hooks.ts"
import {
  discoverMcpTargets,
  installMcpTarget,
  type McpCommandSpec,
  type McpInstallResult,
  removeMcpTarget,
} from "./mcp-register.ts"
import { canAutoDock, detectHerdrIdentity, detectRexIdentity, detectTmuxWindow, isGhosttyHost } from "./multiplexer.ts"
import { isPhuxPane } from "./phux.ts"
import {
  BYPANE_SKILL_MD,
  discoverSkillTargets,
  installSkillTo,
  removeSkillFrom,
} from "./skill.ts"
import { bypaneTheme } from "./ui.ts"

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  accent: "\x1b[38;2;122;162;255m",
  green: "\x1b[38;2;95;215;135m",
  amber: "\x1b[38;2;245;166;35m",
}

function styled(code: string, text: string): string {
  return process.stdout.isTTY ? `${code}${text}${ANSI.reset}` : text
}

function isBypaneOnPath(): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", ["bypane"], {
      stdio: "ignore",
      timeout: 1500,
    })
    return true
  } catch {
    return false
  }
}

export interface CliInstallResult {
  status: "already_installed" | "installed" | "skipped" | "failed"
  via?: string
  path?: string
  pathMissing?: boolean
  error?: string
}

const NPM_PACKAGE = "@bypane/cli"

export function installBypanePermanently(overrideHome?: string): CliInstallResult {
  if (isBypaneOnPath()) {
    return { status: "already_installed" }
  }
  // When running directly from a local TypeScript checkout during dev/tests, skip registry install.
  if (import.meta.url.endsWith(".ts")) {
    return { status: "skipped", via: "dev-source" }
  }

  // 1. Try standard global npm install first.
  try {
    execFileSync("npm", ["install", "-g", NPM_PACKAGE, "--no-audit", "--no-fund"], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 45_000,
    })
    if (isBypaneOnPath()) {
      return { status: "installed", via: `npm install -g ${NPM_PACKAGE}` }
    }
  } catch {
    // Fall through to user-local prefix install (handles root-owned global npm / EACCES cleanly).
  }

  // 2. Durable user-local fallback (~/.local/share/bypane -> ~/.local/bin/bypane).
  const home = overrideHome || process.env.HOME || homedir()
  const prefix = join(home, ".local", "share", "bypane")
  const binDir = join(home, ".local", "bin")
  const binLink = join(binDir, "bypane")
  const targetBin = join(prefix, "node_modules", ".bin", "bypane")

  try {
    mkdirSync(prefix, { recursive: true })
    execFileSync("npm", ["install", "--prefix", prefix, NPM_PACKAGE, "--no-audit", "--no-fund"], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 45_000,
    })
    if (!existsSync(targetBin)) {
      return { status: "failed", error: `Installed prefix missing ${targetBin}` }
    }
    mkdirSync(binDir, { recursive: true })
    try {
      lstatSync(binLink)
      unlinkSync(binLink)
    } catch {
      // No existing file/symlink.
    }
    symlinkSync(targetBin, binLink)
    const pathEntries = (process.env.PATH || "").split(delimiter)
    const pathMissing = !pathEntries.includes(binDir)
    return { status: "installed", via: binLink, path: binLink, pathMissing }
  } catch (err) {
    return { status: "failed", error: (err as Error).message }
  }
}

export function mcpCommandSpec(cliAvailable: boolean): McpCommandSpec {
  const isTs = import.meta.url.endsWith(".ts")
  if (cliAvailable) {
    return { command: "bypane", args: ["mcp"], shell: "bypane mcp", viaNpx: false }
  }
  if (!isTs) {
    return {
      command: "npx",
      args: ["-y", NPM_PACKAGE, "mcp"],
      shell: `npx -y ${NPM_PACKAGE} mcp`,
      viaNpx: true,
    }
  }
  const cliPath = fileURLToPath(new URL("./cli.ts", import.meta.url))
  return { command: "node", args: [cliPath, "mcp"], shell: `node ${cliPath} mcp`, viaNpx: false }
}

export interface SetupOptions {
  yes?: boolean
  skipInstall?: boolean
  skipHooks?: boolean
  overrideHome?: string
  installCli?: () => CliInstallResult
  onLaunchDemo?: () => Promise<void>
  writeOut?: (text: string) => void
}

export async function runSetupWizard(options: SetupOptions = {}): Promise<void> {
  const out = options.writeOut ?? ((s: string) => process.stdout.write(s))
  const existingConfig = loadConfig(options.overrideHome)
  const targets = discoverSkillTargets(options.overrideHome)
  const mcpTargets = discoverMcpTargets(options.overrideHome)
  const detectedMcpTargets = mcpTargets.filter((t) => t.detected)
  const hookTargets = discoverHookTargets(options.overrideHome)
  const detectedHookTargets = hookTargets.filter((t) => t.detected)
  const phux = isPhuxPane()
  const herdr = !phux && detectHerdrIdentity()
  const rex = !phux && detectRexIdentity()
  const tmux = !phux && detectTmuxWindow()

  const envParts: string[] = []
  if (phux) envParts.push("phux")
  else if (herdr) envParts.push("Herdr")
  else if (rex) envParts.push("Rex")
  else if (tmux) envParts.push("tmux")
  else if (isGhosttyHost()) envParts.push("Ghostty splits")
  else envParts.push("standalone terminal")
  if (process.env.TERM === "xterm-ghostty") envParts.push("Ghostty graphics")
  else if (process.env.TERM === "xterm-kitty") envParts.push("Kitty graphics")
  const detectedHarnesses = targets.filter((t) => t.detected && t.id !== "project").map((t) => t.id)
  if (detectedHarnesses.length > 0) envParts.push(`skill dirs: ${detectedHarnesses.join(", ")}`)
  if (detectedMcpTargets.length > 0) {
    envParts.push(`MCP: ${detectedMcpTargets.map((t) => t.id).join(", ")}`)
  }
  if (detectedHookTargets.length > 0) {
    envParts.push(`hooks: ${detectedHookTargets.map((t) => t.id).join(", ")}`)
  }

  out("\n")
  out(`${styled(ANSI.accent + ANSI.bold, "◈ bypane setup")}\n`)
  out(`${styled(ANSI.dim, `  Detected: ${envParts.join(" · ")}`)}\n\n`)

  let chosenSkillIds: string[]
  let chosenMcpIds: string[]
  let chosenHookIds: string[]
  let layoutChoice: string
  let showMcpSnippet: boolean
  let launchDemo = false

  const wizardTargets = targets.filter((t) => t.id !== "project")

  if (options.yes || !process.stdin.isTTY) {
    chosenSkillIds = wizardTargets
      .filter((t) => t.detected || t.id === "agents")
      .map((t) => t.id)
    chosenMcpIds = detectedMcpTargets.map((t) => t.id)
    chosenHookIds = options.skipHooks ? [] : detectedHookTargets.map((t) => t.id)
    layoutChoice = `${existingConfig.splitDirection}:${existingConfig.splitRatio}`
    showMcpSnippet = chosenMcpIds.length === 0
  } else {
    const defaultSkills = wizardTargets.map((t) => t.id)

    const pickedSkills = await multiselect({
      theme: bypaneTheme,
      message: "Install bypane agent skill?",
      items: wizardTargets.map((t) => ({
        value: t.id,
        label: t.installed ? `${t.label} [installed]` : t.label,
      })),
      defaultValues: defaultSkills,
    })
    if (pickedSkills === null) {
      process.stdout.write(`${styled(ANSI.dim, "Setup cancelled.")}\n`)
      return
    }
    chosenSkillIds = [...pickedSkills]

    if (detectedMcpTargets.length > 0) {
      const pickedMcp = await multiselect({
        theme: bypaneTheme,
        message: "Register bypane MCP server in detected agents? (recommended so agents see bypane_* tools directly)",
        items: detectedMcpTargets.map((t) => ({
          value: t.id,
          label: t.installed ? `${t.label} [registered]` : t.label,
        })),
        defaultValues: detectedMcpTargets.map((t) => t.id),
      })
      if (pickedMcp === null) {
        process.stdout.write(`${styled(ANSI.dim, "Setup cancelled.")}\n`)
        return
      }
      chosenMcpIds = [...pickedMcp]
      showMcpSnippet = false
    } else {
      chosenMcpIds = []
      const wantMcp = await confirm({
        theme: bypaneTheme,
        message: "Show manual MCP config snippet?",
        defaultValue: true,
      })
      if (wantMcp === null) {
        process.stdout.write(`${styled(ANSI.dim, "Setup cancelled.")}\n`)
        return
      }
      showMcpSnippet = wantMcp
    }

    if (!options.skipHooks && detectedHookTargets.length > 0) {
      const pickedHooks = await multiselect({
        theme: bypaneTheme,
        message: "Install zero-token Activity Log hooks? (other harnesses fall back to agent-pushed automatically)",
        items: detectedHookTargets.map((t) => ({
          value: t.id,
          label: t.installed ? `${t.label} [installed]` : t.label,
        })),
        defaultValues: detectedHookTargets.map((t) => t.id),
      })
      if (pickedHooks === null) {
        process.stdout.write(`${styled(ANSI.dim, "Setup cancelled.")}\n`)
        return
      }
      chosenHookIds = [...pickedHooks]
    } else {
      chosenHookIds = []
    }

    const currentLayout = existingConfig.autoDock
      ? `${existingConfig.splitDirection}:${existingConfig.splitRatio}`
      : "manual"
    const layoutItems = [
      { value: "right:44", label: "Auto-dock on the right (44% width, keep focus on chat)" },
      { value: "right:50", label: "Auto-dock on the right (50% split, keep focus on chat)" },
      ...(!phux ? [{ value: "left:42", label: "Auto-dock on the left (42% width, keep focus on chat)" }] : []),
      { value: "below:38", label: "Auto-dock below (38% height, keep focus on chat)" },
      { value: "manual", label: "Manual only (never auto-split; I'll run `bypane` myself)" },
    ]
    const defaultLayout = layoutItems.some((i) => i.value === currentLayout)
      ? currentLayout
      : "right:44"

    const pickedLayout = await select({
      theme: bypaneTheme,
      message: "Companion pane auto-dock layout:",
      items: layoutItems,
      defaultValue: defaultLayout,
    })
    if (pickedLayout === null) {
      process.stdout.write(`${styled(ANSI.dim, "Setup cancelled.")}\n`)
      return
    }
    layoutChoice = pickedLayout
  }

  let nextConfig: BypaneConfig
  if (layoutChoice === "manual") {
    nextConfig = { ...existingConfig, autoDock: false }
  } else {
    const [dirRaw, ratioRaw] = layoutChoice.split(":")
    const dir = (dirRaw as SplitDirection) || "right"
    const ratio = Number(ratioRaw) || 44
    nextConfig = { ...existingConfig, autoDock: true, splitDirection: dir, splitRatio: ratio }
  }

  const spin = process.stdout.isTTY
    ? spinner({ theme: bypaneTheme, message: "Setting up bypane…" })
    : null

  let installRes: CliInstallResult = { status: "skipped" }
  if (!options.skipInstall) {
    spin?.update("Installing bypane command on PATH…")
    installRes = options.installCli
      ? options.installCli()
      : installBypanePermanently(options.overrideHome)
  }

  spin?.update("Saving bypane configuration…")
  const savedConfigPath = saveConfig(nextConfig, options.overrideHome)
  const installedPaths: { path: string; status: string }[] = []

  for (const id of chosenSkillIds) {
    const target = targets.find((t) => t.id === id)
    if (!target) continue
    spin?.update(`Installing skill to ${target.path}…`)
    installedPaths.push(installSkillTo(target.path))
  }

  const cliAvailable =
    installRes.status === "installed" ||
    installRes.status === "already_installed" ||
    isBypaneOnPath()
  const mcp = mcpCommandSpec(cliAvailable)
  const mcpResults: McpInstallResult[] = []

  for (const id of chosenMcpIds) {
    const target = mcpTargets.find((t) => t.id === id)
    if (!target) continue
    spin?.update(`Registering MCP server in ${target.id}…`)
    mcpResults.push(installMcpTarget(target, mcp, options.overrideHome))
  }

  const hookResults: HookInstallResult[] = []
  for (const id of chosenHookIds) {
    const target = hookTargets.find((t) => t.id === id)
    if (!target) continue
    spin?.update(`Installing activity hooks for ${target.id}…`)
    hookResults.push(installHookTarget(target, mcp))
  }

  spin?.stop("bypane configured")

  out("\n")
  if (installRes.status === "installed") {
    out(`  ${styled(ANSI.green, "✓")} CLI installed permanently (${installRes.via})\n`)
    if (installRes.pathMissing) {
      out(
        `    ${styled(ANSI.amber, "Note: add ~/.local/bin to your PATH to run `bypane` directly.")}\n`,
      )
    }
  } else if (installRes.status === "already_installed") {
    out(`  ${styled(ANSI.green, "✓")} CLI ready on PATH (\`bypane\`)\n`)
  } else if (installRes.status === "failed") {
    out(
      `  ${styled(ANSI.amber, "!")} Could not install \`bypane\` globally (${installRes.error ?? "offline"}) — falling back to \`npx -y ${NPM_PACKAGE}\`\n`,
    )
  }
  out(`  ${styled(ANSI.green, "✓")} Config saved: ${savedConfigPath}\n`)
  out(
    `    ${styled(ANSI.dim, nextConfig.autoDock ? `auto-dock: ${nextConfig.splitDirection} (${nextConfig.splitRatio}%)` : "auto-dock: manual")}\n`,
  )

  if (installedPaths.length > 0) {
    for (const item of installedPaths) {
      out(`  ${styled(ANSI.green, "✓")} Skill ${item.status}: ${item.path}\n`)
    }
  } else {
    out(`  ${styled(ANSI.dim, "·")} No skill files installed (run \`bypane skill setup\` anytime)\n`)
  }

  if (mcpResults.length > 0) {
    for (const r of mcpResults) {
      if (r.status === "failed") {
        out(`  ${styled(ANSI.amber, "!")} MCP registration failed (${r.id}): ${r.error ?? "unknown error"}\n`)
      } else {
        out(`  ${styled(ANSI.green, "✓")} MCP ${r.status} (${r.id}): ${r.via}\n`)
      }
    }
  }

  if (hookResults.length > 0) {
    for (const r of hookResults) {
      if (r.status === "failed") {
        out(`  ${styled(ANSI.amber, "!")} Activity hook failed (${r.id}): ${r.error ?? "unknown error"}\n`)
      } else {
        out(`  ${styled(ANSI.green, "✓")} Activity hooks ${r.status} (${r.id}): ${r.via}\n`)
      }
    }
  } else if (detectedHookTargets.length > 0) {
    out(`  ${styled(ANSI.dim, "·")} Activity hooks skipped (agent-pushed mode active; run \`bypane hooks setup\` anytime)\n`)
  }

  if (showMcpSnippet) {
    out("\n")
    out(`${styled(ANSI.bold, "MCP registration:")}\n`)
    out(`  ${styled(ANSI.dim, "# Claude Code / Codex / Antigravity")}\n`)
    out(`  bypane mcp setup\n`)
    out(`  ${styled(ANSI.dim, "# Generic JSON")}\n`)
    out(
      `  ${JSON.stringify({ mcpServers: { bypane: { command: mcp.command, args: mcp.args } } })}\n`,
    )
  }

  if (!options.yes && process.stdin.isTTY && canAutoDock() && options.onLaunchDemo) {
    out("\n")
    const tryDemo = await confirm({
      theme: bypaneTheme,
      message: "Open a live demo pane right now to test it?",
      defaultValue: true,
    })
    launchDemo = tryDemo === true
  }

  if (launchDemo && options.onLaunchDemo) {
    await options.onLaunchDemo()
  } else {
    out("\n")
    out(
      `${styled(ANSI.dim, "Next: run `bypane --demo` (or `bypane demo` inside phux/Rex/Herdr/tmux/Ghostty) to see all surfaces live.")}\n`,
    )
  }
}

export function runSkillSubcommand(
  sub: string | undefined,
  flags: Record<string, string | boolean | string[]>,
  overrideHome?: string,
): number {
  const action = sub || "status"
  const targets = discoverSkillTargets(overrideHome)

  if (action === "show") {
    process.stdout.write(BYPANE_SKILL_MD)
    return 0
  }

  if (action === "status") {
    process.stdout.write("bypane skill status:\n")
    for (const t of targets) {
      const state = t.installed
        ? t.managed
          ? "installed (managed)"
          : "installed (custom)"
        : "not installed"
      process.stdout.write(`  ${t.id.padEnd(8)} ${state.padEnd(20)} ${t.path}\n`)
    }
    return 0
  }

  if (action === "setup" || action === "install") {
    const requested = typeof flags.target === "string" ? flags.target : "all"
    const list = requested === "all"
      ? targets.filter((t) => t.id !== "project" && (t.detected || t.installed || t.id === "agents"))
      : targets.filter((t) => t.id === requested)
    if (list.length === 0) {
      process.stderr.write(`Unknown skill target "${requested}". Use: agents, claude, codex, project, or all.\n`)
      return 1
    }
    for (const t of list) {
      const res = installSkillTo(t.path)
      process.stdout.write(`bypane skill ${res.status}: ${res.path}\n`)
    }
    return 0
  }

  if (action === "remove" || action === "uninstall") {
    const force = Boolean(flags.force)
    const requested = typeof flags.target === "string" ? flags.target : "all"
    const list = requested === "all" ? targets : targets.filter((t) => t.id === requested)
    let removedAny = false
    for (const t of list) {
      const res = removeSkillFrom(t.path, force)
      if (res.status === "removed") {
        removedAny = true
        process.stdout.write(`Removed: ${res.path}\n`)
      } else if (res.status === "unmanaged") {
        process.stderr.write(`Skipped unmanaged skill (pass --force to remove): ${res.path}\n`)
      }
    }
    if (!removedAny) {
      process.stdout.write("No managed bypane skill installations found.\n")
    }
    return 0
  }

  process.stderr.write("Usage: bypane skill <setup|show|status|remove> [--target agents|claude|codex|project|all] [--force]\n")
  return 1
}

export function runMcpSubcommand(
  sub: string,
  flags: Record<string, string | boolean | string[]>,
  overrideHome?: string,
): number {
  const targets = discoverMcpTargets(overrideHome)

  if (sub === "status") {
    process.stdout.write("bypane mcp status:\n")
    for (const t of targets) {
      const state = t.installed ? "registered" : t.detected ? "not registered" : "not detected"
      process.stdout.write(`  ${t.id.padEnd(10)} ${state.padEnd(16)} ${t.configPath}\n`)
    }
    return 0
  }

  if (sub === "setup" || sub === "install") {
    const requested = typeof flags.target === "string" ? flags.target : "all"
    const list =
      requested === "all"
        ? targets.filter((t) => t.detected)
        : targets.filter((t) => t.id === requested)
    if (list.length === 0) {
      if (requested === "all") {
        process.stdout.write("No supported agent MCP configs detected (claude, codex, agy, opencode, cursor).\n")
        return 0
      }
      process.stderr.write(
        `Unknown MCP target "${requested}". Use: claude, codex, agy, opencode, cursor, or all.\n`,
      )
      return 1
    }
    const spec = mcpCommandSpec(isBypaneOnPath())
    let failed = false
    for (const t of list) {
      const res = installMcpTarget(t, spec, overrideHome)
      if (res.status === "failed") {
        failed = true
        process.stderr.write(`bypane mcp failed (${res.id}): ${res.error ?? "unknown error"}\n`)
      } else {
        process.stdout.write(`bypane mcp ${res.status} (${res.id}): ${res.via}\n`)
      }
    }
    return failed ? 1 : 0
  }

  if (sub === "remove" || sub === "uninstall") {
    const requested = typeof flags.target === "string" ? flags.target : "all"
    const list =
      requested === "all"
        ? targets.filter((t) => t.installed)
        : targets.filter((t) => t.id === requested)
    if (list.length === 0) {
      process.stdout.write("No registered bypane MCP entries found.\n")
      return 0
    }
    let failed = false
    for (const t of list) {
      const res = removeMcpTarget(t, overrideHome)
      if (res.status === "failed") {
        failed = true
        process.stderr.write(`bypane mcp remove failed (${res.id}): ${res.error ?? "unknown error"}\n`)
      } else if (res.status === "removed") {
        process.stdout.write(`Removed MCP (${res.id}): ${res.via}\n`)
      }
    }
    return failed ? 1 : 0
  }

  process.stderr.write(
    "Usage: bypane mcp [setup|status|remove] [--target claude|codex|agy|opencode|cursor|all]\n",
  )
  return 1
}

export function runHooksSubcommand(
  sub: string | undefined,
  flags: Record<string, string | boolean | string[]>,
  overrideHome?: string,
  extraArgs: string[] = [],
): number {
  const action = sub || "status"
  const targets = discoverHookTargets(overrideHome)

  if (action === "status") {
    const cfg = loadConfig(overrideHome)
    process.stdout.write("bypane hooks status:\n")
    for (const t of targets) {
      const state = t.installed ? "installed" : t.detected ? "not installed" : "not detected"
      process.stdout.write(`  ${t.id.padEnd(10)} ${state.padEnd(16)} ${t.configPath}\n`)
    }
    const autoLabel =
      cfg.autoDock && cfg.activityAutoDock
        ? "on (first edit/test/subagent)"
        : !cfg.autoDock
          ? "off (autoDock disabled)"
          : "off"
    process.stdout.write(`  ${"auto-open".padEnd(10)} ${autoLabel.padEnd(32)} ${configPath(overrideHome)}\n`)
    return 0
  }

  if (action === "auto-open" || action === "autoopen") {
    const val = (extraArgs[0] || "").toLowerCase()
    const cfg = loadConfig(overrideHome)
    if (!val || val === "status") {
      process.stdout.write(
        `bypane hooks auto-open: ${cfg.activityAutoDock ? "on" : "off"} (${configPath(overrideHome)})\n`,
      )
      return 0
    }
    if (val === "on" || val === "true" || val === "enable" || val === "1") {
      cfg.activityAutoDock = true
      const saved = saveConfig(cfg, overrideHome)
      process.stdout.write(`bypane hooks auto-open: on (${saved})\n`)
      return 0
    }
    if (val === "off" || val === "false" || val === "disable" || val === "0") {
      cfg.activityAutoDock = false
      const saved = saveConfig(cfg, overrideHome)
      process.stdout.write(`bypane hooks auto-open: off (${saved})\n`)
      return 0
    }
    process.stderr.write("Usage: bypane hooks auto-open <on|off|status>\n")
    return 1
  }

  if (action === "setup" || action === "install") {
    const requested = typeof flags.target === "string" ? flags.target : "all"
    const list =
      requested === "all"
        ? targets.filter((t) => t.detected)
        : targets.filter((t) => t.id === requested)
    if (list.length === 0) {
      if (requested === "all") {
        process.stdout.write("No supported agent harnesses detected (claude, codex, agy, opencode).\n")
        return 0
      }
      process.stderr.write(
        `Unknown hooks target "${requested}". Use: claude, codex, agy, opencode, or all.\n`,
      )
      return 1
    }
    const spec = mcpCommandSpec(isBypaneOnPath())
    let failed = false
    for (const t of list) {
      const res = installHookTarget(t, spec)
      if (res.status === "failed") {
        failed = true
        process.stderr.write(`bypane hooks failed (${res.id}): ${res.error ?? "unknown error"}\n`)
      } else {
        process.stdout.write(`bypane hooks ${res.status} (${res.id}): ${res.via}\n`)
      }
    }
    return failed ? 1 : 0
  }

  if (action === "remove" || action === "uninstall") {
    const requested = typeof flags.target === "string" ? flags.target : "all"
    const list =
      requested === "all"
        ? targets.filter((t) => t.installed)
        : targets.filter((t) => t.id === requested)
    if (list.length === 0) {
      process.stdout.write("No installed bypane activity hooks found.\n")
      return 0
    }
    let failed = false
    for (const t of list) {
      const res = removeHookTarget(t)
      if (res.status === "failed") {
        failed = true
        process.stderr.write(`bypane hooks remove failed (${res.id}): ${res.error ?? "unknown error"}\n`)
      } else if (res.status === "removed") {
        process.stdout.write(`Removed activity hooks (${res.id}): ${res.via}\n`)
      }
    }
    return failed ? 1 : 0
  }

  process.stderr.write(
    "Usage: bypane hooks <setup|status|remove|auto-open> [--target claude|codex|agy|opencode|all]\n",
  )
  return 1
}

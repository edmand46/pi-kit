# pi-kit

My [pi](https://github.com/earendil-works/pi-coding-agent) setup as one package: tuning for Z.ai GLM
models, the bottom chrome, compact tool rows, idle compaction, scheduled prompts and the skills I
work with.

## Install

```bash
pi install git:github.com/edmand46/pi-kit
```

From a local checkout, so edits apply after `/reload`:

```bash
pi install ./pi-kit
```

`pi list` shows what is installed, `pi remove <source>` drops it, `pi update` reconciles a git
checkout. Restart pi or run `/reload` after installing.

The package declares its resources under `pi` in `package.json`, so nothing is discovered by
convention and nothing outside `extensions/` and `skills/` loads.

`glm` has tests against a mock of the Z.ai endpoint. They need the dev dependencies, which pi
itself never loads:

```bash
npm install          # dev dependencies only, for the tests
npm test             # node --test test/glm/*.test.ts
npm run check        # tsc --noEmit over extensions/glm and test
```

## Extensions

### `glm`

Tuning for Z.ai GLM models (GLM-5.4 and later); inert for every other model. Active for the `zai`
and `zai-coding-cn` providers and for any OpenAI-compatible model whose base URL is on `api.z.ai`
or `open.bigmodel.cn`.

- **Thinking guard.** GLM-5.4 rejects `thinking: { type: "disabled" }`. pi never sends it for these
  models, but another extension or an SDK call can; the guard turns it back into `enabled` with
  `clear_thinking: false` before the request leaves.
- **Continue.** A response cut by the output limit is resumed with a hidden instruction — *Output
  token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought
  if that is where the cut happened. Break remaining work into smaller pieces.* — at most 3 times
  per run, and only while the window still has 8192 tokens of output room. pi already clamps
  `max_tokens` to that room; `glm` reads the value and does not change it.
- **Microcompact.** When the context reaches 85% of pi's compaction threshold, text results of
  `read`, `bash`, `grep`, `find`, `ls`, `edit`, `write` and `powershell` older than the last 5
  assistant tool-call rounds are replaced with `[Old tool result content cleared]` in the session
  tree — the same `context_edit` mechanism pi uses for its own edits, so branching and exports stay
  consistent — and the full compaction stays out of the way. MCP tools and image results are never
  touched; nothing is cleared for less than 256 tokens of savings. One dim line per clearing:
  `glm microcompact · pressure 87% · cleared 12 results · ~9k tokens`. Idle is `idle-compact`'s job.
- **Doom-loop reminder.** The third identical call (same tool, same arguments, key order aside) gets
  a `<system-reminder>` appended to its result: the tool name and the count, never the input. Every
  third repeat after that, at most 3 per run.

`/glm` prints the model, context pressure, counters and the config path; `/glm apply` sets the
model's top thinking level and prints the settings to paste; `/glm reload` re-reads
`~/.pi/agent/glm.json`. Every key is optional, invalid values fall back to the default:

```json
{
  "providers": ["zai", "zai-coding-cn"],
  "baseUrlHosts": ["api.z.ai", "open.bigmodel.cn"],
  "guard": { "enabled": true },
  "continue": { "enabled": true, "maxPerTurn": 3, "minRoomTokens": 8192 },
  "microcompact": {
    "enabled": true,
    "pressureRatio": 0.85,
    "keepGroups": 5,
    "minSavingsTokens": 256,
    "compactableTools": ["read", "bash", "grep", "find", "ls", "edit", "write", "powershell"]
  },
  "doomLoop": { "enabled": true, "threshold": 3, "maxRemindersPerTurn": 3 }
}
```

The `settings.json` values that go with it are in [Config the package does not carry](#config-the-package-does-not-carry):
`defaultThinkingLevel: "max"`, a `compaction.modelOverrides` reserve of 131072 for `zai/glm-5.4`
so a full 128K answer fits before compaction, a longer `httpIdleTimeoutMs` for slow thinking
turns and more `retry.maxRetries`. Not covered: Z.ai's BigModel business error codes (retryable
1120, 1230, 1234, 1302, 1303, 1305, 1312; the rest not) live inside pi's retry loop.

### `bottom`

Unified bottom chrome for pi: a dashboard, a framed editor and a one-line status footer that
share the same data and theme. Hides itself on terminals narrower than 80 columns or shorter
than 30 rows.

![bottom chrome in pi](assets/bottom.png)

`/bottom` toggles and configures the pieces, `f2` toggles the dashboard. The full command and
config reference is in [`extensions/bottom/README.md`](extensions/bottom/README.md).

### `log-style`

Replaces the built-in tool call rows for `read`, `bash`, `edit`, `write`, `grep`, `find` and `ls`
with one compact line each — label, target, the facts that matter (`+142 −38`, match counts, line
ranges, exit status) — and keeps the detail behind the usual expand.

![log-style tool rows](assets/log-style.png)

### `idle-compact`

Compacts the session when you leave it alone, so the prompt cache is still hot and you come back to
a small context instead of a long one. The timer starts when the agent settles, and any input
resets it.

It compacts once per idle stretch, and only when the context is at least `minTokens` and has grown
since the last idle compact — an empty or already small session is left alone. The summary is
written for continuation: what we are working on, the decisions and why, the files touched, the
next steps and the open questions. Successful compacts leave one dim `idle compact · 15 min idle ·
84k → 12k tokens` line in the transcript; a failed one leaves the error there and is not retried
until you are back. TUI only.

Config is optional and lives in `~/.pi/agent/idle-compact.json`:

```json
{ "idleMinutes": 15, "minTokens": 20000 }
```

### `scheduler`

Hands the agent a task later, or over and over, without you sitting in front of it.

```bash
/schedule in 90m check whether CI on the release branch is still green
/schedule every 30m look at open review comments and answer the new ones
/schedules                        # id, next run, text
/unschedule 9i5q
```

Units are `s m h d`; `in` needs at least 5s, `every` at least 1m, at most 20 tasks of 2000
characters each. A task is a plain user message, prefixed with `[scheduled 2026-11-05 09:00]` so the
transcript shows it was not typed. When the agent is busy the task is delivered as a follow-up
instead of interrupting the answer.

Tasks live in `~/.pi/agent/scheduler.json`, shared by every project and every pi session. A file
lock keeps two open windows from running the same task twice, and a task missed while pi was closed
runs once on the next start with its schedule moved back into the future. The
status line shows how many tasks are pending. TUI only: a headless `pi -p` run neither fires nor
claims anything.

## Skills

| Skill | What it does |
| --- | --- |
| `grilling` | Interviews you through `ask_user_question` in rounds until a plan has no assumptions left |
| `brainstorm` | Divergent idea pool → ranked shortlist → depth on the ones you pick, for product and technical decisions |
| `frontend-design` | Aesthetic direction, typography, palette, layout and motion for pages whose look matters |

`grilling` needs `ask_user_question`. `frontend-design`
is vendored from `anthropics/claude-plugins-official` and `anthropics/claude-cookbooks`; its
licenses sit next to the skill.

## Companion packages

These are separate pi packages, installed once into personal settings:

```bash
pi install npm:@juicesharp/rpiv-todo
pi install npm:@juicesharp/rpiv-ask-user-question
pi install npm:@juicesharp/rpiv-advisor
pi install npm:pi-memory
pi install npm:pi-web-access
```

## Config the package does not carry

`pi install` only manages extensions, skills, prompts and themes. The rest of my setup is
`~/.pi/agent`, and this repo keeps a copy of it in [`config/`](config) so a new machine can be
rebuilt from here. Copy the files over by hand — nothing restores them automatically:

`settings.json` — theme, default model, tool defaults, compaction and the package list. The GLM
values are the ones `glm` is tuned for: thinking at `max`, a per-model compaction reserve of 131072
so a full 128K answer fits before pi compacts, a 10-minute idle timeout for long thinking turns and
more agent-level retries:

```json
{
  "theme": "dark",
  "defaultProvider": "zai",
  "defaultModel": "glm-5.4",
  "defaultThinkingLevel": "max",
  "hideThinkingBlock": true,
  "enableInstallTelemetry": false,
  "collapseChangelog": false,
  "defaultProjectTrust": "ask",
  "httpIdleTimeoutMs": 600000,
  "retry": { "maxRetries": 10 },
  "terminal": {
    "showTerminalProgress": true
  },
  "packages": [
    "git:github.com/edmand46/pi-kit",
    "npm:@juicesharp/rpiv-todo",
    "npm:@juicesharp/rpiv-ask-user-question",
    "npm:@juicesharp/rpiv-advisor",
    "npm:pi-memory",
    "npm:pi-web-access",
    "git:github.com/johnlindquist/pi-emphasis"
  ],
  "defaultTools": [
    "+grep",
    "+find",
    "+ls"
  ],
  "compaction": {
    "reserveTokens": 120000,
    "keepRecentTokens": 20000,
    "modelOverrides": {
      "zai/glm-5.4": { "reserveTokens": 131072 }
    }
  }
}
```

`mcp.json` — [Playwright MCP](https://github.com/microsoft/playwright-mcp) as a headless browser,
with the hot tools loaded directly and the rest of its 45 behind `tool_search`:

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": [
        "-y", "@playwright/mcp@0.0.84",
        "--headless", "--isolated", "--no-webmcp",
        "--caps", "vision,pdf,devtools",
        "--output-dir", "/tmp/playwright-mcp"
      ],
      "exposure": "deferred",
      "toolExposure": {
        "browser_navigate": "direct",
        "browser_snapshot": "direct",
        "browser_click": "direct",
        "browser_type": "direct",
        "browser_fill_form": "direct",
        "browser_take_screenshot": "direct",
        "browser_evaluate": "direct",
        "browser_press_key": "direct"
      },
      "description": "Headless Chromium (Playwright): navigate pages, click/fill, snapshots, screenshots, PDF and network/console inspection."
    }
  }
}
```

`--isolated` keeps the profile in memory, so logins do not survive a session; `--no-webmcp` stops
pages from registering their own tools; `--caps` adds PDF, vision and devtools tools; auto-named
screenshots and snapshots land in `/tmp/playwright-mcp`, which macOS clears on reboot. File access
stays restricted to the workspace root — no `--allow-unrestricted-file-access`. Against Cloudflare
and friends Playwright is detectable: prefer `web_search`/`fetch_content`, and treat a 403 as an
answer instead of fighting it.

`bottom.json` is written by the extension itself and every default lives in the code, so it only
needs to exist to override something:

```json
{
  "enabled": true,
  "dashboard": "auto",
  "dashboardPlacement": "aboveEditor",
  "icons": "unicode",
  "frameEditor": true,
  "spinner": true,
  "show": {
    "ctx": true,
    "tokens": true,
    "cost": true,
    "cache": true,
    "model": true,
    "thinking": true,
    "cwd": true,
    "git": true,
    "session": true,
    "clock": true,
    "tool": true,
    "statuses": true
  }
}
```

`web-search.json` (the `pi-web-access` config) is not backed up with its keys: [`config/web-search.example.json`](config/web-search.example.json)
carries the routing and model with `<redacted>` in both key fields. Fill in your own keys after
copying it.

`auth.json`, `sessions/`, `models-store.json` and `memory/` stay on the machine: credentials, chat
history, the pi.dev model catalog cache (pi rebuilds it on its own) and long-term memory. Custom
providers or models, if I ever add any, would live in `models.json` — that file is not needed today.

## License

MIT. The `frontend-design` skill is third-party content under its own licenses, kept in
`skills/frontend-design/`.

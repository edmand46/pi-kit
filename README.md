# pi-kit

My [pi](https://github.com/earendil-works/pi-coding-agent) setup as one package: tuning for Z.ai GLM
models with a router between GLM-5.4 and GLM-5.3-flash, subagents that let the cheap model do the
voluminous work from an approved plan, the bottom chrome, compact tool rows, idle compaction,
scheduled prompts and the skills I work with.

## Install

```bash
pi install git:github.com/edmand46/pi-kit
```

and a key for Z.ai in the environment (`ZAI_API_KEY`, or `ZAI_CODING_CN_API_KEY` for the China
plan). That is the whole setup. From the first start the `glm` extension gives the session its
defaults by itself: `grep`, `find`, `ls` and `codemode` switched on, `zai/glm-auto` selected with
thinking at `high`, and compaction once the context leaves no room for a full answer. Each of these
steps aside when the command line or the settings already decided it.

`/glm apply`, once, writes the rest of the tuning into `~/.pi/agent/settings.json`: the 10-minute
idle timeout, more retries, the compaction room per model, cache-miss notices and `glm-auto` as
pi's persisted default. `/reload` picks it up; until then one line at launch says so.

From a local checkout, so edits apply after `/reload`:

```bash
pi install ./pi-kit
```

`pi list` shows what is installed, `pi remove <source>` drops it, `pi update` reconciles a git
checkout. Restart pi or run `/reload` after installing.

The package declares its resources under `pi` in `package.json`, so nothing is discovered by
convention and nothing outside `extensions/`, `skills/` and `prompts/` loads.

`glm`, `subagent` and `idle-compact` have tests against a mock of the Z.ai endpoint; the subagent
and fresh-install tests spawn a real `pi` (so `pi` must be on the PATH). They need the dev
dependencies, which pi itself never loads:

```bash
npm install          # dev dependencies only, for the tests
npm test             # node --test "test/**/*.test.ts"
npm run check        # tsc --noEmit over extensions/glm, extensions/subagent and test
```

## Extensions

### `glm`

Tuning for Z.ai GLM models. Active for every model of the `zai` and `zai-coding-cn` providers (GLM-5.4,
GLM-5.3-flash, the 5.2 models…) and for any OpenAI-compatible model whose base URL is on `api.z.ai`
or `open.bigmodel.cn`; inert for everything else.

- **Zero-config.** At session start the extension applies what it can at runtime: the tools
  `grep`, `find`, `ls` and `codemode` are switched on when registered, the router's model is
  selected when neither the settings nor the command line named one, its thinking level is set
  to the lane (`high`) when the settings name none, and after a
  run that leaves less room than a full answer the TUI session compacts. An explicit choice always
  wins: `--model`, `--thinking` or `--tools` on the command line, a `defaultModel`,
  `modelThinkingLevels` or `compaction` reserve in the settings, or `setup` in `glm.json`. A
  subagent child is left alone. `/glm apply` persists the rest; see [Install](#install).
- **Router.** One selectable model for two GLMs. Registers the virtual model `zai/glm-auto` (pi 1.8
  virtual models) and picks a physical model for every request: the first request of a turn follows
  the lane — thinking `low` → `glm-5.3-flash`, `high` → `glm-5.4` — and the rest of the turn
  stays on the model that answered, so the prompt cache survives. A quota error on one model is
  retried on the other; overloads, timeouts and context overflows stay put (pi's own retry and
  compaction handle those, and a switch would cost the cache). Compaction and branch summaries go
  to flash at `low`. Select `glm-auto` in `/model` (`Ctrl+S` saves it as the default); `Shift+Tab`
  or `/thinking` switches the lane without losing the session. The two lanes may name the same
  model — `main` and `flash` are independent settings — so one model can answer everything at two
  efforts: `low` for summaries, recon and quick turns, `high` for the rest. pi records the lane and every routed
  model in the session, so a resume restores it; the footer shows `glm-auto • high → glm-5.4 • high`
  and `/session` bills each physical model separately. The other modules below stay active under the
  router: pi routes first, then the request reaches them with the physical model.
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

`/glm` prints the model, context pressure, the router's lanes, counters and the config path, one
module per line, and names what `glm apply` still has to write; `/glm apply` sets the thinking
level and writes the recommended settings into `settings.json` of the agent directory — a deep
merge, every other key untouched (under the router: both models' compaction room and lanes,
`glm-auto` as the default, the timeouts and retries); `/glm reload` re-reads
`~/.pi/agent/glm.json`. The router reads its models and summary settings at request time; `enabled`
and `id` need a `/reload`. Every key is optional, invalid values fall back to the default:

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
  "doomLoop": { "enabled": true, "threshold": 3, "maxRemindersPerTurn": 3 },
  "router": {
    "enabled": true,
    "id": "glm-auto",
    "main": "zai/glm-5.4",
    "flash": "zai/glm-5.3-flash",
    "summaries": "flash",
    "summaryLevel": "low",
    "degradeAfterEdit": false,
    "contextWindow": 1000000,
    "maxTokens": 131072
  },
  "setup": { "enabled": true, "tools": ["grep", "find", "ls", "codemode"], "model": true, "thinking": true, "compact": true }
}
```

`main` and `flash` are `provider/model-id`, so the two can live on different providers. They also
steer the built-in subagents: an agent file with `model: "router:flash"` (explorer, worker) or
`model: "router:main"` (solver) runs on that model, so changing the router moves the agents with it.
`degradeAfterEdit` is the cheap mode: once `glm-5.4` has made its first successful edit or write in
a turn, the rest of that turn runs on flash at `high` — one prompt-cache miss per turn, off by
default. `contextWindow` and `maxTokens` are what pi shows for `glm-auto` until its first answer;
afterwards the limits of the model that answered apply, and glm's pressure and room calculations
follow that model too.

`setup.model` picks `glm-auto` only when nothing else did: no `--model`, no `defaultModel` or
`defaultProvider` in the settings, and the model among `enabledModels` if there is a list.
`setup.compact` triggers at the end of a run once the context passes the window minus 131072
tokens — room for a full answer — and stands aside whenever the settings set a reserve, for the
model or globally, because pi then compacts on its own. It runs in the TUI only; a headless `pi -p`
never pays for a summary it cannot use. Not covered by either the kit or the settings: Z.ai's
BigModel business error codes (retryable 1120, 1230, 1234, 1302, 1303, 1305, 1312; the rest not)
live inside pi's retry loop.

### `repair`

Fixes the argument slips GLM makes regularly, in the assistant message before pi validates the
calls, so the model does not spend a round trip on a predictable error. Three days of sessions,
all GLM-5.4: `todo` called with `tasks` but no `action` (5 of 158 calls), `ask_user_question`
option labels over 60 characters (4 of 42 — three of them with the skills' own `(Recommended)`
suffix), `edit` with a `newContent` key instead of `oldText`/`newText` (1 of 236).

- **todo**: `tasks` or `subject` without `action` → `create`; an `id` → `update`. Anything else
  is left for pi's validation to report.
- **ask_user_question**: labels over 60 characters are cut at a word boundary with an ellipsis
  and keep a trailing `(Recommended)`; headers over 16 the same way.
- **edit**: cannot be repaired — the old text is unknown — so pi's error gets a hint appended
  (`edit` takes `oldText`/`newText` pairs; `write` replaces a whole file). pi skips the
  `tool_result` hook for a failed validation, so the hint is added to the error's own message.

Every repair is announced with a `repair: …` line in the TUI; nothing is changed silently. The
repaired call is what the session records and the model sees on its next turn.

### `plan-flow`

Keeps the grilling flow honest at its last step. The skill says: write the plan
as `status: draft`, then ask the execution question through `ask_user_question`.
GLM regularly does the first and ends the turn with a summary instead of the second
(observed: twelve rounds asked, a 900-line plan written, then a text message and
silence). When a run wrote a draft plan under `.pikit/plans/` and ended without the
question, this continues the run once with a hidden instruction to ask it — a dim
`plan-flow: …` line in the transcript, nothing else. An approved plan, a question
already asked, or a second nudge in the same run is left alone.

### `context-analyzer`

`/context` — a read-only breakdown of what fills the context window: the system prompt, the
active tool schemas and the projected messages after compaction and context edits, each with its
share of the window. Nothing here mutates the session; it only reports. Useful next to `/glm`'s
pressure line when the question is *what* takes the room, not *how much*.

### `bottom`

Unified bottom chrome for pi: a dashboard, a framed editor and a one-line status footer that
share the same data and theme. Hides itself on terminals narrower than 80 columns or shorter
than 30 rows.

![bottom chrome in pi](assets/bottom.png)

`/bottom` toggles and configures the pieces, `f2` toggles the dashboard. The full command and
config reference is in [`extensions/bottom/README.md`](extensions/bottom/README.md).

### `log-style`

Replaces the built-in tool call rows for `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls` and
`codemode` with one compact line each — label, target, the facts that matter (`+142 −38`, match
counts, line ranges, exit status) — and keeps the detail behind the usual expand.

![log-style tool rows](assets/log-style.png)

- **Diffs.** An `edit` shows its diff under the row, colored and numbered like pi's own edit
  renderer: the first ten lines as they are, the whole of it behind expand. A `write` over an
  existing file is diffed the same way — a `tool_call` hook snapshots the file before the tool
  runs — and a new file shows its size.
- **Codemode.** `● Codemode read ×2 · bash · 1.4s · 12 lines` and the first output line; while the
  script runs, the latest calls with their status (`read ✓ · bash …`). Expand shows the script,
  every nested call with its arguments, time and error, and the full output.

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

### `subagent`

Delegates to an agent in an isolated context: a separate headless `pi` process with its own
system prompt, model and tools, started by the `subagent` tool. Only the agent's final message
comes back, so the main conversation stays small and the prompt cache lives longer. Vendored from
pi's `examples/extensions/subagent` (MIT) with a few patches, marked in the file headers.

Three agents ship next to the extension and load as built-ins; a file of the same name in
`~/.pi/agent/agents/` overrides one. Their `model:` is `router:flash` or `router:main`, resolved
through `glm.json` (see `glm` above) — a literal `provider/model-id` in an agent file names a
model directly, and no `model:` at all runs the child on the dispatching session's model:

| Agent | Model | Tools | For |
| --- | --- | --- | --- |
| `explorer` | `router:flash`, `low` | read, grep, find, ls, bash — read-only | Facts with `path:line` evidence; needs no spec |
| `worker` | `router:flash`, `high` | + edit, write, bash | One task of an approved plan: voluminous, mechanical |
| `solver` | `router:main`, `high` | + edit, write, bash | One task of an approved plan that needs judgment |

- **Spec gate.** `worker` and `solver` run only with `spec` pointing at a plan file whose
  frontmatter says `status: approved`; the task text is one task of that plan. `explorer` is never
  gated. Plans live in `.pikit/plans/<name>.md` in the repo, written at the end of a `grilling`
  round (below), and are meant to be committed.
- **No nesting.** A child cannot spawn subagents: its tools are an allowlist, and the `subagent`
  tool refuses to run inside a child (`PIKIT_SUBAGENT=1` is set in the child's environment).
- **Lean children.** `--no-session`, no MCP unless the agent's tools name an MCP tool, the
  agent's `model:` and `thinking:` from its frontmatter — so flash runs at `low` for recon and at
  `high` for implementation.
- **Accounted.** A child's usage is recorded in the parent with `pi.appendUsage` (`kind:
  subagent`, the agent's name as note), so the footer and `/session` count it.
- **Modes.** `single` (agent + task), `parallel` (up to 4 at once) and `chain` come from the
  example; pi-kit's flow uses single and parallel only.

`/execute [plan]` runs an approved plan as a pool: rows in dependency order, one at a time,
several at once only when their files are disjoint, a review of the working tree after every task,
at most one fix-up per row, progress marked in the plan, nothing committed.

## Skills

| Skill | What it does |
| --- | --- |
| `grilling` | Interviews you through `ask_user_question` in rounds until a plan has no assumptions left; an `explorer` subagent gathers the facts; ends by fixing the plan in `.pikit/plans/` and either doing it in-session or running it as a pool of `worker`/`solver` subagents |
| `brainstorm` | Divergent idea pool → ranked shortlist → depth on the ones you pick, for product and technical decisions |
| `frontend-design` | Aesthetic direction, typography, palette, layout and motion for pages whose look matters |

`grilling` needs `ask_user_question` and the `subagent` extension. `frontend-design`
is vendored from `anthropics/claude-plugins-official` and `anthropics/claude-cookbooks`; its
licenses sit next to the skill.

## Companion packages

These are separate pi packages, installed once into personal settings:

```bash
pi install npm:@juicesharp/rpiv-todo
pi install npm:@juicesharp/rpiv-ask-user-question
pi install npm:@juicesharp/rpiv-advisor
pi install npm:pi-web-access
```

## Config the package does not carry

`pi install` only manages extensions, skills, prompts and themes. The rest of my setup is
`~/.pi/agent`, and this repo keeps a copy of it in [`config/`](config) so a new machine can be
rebuilt from here. Copy the files over by hand — nothing restores them automatically. The GLM
tuning is not among them any more: `glm` applies it itself at start and `/glm apply` writes it into
`settings.json`.

`settings.json` — only the personal preferences and the package list matter here (the copy in
`config/` also carries the values `glm apply` wrote, which the kit restores on its own):

```json
{
  "theme": "dark",
  "quietStartup": "header",
  "steeringMode": "all",
  "hideThinkingBlock": true,
  "collapseChangelog": false,
  "defaultProjectTrust": "ask",
  "terminal": { "showTerminalProgress": true },
  "enabledModels": ["zai/glm-auto", "zai/glm-5.4"],
  "packages": [
    "git:github.com/edmand46/pi-kit",
    "npm:@juicesharp/rpiv-todo",
    "npm:@juicesharp/rpiv-ask-user-question",
    "npm:@juicesharp/rpiv-advisor",
    "npm:pi-web-access",
    "git:github.com/johnlindquist/pi-emphasis"
  ]
}
```

`codemode` is switched on by `glm` at every start, and `/glm apply` writes `defaultTools` with
`+grep`, `+find`, `+ls` and `+codemode` when the settings name none, so pi itself activates them.
Scripts run tool calls in parallel and filter the output before it reaches the model, which on a 1M
window is worth more than the latency: less context, later compaction, longer-lived prompt cache.
`codemode.mode` stays at the default `on`, so the declared tools stay in front of the model and
scripts are for batches — reading a dozen files and returning only the signatures. Edits and writes
go through the ordinary tools: a script that fails halfway is not undone.

`enabledModels` narrows what `/model` and `Ctrl+P` cycle through to the router and its model;
the rest of the catalog stays reachable by typing the ID. `steeringMode: "all"` delivers every
message queued while the agent works together after the current turn, instead of one per turn. `keybindings.json` — a copy is
in `config/` — binds the four session actions that have no default key: `Ctrl+Shift+N` new
session, `Ctrl+Shift+T` tree, `Ctrl+Shift+R` resume, `Ctrl+Shift+K` fork.

`glm.json` — a copy is in `config/` — points both router lanes at `zai/glm-5.4`, so one model
answers everything at two efforts; the package's own defaults keep the two-model router.

`mcp.json` — [Playwright MCP](https://github.com/microsoft/playwright-mcp) as a headless browser,
with the hot tools loaded directly and the rest of its 45 behind `tool_search`:

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": [
        "-y", "@playwright/mcp@0.0.86",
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

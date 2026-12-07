# pi-kit

My [pi](https://github.com/earendil-works/pi-coding-agent) setup as one package: tuning for Z.ai GLM
models with a router between two GLMs — or two efforts of one — subagents that let a cheap model do
the voluminous work from an approved plan, a `/swarm` mode that has the model delegate before doing,
the bottom chrome, compact tool rows, idle compaction, scheduled prompts and the skills I work with.

| Bottom chrome | log-style rows |
| --- | --- |
| ![Bottom chrome in pi](assets/bottom.png) | ![log-style tool rows](assets/log-style.png) |

## What's inside

| | Name | What it does |
| --- | --- | --- |
| Extension | [`glm`](#glm) | Tuning for Z.ai GLM models: a router between two models or efforts, thinking guard, continue, microcompact, doom-loop reminder, zero-config setup |
| Extension | [`subagent`](#subagent) | Delegates to an isolated headless `pi`: `explorer`, `worker`, `solver` and `reviewer`, the last three only from an approved plan, with a progress bar per child while they work |
| Extension | [`log-style`](#log-style) | One compact line per tool call, the diff under edits and writes, a codemode row |
| Extension | [`bottom`](#bottom) | Bottom chrome: a dashboard, a framed editor and a status footer |
| Extension | [`idle-compact`](#idle-compact) | Compacts the session when you leave it alone, while the prompt cache is still hot |
| Extension | [`scheduler`](#scheduler) | Hands the agent a task later, or over and over |
| Extension | [`plan-flow`](#plan-flow) | Keeps the grilling flow honest at its last step |
| Extension | [`flow`](#flow) | Drives the execution of an approved plan: parses the table, hands the next wave and the exact `subagent` call, nudges a stalled run |
| Extension | [`swarm`](#swarm) | `/swarm on|off` or `/swarm <task>`: a delegation policy in the system prompt while it is on — reading to `explorer`, independent questions in one call |
| Extension | [`repair`](#repair) | Fixes the argument slips GLM makes regularly, before pi validates the call |
| Extension | [`context-analyzer`](#context-analyzer) | `/context`: what fills the context window |
| Prompt | [`/execute`](#execute) | Runs an approved plan through `plan_next` and the subagent pool |
| Skill | [`grilling`](#skills) | Interviews you in rounds until a plan has no assumptions left |
| Skill | [`brainstorm`](#skills) | Divergent idea pool → ranked shortlist → depth on the ones you pick |
| Skill | [`frontend-design`](#skills) | Aesthetic direction, typography, palette, layout and motion |
| Beside it | [`Companion packages`](#companion-packages) | rpiv-todo, rpiv-ask-user-question, rpiv-advisor, pi-web-access |
| Beside it | [`config/`](#configuration) | A copy of `~/.pi/agent`, so a new machine can be rebuilt from here |

## Install

```bash
pi install git:github.com/edmand46/pi-kit
```

A key for Z.ai in the environment (`ZAI_API_KEY`, or `ZAI_CODING_CN_API_KEY` for the China plan) is
the rest. Restart pi or run `/reload` after installing.

<details>
<summary>Local checkout and package management</summary>

From a local checkout, so edits apply after `/reload`:

```bash
pi install ./pi-kit
```

`pi list` shows what is installed, `pi remove <source>` drops it, `pi update` reconciles a git
checkout.

</details>

## Set up at start

The kit sets itself up, and the second step is not yours to remember. From the first start the `glm`
extension applies what it can at runtime, and steps aside wherever the command line or the settings
already decided: `--model`, `--thinking` or `--tools`, a `defaultModel`, `modelThinkingLevels` or
`compaction` reserve, or `setup` in `glm.json`. A subagent child is left alone.

The rest it writes itself, once: at the first start in the TUI, into a `settings.json` that has none
of the recommended keys yet, with one line in the transcript (`glm: settings.json: wrote … — /reload
applies it`). The values apply on `/reload` or the next start. A file that already has some of them
is yours to keep: the kit leaves it alone, and `/glm apply` writes the rest on demand.
`setup.persist: false` in `glm.json` turns the write off; a headless `pi -p` never writes.

| The kit does it at start | The first start writes it, once |
| --- | --- |
| `grep`, `find`, `ls` and `codemode` switched on | `defaultTools` with `+grep`, `+find`, `+ls`, `+codemode`, when the settings name none |
| `zai/glm-auto` selected, thinking at `high` | `glm-auto` as pi's persisted default and the thinking level per model |
| Compaction once the context leaves no room for a full answer | The compaction room per model, the 10-minute idle timeout, more retries, cache-miss notices |

## Extensions

### `glm`

Tuning for Z.ai GLM models. Active for every model of the `zai` and `zai-coding-cn` providers and
for any OpenAI-compatible model whose base URL is on `api.z.ai` or `open.bigmodel.cn`; inert for
everything else.

| Module | What it does |
| --- | --- |
| Router | One selectable model, `zai/glm-auto`, that picks a physical model per request — see [Routing](#routing) |
| Setup | At session start: the kit's tools on, the router selected, its thinking level set, compaction when the room runs out, the recommended settings written once — only where nothing else decided |
| Thinking guard | GLM-5.4 rejects `thinking: { type: "disabled" }`; the guard turns it back into `enabled` with `clear_thinking: false` before the request leaves |
| Continue | A response cut by the output limit is resumed with a hidden instruction — *no apology, no recap, pick up mid-thought, break the rest into smaller pieces* — at most 3 times per run and only with 8192 tokens of output room left |
| Microcompact | At 85% of pi's compaction threshold, text results of `read`, `bash`, `grep`, `find`, `ls`, `edit`, `write` and `powershell` older than the last 5 tool-call rounds are cleared in the session tree, through the same `context_edit` mechanism pi uses, so the full compaction stays out of the way. MCP tools and image results are never touched; nothing is cleared for less than 256 tokens. One dim line per clearing: `glm microcompact · pressure 87% · cleared 12 results · ~9k tokens` |
| Doom-loop reminder | The third identical call (same tool, same arguments) gets a `<system-reminder>` with the tool name and the count, never the input; every third repeat after that, at most 3 per run |

#### Routing

The router registers the virtual model `zai/glm-auto` (pi 1.8 virtual models). The lane is the
thinking level: `Shift+Tab` or `/thinking` switches it without losing the session, the footer shows
`glm-auto • high → glm-5.4 • high`, and `/session` bills each physical model separately.

| Request | Goes to |
| --- | --- |
| First of a turn, lane `low` | `flash`, at `low` |
| First of a turn, lane `high` | `main`, at `high` |
| Rest of the turn | The model that answered, so the prompt cache survives |
| Retry after a quota error | The other model |
| Retry after an overload, timeout or context overflow | The same model: pi's own retry and compaction handle those, and a switch would cost the cache |
| Compaction and branch summaries | `flash`, at `low` |

The two lanes may name the same model — `main` and `flash` are independent settings — so one model
can answer everything at two efforts: `low` for summaries, recon and quick turns, `high` for the
rest. pi records the lane and every routed model in the session, so a resume restores it. The other
modules stay active under the router: pi routes first, then the request reaches them with the
physical model.

`main` and `flash` are `provider/model-id`, so the two can live on different providers. They also
steer the built-in subagents: `model: "router:main"` (solver, reviewer) in an agent
file runs on that model; the `worker` and the `explorer` are fixed on `zai/glm-5.3-flash` at `high` — in a code A/B the
worker matched `glm-5.4` high on everything mechanical at a twenty-fourth of the price, and missed only a boundary
its own tests did not pin, which the reviewer caught. The `explorer` is fixed on `zai/glm-5.3-flash` at `high`: on the same
facts task it was the fullest of three runs — fuller than `glm-5.4` at `low`, which answered from one grep
in a second run — at a third of the price. `degradeAfterEdit` is the cheap mode: once `main` has made its
first successful edit or write in a turn, the rest of the turn runs on `flash` at `high` — one
prompt-cache miss per turn, off by default. `contextWindow` and `maxTokens` are what pi shows for
`glm-auto` until its first answer; afterwards the limits of the model that answered apply.

#### Commands and config

`/glm` prints the model, context pressure, the router's lanes, counters and the config path, and
names what `glm apply` still has to write. `/glm apply` sets the thinking level and writes the
recommended settings into `settings.json` of the agent directory — a deep merge, every other key
untouched; the kit does the same by itself at the first start, so this is for a file it left alone,
or a re-apply. `/glm reload` re-reads `~/.pi/agent/glm.json`.

`setup.model` picks `glm-auto` only when nothing else did: no `--model`, no `defaultModel` or
`defaultProvider` in the settings, and the model among `enabledModels` if there is a list.
`setup.compact` triggers at the end of a run once the context passes the window minus 131072 tokens
— room for a full answer — and stands aside whenever the settings set a reserve. It runs in the TUI
only: a headless `pi -p` never pays for a summary it cannot use. Not covered by either the kit or
the settings: Z.ai's BigModel business error codes (retryable 1120, 1230, 1234, 1302, 1303, 1305,
1312; the rest not) live inside pi's retry loop.

The router reads its models and summary settings at request time; `enabled` and `id` need a
`/reload`. Every key of `glm.json` is optional, and invalid values fall back to the default:

<!-- glm.json defaults -->
<details>
<summary>Default <code>glm.json</code></summary>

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
  "setup": { "enabled": true, "tools": ["grep", "find", "ls", "codemode"], "model": true, "thinking": true, "compact": true, "persist": true }
}
```

</details>

### `subagent`

Delegates to an agent in an isolated context: a separate headless `pi` process with its own system
prompt, model and tools, started by the `subagent` tool. Only the agent's final message comes back,
so the main conversation stays small and the prompt cache lives longer. Vendored from pi's
`examples/extensions/subagent` (MIT) with a few patches, marked in the file headers.

Three agents ship next to the extension and load as built-ins; a file of the same name in
`~/.pi/agent/agents/` overrides one. Their `model:` is `router:flash` or `router:main`, resolved
through `glm.json`; a literal `provider/model-id` names a model directly, and no `model:` at all
runs the child on the dispatching session's model.

| Agent | Model | Tools | For |
| --- | --- | --- | --- |
| `explorer` | `zai/glm-5.3-flash`, `high` | read, grep, find, ls, bash — read-only | Facts with `path:line` evidence; needs no spec. Line numbers only from `read`/`grep -n`, files read before answering |
| `worker` | `zai/glm-5.3-flash`, `high` | + edit, write | One task of an approved plan: voluminous, mechanical — only where the section specifies every change; no readings of its own |
| `solver` | `router:main`, `high` | + edit, write | One task of an approved plan that needs judgment |
| `reviewer` | `router:main`, `high` | read, grep, find, ls, bash — read-only | Reviews one landed row of an approved plan by its diff and acceptance: `pass`, `issues` or `blocked`; needs a spec. Stays on the main model: in an A/B on three diffs with known bugs, `glm-5.3-flash` passed the systematic one |

- **Spec gate.** `worker`, `solver` and `reviewer` run only with `spec` pointing at a plan file whose
  frontmatter says `status: approved`; the task text is one task of that plan. A `task: "Task N"`
  with a plan `spec` expands into that row's `### Task N` section plus the plan's Context, and a
  missing section is an error. `explorer` is never gated. Plans live in `.pikit/plans/<name>.md`
  in the repo, written at the end of a `grilling` round, and are meant to be committed.
- **No nesting.** A child cannot spawn subagents: its tools are an allowlist, and the `subagent`
  tool refuses to run inside a child (`PIKIT_SUBAGENT=1` is set in the child's environment).
- **Lean children.** `--no-session`, no MCP unless the agent's tools name an MCP tool, the agent's
  `model:` and `thinking:` from its frontmatter — so the worker and the explorer run `glm-5.3-flash` at `high`,
  and the solver and the reviewer run the router's main model at `high`.
- **Accounted.** A child's usage is recorded in the parent with `pi.appendUsage` (`kind: subagent`,
  the agent's name as note), so the footer and `/session` count it.
- **Modes.** `single` (agent + task), `parallel` (up to 4 at once) and `chain` come from the
  example; pi-kit's flow uses single and parallel only.
- **Live view.** While the children work, the tool's row is a progress bar per child — full and
  green once done, red once failed, empty while pending, a block running along it while it works —
  with the agent, the task, what it is doing now, the time and the number of calls, under an
  overall bar with the settled share; it ticks once a second, and the footer's status line says
  `subagent 2/4 done · 2 running`. A row is compact: its title as long as fits — for a `Task N`
  reference, the section's heading — then the status or the current call, then the time and the
  calls, with no padding between them, so a short `done` beside a long command leaves no hole. Once
  the run is over the rows stay as a summary above each child's report.

### `log-style`

Replaces the built-in tool call rows for `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls` and
`codemode` with one compact line each — label, target, the facts that matter (`+142 −38`, match
counts, line ranges, exit status) — and keeps the detail behind the usual expand. Every other tool
without a renderer of its own gets the same row instead of pi's box: an MCP tool's name as a title
(`playwright/browser_evaluate`), its arguments in a word (a long one as `function=… (13 lines)`), its
result read as markdown — headings, links and code without `###` and fences, the first ten lines until
expand — an image counted, an error's first line as the detail. A tool with a renderer of its own
(`subagent`, `plan_next`) keeps it: the resolver is `next() ?? mine`.

- **Diffs.** An `edit` shows its diff under the row, colored and numbered like pi's own edit
  renderer: the first ten lines as they are, the whole of it behind expand. A `write` over an
  existing file is diffed the same way — a `tool_call` hook snapshots the file before the tool runs —
  and a new file shows its size.
- **Codemode.** `● Codemode read ×2 · bash · 1.4s · 12 lines` and the first output line; while the
  script runs, the latest calls with their status (`read ✓ · bash …`). Expand shows the script,
  every nested call with its arguments, time and error, and the full output.

### `bottom`

Unified bottom chrome for pi: a dashboard, a framed editor and a one-line status footer that share
the same data and theme. Hides itself on terminals narrower than 80 columns or shorter than 30
rows. `/bottom` toggles and configures the pieces, `f2` toggles the dashboard. The full command and
config reference is in [`extensions/bottom/README.md`](extensions/bottom/README.md).

### `idle-compact`

Compacts the session when you leave it alone, so the prompt cache is still hot and you come back to
a small context instead of a long one. The timer starts when the agent settles, and any input
resets it.

It compacts once per idle stretch, and only when the context is at least `minTokens` and has grown
since the last idle compact — an empty or already small session is left alone. The summary is
written for continuation: what we are working on, the decisions and why, the files touched, the
next steps and the open questions. A successful compact leaves one dim `idle compact · 15 min idle ·
84k → 12k tokens` line in the transcript; a failed one leaves the error there and is not retried
until you are back. TUI only. Config is optional and lives in `~/.pi/agent/idle-compact.json`:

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
runs once on the next start with its schedule moved back into the future. The status line shows how
many tasks are pending. TUI only: a headless `pi -p` run neither fires nor claims anything.

### `plan-flow`

Keeps the grilling flow honest at its last step. The skill says: write the plan as `status: draft`,
then ask the execution question through `ask_user_question`. GLM regularly does the first and ends
the turn with a summary instead of the second (observed: twelve rounds asked, a 900-line plan
written, then a text message and silence). When a run wrote a draft plan under `.pikit/plans/` and
ended without the question, this continues the run once with a hidden instruction to ask it — a dim
`plan-flow: …` line in the transcript, nothing else. An approved plan, a question already asked, or
a second nudge in the same run is left alone.

### `flow`

| Module | What it does |
| --- | --- |
| `extensions/flow.ts` | Parses the Tasks table of a plan in `.pikit/plans`, computes the next wave — rows whose `Depends on` are done and whose `Files` do not overlap, at most 4 — and hands the model the exact `subagent` call; while a plan is active, every run's system prompt says so and the footer counts the rows done |
| `plan_next` | The read-only tool the model calls before each step: the row counters, the wave, the call, the table's problems per row; without `plan`, the active plan. The way back after a compaction — everything is recomputed from the file. On screen it is compact — a heading with the counters, the wave one line per row with its agent, the call in one line — and the whole text is one Ctrl+O away |
| `/flow` | `/flow <plan>` activates a plan (a bare name is a file of `.pikit/plans`) and starts the run; `/flow` shows the status of the active plan; `/flow off` deactivates |
| `flow.plan` | The session entry that carries the active plan across a reload — a dim `flow: <path>` or `flow: off` line in the transcript |
| `flow.continue` | The hidden message that continues a text-only turn with a wave ready, once per run, with the wave's call; its transcript line is the dim `flow: wave Task 2, Task 3 ready — nudging` |

A plan this session writes as `status: approved` activates itself — no `/flow` needed. The model
sends one read-only `reviewer` per landed row once a wave returns, reads only the verdicts, and
marks each row the reviewer passes ` done` in the plan's Agent column; when the last row lands,
the extension writes `status: done` itself — and nothing else into the file — and then lets go of
the plan, so no later run pays a `plan_next` for it. A child sent with `task: "Task N"`
and a plan `spec` receives that row's `### Task N` section and the plan's Context.

### `swarm`

`/swarm on|off` — while it is on, every run's system prompt carries a delegation policy: reading
that spans three or more files goes to one `explorer` call first, two or more independent questions
go in one `subagent` call in `tasks` mode, and implementation is not delegated — `worker` and
`solver` still need an approved plan. `/swarm <task>` turns it on, sends the task and turns it off
when the run settles; a bare `/swarm` toggles; `/swarm on` during a task makes it stay. The mode is
a session entry, so `/reload` restores it, and the footer shows it.

Why: the `subagent` tool's description says how to delegate, and nothing said when, so the model
never did unless asked. The same shape as Kimi Code's `/swarm` — a session flag plus instructions —
minus Kimi's `AgentSwarm` fan-out tool and its push out of manual permissions. The policy is one
prompt section, and a model may ignore it — so the reading is also **gated**: while the mode is on,
the main agent's own `read` brings at most 60 lines a call and 400 lines a run, with a note on the
result saying so; past the budget the read is refused with the way out — a pointed `explorer` call,
or the lines it cites; `cat`/`head`/`tail`/`sed -n` in bash are refused the same way. `grep`,
`find`, `ls` and `git diff` stay free. When a report seems off, the model sends the explorer a
follow-up or reads the cited lines — the key bits itself, the volume in the child. A toggle rewrites
the system prompt once — one cache miss per toggle, none per turn while it is on. When the model
over- or under-delegates, the text in `extensions/swarm.ts` is the thing to tune; the numbers are
`READ_SLICE` and `READ_BUDGET` there.

### `repair`

Fixes the argument slips GLM makes regularly, in the assistant message before pi validates the
calls, so the model does not spend a round trip on a predictable error. Three days of sessions, all
GLM-5.4: `todo` called with `tasks` but no `action` (5 of 158 calls), `ask_user_question` option
labels over 60 characters (4 of 42), `edit` with a `newContent` key instead of `oldText`/`newText`
(1 of 236).

- **todo**: `tasks` or `subject` without `action` → `create`; an `id` → `update`. Anything else is
  left for pi's validation to report.
- **ask_user_question**: labels over 60 characters are cut at a word boundary with an ellipsis and
  keep a trailing `(Recommended)`; headers over 16 the same way.
- **edit**: cannot be repaired — the old text is unknown — so pi's error gets a hint appended
  (`edit` takes `oldText`/`newText` pairs; `write` replaces a whole file).

Every repair is announced with a `repair: …` line in the TUI; nothing is changed silently. The
repaired call is what the session records and the model sees on its next turn.

### `context-analyzer`

`/context` — a read-only breakdown of what fills the context window: the system prompt, the active
tool schemas and the projected messages after compaction and context edits, each with its share of
the window. Nothing here mutates the session. Useful next to `/glm`'s pressure line when the
question is *what* takes the room, not *how much*.

## Prompts

### `/execute`

Runs an approved plan as a pool of subagents: rows in dependency order, one at a time, several at
once only when their files are disjoint, a read-only `reviewer` over every landed row after each
wave — the main session reads verdicts, not diffs — at most one fix-up per row, progress marked in
the plan, nothing committed. The ordering is `plan_next`'s: it computes the next wave and hands the
exact `subagent` calls to send — the wave's, then the reviewer's.

## Skills

| Skill | What it does |
| --- | --- |
| `grilling` | Interviews you through `ask_user_question` in rounds until a plan has no assumptions left; an `explorer` subagent gathers the facts; ends by fixing the plan in `.pikit/plans/` and either doing it in-session or running it as a pool of `worker`/`solver` subagents |
| `brainstorm` | Divergent idea pool → ranked shortlist → depth on the ones you pick, for product and technical decisions |
| `frontend-design` | Aesthetic direction, typography, palette, layout and motion for pages whose look matters |

`grilling` needs `ask_user_question` and the `subagent` extension. `frontend-design` is vendored
from `anthropics/claude-plugins-official` and `anthropics/claude-cookbooks`; its licenses sit next
to the skill.

## Companion packages

Separate pi packages, installed once into personal settings:

```bash
pi install npm:@juicesharp/rpiv-todo
pi install npm:@juicesharp/rpiv-ask-user-question
pi install npm:@juicesharp/rpiv-advisor
pi install npm:pi-web-access
```

| Package | What it brings |
| --- | --- |
| `@juicesharp/rpiv-todo` | The task list |
| `@juicesharp/rpiv-ask-user-question` | Structured questions to the user, with options to pick from |
| `@juicesharp/rpiv-advisor` | A stronger reviewer model to ask for guidance |
| `pi-web-access` | `web_search` and `fetch_content` |

## Configuration

`pi install` only manages extensions, skills, prompts and themes. The rest of the setup is
`~/.pi/agent`, and this repo keeps a copy of it in [`config/`](config) so a new machine can be
rebuilt from here. Copy the files over by hand — nothing restores them automatically.

| File in `~/.pi/agent` | What it holds | Copy in `config/` |
| --- | --- | --- |
| `settings.json` | Personal preferences and the package list | yes |
| `glm.json` | The router's two lanes — here both on `zai/glm-5.4` | yes |
| `keybindings.json` | Session actions without a default key: `Ctrl+Shift+N` new session, `Ctrl+Shift+T` tree, `Ctrl+Shift+R` resume, `Ctrl+Shift+K` fork | yes |
| `mcp.json` | Playwright MCP as a headless browser | yes |
| `bottom.json` | Bottom chrome overrides; every default lives in the code | yes |
| `web-search.json` | The `pi-web-access` config, with its keys | example only, keys `<redacted>` |
| `auth.json`, `sessions/`, `models-store.json`, `memory/` | Credentials, chat history, the pi.dev catalog cache, long-term memory | no — they stay on the machine |

Custom providers or models, if I ever add any, would live in `models.json`; that file is not needed
today.

### `settings.json`

Only the personal preferences and the package list matter here; the copy in `config/` also carries
the values `glm apply` wrote, which the kit restores on its own.

- `codemode` is switched on by `glm` at every start. Scripts run tool calls in parallel and filter
  the output before it reaches the model — on a 1M window worth more than the latency: less
  context, later compaction, a longer-lived prompt cache. `codemode.mode` stays at the default `on`,
  so the declared tools stay in front of the model and scripts are for batches — reading a dozen
  files and returning only the signatures. Edits and writes go through the ordinary tools: a script
  that fails halfway is not undone.
- `enabledModels` narrows what `/model` and `Ctrl+P` cycle through to the router and its model; the
  rest of the catalog stays reachable by typing the ID.
- `steeringMode: "all"` delivers every message queued while the agent works together after the
  current turn, instead of one per turn.

<details>
<summary>settings.json</summary>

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

</details>

### `mcp.json`

[Playwright MCP](https://github.com/microsoft/playwright-mcp) as a headless browser, with the hot
tools loaded directly and the rest of its 45 behind `tool_search`.

- `--isolated` keeps the profile in memory, so logins do not survive a session.
- `--no-webmcp` stops pages from registering their own tools.
- `--caps vision,pdf,devtools` adds PDF, vision and devtools tools.
- Auto-named screenshots and snapshots land in `/tmp/playwright-mcp`, which macOS clears on reboot.
- File access stays restricted to the workspace root — no `--allow-unrestricted-file-access`.
- Against Cloudflare and friends Playwright is detectable: prefer `web_search`/`fetch_content`, and
  treat a 403 as an answer instead of fighting it.

<details>
<summary>mcp.json</summary>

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

</details>

### `bottom.json`

Written by the extension itself; every default lives in the code, so it only needs to exist to
override something.

<details>
<summary>bottom.json</summary>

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

</details>

### `web-search.json`

The `pi-web-access` config is not backed up with its keys:
[`config/web-search.example.json`](config/web-search.example.json) carries the routing and the model
with `<redacted>` in both key fields. Fill in your own keys after copying it.

## Develop

`glm`, `subagent` and `idle-compact` have tests against a mock of the Z.ai endpoint; the subagent
and fresh-install tests spawn a real `pi` (so `pi` must be on the PATH). They need the dev
dependencies, which pi itself never loads:

```bash
npm install          # dev dependencies only, for the tests
npm test             # node --test "test/**/*.test.ts"
npm run check        # tsc --noEmit over extensions/glm, extensions/subagent and test
```

The package declares its resources under `pi` in `package.json`, so nothing is discovered by
convention and nothing outside `extensions/`, `skills/` and `prompts/` loads.

## License

MIT. The `frontend-design` skill is third-party content under its own licenses, kept in
`skills/frontend-design/`.

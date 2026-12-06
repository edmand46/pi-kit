---
name: flow-v1
status: done
mode: agents
created: 2026-12-06
---

## Context

**flow v1** — an extension that drives the execution of an approved plan instead of the model: it parses the Tasks table, computes the next wave of rows with disjoint Files (at most 4), hands the model one ready `subagent` call, continues a text-only turn once per run with a hidden message, and writes `status: done` itself when the last row lands. `plan_next` is a read-only tool and the way back after a compaction.

Decisions from the interview that a reader cannot infer:

- **Marks.** The only mark is `done`, appended to the Agent cell (`worker done`, `self done`). `self` alone is an agent name — an open row for the model itself. A row is finished iff its Agent cell contains the token `done`.
- **`Task N` expansion.** A child sent with `task: "Task N"` and a plan `spec` receives the plan's `### Task N — …` section verbatim plus the plan's `## Context` section. A missing section is an error, like a specGate failure. Only the exact string `Task N` (`/^Task\s+(\d+)$/`) is a reference; anything else passes through as today — a fix-up text is never expanded.
- **`plan_next`.** `plan` is optional and falls back to the active plan (session entry `flow.plan`); with neither, an error listing `.pikit/plans/*.md`. `status: draft` → a refusal without a call. `mode: self` → ready rows listed as "yours", no call, no nudge.
- **`/flow`.** No argument → status of the active plan or "no active plan". `off` → deactivate. `<plan>` → activate (a bare name resolves to `.pikit/plans/<name>.md`), show the status, and start the model with a follow-up message. A draft plan can be activated; the nudge fires only for `status: approved` + `mode: agents`.
- **Auto-activation.** When a `write`/`edit` of this session makes a plan file `approved`, flow activates it (appends `flow.plan`) — no `/flow` needed.
- **Paths.** The active plan is stored and passed as an absolute path (entry data and `spec` in the call).
- **Files overlap** (for waves): entries are globs; two rows overlap when a pair matches as a glob in either direction or one entry is a directory prefix of the other. An empty Files cell overlaps nothing and is not a problem.
- **Problems reported per row:** structure (missing `### Task N` section, orphan section, duplicate or out-of-order numbers, non-integer `#`), Depends on (syntax other than `—` / `N` / `N, M`, unknown row, self-reference), Agent (unknown token, empty cell). Files are not validated. A row with a problem is never ready (blocked with its reason); the call is built from the clean rows; a table without a header → only problems.
- **`status: done`** is written by the extension at `turn_end` of the active plan when every row is `done` — the only write to the plan file.
- **System-prompt section on restore:** the path, status, N/M and the instruction to call `plan_next` before each step — no live wave.
- **One nudge per run** (reset at `agent_start`), only for a text-only turn (zero tool calls).
- **Facts.** `subagent` has no `mode` parameter — the ready call is `subagent({ tasks: [...] })` (`extensions/subagent/index.ts:562-571`). MAX_CONCURRENCY = 4; more than 8 tasks is an error. The turn_end results of several extensions are merged by pi's runner (`dist/core/extensions/runner.js:776-820`), so flow and plan-flow do not collide.
- **Tests live in new files:** `test/flow.test.ts`, `test/subagent/plan-section.test.ts`.

## Tasks

| # | Task | Files | Agent | Depends on | Acceptance |
|---|---|---|---|---|---|
| 1 | Parser, waves and the `plan_next` tool in `extensions/flow.ts`; register and type-check the extension | extensions/flow.ts, package.json, tsconfig.json | solver done | — | `npm run check` clean; the module imports and lists its exports; `node --test` stays green |
| 2 | Runtime: `/flow`, entry `flow.plan`, lazy restore, auto-activation, the nudge, `status: done` | extensions/flow.ts | solver done | 1 | `npm run check` clean; `node --test test/plan-flow.test.ts` green; the handlers of the section are present |
| 3 | Expand `Task N` into the plan section in subagent + its test | extensions/subagent/index.ts, test/subagent/plan-section.test.ts | solver done | — | `npm test` green with the new file; `npm run check` clean |
| 4 | Mock tests for flow | test/flow.test.ts | solver done | 1, 2 | `npm test` green: the four tests of the section |
| 5 | Docs: SKILL.md, execute.md, README, CHANGELOG, version 1.8.0 | skills/grilling/SKILL.md, prompts/execute.md, README.md, CHANGELOG.md, package.json | worker done | 1, 2, 3, 4 | the diff matches the wording of the section; `npm run check` clean |

### Task 1 — Parser, waves and the `plan_next` tool

Files: `extensions/flow.ts` (new), `package.json`, `tsconfig.json`. Touch nothing else. Do not bump the package version (Task 5 does).

**Create `extensions/flow.ts`** as an ESM TypeScript extension for pi — `export default function flow(pi: ExtensionAPI)` — loaded from source like `extensions/plan-flow.ts`. Read `extensions/plan-flow.ts` first: same imports (`readFileSync` from `node:fs`, `resolve` from `node:path`, types from `@earendil-works/pi-coding-agent`, `Type` from `@earendil-works/pi-ai` or wherever `extensions/subagent/index.ts` imports TypeBox), same factory shape, `erasableSyntaxOnly` (no enums, no parameter properties). The file has two layers.

**A. Pure functions — exported, no pi imports:**

```ts
export type PlanProblem = { row: number | null; message: string };
export type PlanRow = {
	n: number; name: string; files: string[]; agent: "worker" | "solver" | "self" | null;
	done: boolean; deps: number[]; section: string | null; problems: string[];
};
export type Plan = {
	path: string; name: string | null; status: "draft" | "approved" | "done" | null;
	mode: "agents" | "self" | null; rows: PlanRow[]; problems: PlanProblem[]; context: string | null;
};
export function parsePlan(path: string, raw: string): Plan;
export function overlap(a: string[], b: string[]): boolean;
export type Wave = {
	ready: number[]; later: number[]; yours: number[]; done: number[];
	blocked: { row: number; reason: string }[];
};
export function nextWave(plan: Plan): Wave;
export function formatCall(plan: Plan, wave: Wave): string;
export function formatStatus(plan: Plan, wave: Wave): string;
```

Parsing rules, exact:

- Frontmatter: `parseFrontmatter` from `@earendil-works/pi-coding-agent` (as `extensions/subagent/index.ts:35`). `name` is a string or `null`; `status` is `draft` / `approved` / `done` or `null`; `mode` is `agents` / `self` or `null`.
- **Table.** The first line that starts with `|` and whose cells (split on `|`, trimmed, the empty first and last cells dropped) equal `["#", "Task", "Files", "Agent", "Depends on", "Acceptance"]`. The next line is the separator (every cell matches `/^:?-+:?$/`) — skip it. Every following line that starts with `|` is a row, until the first line that does not. No header → `rows = []` and `problems = [{ row: null, message: "no Tasks table (header `| # | Task | Files | Agent | Depends on | Acceptance |`) found" }]`.
- **`#`.** `/^\d+$/` → an integer; otherwise the problem `Task <#>: \`#\` is not an integer` and the raw cell as the row's key (the row is kept, blocked).
- **Task** → `name` (trimmed, verbatim).
- **Files.** Split on `,`, trim, drop empties, `\` → `/`. No validation.
- **Agent.** Split the cell on `/[\s,·/—–-]+/` → tokens. `agent` = the first token among `worker` / `solver` / `self`; `done` = the tokens include `done`. Any other token → `Task N: unknown agent \`<token>\` (worker | solver | self | done)`. An empty cell → `Task N: Agent cell is empty`. `done` alone: `agent = null`, `done = true`, no problem.
- **Depends on.** `—`, `–`, `-` or empty → `[]`. Otherwise split on `,` and whitespace; every token must match `/^\d+$/`, else `Task N: Depends on \`<cell>\` — only \`—\`, \`1\` or \`1, 2\``. A number that is no row → `Task N: depends on unknown row <x>`; the row's own number → `Task N: depends on itself`.
- **Sections.** Headings match `/^###[ \t]+Task[ \t]+(\d+)(?:[ \t]*[—–-:][ \t]*(.*))?[ \t]*$/m`; the body is the text up to the next line matching `/^#{1,3}\s/`, trimmed. A row without a section → `Task N: no \`### Task N — …\` section in the plan`. A section whose number has no row → a table-level problem `{ row: null, message: "\`### Task <x>\` section has no row in the table" }`.
- **Numbers.** A duplicate `#` → `Task N: duplicate row number`. Numbers that are not 1..K in file order → `Task N: out of order (expected <m>)`.
- **Context.** The body under `/^##\s+Context\b/im` up to the next `/^##\s/` heading, trimmed; `null` when absent.
- `rows[i].problems` holds the row's messages; `plan.problems` holds all messages — table-level ones first, then per row in file order.

Readiness, `nextWave(plan)`:

- `done` rows → `wave.done`.
- A row with problems is never ready: `blocked` with `reason = problems.join("; ")`.
- Otherwise, when some dependency is not done → `blocked` with `waits for Task <x>` (the unfinished dependencies, ascending).
- Open, clean, `agent === "self"` → `yours`.
- Open, clean, agent `worker` / `solver`, dependencies done → a candidate, ascending `n`. Greedy: take a candidate when `overlap(candidate.files, taken.files)` is false for every taken row; stop at 4 taken. Not taken → `later`.
- `overlap(a, b)`: for every pair `(x, y)` — `x === y` → true; `x` ends with `/` and `y` starts with `x` (or the other way round), or `y.startsWith(x + "/")` (or the other way round) → true; a glob match in either direction: build a RegExp from the entry (`**/` → `(?:.*/)?`, `**` → `.*`, `*` → `[^/]*`, `?` → `[^/]`, everything else escaped, anchored) and test the other entry against it. An empty array overlaps nothing.

`formatCall` — one item per line, tab-indented, the plan's absolute path:

```
subagent({ tasks: [
	{ agent: "solver", spec: "<abs path>", task: "Task 2" },
	{ agent: "worker", spec: "<abs path>", task: "Task 3" },
] })
```

`formatStatus` — the whole text `plan_next` returns, exactly this layout (brackets filled; empty sections omitted):

```
Plan: <name, or the file name> — <status, or "no status">, mode: <mode, or "—">
Path: <abs path>
Rows: <total> total · <done> done · <yours> yours · <open> open · <ready> ready now · <blocked> blocked
Wave: Task 2 — <name> [solver], Task 3 — <name> [worker]
Later (files overlap the wave): Task 4
Yours (do them yourself, in order): Task 5 — <name>
Blocked: Task 6 — <reason>
Problems:
- <message>
```

then exactly one ending:

- `status` is `draft` or `null` → `The plan is draft — approve it (status: approved) first; nothing to run.`
- every row done, or `status === "done"` → `All <total> rows are done. Nothing to run.` (zero rows → `The plan has no rows. Nothing to run.`)
- `mode === "self"` → the line `Ready:` instead of `Wave:`, then `Mode: self — do the ready rows yourself in this session, mark each row done when it lands.`
- `wave.ready` non-empty →

```
Call exactly this now, and nothing else in this turn:

<formatCall>

After it returns: review from the working tree — `git diff --stat`, the diff of each row's Files, its Acceptance check — then mark each reviewed row ` done` in the plan's Agent column (append ` done` to the cell). If you already sent that call in this run, do not send it again: review and mark instead.
```

- otherwise → `Nothing is ready: <open> open rows wait on Task <blocked rows, ascending>. Nothing to run.`

**B. The `plan_next` tool** — `pi.registerTool`:

```ts
name: "plan_next", label: "Plan next",
description: "Read-only status of a plan in .pikit/plans: row counters, the next wave of rows with disjoint Files, the exact subagent call to send, and the table's problems per row. Without `plan`, the active plan (/flow).",
parameters: Type.Object({ plan: Type.Optional(Type.String({ description: "Path to the plan file; default: the active plan" })) }),
annotations: { readOnlyHint: true },
```

`execute(_toolCallId, params, _signal, _onUpdate, ctx)`:

- `path = params.plan ? resolve(ctx.cwd, params.plan) : state.active` (the module state below). No path → the text `No active plan and no \`plan\` given. Plans: <names of .pikit/plans/*.md under ctx.cwd, or "none">`.
- Not a file → `Plan not found: <path>`.
- Otherwise `parsePlan` + `nextWave` + `formatStatus`; return `{ content: [{ type: "text", text }], details: { plan: <abs path>, status, mode, wave, problems } }`.

**C. State** — module-level inside the factory: `FlowState { active: string | null; nudged: boolean; restored: boolean }`, `active = null` at start. Task 2 adds the restore and the entry; nothing else in this task touches it.

**D. Register and type-check.** `package.json` → add `"./extensions/flow.ts"` to `pi.extensions` right after `./extensions/plan-flow.ts`; nothing else in the file. `tsconfig.json` → add `"extensions/flow.ts"` to `include`.

Checks: `npm run check` is clean; `node -e 'import("./extensions/flow.ts").then(m => console.log(Object.keys(m)))'` prints the exported names; `npm test` stays green.

Do not touch: `extensions/plan-flow.ts`, `extensions/swarm.ts`, `extensions/subagent/`, `test/`, docs. No new dependencies.

### Task 2 — Runtime: `/flow`, entry `flow.plan`, restore, auto-activation, the nudge, `status: done`

Files: `extensions/flow.ts` only. Everything below is added to the factory of Task 1.

Read `extensions/swarm.ts` first and mirror it: `restore` (`:62-70`, `:110-113`), `session_start` + `before_agent_start` (`:122-132`), the command (`:135-151`), the entry renderer (`:153-155`), `ctx.ui.setStatus`. Read `extensions/plan-flow.ts:59-103` for the tool-call tracking, `isPlanPath` and the `turn_end` return shape.

- `restore(ctx)`: scan `ctx.sessionManager.getEntries()` backwards for `type === "custom" && customType === "flow.plan"`; a string `data.path` → `state.active`; `null` / missing → `state.active = null`. Set `state.restored = true`.
- `session_start` → `restore(ctx)`. `before_agent_start` → `if (!state.restored) restore(ctx)`; then with an active plan set `event.systemPromptOptions.sections["flow"]` to:

```
Flow: the active plan is <abs path> (<status>, <done>/<total> rows done). Before each step call `plan_next`; send exactly the call it returns; review from the working tree; mark each landed row `done` in the plan's Agent column. When plan_next says nothing is ready, report and stop. `/flow off` deactivates.
```

(`(unreadable)` instead of the parentheses when the file cannot be parsed.) No active plan → `delete event.systemPromptOptions.sections["flow"]`. Status bar: `if (ctx.hasUI) ctx.ui.setStatus("flow", "<file name> · <done>/<total>")`, `undefined` when inactive — update it wherever `state.active` changes.
- `agent_start` → `state.nudged = false`.
- `activate(path, ctx)`: when `state.active !== path` → `pi.appendEntry("flow.plan", { path })`, `state.active = path`, status bar.
- `deactivate(ctx)`: `pi.appendEntry("flow.plan", { path: null })`, `state.active = null`, status bar.
- `pi.registerEntryRenderer("flow.plan", …)` → one dim line `flow: <path>` or `flow: off` (the theme API as in `swarm.ts:153-155`).
- **`/flow`** — `pi.registerCommand("flow", { description: "Flow: /flow <plan> — activate a plan and drive its execution; /flow — status; /flow off — deactivate", getArgumentCompletions, handler })`. Completions: `off` and the file names of `.pikit/plans/*.md` under `ctx.cwd`, filtered by the prefix, as `AutocompleteItem`s (see `swarm.ts:138-149`). Handler, `args` trimmed:
	- empty: active → `ctx.ui.notify(statusText, "info")` where `statusText = formatStatus(parsePlan(...), nextWave(...))` of the active plan (a read error → that message); no active plan → `notify("No active plan. /flow <plan> — plans: <names, or none>")`. Return.
	- `off` → `deactivate(ctx)`, `notify("flow: off")`.
	- otherwise: `path`: when `args` has no `/` and does not end with `.md` → `resolve(ctx.cwd, ".pikit/plans", args + ".md")`, else `resolve(ctx.cwd, args)`. Not a file → `notify("Plan not found: <path>", "warning")`, return. `activate(path, ctx)`; `notify(statusText, "info")`; `pi.sendUserMessage("Flow: the plan <path> is active. Call plan_next and send exactly what it returns.", { deliverAs: "followUp" })`.
- **`turn_end`** — one handler, in this order; `return undefined` unless a nudge is due:
	1. `event.message.role !== "assistant"` → `undefined`.
	2. **Auto-activation.** For every `item` of `event.message.content` with `type === "toolCall"`, name `write` or `edit`, whose `arguments.path` matches `isPlanPath` (the regex of `plan-flow.ts:37-39`): `p = resolve(ctx.cwd, path)`; when the file exists and `parsePlan(p, raw).status === "approved"` → `activate(p, ctx)`. A read error → skip.
	3. No active plan → `undefined`. Read it; a read error → `undefined`.
	4. **`status: done`.** When `plan.status === "approved"`, `plan.rows.length > 0`, every row is `done` and there is no table-level problem → replace the frontmatter's `status:` line (`/^status:.*$/m` inside the `---` block) with `status: done`, `writeFileSync(path, raw)`, return `undefined`. This is the only write to the plan file.
	5. `plan.status !== "approved" || plan.mode !== "agents"` → `undefined`.
	6. `state.nudged` or a tool call in `event.message.content` → `undefined`.
	7. `wave = nextWave(plan)`; `wave.ready.length === 0` → `undefined`.
	8. `state.nudged = true`; return:

```ts
{
	entries: [
		...event.entries,
		{ type: "custom", customType: "flow.nudge", data: { path: state.active, wave: wave.ready } },
		{ type: "custom_message", customType: "flow.continue", display: false, content: nudgeText },
	],
	continue: true,
}
```

	with `nudgeText`:

```
Flow: the active plan <abs path> has a wave ready. Call exactly this tool now, and nothing else in this turn:

<formatCall(plan, wave)>

After it returns, review from the working tree and mark each reviewed row `done` in the plan's Agent column. If you already sent that call in this run, do not send it again: review the working tree and mark the rows instead.
```

	`pi.registerEntryRenderer("flow.nudge", …)` → one dim line `flow: wave Task 2, Task 3 ready — nudging`.

Checks: `npm run check` clean; `node --test test/plan-flow.test.ts` green; `grep -n "registerCommand\|appendEntry\|turn_end\|before_agent_start\|writeFileSync\|registerEntryRenderer" extensions/flow.ts` shows every piece above. The mock tests are Task 4's.

Do not touch: every other file. No new dependencies.

### Task 3 — Expand `Task N` into the plan section in subagent

Files: `extensions/subagent/index.ts`, `test/subagent/plan-section.test.ts` (new). Touch nothing else.

In `extensions/subagent/index.ts`, next to `readSpecStatus` (`:337-345`) and `specGate` (`:347-355`):

```ts
const TASK_REF = /^Task\s+(\d+)$/;
/** `undefined` when `task` is not a `Task N` reference; the expanded task text otherwise. Throws when the plan has no such section. */
export function expandPlanTask(spec: string | undefined, task: string, cwd: string): string | undefined
```

- `!spec` or `!TASK_REF.test(task.trim())` → `undefined`.
- Read the plan at `path.resolve(cwd, spec)`. Find the `### Task N — <name>` heading with `/^###[ \t]+Task[ \t]+<N>(?:[ \t]*[—–-:][ \t]*(.*))?[ \t]*$/m` (N = the captured number) and its body — up to the next `/^#{1,3}\s/` heading, trimmed. No heading → `throw new Error(\`the plan ${abs} has no \`### Task ${N}\` section\`)`.
- The `## Context` body the same way (`/^##\s+Context\b/im`, up to the next `/^##\s/`); optional.
- Return (the Context part omitted when absent):

```
Task <N> — <name, or "from the plan">

<section body, verbatim>

Context (from the plan):
<context body, verbatim>
```

**Where it applies:** in the one place the child's prompt is built from `options.spec` and `task` (`Task: ${task}` at `:496`) — the task text becomes `expandPlanTask(options.spec, task, effectiveCwd) ?? task`, for every mode (single, `tasks`, `chain`), after the `{previous}` substitution of chain mode (`:697`). Order: specGate first, then the expansion. A thrown error fails the whole call before any child is spawned, exactly as a specGate failure does — reuse the path that handles `specGate`'s error string (`:676-682`), with the thrown message as the text.

**Test `test/subagent/plan-section.test.ts`** — `node:test` + `node:assert/strict`, the imports and style of `test/subagent/subagent.test.ts`. Write the fixture plan into `mkdtempSync` before the tests: frontmatter `status: approved`, `mode: agents`, a `## Context` section with one line, rows in a Tasks table, and the sections `### Task 1 — First` and `### Task 2 — Second` with two-line bodies.

1. `expandPlanTask(planPath, "Task 2", tmp)` starts with `Task 2 — Second`, contains the section body verbatim and `Context (from the plan):` followed by the context line.
2. `expandPlanTask(planPath, "Task 2: add the missing test", tmp)` and `expandPlanTask(undefined, "Task 2", tmp)` → `undefined`.
3. `expandPlanTask(planPath, "Task 9", tmp)` throws with `/has no \`### Task 9\` section/`.
4. Through the tool: a `tasks` call with `task: "Task 9"` returns the error text and spawns no child; and a `tasks` call with `task: "Task 1"` spawns the child with the section body in its prompt — use whatever fake-child harness `test/subagent/subagent.test.ts` already has to capture the prompt; if it cannot capture the prompt, keep the first half and say so in `## Notes`.

Checks: `npm test` green with the new file; `npm run check` clean.

Do not change: the parameters schema, the report format, specGate's semantics, `MAX_CONCURRENCY`. Existing snapshots in `test/subagent/*.test.ts` stay as they are — if one of them sends a literal `Task N` with a spec, the expansion now applies: give that fixture plan the matching section rather than editing the snapshot, and say so in `## Notes`.

### Task 4 — Mock tests for flow

Files: `test/flow.test.ts` (new). Touch nothing else — not `extensions/`, not `test/helpers/`. When the extension or a helper is in the way, stop and return `## Notes` with the smallest failing case instead of changing it.

Harness: `test/helpers/session.ts` (`createMockSession`, `MockSession.run`, `dispose`) and `test/helpers/mock-zai-server.ts` (`startMockZai`, `setSteps`; a step is `{ text?, toolCalls?: [{ name, arguments }] }`). Read `test/plan-flow.test.ts` first and follow its shape (`:92-113`): the extension via `extensionPaths: [<abs path of extensions/flow.ts>]`, the tools the scripts need registered the way `writeTool()` / `askTool()` are (`:21-44`) — check `test/helpers/session.ts:166-181` for how `noTools: "all"` and the explicit tool list interact, and make `plan_next` callable from a scripted step (`{ name: "plan_next", arguments: {} }`); a `write` step uses a real `edit`-like tool as `writeTool()` does, with the full new file content. Put the shared fixture builder in the test file.

Fixtures — written to `join(mock.cwd, ".pikit", "plans", "demo.md")` before `mock.run(...)`:

- `CHAIN`: `status: approved`, `mode: agents`; a `## Context` section with one line; the Tasks table with rows 1 (`a.ts`, solver, —), 2 (`b.ts`, worker, 1), 3 (`c.ts`, worker, 1), 4 (`d.ts`, solver, `2, 3`); sections `### Task 1 — …` to `### Task 4 — …`. Variants mark rows by changing the Agent cell (`solver` → `solver done`).
- `BROKEN`: approved; rows 1–4 as in CHAIN; row 5 (`e.ts`, worker, —) without a section; row 6 (`f.ts`, worker, `9`); row 7 (`g.ts`, `intern`, —); sections 1–4, 6, 7.
- `DRAFT`: CHAIN with `status: draft`.

Tests (read the `plan_next` result from the `toolResult` entry of `mock.session.sessionManager.getEntries()`, or from the step's result the way `plan-flow.test.ts` reads entries):

1. **`1 → (2, 3) → 4`.** One session, four runs of `/flow demo`, each followed by the steps `[{ name: "plan_next", arguments: {} }]` and a text step; rewrite the fixture between the runs:
	- row 1 done → the result contains `Task 2 — `, `Task 3 — `, `task: "Task 2"`, `task: "Task 3"`, and the `Wave:` line;
	- rows 1, 2 done → `task: "Task 3"` and not `task: "Task 4"`;
	- rows 1–3 done → `task: "Task 4"`;
	- all four done → `All 4 rows are done.`
	Also assert: the entries include a `custom` / `flow.plan` entry with the absolute path; the first request body after `/flow demo` carries the system-prompt section (`/plan_next/` in `JSON.stringify(server.requests[0].body)`); after each of the first three runs the file is byte-identical to its fixture — the text step is a text-only turn with a wave ready, so each of those runs ends with one `flow.nudge` and one continued request served by the mock's default step (expected, not asserted); after the fourth run the frontmatter says `status: done` and the body outside the frontmatter is unchanged.
2. **A broken table → the list of problems.** Fixture BROKEN → `/flow demo` → `plan_next` → the result contains ``no `### Task 5` ``, `depends on unknown row 9`, ``unknown agent `intern` ``; the wave is still `task: "Task 1"`; `Blocked:` names 5, 6 and 7. Then `DRAFT` → `/flow demo` → `plan_next` → `The plan is draft`.
3. **A text-only turn → one continuation.** Fixture CHAIN with row 1 open → steps `[{ text: "Готово" }, { text: "Всё." }, { text: "Конец." }]` → `await mock.run("/flow demo")`. Exactly one `custom` / `flow.nudge` entry with `data.wave` deep-equal to `[1]`; exactly one `custom_message` / `flow.continue` entry with `display: false` whose content matches `/Call exactly this tool now/` and `/task: "Task 1"/`; the request body after the first nudge contains the nudge text; the file is unchanged.
4. **`status: done` is written by the extension.** Fixture CHAIN with rows 1–3 done, `status: approved` → steps: `write` the whole file with row 4 as `solver done` (status still `approved`), then a text step → `await mock.run("отметь 4")`. The file's frontmatter now says `status: done`; the body outside the frontmatter is unchanged; no `flow.nudge` entry.

Checks: `npm test` green; `npm run check` clean (`test/` is in tsconfig).

### Task 5 — Docs: SKILL.md, execute.md, README, CHANGELOG, version 1.8.0

Files: `skills/grilling/SKILL.md`, `prompts/execute.md`, `README.md`, `CHANGELOG.md`, `package.json`. No code. Leave `prompts/execute.md`'s frontmatter and `package.json`'s `scripts`, `devDependencies`, `peerDependencies`, `pi` untouched.

1. `skills/grilling/SKILL.md` — replace everything from the heading `## Execute a plan (the pool)` to the end of the file with:

```
## Execute a plan (the pool)

When the plan is approved with `mode: agents`, execute it now — no further
prompt from the user. Later, `/execute <plan>` or `/flow <plan>` does the same
for an approved plan. The `flow` extension drives the run; you do not order the
rows yourself.

1. **Ask the dispatcher.** Call `plan_next({ plan: "<plan path>" })` — or
   `plan_next({})` once the plan is active (flow activates a plan itself when
   a session writes it as `approved`; `/flow <plan>` does it by hand). It
   returns the row counters, the next wave (rows whose `Depends on` are done
   and whose `Files` do not overlap, at most 4), the problems of the table per
   row, and the exact `subagent` call to send.
2. **Send exactly that call** — `subagent({ tasks: [{ agent, spec, task: "Task N" }, …] })`
   — and nothing else in that turn. A child sent `task: "Task N"` receives that
   row's `### Task N` section and the plan's Context.
3. **Review** after every task, from the working tree, not from the agent's
   word: `git diff --stat`, read the diff of the listed files, run the plan's
   acceptance check. A task that returns `## Notes` with a spec problem is a
   task that stopped — fix the spec section before sending it again.
4. **Fix up** at most once per task: send the same agent the specific correction
   (same `spec`, task = what is wrong and what the section requires — never
   `Task N`, which expands to the section again). If it is still wrong after
   that, do the task yourself and mark the row `self done` — do not spin.
5. **Record** progress in the plan: append ` done` to the row's `Agent` cell as
   it lands (`worker done`, `solver done`; `self done` for a row you did
   yourself), so an interrupted run can be resumed. `self` alone is an agent
   name — a row for you to do in this session. When the last row lands, the
   extension sets `status: done` itself; write nothing else into the file.
6. **Commit nothing.** The changes stay in the working tree for the user.

A text-only turn with a wave ready is continued once per run by a hidden
message from flow. `plan_next` is also the way back after a compaction — it
recomputes everything from the file.

When the pool is done, report in one message: what landed, what you did
yourself, what is still open — and the plan path.
```

2. `prompts/execute.md` — keep the frontmatter; replace the numbered list and the closing sentence of the body with:

```
1. Read the plan. Its frontmatter must say `status: approved`; if it says `draft`, stop and say so — it is approved at the end of a grilling round, or by editing the frontmatter. If the plan is not active yet, `/flow <plan>` activates it.
2. Call `plan_next({ plan })` — or `plan_next({})` for the active plan. It returns the next wave: rows whose dependencies are done and whose files do not overlap, at most 4, and the exact call to send.
3. Send exactly what it returned: `subagent({ tasks: [{ agent, spec, task: "Task N" }, …] })`. A child sent `task: "Task N"` gets that section of the plan.
4. Review every result from the working tree — `git diff --stat`, the diff of the listed files, the row's acceptance check — not from the agent's summary. A `## Notes` with a spec problem means the agent stopped: fix the section, then send it again. At most one fix-up per row; after that do it yourself and mark the row `self done`.
5. Append ` done` to each row's `Agent` cell as it lands; the extension sets `status: done` when the last one does. Commit nothing.

Repeat from step 2 until `plan_next` says nothing is ready. Finish with one message: what landed, what you did yourself, what is open, and the plan path.
```

3. `README.md`:
	- "What's inside" table (`:14-30`): a row `| Extension | [\`flow\`](#flow) | Drives the execution of an approved plan: parses the table, hands the next wave and the exact \`subagent\` call, nudges a stalled run |` right after the `plan-flow` row; the `/execute` row's text becomes `Runs an approved plan through \`plan_next\` and the subagent pool`.
	- Under `## Extensions`, a new `### flow` section right after `### plan-flow` (`:271-280`): a `| Module | What it does |` table in the style of the neighbours (`:82-83`) with one row each for `extensions/flow.ts`, the tool `plan_next`, the command `/flow` (`/flow <plan>`, `/flow`, `/flow off`), the entry `flow.plan`, the hidden continuation `flow.continue`; then a short paragraph: a plan written as `approved` in the session activates itself; `status: done` is written by the extension when the last row lands; `task: "Task N"` in subagent expands to the plan's section and Context.
	- In `### subagent` (`:174-211`): one sentence that `task: "Task N"` with a plan `spec` expands into that row's `### Task N` section plus the plan's Context, and a missing section is an error.
	- In `### /execute` (`:324-328`): one sentence that `plan_next` does the ordering and hands the call.
4. `CHANGELOG.md` — a new entry at the very top, under `# Changelog`, in the format of `## [1.7.0] - 2026-12-06`:

```
## [1.8.0] - 2026-12-06

### flow: a dispatcher that runs the plan
- `extensions/flow.ts`: parses the Tasks table of a plan in `.pikit/plans`, computes the next wave of rows with disjoint Files (at most 4), and hands the model the exact `subagent` call
- `plan_next({ plan })`: read-only — the counters, the wave, the call, the table's problems per row; the way back after a compaction
- `/flow <plan>` activates a plan and starts the run; `/flow` — status; `/flow off` — deactivate; a plan written as `approved` in the session activates itself
- A text-only turn with a wave ready is continued once per run by a hidden message
- The last row marked — `status: done` is written by the extension; nothing else is

### subagent
- `task: "Task N"` with a plan `spec` expands into that row's `### Task N` section plus the plan's Context; a missing section is an error

### grilling, /execute
- "Execute a plan" and `/execute` are now: call `plan_next`, send exactly what it returned, review, mark
```

5. `package.json`: `"version": "1.8.0"`; in `description`, after "a /swarm mode that delegates by default", insert ", a flow dispatcher that runs an approved plan wave by wave". Nothing else.

Checks: `npm run check` clean; `grep -n "1.8.0" package.json CHANGELOG.md` hits both; `grep -c "Order by" skills/grilling/SKILL.md` prints 0; the `### flow` heading exists in README.

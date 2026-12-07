# Changelog

## [1.9.0] - 2026-12-06

### the transcript keeps its height
- `ask_user_question` is one line in the transcript — the header and the option count while the dialog is open, the answers once it
  closes — shadowing the dialog package's preview row: on a 45-row panel the dialog took 70% of the height and the agent's text had
  the rest minus a three-row box. Under 45 rows the bottom chrome folds into the frame's three rows: pi pads the
  editor's slot to three rows whatever the editor draws, so stripping the frame saved nothing — the bottom border now
  carries the footer's gauge, cost, session time and clock, the dashboard widget and the footer render nothing, and
  the layout follows the terminal as it is resized; `scripts/probe-bottom.sh 42` shows it. `config/rpiv-todo/config.json`
  (`maxWidgetLines: 4` against the default 12) is the copy of the todo widget's budget — copy it to `~/.config/rpiv-todo/`

### subagent
- The `reviewer` stays on the router's main model, with the numbers to show for it: on the same three diffs with known bugs, `glm-5.4` high named
  the real issue in each (`pass` / `issues` / `issues` — the off-by-one at a `maxLength` boundary, a multi-character separator cut) and `glm-5.3-flash`
  high passed the systematic one and found a marginal one elsewhere (`pass` / `issues` / `pass`): a sixth of the price for a third of the sight —
  and with flash workers, a flash reviewer is the blind leading the blind
- The `worker` is fixed on `glm-5.3-flash` at `high` too, with two rules in its body: no readings of its own — a boundary or a rule the section leaves
  open goes to Notes, the row is a solver's — and a test per boundary the section names. A code A/B on one plan row, three workers: flash high
  matched `glm-5.4` high on everything mechanical at a twenty-fourth of the price ($0.013 against $0.312) and missed one `maxLength` boundary its
  own tests did not pin, which the reviewer caught; `glm-5.4` low contradicted the section and missed three, caught too. The grilling skill
  now sends the worker only rows whose section specifies every change, and `plan_next`, the nudge, `/execute` and the skill say where a stopped
  row goes next: back to the same agent for a slip in the section, to `solver` when the note names a decision the section left open
- The `explorer` is fixed on `glm-5.3-flash` at `high`, with two rules in its body: line numbers only from `read` and `grep -n` — a dump
  through `cat`/`sed -n` has none, and a reconstructed one is a guess — and read the file around a grep hit before answering. An A/B on one
  facts task, run twice: flash high was the fullest of three both times, at $0.03 against $0.09–0.14 for `glm-5.4` low, which answered from
  one grep with half "Not found" in its second run; flash low was fast and cheap and wrong on `path:line` both times
- `reviewer`: a read-only built-in agent (`router:main`, high; read, grep, find, ls, bash; `requires: spec`) that reviews one landed row of an
  approved plan — the row's section and Context, `git diff HEAD -- <Files>` plus untracked files read in full, the row's acceptance run itself —
  and answers `## Verdict` (`pass` | `issues` | `blocked`) with `## Issues` (path:line, what is wrong, against which requirement), `## Checks`
  and `## Not checked`
- `subagent` is registered `model-only`. With `codemode` on, the tool's description ended in `Codemode: tools.subagent(args) resolves to a
  string` and the model took the hint: agents started from a script, which shows one `Codemode` row instead of the live view and cancels its
  calls when it ends. The tool stays declared and is called directly; a script that tries fails with `TypeError: tools.subagent does not exist`
  and makes no call — `ALL_TOOLS` lists only the callable tools — the way a script cannot start `codemode`

### flow
- `plan_next` returns the exact reviewer call next to the wave's, in the ending and in the nudge; after a wave the main session sends it, reads
  only the verdicts and marks ` done` on `pass`; `issues` → one fix-up by the row's agent, then one re-review; `blocked` or no verdict → the
  main session reviews that row itself; the reviewer is never fix-up-ed; a row that stopped with `## Notes` is not reviewed
- `self` rows and `mode: self` go through the reviewer too; the main session reads no diffs

### grilling, /execute, README
- The Review and Fix-up steps, `/execute`, the README table and prose, the `subagent` tool description and swarm's policy name the reviewer

### swarm
- The read gate: while the mode is on, the main agent's own `read` brings at most 60 lines a call and 400 lines a run — a slice
  is noted on the result; past the budget the read is refused with the way out, a pointed `explorer` call or the lines it cites — and
  `cat`/`head`/`tail`/`sed -n` in bash are refused the same way. `grep`, `find`, `ls` and `git diff` stay free; `/swarm off` reads freely.
  The policy said "delegate first" and a model could ignore it; the gate is the part it cannot

### log-style
- Every tool without a renderer of its own — an MCP tool, mostly — gets the kit's row instead of pi's box: the name as a title
  (`playwright/browser_evaluate`), the arguments in a word, the result read as markdown — no `###`, no fences — the first ten lines
  until expand, an image counted instead of an empty box, an error's first line as the detail. A tool with a renderer of its own keeps it

## [1.8.0] - 2026-12-06

### flow: a dispatcher that runs the plan
- `extensions/flow.ts`: parses the Tasks table of a plan in `.pikit/plans`, computes the next wave of rows with disjoint Files (at most 4), and hands the model the exact `subagent` call
- `plan_next({ plan })`: read-only — the counters, the wave, the call, the table's problems per row; the way back after a compaction
- `/flow <plan>` activates a plan and starts the run; `/flow` — status; `/flow off` — deactivate; a plan written as `approved` in the session activates itself
- A text-only turn with a wave ready is continued once per run by a hidden message
- The last row marked — `status: done` is written by the extension; nothing else is — and the plan then stops being
  active, so no later run pays a `plan_next` for it; `/flow` on a finished plan refuses to wake it
- swarm's policy names the way in: plan → approve → flow runs it
- `plan_next` on screen is compact — a heading with the counters, the wave one line per row with its agent, the call in
  one line — and the whole text is one Ctrl+O away; the wave in the text is one line per row too, without a `Path:` line

### subagent
- `task: "Task N"` with a plan `spec` expands into that row's `### Task N` section plus the plan's Context; a missing section is an error
- A row is compact and even: its title is the section's heading for a `Task N` reference, the status and the facts follow
  it with no padding between them — no hole beside a long command — and no cut leaves a reset inside the line, which
  dropped the tool box's background for the rest of it (the black stripe of a row with a long command)
- `npm test` runs green inside a child: a worker's acceptance check inherits `PIKIT_SUBAGENT`, and the harness now clears it
  for itself while the children keep it — the first dogfood run had to tell its children to test in a plain shell
- `/flow <name>.md` resolves under `.pikit/plans`, like a bare name

### grilling, /execute
- "Execute a plan" and `/execute` are now: call `plan_next`, send exactly what it returned, review, mark

### scoreboard
- `npm run scoreboard -- --latest` (or a session file): what a plan run cost and where it stumbled, read from the
  transcript alone — rounds and questions, the user's time in forms, the explorer's facts, the plan's rows and
  marks, `subagent` calls single or batched, fix-ups, the review per row, turns that ended in text, nudges,
  compactions, wall, child tokens. Reads only. The first run it measured: 5 rows in 52 minutes, 4 `tasks` calls,
  no fix-ups, $4.27 in children against $0.23 in facts, 2.6 review actions per row.

## [1.7.0] - 2026-12-06

### `/swarm`: delegate before doing

- **swarm.** `/swarm on|off` puts a delegation policy in every run's system prompt while it is on:
  reading across three or more files goes to one `explorer` call first, two or more independent
  questions go in one `subagent` call, and implementation stays here — `worker` and `solver` still
  need an approved plan, and the policy says so, or the model spends calls on delegations the gate
  rejects. `/swarm <task>` turns it on, sends the task and turns it off when the run settles; a
  bare `/swarm` toggles; `/swarm on` during a task makes it stay. The mode is a session entry — a
  dim `swarm: …` line in the transcript — so `/reload` restores it, and the footer shows it. A
  toggle rewrites the system prompt once — one cache miss per toggle, none per turn while it is
  on. The same shape as
  Kimi Code's `/swarm`, minus its fan-out tool; nothing is forced, and the text is what you tune
  when the model over- or under-delegates.
- **subagent, rows.** Siblings that share a first line — the grilling's three explorer calls over
  one "Answer each question from the code…" — read apart in the header and the rows by the first
  item of the list that follows, numbered when even that is the same; the title and the activity
  columns are as wide as their longest text instead of a fixed 44 cells, so a short "done" leaves no
  hole before the time and the calls on a wide terminal, and a title runs to 80.

## [1.6.0] - 2026-12-06

### Herdr is gone; the progress bars stay in pi

- The Herdr integration is removed: children run as piped `pi` processes again, there is no
  `pi-swarm` mod, no run state file, no `hc run`, no OSC 7501 status, no `subagent.herdr.keep`.
  Uninstall the mod with `rm -rf ~/.config/herdr-app/mods/pi-swarm` and drop the `swarm` block
  from the Herdr layout.
- In its place, inside pi: while the children work, the `subagent` tool's row shows a progress bar
  per child — full and green once done, red once failed, empty while pending, a block running
  along it while it works — with the agent, the task, its current call, the time and the call
  count, under an overall bar with the settled share; it ticks once a second, and the footer's
  status line reads `subagent 2/4 done · 2 running`. Settled, the rows stay as a summary above
  each child's report.

## [1.5.0] - 2026-12-06

### Herdr: children that read, and clean up after themselves

- Inside Herdr a child's terminal is named after its agent and its task
  (`explorer-rewrite-the-status-line`, cut at a word's end, unique among the live terminals) and
  labelled `herdr.task` from a plan row.
- The parent reports itself as working on its children (`2/4 done · 1 working`), which Herdr's
  agents list shows in the parent's row.
- When a run is over, its children's terminals are removed and forgotten in the run's state;
  `subagent.herdr.keep` in `settings.json` (`"until-end"`, the default; `"always"`; `"never"` —
  removed as each exits) or `PIKIT_SUBAGENT_KEEP` decides.

- **glm, no `/glm apply` needed.** At the first start in the TUI the kit writes the recommended settings
  itself, once, into a `settings.json` that has none of them yet, and says so in one line; the values
  apply on `/reload` or the next start. A file that already has some of them is left alone —
  `/glm apply` stays for that and for a re-apply — and `setup.persist: false` turns the write off.
  A headless `pi -p` never writes.
- **subagent, Herdr.** Inside a Herdr terminal every child is a core terminal of its own (`hc run`,
  its parent the agent), listed as a helper under the agent's tab; `terminal.peek` shows a live
  digest of its work — the task, each tool call and its outcome, the text as it streams — and
  `hc kill` ends it. Outside Herdr nothing changes. Every run writes its state to
  `~/.pi/agent/subagents/<run>.json`: the plan's rows and dependencies when the tasks implement one,
  each child's status, current call and usage, the parent's todo list — what the `pi-swarm` Herdr
  mod draws.
- **pi-swarm, a mod for the Herdr desktop app.** A run as a live graph: the plan's tasks and the
  agents on them, or an ad-hoc call's children, as cards joined by their dependencies, with a legend
  of edge states; click a card to peek at the child's terminal, right-click to keep it as a pane.
  `npm run herdr:install` installs it. Its layout and status logic is pure and tested. In a
  sidebar block the same mod is a section in the agents list's language — a "Swarm" header line
  with the run's progress, its percentage and the spinner, and the agents at work as rows like the
  list's; a row's click peeks that child's terminal at once, the header's opens the graph in a tab,
  and the block resizes itself to its rows. The panel is the graph alone: cards of 300×124 in the
  plan's order, status rings, agent tiles, status words, edges with arrowheads, a header of counts;
  the wheel zooms around the pointer and a drag pans, with `−`/`+`/`fit`; a card's hover shows the
  task and right-click a menu of peek, keep and kill. `npm run swarm:demo` makes a pretend run with
  dummy Herdr terminals to poke at it.

## [1.4.0] - 2026-12-06

- **log-style, diffs.** An `edit` shows its diff under the row — line numbers, removed and added
  lines in color, the changed words of a one-line edit inverted — the first ten lines as they
  are, the whole of it behind expand. A `write` over an existing file is diffed the same way
  (a `tool_call` hook snapshots the file before the tool runs); a new file shows its size.
- **log-style, codemode.** The codemode row like the others: `read ×2 · bash · 1.4s · 12 lines`
  and the first output line; the latest calls with their status while the script runs; the
  script, every nested call and the full output behind expand.
- **glm, lanes `low` and `high`.** The router offers two lanes instead of three (`max` is
  gone), starts on `high`, and `/glm apply` recommends `high`. Both lanes may name the same
  model (`glm.json` → `router.main` and `router.flash`), so one model answers everything at two
  efforts: summaries on `low`, the rest on `high`. The `solver` agent runs at `high`.
- **context-analyzer.** The `/context` command — a read-only breakdown of what fills the context
  window — moves from the agent directory into the kit, declared in the package manifest.
- **config.** `keybindings.json` (the session shortcuts `Ctrl+Shift+N/T/R/K`) and `glm.json` join
  the backup in `config/`; `npm:pi-memory`, never installed, leaves the README; Playwright MCP
  pinned at 0.0.86.

## [1.3.0] - 2026-12-05

- **glm, zero-config.** At session start the extension switches on `grep`, `find`, `ls` and
  `codemode`, selects `zai/glm-auto` when nothing else chose a model, sets its thinking level
  to the lane, and compacts once the context leaves no room for a full answer. A CLI flag, a
  settings key or `glm.json` always wins. `/glm apply` writes the rest into `settings.json`.
- **glm, router.** The virtual model `zai/glm-auto` picks GLM-5.4 or GLM-5.3-flash per request:
  lanes by thinking level, a quota error retried on the other model, summaries on flash.
- **subagent.** Vendored from pi's example. Built-in agents `explorer` (flash, read-only),
  `worker` (flash) and `solver` (GLM-5.4); the last two run only from an approved plan in
  `.pikit/plans/`. Children cannot spawn subagents; their usage is recorded in the parent.
  The agents follow the router (`model: router:flash` / `router:main`), so `glm.json` steers both.
- **grilling.** Facts gathered by the explorer, the plan fixed in a file, then done in-session or
  run as a pool of subagents; `/execute` runs an approved plan.
- **idle-compact.** Judges whether pi has history to summarize by the model's keep-recent
  override, not the global value alone.
- **plan-flow.** A draft plan written and the turn ended without the execution question →
  one hidden continuation asking for it. The grilling skill now writes the file and asks in
  the same turn, and forbids silent assumptions in the plan.
- **repair.** Fixes the argument slips GLM makes regularly, before pi validates the call:
  `todo` without `action`, `ask_user_question` labels over 60 characters; an `edit` call with a
  `newContent` key gets a hint on pi's error. Announced in the TUI, never silent.
- `codemode` switched on with the kit.

## [1.2.0]

The kit before the router: glm's thinking guard, continue, microcompact and doom-loop reminder;
bottom chrome, compact tool rows, idle compaction, the scheduler and the skills.

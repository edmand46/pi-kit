# pi swarm

A side panel for the Herdr desktop app that shows a pi-kit subagent run as a live graph: the plan's
tasks and the agents on them, or the children of an ad-hoc `subagent` call, as cards joined by their
dependencies, each card showing what its agent is doing now. Click a card to peek at the child's
terminal.

![pi swarm](preview.png)

## What you see

- **Header.** A status ring (spinning while the run is live), then `parallel run · k3x9q1 · YoEngine plan`
  and the elapsed time; under it `2 working · 2 done`, a progress bar of settled children, and the
  parent's todo list when the `todo` tool wrote one (`todo 3 · 1 doing · 1 done`).
- **Cards.** A status glyph (`✓` done, a spinning arc while working, `○` pending, grey while a row
  waits for its dependencies), the row number and title, the agent and model with its thinking level,
  the current tool call (`edit extensions/bottom/rende…`) or the child's latest text, and on the
  last line the Herdr terminal address with the time, calls, tokens and cost.
- **Edges.** `needs` in the border color, bright and thicker while work flows along it, dashed green
  once both ends are done, dotted grey while the target waits. A legend sits under the graph.
- **Layout.** Wide panels read left to right (depth becomes a column); a sidebar reads top to bottom
  and narrows the cards so a level fits. A panel under 220 px wide shows the list instead.

## The sidebar list

In the left sidebar, under the agents list, drawn in that list's language: a "Swarm" header line
(muted, 13 px) with the run's progress as a 4 px bar, its percentage in dim and a thin ring spinning
at the right where the list has its clock; under it one row per agent at work (at most six), shaped
like an agent row: the agent's initial on a 16 px tile, the task's name in semibold, what it is
doing in dim, the time, a ring. A row's click peeks that child's terminal at once; right-click keeps
it as a pane on the right; the header's click opens the full graph in a tab. The block is as tall as
its header and rows and resizes itself (`layout.resize`) when the rows change — the header alone
when nothing runs. Set it up with a block
`{ "id": "swarm", "type": "block", "size": { "px": 34 }, "content": { "mod": "pi-swarm" } }` at
the end of the sidebar's lists column. As a floating block the same mod is only a chip (a drawer on
hover); opened with `props: { tab: true }` it is the full graph panel. `npm run swarm:demo -- 120`
in pi-kit (`demo.mjs`) makes a pretend run for poking: three dummy core terminals printing a fake
digest, a state file with a plan and children in every state, updated every few seconds, ended after
the given seconds.

## The graph tab

Opened with `tab.new { mod: "pi-swarm", props: { tab: true } }`: cards 300×124 in the plan's
dependency order, left to right when the panel is 720 px or wider, top to bottom below that; each
card has the row's status ring (a spinning arc while working, `✓` once done), the agent's tile, the
task, the agent · model · thinking line with a status word, what it is doing now, and the terminal,
time, calls, tokens and cost; a running card is framed in the accent, a settled one is dimmed, a
waiting one shows the rows it waits for. Edges are 2 px: bright while work flows along them, green
dashed once both ends are done, dotted grey while the target waits, with arrowheads. The header
counts running, done, queued and failed; `−`, `%`, `+`, `fit` control the zoom, as do the wheel
(around the pointer), a drag on the background (pan) and `+`/`-`/`0`. A card's hover shows the
whole task, its files and acceptance; its click peeks the child's terminal; right-click opens a
menu: peek, keep as a pane on the right, kill (while running), open the graph in a tab.

## How it behaves

The run shown is the focused terminal's run when it has one, else the newest live run, else the last
one. Click a card to `terminal.peek` the child (Herdr terminals only: outside Herdr a child has no
terminal to show). Right-click to keep it as a pane on the right. `graph`/`list` switch the view, as
does `g`; `j`/`k` move the selection, `enter` peeks it, `t` opens the graph in a tab of its own.
`parent` focuses the pi terminal that started the run. Times advance once a second while the run is
live; nothing polls otherwise.

## Built from

`~/.config/herdr-app/mods/pi-swarm/`: `main.js` (the view), `graph.js` (nodes, edges, statuses and
layout as pure functions, tested by pi-kit), `arc.svg` (the spinner), `mod.json`
(`place: right`, 340 px, focusable). Reads `~/.pi/agent/subagents/*.json`, which pi-kit's `subagent`
extension writes on every event, through `watchFolder` and `readTextFile`; edges are `PathBuilder`
cubic curves painted with the GPUI `window.paint_path`; colors from `theme()`. Commands used:
`terminal.peek`, `terminal.keep`, `tab.new`, `pane.focus`.

## Watch out

- `on_size_change` reports window pixels and nothing says the ratio: only the sidebar copy learns
  it (from its block's known height in `layout()`, within ×1..×4) and shares it through the module
  scope; a tab copy takes that ratio. A copy that learned it from the wrong block drew its cards
  at ×26.
- Elements have no `shadow()`: it is a layout-node property in JSON only, and `herdr-app check`
  does not catch it (it renders without a run).
- The strip is its own render root; it needs `on_size_change` too, or it never learns it grew.
- The GPUI `window` is a global from gpui-kit; do not import Herdr's `window()` under the same name.
- Nothing shows until a run file exists: the panel says so in one line.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/pi-swarm` passes.
- `npm run swarm:demo -- 60` in pi-kit: the sidebar shows "Swarm" with its progress and the running
  rows; a row's click peeks a dummy terminal; the header's click opens the graph tab with cards and
  edges; after a minute the run ends and the rows go.
- `node --test test/herdr/graph.test.ts` in pi-kit passes.

The source lives in pi-kit (`herdr/pi-swarm/`); `npm run herdr:install` there copies it here.

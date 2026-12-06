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

## The widget

In the left sidebar, as a 132 px block under the agents list, drawn in that list's language: a
"Swarm" header (muted, 13 px) with a thin ring spinning at the right where the list has its clock; a
4 px progress bar filled to the run's settled share, `50%` in dim at its right; one line of colored
labels with counts — `Queued` blue, `Running` orange, `Done` green, dim at zero — like the list's
`Working 1`; and up to two rows shaped like agent rows: the agent's initial on a 16 px tile, the
task's name in semibold, its model and time in dim, a ring while it runs, `✓` or `✗` once it has
settled. With nothing at work the rows show the latest of the last run; with no run, one dim line.
A click grows the block in place to 360 px — the panel, with the graph stacked one card per row —
and `▾` collapses it again; `↗` opens the graph in a tab. Set it up with a block
`{ "id": "swarm", "type": "block", "size": { "px": 132 }, "content": { "mod": "pi-swarm" } }` at
the end of the sidebar's lists column. As a floating block the same mod is only a chip (a drawer on
hover).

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

- `on_size_change` reports window pixels and nothing says the ratio: the sidebar copy learns it
  from its block's known height in `layout()` and shares it through the module scope.
- The strip is its own render root; it needs `on_size_change` too, or it never learns it grew.
- The GPUI `window` is a global from gpui-kit; do not import Herdr's `window()` under the same name.
- Nothing shows until a run file exists: the panel says so in one line.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/pi-swarm` passes.
- A run file in `~/.pi/agent/subagents/` draws its cards and edges within a second, and clicking a
  card with a `terminal` peeks it.
- `node --test test/herdr/graph.test.ts` in pi-kit passes.

The source lives in pi-kit (`herdr/pi-swarm/`); `npm run herdr:install` there copies it here.

// pi swarm — the live graph of a pi-kit subagent run: the plan's tasks and the
// agents on them, or the children of an ad-hoc call, as cards joined by their
// dependencies, each card showing what its agent is doing now. Click a card to
// peek at the child's terminal. Reads the run state pi-kit writes to
// ~/.pi/agent/subagents/<run>.json and nothing else; it never acts on agents
// except through Herdr's own peek, keep and focus commands.
import { View, div, svg, PathBuilder } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, focused, home, layout as herdrLayout, nextCommand, placement, props, readTextFile, run, settings, theme, watchFolder } from "herdr";
import * as fs from "fs/promises";
import { PAD, activityOf, edgeCurve, elapsed, factsOf, graphOf, isLive, layout, runStats, statusView } from "./graph.js";

const ASSET = "mods/pi-swarm";
/** The sidebar block this mod expands in place; see the layout's `swarm` block. */
const BLOCK_ID = "swarm";
const EXPANDED_PX = 360;
const CHIP_PX = 132;
// The three states' colors, as asked: blue queued, orange running, green done; red for failures.
const BLUE = "#4f8cff";
const ORANGE = "#ff9f43";
const GREEN = "#3ecf8e";
const RED = "#ef5b5b";
const LIST_BELOW = 220; // a panel narrower than this draws the list, whatever the view
const WIDE = 640; // from this width the graph reads left to right; below it, top to bottom
const MIN_ZOOM = 0.62;

function sleep(cx, ms) {
  return new Promise((resolve) => cx.timer.after(ms, () => resolve()));
}

/**
 * Window pixels per layout pixel. `on_size_change` reports window pixels and
 * nothing says the ratio, so the sidebar copy learns it from its block's known
 * height in the layout; the module scope shares it with every copy.
 */
let scale = 0;
function findBlock(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findBlock(child, id);
    if (found) return found;
  }
  return null;
}

/** The GPUI window (gpui-kit's global), for painting paths; absent during `herdr-app check`. */
function paint(path, color) {
  if (typeof window === "undefined" || typeof window.paint_path !== "function") return null;
  return window.paint_path(path, color);
}

export default class PiSwarm extends View {
  init(_props, cx) {
    this.h = cx.focus_handle();
    this.dir = `${home()}/.pi/agent/subagents`;
    this.run = null;
    this.view = "graph";
    this.selected = null;
    this.size = { width: 0, height: 0 };
    this.error = null;
    // The run files change on every event; re-read at most this often.
    this.lastRead = 0;
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        await this.reload(cx);
        const watch = watchFolder(this.dir);
        this.watch = watch;
        try {
          await watch;
        } catch {
          await sleep(cx, 2000); // no directory yet: the first run makes it
        }
        this.watch = null;
      }
    });
    // Elapsed times and the live line move once a second, only while a run is live.
    cx.timer.every(1000, (cx) => {
      if (isLive(this.run)) cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        this.onCommand(command);
        cx.notify();
      }
    });
  }

  async close() {
    this.watch?.cancel?.();
  }

  onCommand(command) {
    if (command === "toggle-view") this.view = this.view === "graph" ? "list" : "graph";
    else if (command === "open-tab") this.openTab();
    else if (command === "select-next") this.moveSelection(1);
    else if (command === "select-prev") this.moveSelection(-1);
    else if (command === "peek") this.peekSelected();
  }

  /** The newest run file: the focused terminal's run when it has one, else the latest. */
  async reload(cx) {
    let names = [];
    try {
      names = (await fs.readdir(this.dir)).filter((name) => name.endsWith(".json"));
    } catch {
      this.error = null;
      return;
    }
    const now = Date.now();
    if (now - this.lastRead < 120) return;
    this.lastRead = now;
    const runs = [];
    for (const name of names) {
      try {
        const text = await readTextFile(`${this.dir}/${name}`);
        if (!text) continue;
        const state = JSON.parse(text);
        runs.push(state);
      } catch {
        /* a half-written or foreign file: the next change re-reads */
      }
    }
    if (runs.length === 0) {
      this.run = null;
      this.error = null;
      return;
    }
    const here = focused()?.terminal ?? null;
    runs.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    const mine = here ? runs.find((state) => state.parentTerminal === here) : undefined;
    const next = (isLive(mine) && mine) || runs.find(isLive) || mine || runs[0];
    if (next?.runId !== this.run?.runId) this.selected = null;
    this.run = next;
    this.error = null;
  }

  graph() {
    return this.run ? graphOf(this.run) : { nodes: [], edges: [] };
  }

  orderedNodes() {
    const { pos } = layout(this.graph(), { vertical: this.size.width < WIDE, width: this.size.width });
    return this.graph().nodes.slice().sort((a, b) => (pos.get(a.id)?.y ?? 0) - (pos.get(b.id)?.y ?? 0) || (pos.get(a.id)?.x ?? 0) - (pos.get(b.id)?.x ?? 0));
  }

  moveSelection(step) {
    const nodes = this.orderedNodes();
    if (nodes.length === 0) return;
    const index = nodes.findIndex((node) => node.id === this.selected);
    const next = index < 0 ? (step > 0 ? 0 : nodes.length - 1) : (index + step + nodes.length) % nodes.length;
    this.selected = nodes[next].id;
  }

  peek(node) {
    const terminal = node?.child?.terminal;
    if (!terminal) return;
    run("terminal.peek", { terminal });
  }

  peekSelected() {
    this.peek(this.graph().nodes.find((node) => node.id === this.selected));
  }

  openTab() {
    run("tab.new", { mod: "pi-swarm", name: "Swarm", props: { tab: true }, focus: true });
  }

  /** In the sidebar: the strip grows into the panel and back, in place. */
  toggleSize() {
    if (this.size.height >= (EXPANDED_PX + CHIP_PX) / 2) run("layout.resize", { id: BLOCK_ID, px: CHIP_PX });
    else run("layout.resize", { id: BLOCK_ID, px: EXPANDED_PX });
  }

  focusParent() {
    const terminal = this.run?.parentTerminal;
    if (terminal) run("pane.focus", { terminal });
  }

  // ---- drawing ----

  glyph(status, size, color, spinColor) {
    const ring = (c, width) => div().w(size).h(size).rounded(size).border(width).border_color(c).flex_none();
    const view = statusView(status);
    if (view.glyph === "run") {
      return h_flex().flex_none().w(size).h(size).relative()
        .child(ring(color, 1.5).absolute().left(0).top(0))
        .child(svg(`${ASSET}/arc.svg`).absolute().left(-size * 0.12).top(-size * 0.12).w(size * 1.24).h(size * 1.24).text_color(spinColor).spin(1000));
    }
    const mark = { done: "✓", failed: "✗", ready: "•", wait: "○", pending: "○" }[view.glyph] ?? "○";
    if (size >= 20 && mark === "○") return ring(color, 1.5);
    return h_flex().flex_none().w(size).h(size).rounded(size).border(1.5).border_color(color).items_center().justify_center()
      .text_size(Math.round(size * 0.62)).text_color(color).child(mark);
  }

  card(c, node, pos, L, z, now) {
    const view = statusView(node.status);
    const color = c[view.color] ?? c.foreground;
    const child = node.child;
    const selected = this.selected === node.id;
    const w = L.cardW * z;
    const h = L.cardH * z;
    const pad = 9 * z;
    const ts = Math.max(9, Math.round(11 * z));
    const facts = factsOf(node, now);
    const title = node.kind === "task" ? `${node.n}. ${node.title}` : node.title;
    const sub = [node.agent, child?.model ? String(child.model).split("/").pop() : "", child?.thinking ?? "", node.kind === "task" && !child ? (view.label === "ready" ? "ready to start" : view.label) : ""].filter(Boolean).join(" · ");
    const activity = activityOf(node, now) || "—";
    const bar = v_flex().id(`card-${node.id}`).absolute().left(pos.x * z).top(pos.y * z).w(w).h(h).p(pad).gap(3 * z).rounded(9 * z)
      .bg(c.surface).border(1).border_color(selected ? c.accent : color === c.idle ? c.border : color)
      .cursor_pointer()
      .on_click(() => { this.selected = node.id; this.peek(node); })
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.selected = node.id; if (child?.terminal) run("terminal.keep", { terminal: child.terminal, place: "right" }); });
    return bar
      .child(h_flex().flex_none().gap(7 * z).items_center()
        .child(this.glyph(node.status, 14 * z, color, c.accent))
        .child(div().flex_1().min_w(0).truncate().text_size(ts + 1).font_weight(600).text_color(c.foreground).whitespace_nowrap().child(title)))
      .child(div().flex_none().truncate().text_size(ts).text_color(c.muted).whitespace_nowrap().child(sub))
      .child(div().flex_none().truncate().text_size(ts).text_color(node.status === "running" ? c.foreground : c.dim).whitespace_nowrap().child(activity))
      .child(h_flex().flex_none().justify_between()
        .child(div().truncate().text_size(ts - 1).text_color(c.dim).whitespace_nowrap().child(child?.terminal ? `${child.terminal}` : ""))
        .child(div().flex_none().text_size(ts - 1).text_color(c.dim).whitespace_nowrap().child(facts.join(" · "))));
  }

  edgeLayer(c, graph, L, z) {
    const layers = [];
    const box = (painted) => painted.absolute().left(0).top(0).w(L.width * z).h(L.height * z);
    for (const edge of graph.edges) {
      const curve = edgeCurve(edge, L.pos, L);
      if (!curve) continue;
      const style = edge.active ? [2, c.accent, null] : edge.kind === "flow" ? [1.5, c.border, [3, 5]] : edge.waiting ? [1.5, c.idle, [2, 6]] : edge.settled ? [1.5, c.done, [6, 6]] : [1.5, c.border, null];
      const [widthPx, color, dash] = style;
      let path = PathBuilder.stroke(widthPx * Math.max(z, 0.8));
      if (dash) path = path.dash_array(dash.map((d) => d * z));
      path = path.move_to(curve.x1 * z, curve.y1 * z).cubic_bezier_to(curve.x2 * z, curve.y2 * z, curve.ax * z, curve.ay * z, curve.bx * z, curve.by * z);
      const painted = paint(path.build(), color);
      if (painted) layers.push(box(painted));
      // The arrowhead at the target's edge, pointing the way the curve arrives.
      const s = 5 * z;
      const head = curve.vertical
        ? [[curve.x2 * z, curve.y2 * z], [(curve.x2 - s) * z, (curve.y2 - s * 1.8) * z], [(curve.x2 + s) * z, (curve.y2 - s * 1.8) * z]]
        : [[curve.x2 * z, curve.y2 * z], [(curve.x2 - s * 1.8) * z, (curve.y2 - s) * z], [(curve.x2 - s * 1.8) * z, (curve.y2 + s) * z]];
      const arrow = paint(PathBuilder.fill().add_polygon(head, true).build(), edge.active ? c.accent : c.border);
      if (arrow) layers.push(box(arrow));
    }
    return div().absolute().left(0).top(0).w(1).h(1).children(layers);
  }

  graphView(c, now) {
    const graph = this.graph();
    const vertical = this.size.width < WIDE;
    const L = layout(graph, { vertical, width: this.size.width });
    const z = vertical ? Math.max(0.85, Math.min(1, (this.size.width - 2 * PAD) / Math.max(L.width, 1))) : Math.max(MIN_ZOOM, Math.min(1, (this.size.width - 2 * PAD) / Math.max(L.width, 1)));
    const canvas = div().relative().w(L.width * z).h(L.height * z);
    const edges = this.edgeLayer(c, graph, L, z);
    if (edges) canvas.child(edges);
    for (const node of graph.nodes) {
      const at = L.pos.get(node.id);
      if (at) canvas.child(this.card(c, node, at, L, z, now));
    }
    return div().size_full().overflow_scrollbar().p(PAD / 2).child(canvas);
  }

  listRow(c, node, now) {
    const view = statusView(node.status);
    const color = c[view.color] ?? c.foreground;
    const selected = this.selected === node.id;
    const facts = factsOf(node, now);
    return h_flex().id(`row-${node.id}`).w_full().h(30).px(8).gap(8).items_center().rounded(6)
      .bg(selected ? c.selected : c.background)
      .cursor_pointer()
      .on_click(() => { this.selected = node.id; this.peek(node); })
      .child(this.glyph(node.status, 14, color, c.accent))
      .child(div().flex_none().w(46).truncate().text_size(11).text_color(c.muted).whitespace_nowrap().child(node.agent || "plan"))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(c.foreground).whitespace_nowrap().child(`${node.n ? `${node.n}. ` : ""}${node.title}`))
      .child(div().flex_none().truncate().max_w(140).text_size(11).text_color(c.dim).whitespace_nowrap().child(node.status === "running" ? activityOf(node, now) : facts.join(" · ")));
  }

  listView(c, now) {
    const rows = this.orderedNodes().map((node) => this.listRow(c, node, now));
    return v_flex().size_full().overflow_y_scrollbar().p(4).gap(2).children(rows);
  }

  /**
   * The floating copy: a chip while a run is live, nothing otherwise; the
   * drawer beside it opens on hover and lists the run row by row. The chip
   * opens the full graph in a tab.
   */
  renderChip(c, now, place) {
    const run = this.run;
    if (!isLive(run, now)) return null;
    const stats = runStats(run, now);
    const total = run.children.length;
    const settled = stats.done + stats.failed;
    const text = `swarm · ${stats.working} working · ${settled}/${total} · ${elapsed(now - run.startedAt, now)}`;
    const chip = h_flex().id("chip").h(28).px(10).gap(7).items_center().rounded(14).bg(c.surface).border(1).border_color(c.border)
      .cursor_pointer().hover((s) => s.bg(c.raised))
      .on_click(() => this.openTab())
      .child(this.glyph("running", 13, c.accent, c.accent))
      .child(div().text_size(12).text_color(c.foreground).whitespace_nowrap().child(text));
    // On a right edge the chip sits at the edge and the drawer hangs to its left, so the peek shows the chip alone.
    const drawer = place.hovered || place.dragging
      ? v_flex().ml(8).w(300).p(6).gap(2).rounded(10).bg(c.surface).border(1).border_color(c.border)
          .child(h_flex().px(4).pb(4).gap(8).items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(12).font_weight(600).text_color(c.foreground).whitespace_nowrap().child(run.plan?.title ?? `${run.mode} run`))
            .child(div().text_size(11).text_color(c.accent).cursor_pointer().child("open ↗").on_click(() => this.openTab())))
          .children(this.orderedNodes().slice(0, 8).map((node) => this.listRow(c, node, now)))
      : null;
    return h_flex().items_end().children(drawer ? [drawer, chip] : [chip]);
  }

  /** A thin ring with a short arc turning round it; the ring dims when nothing runs. */
  spinner(size, live, c) {
    return div().flex_none().relative().w(size).h(size)
      .child(div().absolute().left(0).top(0).w(size).h(size).rounded(size).border(1.5).border_color(live ? c.border : c.raised))
      .child(svg(`${ASSET}/arc.svg`).absolute().left(0).top(0).w(size).h(size).text_color(live ? c.accent : c.idle).when(live, (el) => el.spin(1100)));
  }

  /**
   * The sidebar widget, in the agents list's language: a section header
   * ("Swarm", the spinner where the list has its clock), the run's progress as
   * a thin bar with its percentage, the three states as colored labels with
   * their counts ("Working 2" style), and the agents at work as rows shaped
   * like the list's — name, model, time, ring. A click grows it into the
   * panel.
   */
  renderStrip(c, now) {
    const run = this.run;
    const live = isLive(run, now);
    const stats = run ? runStats(run, now) : { working: 0, done: 0, pending: 0, failed: 0 };
    const total = run ? run.children.length : 0;
    const settled = stats.done + stats.failed;
    const percent = total ? Math.round((100 * settled) / total) : 0;
    const barW = Math.max(60, this.size.width - 20 - 40);
    const header = h_flex().px(10).gap(8).items_center()
      .child(div().flex_1().text_size(13).text_color(c.muted).child("Swarm"))
      .child(this.spinner(14, live, c));
    const progress = h_flex().px(10).gap(8).items_center()
      .child(h_flex().flex_1().h(4).rounded(2).bg(c.raised).overflow_hidden()
        .when(settled > 0, (el) => el.child(div().h(4).flex_none().bg(live ? c.accent : GREEN).w(Math.round((barW * settled) / total)))))
      .child(div().flex_none().text_size(11).text_color(c.dim).whitespace_nowrap().child(run ? `${percent}%` : "–"));
    const label = (color, word, count) => h_flex().gap(4).items_center()
      .child(div().text_size(12).font_weight(600).text_color(count > 0 ? color : c.dim).whitespace_nowrap().child(word))
      .child(div().text_size(12).text_color(c.dim).whitespace_nowrap().child(String(count)));
    const labels = h_flex().px(10).gap(12)
      .child(label(BLUE, "Queued", stats.pending))
      .child(label(ORANGE, "Running", stats.working))
      .child(label(GREEN, "Done", stats.done));
    // The rows: the agents at work first; none at work, the latest of the last run.
    const children = run?.children ?? [];
    const running = children.filter((child) => child.status === "running");
    const shown = (running.length ? running : children.slice(-2)).slice(0, 2);
    const titleOf = (child) => run?.plan?.tasks.find((task) => task.n === child.taskRow)?.title ?? child.task.split("\n")[0].replace(/^#+\s*/, "");
    // The agent's tile, where the agents list shows the program's icon.
    const tile = (child) => div().flex_none().w(16).h(16).rounded(4).bg(c.selected).flex().items_center().justify_center()
      .text_size(9).font_weight(700).text_color(c.muted).child((child.agent ?? "?").slice(0, 1).toUpperCase());
    const row = (child) => h_flex().mx(6).h(28).px(8).gap(7).items_center().rounded(10).bg(c.raised)
      .child(tile(child))
      .child(div().flex_1().min_w(0).truncate().text_size(12).font_weight(600).text_color(c.foreground).whitespace_nowrap().child(titleOf(child)))
      .child(div().flex_none().text_size(11).text_color(c.dim).whitespace_nowrap().child(child.model ? String(child.model).split("/").pop() : ""))
      .child(div().flex_none().text_size(11).text_color(c.dim).whitespace_nowrap().child(child.startedAt ? elapsed((child.endedAt ?? now) - child.startedAt, now) : "…"))
      .when(child.status === "running", (el) => el.child(this.spinner(12, true, c)))
      .when(child.status === "completed", (el) => el.child(div().flex_none().text_size(11).text_color(GREEN).child("✓")))
      .when(child.status === "failed" || child.status === "aborted", (el) => el.child(div().flex_none().text_size(11).text_color(RED).child("✗")));
    const rows = shown.length
      ? v_flex().pt(2).gap(2).children(shown.map(row))
      : h_flex().px(10).h(28).items_center().child(div().text_size(11).text_color(c.dim).child("No subagent run yet"));
    return v_flex().id("strip").size_full().gap(2).cursor_pointer()
      .hover((s) => s.bg(c.hover))
      .on_click(() => this.toggleSize())
      // The widget is its own root: it must hear the block grow, or it would never become the panel.
      .on_size_change((size, cx) => this.noteSize(size, cx))
      .child(header)
      .child(progress)
      .child(labels)
      .child(div().flex_1().min_h(0).child(rows));
  }

  render(cx) {
    const c = theme();
    const now = Date.now();
    const place = placement();
    if (place) return this.renderChip(c, now, place) ?? div();
    if (this.size.height > 0 && this.size.height < (EXPANDED_PX + CHIP_PX) / 2) return this.renderStrip(c, now);
    const run = this.run;
    const narrow = this.size.width < LIST_BELOW;
    const graph = narrow || this.view === "list" ? false : true;
    const stats = run ? runStats(run, now) : null;
    const live = isLive(run, now);
    const total = run ? run.children.length : 0;

    const headerChildren = [
      h_flex().gap(8).items_center()
        .child(this.glyph(live ? "running" : run ? (stats.failed ? "failed" : "done") : "pending", 13, live ? c.accent : c.idle, c.accent))
        .child(div().flex_1().min_w(0).truncate().text_size(13).font_weight(600).text_color(c.foreground).whitespace_nowrap()
          .child(run ? (this.size.width < 320 ? run.plan?.title ?? `${run.mode} run` : `${run.mode} run · ${run.runId.slice(0, 6)}${run.plan ? ` · ${run.plan.title}` : ""}`) : "pi swarm"))
        .child(div().flex_none().text_size(11).text_color(c.dim).whitespace_nowrap()
          .child(run ? (run.endedAt ? elapsed(run.endedAt - run.startedAt, now) : live ? elapsed(now - run.startedAt, now) : "") : "")),
    ];
    if (stats) {
      const counts = h_flex().gap(8).text_size(11).whitespace_nowrap()
        .child(div().text_color(stats.working ? c.accent : c.dim).child(`${stats.working} working`))
        .child(div().text_color(c.done).child(`${stats.done} done`));
      if (stats.pending > 0) counts.child(div().text_color(c.dim).child(`${stats.pending} pending`));
      if (stats.failed > 0) counts.child(div().text_color(c.blocked).child(`${stats.failed} failed`));
      counts.child(div().flex_1());
      headerChildren.push(counts);
    }
    if (stats && total > 0) {
      const share = Math.round((100 * (stats.done + stats.failed)) / total);
      headerChildren.push(h_flex().w_full().h(4).rounded(4).bg(c.raised).relative()
        .child(div().absolute().left(0).top(0).h(4).rounded(4).bg(live ? c.accent : c.done).w(`${share}%`)));
    }
    if (run?.todos?.length) {
      const doing = run.todos.filter((t) => t.status === "in_progress" || t.status === "doing").length;
      const done = run.todos.filter((t) => t.status === "done" || t.status === "completed").length;
      headerChildren.push(div().text_size(11).text_color(c.dim).whitespace_nowrap().child(`todo ${run.todos.length} · ${doing} doing · ${done} done`));
    }
    const header = v_flex().p(10).pb(6).gap(3).children(headerChildren);

    const inTab = props()?.tab === true;
    const narrowTools = this.size.width < 320; // a sidebar: the view switch and the collapse, nothing more
    const toolbar = h_flex().px(10).pb(6).gap(6)
      .child(this.chip(c, "graph", graph, "graph", "toggle-view"))
      .child(this.chip(c, "list", !graph, "list", "toggle-view"))
      .child(div().flex_1())
      .when(Boolean(run?.parentTerminal) && !narrowTools, (el) => el.child(this.chip(c, "parent", false, "parent", "focus-parent", () => this.focusParent())))
      .when(inTab, (el) => el.child(div()))
      .when(!inTab, (el) => el.child(this.chip(c, "tab", false, narrowTools ? "↗" : "open ↗", "open-tab", () => this.openTab())).child(this.chip(c, "collapse", false, narrowTools ? "▾" : "▾ collapse", "collapse", () => this.toggleSize())));

    const body = !run
      ? v_flex().size_full().items_center().justify_center().p(16).gap(6)
          .child(div().text_size(12).text_color(c.dim).child("No subagent run yet."))
          .child(div().text_size(11).text_color(c.dim).child("A subagent call in pi writes its state here; inside a Herdr terminal each child is a terminal you can peek at."))
      : graph
        ? this.graphView(c, now)
        : this.listView(c, now);

    const legend = graph && run
      ? h_flex().px(10).py(5).gap(12).text_size(10).text_color(c.dim).whitespace_nowrap()
          .child(this.swatch(c, c.accent, 2, null, "active"))
          .child(this.swatch(c, c.border, 1.5, null, "needs"))
          .child(this.swatch(c, c.done, 1.5, [6, 6], "done"))
          .child(this.swatch(c, c.idle, 1.5, [2, 6], "waiting"))
          .when(this.size.width >= 320, (el) => el.child(div().flex_1()).child(div().text_color(c.dim).child("click: peek · right-click: keep")))
      : null;

    return v_flex().id("root").size_full().bg(c.chrome).text_size(12).track_focus(this.h)
      .on_key_down((e, cx) => {
        const key = e.key;
        if (key === "g") this.view = this.view === "graph" ? "list" : "graph";
        else if (key === "j" || key === "down") this.moveSelection(1);
        else if (key === "k" || key === "up") this.moveSelection(-1);
        else if (key === "enter") this.peekSelected();
        else if (key === "t") this.openTab();
        else return;
        cx.notify();
      })
      .on_size_change((size, cx) => this.noteSize(size, cx))
      .children([header, toolbar, div().flex_1().min_h(0).child(body), legend].filter(Boolean));
  }

  /** Sizes arrive in window pixels; the layout is written in logical ones. */
  noteSize(size, cx) {
    const block = findBlock(herdrLayout(), BLOCK_ID);
    const known = block?.size?.px;
    if (typeof known === "number" && known > 0 && size.height > 0) scale = size.height / known;
    const s = scale || (typeof window !== "undefined" && window.platform === "macos" ? 2 : 1);
    this.size = { width: size.width / s, height: size.height / s };
    cx.notify();
  }

  chip(c, id, on, label, command, action) {
    return div().id(`chip-${id}`).px(7).h(20).rounded(10).flex().items_center().text_size(11)
      .bg(on ? c.selected : c.raised).text_color(on ? c.foreground : c.muted).cursor_pointer()
      .hover((s) => s.bg(c.hover))
      .child(label)
      .on_click(() => { if (action) action(); else this.onCommand(command); });
  }

  swatch(c, color, width, dash, label) {
    let path = PathBuilder.stroke(width).move_to(0, 3).line_to(18, 3);
    if (dash) path = path.dash_array(dash);
    const painted = paint(path.build(), color);
    return h_flex().gap(5).items_center()
      .child(painted ? painted.absolute().left(0).top(0).w(18).h(6) : div().w(18).h(6))
      .child(div().child(label));
  }
}

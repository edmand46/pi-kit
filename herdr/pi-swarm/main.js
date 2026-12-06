// pi swarm — a pi-kit subagent run in the Herdr desktop app, in three shapes:
// a section of the left sidebar (the agents at work as rows; a row's click peeks
// its terminal), a floating chip, and a tab with the run as a live graph — the
// plan's tasks and the agents on them as cards joined by their dependencies.
// Reads the run state pi-kit writes to ~/.pi/agent/subagents/<run>.json and
// nothing else; it never acts on agents except through Herdr's own peek,
// keep, kill and focus commands.
import { View, div, svg, PathBuilder } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay, focused, home, layout as herdrLayout, nextCommand, openOverlay, placement, props, readTextFile, run, settings, theme, watchFolder } from "herdr";
import * as fs from "fs/promises";
import { PAD, activityOf, edgeCurve, elapsed, factsOf, graphOf, isLive, layout, runStats, statusView } from "./graph.js";

const ASSET = "mods/pi-swarm";
/** The sidebar block the list lives in; see the layout's `swarm` block. Its height follows its rows. */
const BLOCK_ID = "swarm";
const HEADER_PX = 30;
const ROW_PX = 30;
const MAX_ROWS = 6;
const WIDE = 720; // from this width the graph reads left to right; below it, top to bottom
// The states' colors: blue queued, orange running, green done; red for failures.
const BLUE = "#4f8cff";
const ORANGE = "#ff9f43";
const GREEN = "#3ecf8e";
const RED = "#ef5b5b";
const ZOOM_MIN = 0.4;
const ZOOM_MAX = 2.5;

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

function sleep(cx, ms) {
  return new Promise((resolve) => cx.timer.after(ms, () => resolve()));
}

/** The GPUI window (gpui-kit's global), for painting paths; absent during `herdr-app check`. */
function paint(path, color) {
  if (typeof window === "undefined" || typeof window.paint_path !== "function") return null;
  return window.paint_path(path, color);
}

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

export default class PiSwarm extends View {
  init(_props, cx) {
    this.h = cx.focus_handle();
    this.dir = `${home()}/.pi/agent/subagents`;
    this.run = null;
    this.selected = null;
    this.size = { width: 0, height: 0 };
    this.zoom = 1;
    this.pan = { x: 0, y: 0 };
    this.drag = null;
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
    if (command === "open-tab") this.openTab();
    else if (command === "select-next") this.moveSelection(1);
    else if (command === "select-prev") this.moveSelection(-1);
    else if (command === "peek") this.peekSelected();
    else if (command === "zoom-in") this.zoomBy(1.25);
    else if (command === "zoom-out") this.zoomBy(0.8);
    else if (command === "zoom-fit") this.zoomFit();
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
    this.fitBlock(this.rowsOf(next).length);
  }

  /** The running children of a run, the list's rows; at most MAX_ROWS. */
  rowsOf(run) {
    return (run?.children ?? []).filter((child) => child.status === "running").slice(0, MAX_ROWS);
  }

  graph() {
    return this.run ? graphOf(this.run) : { nodes: [], edges: [] };
  }

  orderedNodes(L) {
    return this.graph().nodes.slice().sort((a, b) => (L.pos.get(a.id)?.y ?? 0) - (L.pos.get(b.id)?.y ?? 0) || (L.pos.get(a.id)?.x ?? 0) - (L.pos.get(b.id)?.x ?? 0));
  }

  moveSelection(step) {
    const L = layout(this.graph(), { vertical: false });
    const nodes = this.orderedNodes(L);
    if (nodes.length === 0) return;
    const index = nodes.findIndex((node) => node.id === this.selected);
    const next = index < 0 ? (step > 0 ? 0 : nodes.length - 1) : (index + step + nodes.length) % nodes.length;
    this.selected = nodes[next].id;
  }

  /** A child's terminal, expanded at once; without one (outside Herdr) the graph stands in. */
  peek(node) {
    const terminal = node?.child?.terminal;
    if (terminal) run("terminal.peek", { terminal });
    else this.openTab();
  }

  peekSelected() {
    this.peek(this.graph().nodes.find((node) => node.id === this.selected));
  }

  openTab() {
    run("tab.new", { mod: "pi-swarm", name: "Swarm", props: { tab: true }, focus: true });
  }

  /** The sidebar block is as tall as its header and rows: resized when the rows change, never otherwise. */
  fitBlock(rows) {
    const px = HEADER_PX + rows * ROW_PX + 4;
    if (Math.abs(this.size.height - px) > 4 && this.size.height > 0) run("layout.resize", { id: BLOCK_ID, px });
  }

  focusParent() {
    const terminal = this.run?.parentTerminal;
    if (terminal) run("pane.focus", { terminal });
  }

  // ---- zoom and pan ----

  zoomBy(factor, around) {
    this.zoomTo(this.zoom * factor, around);
  }

  zoomTo(value, around) {
    const z = clamp(value, ZOOM_MIN, ZOOM_MAX);
    if (around) {
      // Keep the content point under the pointer where it is.
      this.pan.x = around.x - ((around.x - this.pan.x) / this.zoom) * z;
      this.pan.y = around.y - ((around.y - this.pan.y) / this.zoom) * z;
    }
    this.zoom = z;
  }

  zoomFit() {
    const graph = this.graph();
    const L = layout(graph, { vertical: this.size.width < WIDE, width: this.size.width });
    const z = clamp(Math.min((this.size.width - 24) / Math.max(L.width, 1), (this.size.height - 24) / Math.max(L.height, 1)), ZOOM_MIN, 1.5);
    this.zoom = z;
    this.pan = { x: (this.size.width - L.width * z) / 2, y: (this.size.height - L.height * z) / 2 };
  }

  // ---- drawing: the sidebar list and the floating chip ----

  /** A thin ring with a short arc turning round it; the ring dims when nothing runs. */
  spinner(size, live, c) {
    return div().flex_none().relative().w(size).h(size)
      .child(div().absolute().left(0).top(0).w(size).h(size).rounded(size).border(1.5).border_color(live ? c.border : c.raised))
      .child(svg(`${ASSET}/arc.svg`).absolute().left(0).top(0).w(size).h(size).text_color(live ? c.accent : c.idle).when(live, (el) => el.spin(1100)));
  }

  /**
   * The sidebar section, in the agents list's language: a header line — "Swarm",
   * the run's progress and its spinner — and the agents at work as rows shaped
   * like the list's: the agent's tile, the task, what it is doing, the time, a
   * ring. A row's click peeks that child's terminal; the header's opens the graph.
   */
  renderSidebar(c, now) {
    const run = this.run;
    const live = isLive(run, now);
    const stats = run ? runStats(run, now) : { working: 0, done: 0, pending: 0, failed: 0 };
    const total = run ? run.children.length : 0;
    const settled = stats.done + stats.failed;
    const percent = total ? Math.round((100 * settled) / total) : 0;
    const barW = Math.max(40, this.size.width - 20 - 58 - 40 - 18);
    const header = h_flex().id("header").px(10).h(HEADER_PX).gap(10).items_center().cursor_pointer()
      .hover((s) => s.bg(c.hover))
      .on_click(() => this.openTab())
      .child(div().flex_none().text_size(13).text_color(c.muted).child("Swarm"))
      .when(Boolean(run), (el) => el
        .child(h_flex().flex_1().h(4).rounded(2).bg(c.raised).overflow_hidden()
          .when(settled > 0, (bar) => bar.child(div().h(4).flex_none().bg(live ? c.accent : GREEN).w(Math.round((barW * settled) / total)))))
        .child(div().flex_none().text_size(11).text_color(c.dim).whitespace_nowrap().child(`${percent}%`)))
      .when(!run, (el) => el.child(div().flex_1()))
      .child(this.spinner(14, live, c));
    const titleOf = (child) => run?.plan?.tasks.find((task) => task.n === child.taskRow)?.title ?? child.task.split("\n")[0].replace(/^#+\s*/, "");
    const tile = (child) => div().flex_none().w(16).h(16).rounded(4).bg(c.selected).flex().items_center().justify_center()
      .text_size(9).font_weight(700).text_color(c.muted).child((child.agent ?? "?").slice(0, 1).toUpperCase());
    const rows = this.rowsOf(run).map((child) => h_flex().id(`row-${child.index}`).mx(6).h(ROW_PX).px(8).gap(7).items_center().rounded(10).bg(c.raised)
      .cursor_pointer().hover((s) => s.bg(c.selected))
      .on_click(() => this.peek({ child }))
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); if (child.terminal) run("terminal.keep", { terminal: child.terminal, place: "right" }); })
      .child(tile(child))
      // The task's name and what it is doing share the room; both give before the time and the ring do.
      .child(div().flex_1().min_w(0).truncate().text_size(12).font_weight(600).text_color(c.foreground).whitespace_nowrap().child(titleOf(child)))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(c.dim).whitespace_nowrap().child(child.lastCall?.summary ?? (child.model ? String(child.model).split("/").pop() : "")))
      .child(div().flex_none().text_size(11).text_color(c.dim).whitespace_nowrap().child(child.startedAt ? elapsed(now - child.startedAt, now) : "…"))
      .child(this.spinner(12, true, c)));
    return v_flex().id("list").size_full().cursor_pointer()
      // The list is its own root: it must hear the block's height, or it could not fit it.
      .on_size_change((size, cx) => this.noteSize(size, cx))
      .child(header)
      .children(rows);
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
      .child(this.spinner(13, true, c))
      .child(div().text_size(12).text_color(c.foreground).whitespace_nowrap().child(text));
    // On a right edge the chip sits at the edge and the drawer hangs to its left, so the peek shows the chip alone.
    const drawer = place.hovered || place.dragging
      ? v_flex().ml(8).w(320).p(6).gap(2).rounded(10).bg(c.surface).border(1).border_color(c.border)
          .child(h_flex().px(4).pb(4).gap(8).items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(12).font_weight(600).text_color(c.foreground).whitespace_nowrap().child(run.plan?.title ?? `${run.mode} run`))
            .child(div().id("open").text_size(11).text_color(c.accent).cursor_pointer().child("open ↗").on_click(() => this.openTab())))
          .children(this.rowsOf(run).map((child) => h_flex().h(28).px(8).gap(8).items_center().rounded(6)
            .child(this.spinner(12, true, c))
            .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(c.foreground).whitespace_nowrap().child(run.plan?.tasks.find((t) => t.n === child.taskRow)?.title ?? child.task.split("\n")[0]))
            .child(div().flex_none().text_size(11).text_color(c.dim).child(elapsed(now - (child.startedAt ?? now), now)))))
      : null;
    return h_flex().items_end().children(drawer ? [drawer, chip] : [chip]);
  }

  // ---- drawing: the graph ----

  /** The status ring: a spinning arc while working, a mark once settled, bare while waiting. */
  ring(status, size, c, color) {
    const view = statusView(status);
    const base = div().flex_none().relative().w(size).h(size)
      .child(div().absolute().left(0).top(0).w(size).h(size).rounded(size).border(1.5).border_color(color));
    if (view.glyph === "run") return base.child(svg(`${ASSET}/arc.svg`).absolute().left(0).top(0).w(size).h(size).text_color(c.accent).spin(1100));
    const mark = { done: "✓", failed: "✗", ready: "•", wait: "", pending: "" }[view.glyph] ?? "";
    return mark ? base.child(div().size_full().flex().items_center().justify_center().text_size(Math.round(size * 0.6)).font_weight(700).text_color(color).child(mark)) : base;
  }

  /** The agent's tile, where the agents list shows the program's icon. */
  tile(agent, z) {
    const s = 18 * z;
    return div().flex_none().w(s).h(s).rounded(5 * z).bg("#ffffff14").flex().items_center().justify_center()
      .text_size(Math.max(9, Math.round(10 * z))).font_weight(700).text_color("#c8c8c8").child((agent || "?").slice(0, 1).toUpperCase());
  }

  /** A card: the row and its agent, what it is doing, and the facts; dimmed once settled, lit while working. */
  card(c, node, L, z, now) {
    const view = statusView(node.status);
    const child = node.child;
    const running = node.status === "running";
    const settled = node.status === "done" || node.status === "failed";
    const color = running ? c.accent : node.status === "done" ? GREEN : node.status === "failed" ? RED : node.status === "ready" ? ORANGE : c.idle;
    const selected = this.selected === node.id;
    const w = L.cardW * z;
    const h = L.cardH * z;
    const pad = 12 * z;
    const ts = clamp(Math.round(12 * z), 9, 18);
    const facts = factsOf(node, now);
    const title = node.kind === "task" ? `${node.n}. ${node.title}` : node.title;
    const sub = [node.agent, child?.model ? String(child.model).split("/").pop() : "", child?.thinking ?? ""].filter(Boolean).join(" · ");
    const statusText = running ? "working" : node.status === "done" ? "done" : node.status === "failed" ? "failed" : node.status === "ready" ? "ready" : node.kind === "task" && !child ? "waits" : "pending";
    const deps = (node.task?.dependsOn ?? []).join(", ");
    const tip = [title, node.agent ? `agent: ${node.agent}` : "", node.task?.files?.length ? `files: ${node.task.files.join(", ")}` : "", node.task?.acceptance ? `acceptance: ${node.task.acceptance}` : "", deps ? `depends on: ${deps}` : "", activityOf(node, now), child?.finalText ?? ""].filter(Boolean).join("\n");
    return v_flex().id(`card-${node.id}`).absolute().left((L.pos.get(node.id)?.x ?? 0) * z).top((L.pos.get(node.id)?.y ?? 0) * z).w(w).h(h).p(pad).gap(4 * z).rounded(12 * z)
      .bg(c.surface)
      .border(1)
      .border_color(selected ? c.foreground : running ? c.accent : node.status === "failed" ? RED : c.border)
      .cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down("right", (e, cx) => { cx.stop_propagation(); this.selected = node.id; this.openMenu(node, e); })
      .on_click(() => { this.selected = node.id; this.peek(node); })
      .tooltip(tip)
      .child(h_flex().gap(9 * z).items_center()
        .child(this.ring(node.status, 18 * z, c, color))
        .child(div().flex_1().min_w(0).truncate().text_size(ts + 2).font_weight(600).text_color(settled && !running ? c.muted : c.foreground).whitespace_nowrap().child(title)))
      .child(h_flex().gap(8 * z).items_center()
        .child(this.tile(node.agent, z))
        .child(div().flex_1().min_w(0).truncate().text_size(ts).text_color(c.muted).whitespace_nowrap().child(sub || (node.kind === "task" ? "no agent yet" : "")))
        .child(div().flex_none().px(7 * z).h(18 * z).rounded(9 * z).flex().items_center().text_size(Math.max(9, ts - 1)).text_color(running ? c.accent : settled ? c.muted : c.dim)
          .bg(running ? "#4f8cff1f" : c.raised).child(statusText)))
      .child(div().flex_1().min_h(0).w_full().truncate().text_size(ts).text_color(running ? c.foreground : c.dim).whitespace_nowrap().child(activityOf(node, now) || "—"))
      .child(h_flex().justify_between()
        .child(div().min_w(0).truncate().text_size(Math.max(9, ts - 1)).text_color(c.dim).whitespace_nowrap().child([child?.terminal, ...facts].filter(Boolean).join(" · ")))
        .child(div().flex_none().text_size(Math.max(9, ts - 1)).text_color(c.dim).whitespace_nowrap().child(deps ? `← ${deps}` : "")));
  }

  edgeLayer(c, graph, L, z) {
    const layers = [];
    const box = (painted) => painted.absolute().left(0).top(0).w(L.width * z).h(L.height * z);
    for (const edge of graph.edges) {
      const curve = edgeCurve(edge, L.pos, L);
      if (!curve) continue;
      const style = edge.active ? [2.5, c.accent, null] : edge.kind === "flow" ? [2, c.border, [4, 6]] : edge.waiting ? [2, c.idle, [2, 7]] : edge.settled ? [2, GREEN, [7, 7]] : [2, c.border, null];
      const [widthPx, color, dash] = style;
      let path = PathBuilder.stroke(widthPx * clamp(z, 0.7, 1.5));
      if (dash) path = path.dash_array(dash.map((d) => d * z));
      path = path.move_to(curve.x1 * z, curve.y1 * z).cubic_bezier_to(curve.x2 * z, curve.y2 * z, curve.ax * z, curve.ay * z, curve.bx * z, curve.by * z);
      const painted = paint(path.build(), color);
      if (painted) layers.push(box(painted));
      // The arrowhead at the target's edge, pointing the way the curve arrives.
      const s = 7 * z;
      const head = curve.vertical
        ? [[curve.x2 * z, curve.y2 * z], [(curve.x2 - s) * z, (curve.y2 - s * 1.9) * z], [(curve.x2 + s) * z, (curve.y2 - s * 1.9) * z]]
        : [[curve.x2 * z, curve.y2 * z], [(curve.x2 - s * 1.9) * z, (curve.y2 - s) * z], [(curve.x2 - s * 1.9) * z, (curve.y2 + s) * z]];
      const arrow = paint(PathBuilder.fill().add_polygon(head, true).build(), edge.active ? c.accent : color);
      if (arrow) layers.push(box(arrow));
    }
    return div().absolute().left(0).top(0).w(1).h(1).children(layers);
  }

  /** The canvas: the graph at this zoom and pan; the wheel zooms around the pointer, a drag on the background pans. */
  graphView(c, now) {
    const graph = this.graph();
    const vertical = this.size.width < WIDE;
    const L = layout(graph, { vertical, width: vertical ? this.size.width / this.zoom : this.size.width });
    const z = this.zoom;
    const content = div().relative().w(L.width * z).h(L.height * z)
      .child(this.edgeLayer(c, graph, L, z));
    for (const node of graph.nodes) {
      if (L.pos.get(node.id)) content.child(this.card(c, node, L, z, now));
    }
    const canvas = div().id("canvas").size_full().relative().overflow_hidden()
      .cursor_grab()
      .on_scroll_wheel((e, cx) => {
        const around = e.local_position ?? e.position;
        if (e.modifiers?.shift) {
          this.pan = { x: this.pan.x + e.delta.x, y: this.pan.y + e.delta.y };
        } else if (e.modifiers?.ctrl || e.modifiers?.alt) {
          this.zoomTo(this.zoom * (e.delta.y < 0 ? 1.12 : 0.89), around);
        } else if (Math.abs(e.delta.x) > Math.abs(e.delta.y)) {
          this.pan = { x: this.pan.x + e.delta.x, y: this.pan.y + e.delta.y };
        } else {
          this.zoomTo(this.zoom * (e.delta.y < 0 ? 1.12 : 0.89), around);
        }
        cx.notify();
      })
      .on_mouse_down("left", (e, cx) => {
        this.drag = { x: e.position.x - this.pan.x, y: e.position.y - this.pan.y };
        cx.notify();
      })
      .on_window_mouse_move((e, cx) => {
        if (!this.drag) return;
        if (e.pressed_button && e.pressed_button !== "left") return;
        this.pan = { x: e.position.x - this.drag.x, y: e.position.y - this.drag.y };
        cx.notify();
      })
      .on_window_mouse_up("left", (_e, cx) => {
        if (!this.drag) return;
        this.drag = null;
        cx.notify();
      })
      .when(Boolean(this.drag), (el) => el.cursor_grabbing())
      .child(div().absolute().left(this.pan.x).top(this.pan.y).w(L.width * z).h(L.height * z).child(content));
    const zoomChip = (label, action) => div().id(`zoom-${label}`).px(8).h(24).rounded(12).flex().items_center().text_size(11)
      .bg(c.raised).text_color(c.foreground).cursor_pointer().hover((s) => s.bg(c.hover)).child(label).on_click(action);
    const controls = h_flex().absolute().right(12).top(10).gap(6).p(4).rounded(14).bg(c.chrome)
      .child(zoomChip("−", () => this.zoomBy(0.8)))
      .child(zoomChip(`${Math.round(this.zoom * 100)}%`, () => this.zoomFit()))
      .child(zoomChip("+", () => this.zoomBy(1.25)))
      .child(zoomChip("fit", () => this.zoomFit()));
    return div().size_full().relative().child(canvas).child(controls);
  }

  /** A card's menu: a popup of this mod with `props().menu` naming the node. */
  openMenu(node, event) {
    const child = node.child;
    const items = [];
    if (child?.terminal) items.push(["Peek the terminal", () => this.peek(node)], ["Keep as a pane on the right", () => run("terminal.keep", { terminal: child.terminal, place: "right" })]);
    if (child?.terminal && child.status === "running") items.push(["Kill", () => run("terminal.kill", { terminal: child.terminal })]);
    items.push(["Open the graph in a tab", () => this.openTab()]);
    const at = event.position ? { x: event.position.x, y: event.position.y } : undefined;
    openOverlay({ mod: "pi-swarm", kind: "popup", props: { menu: items, title: `${node.n ? `${node.n}. ` : ""}${node.title}` }, ...(at ? { at } : {}) });
  }

  renderMenu(c) {
    const menu = props().menu;
    const overlay = props().overlay;
    if (!Array.isArray(menu)) return div();
    const close = (action) => (_e, cx) => { cx.stop_propagation(); if (overlay) closeOverlay(overlay); action(); };
    return v_flex().w(260).p(4).gap(2).bg(c.popover).border(1).border_color(c.border).rounded(10)
      .child(div().px(8).py(6).text_size(11).text_color(c.muted).truncate().whitespace_nowrap().child(String(props().title ?? "")))
      .children(menu.map(([label, action], index) => h_flex().id(`item-${index}`).px(8).h(28).rounded(6).items_center().cursor_pointer()
        .hover((s) => s.bg(c.hover))
        .on_mouse_down("left", (e, cx) => cx.stop_propagation())
        .on_click(close(action))
        .child(div().text_size(12).text_color(label === "Kill" ? RED : c.foreground).child(label))));
  }

  render(cx) {
    const c = theme();
    const now = Date.now();
    const place = placement();
    if (Array.isArray(props()?.menu)) return this.renderMenu(c);
    if (place) return this.renderChip(c, now, place) ?? div();
    if (props()?.tab !== true) return this.renderSidebar(c, now);
    const run = this.run;
    const stats = run ? runStats(run, now) : null;
    const live = isLive(run, now);
    const total = run ? run.children.length : 0;

    const countChip = (color, n, label) => h_flex().px(8).h(20).rounded(10).gap(6).items_center().bg(c.raised)
      .child(div().w(8).h(8).rounded(8).bg(n > 0 ? color : c.border))
      .child(div().text_size(11).text_color(n > 0 ? c.foreground : c.dim).child(`${n} ${label}`));
    const headerChildren = [
      h_flex().gap(10).items_center()
        .child(this.spinner(16, live, c))
        .child(div().flex_1().min_w(0).truncate().text_size(14).font_weight(600).text_color(c.foreground).whitespace_nowrap()
          .child(run ? (run.plan?.title ?? `${run.mode} run`) : "pi swarm"))
        .child(div().flex_none().text_size(11).text_color(c.dim).whitespace_nowrap()
          .child(run ? (run.endedAt ? `ended ${elapsed(run.endedAt - run.startedAt, now)}` : elapsed(now - run.startedAt, now)) : "")),
    ];
    if (stats) {
      headerChildren.push(h_flex().gap(6)
        .child(countChip(ORANGE, stats.working, "running"))
        .child(countChip(GREEN, stats.done, "done"))
        .when(stats.pending > 0, (el) => el.child(countChip(BLUE, stats.pending, "queued")))
        .when(stats.failed > 0, (el) => el.child(countChip(RED, stats.failed, "failed"))));
    }
    const header = v_flex().px(12).pt(10).pb(6).gap(6).children(headerChildren);

    const body = !run
      ? v_flex().size_full().items_center().justify_center().p(16).gap(6)
          .child(div().text_size(13).text_color(c.dim).child("No subagent run yet."))
          .child(div().text_size(11).text_color(c.dim).child("A subagent call in pi writes its state here; inside a Herdr terminal each child is a terminal you can peek at."))
      : this.graphView(c, now);

    const legend = run
      ? h_flex().px(12).py(5).gap(14).text_size(10).text_color(c.dim).whitespace_nowrap()
          .child(this.swatch(c, c.accent, 2.5, null, "active"))
          .child(this.swatch(c, c.border, 2, null, "needs"))
          .child(this.swatch(c, GREEN, 2, [7, 7], "done"))
          .child(this.swatch(c, c.idle, 2, [2, 7], "waiting"))
          .child(div().flex_1())
          .when(Boolean(run?.parentTerminal), (el) => el.child(div().id("parent").cursor_pointer().text_color(c.muted).child("↩ parent").on_click(() => this.focusParent())))
          .child(div().text_color(c.dim).child("click: peek · right-click: menu · wheel: zoom · drag: pan"))
      : null;

    return v_flex().id("root").size_full().bg(c.chrome).text_size(12).track_focus(this.h)
      .on_key_down((e, cx) => {
        const key = e.key;
        if (key === "j" || key === "down") this.moveSelection(1);
        else if (key === "k" || key === "up") this.moveSelection(-1);
        else if (key === "enter") this.peekSelected();
        else if (key === "t") this.openTab();
        else if (key === "=" || key === "+") this.zoomBy(1.25);
        else if (key === "-") this.zoomBy(0.8);
        else if (key === "0" || key === "f") this.zoomFit();
        else return;
        cx.notify();
      })
      .on_size_change((size, cx) => this.noteSize(size, cx))
      .children([header, div().flex_1().min_h(0).child(body), legend].filter(Boolean));
  }

  /** Sizes arrive in window pixels; the layout is written in logical ones. */
  noteSize(size, cx) {
    // Only the sidebar copy knows a block height to compare with; a tab copy takes the learned ratio.
    if (props()?.tab !== true && !placement()) {
      const known = findBlock(herdrLayout(), BLOCK_ID)?.size?.px;
      const ratio = typeof known === "number" && known > 0 && size.height > 0 ? size.height / known : 0;
      if (ratio >= 1 && ratio <= 4) scale = ratio;
    }
    const s = scale || (typeof window !== "undefined" && window.platform === "macos" ? 2 : 1);
    this.size = { width: size.width / s, height: size.height / s };
    if (props()?.tab === true && !this.fitted) {
      this.fitted = true;
      this.zoomFit();
    }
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

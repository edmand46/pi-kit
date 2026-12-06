// The graph of a subagent run, as data. No Herdr imports: node tests check it.
//
// With a plan, the nodes are its tasks (rows), laid out by their dependencies;
// each task shows the child that implements it. Without one, the children hang
// under a root — a fan for `single` and `parallel`, a line for `chain`.

export const CARD_W = 236;
export const CARD_H = 108;
const GAP_X = 48;
const GAP_Y = 14;
const GAP_LEVEL = 44; // vertical: room between a level's cards and the next for the arrows
const MIN_CARD_W = 140; // vertical: room between a level's cards and the next for the arrows
export const PAD = 16;

export function elapsed(ms, now = Date.now()) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export function tokens(n) {
  if (!n) return "0";
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}

/** A child's status as the graph sees it. */
export function childStatus(child, now) {
  if (child.status === "running") return "running";
  if (child.status === "completed") return "done";
  if (child.status === "failed" || child.status === "aborted") return "failed";
  return "pending";
}

/** The child of a task that is on it now, or the latest one that was. */
export function childOn(children, row) {
  const mine = children.filter((child) => child.taskRow === row);
  return mine.find((child) => child.status === "running") ?? mine[mine.length - 1];
}

/** Statuses of a run's children, counted. */
export function runStats(run, now = Date.now()) {
  const stats = { working: 0, done: 0, pending: 0, failed: 0, calls: 0, tokens: 0, cost: 0 };
  for (const child of run.children ?? []) {
    const status = childStatus(child, now);
    if (status === "running") stats.working++;
    else if (status === "done") stats.done++;
    else if (status === "failed") stats.failed++;
    else stats.pending++;
    stats.calls += child.calls ?? 0;
    stats.tokens += (child.usage?.input ?? 0) + (child.usage?.output ?? 0) + (child.usage?.cacheRead ?? 0);
    stats.cost += child.usage?.cost ?? 0;
  }
  return stats;
}

/** Whether the run is still going: no end, and a child not settled. */
export function isLive(run, now = Date.now()) {
  if (!run) return false;
  if (run.endedAt) return false;
  // A run file whose last change is old and whose children all settled is a crashed writer.
  const children = run.children ?? [];
  return children.length === 0 || children.some((child) => child.status === "running" || child.status === "pending");
}

/**
 * The nodes and edges of a run. A node is a task or a child; `child` is the
 * child shown on it, `children` all that ran for it.
 */
export function graphOf(run) {
  const children = run.children ?? [];
  const nodes = [];
  const edges = [];
  const plan = run.plan;
  if (plan && plan.tasks.length > 0) {
    for (const task of plan.tasks) {
      const child = childOn(children, task.n);
      nodes.push({
        id: `task-${task.n}`,
        kind: "task",
        n: task.n,
        title: task.title,
        agent: task.agent,
        task,
        child,
        children: children.filter((c) => c.taskRow === task.n),
      });
    }
    for (const task of plan.tasks) for (const dep of task.dependsOn) if (plan.tasks.some((t) => t.n === dep)) edges.push({ from: `task-${dep}`, to: `task-${task.n}`, kind: "dep" });
  } else {
    nodes.push({ id: "root", kind: "root", title: plan ? plan.title : `${run.mode} run`, agent: "", child: undefined, children: [] });
    children.forEach((child, index) => {
      nodes.push({ id: `child-${index}`, kind: "child", n: index + 1, title: child.task.split("\n")[0], agent: child.agent, child, children: [child] });
    });
    if (run.mode === "chain") {
      edges.push({ from: "root", to: "child-0", kind: "flow" });
      for (let i = 1; i < children.length; i++) edges.push({ from: `child-${i - 1}`, to: `child-${i}`, kind: "flow" });
    } else {
      children.forEach((_child, index) => edges.push({ from: "root", to: `child-${index}`, kind: "flow" }));
    }
  }
  // A task's status: what its child did, else what its dependencies allow.
  const statusOf = new Map();
  const resolve = (node, seen = new Set()) => {
    if (statusOf.has(node.id)) return statusOf.get(node.id);
    if (seen.has(node.id)) return "blocked";
    seen.add(node.id);
    let status;
    const child = node.child;
    if (child) status = childStatus(child);
    else if (node.kind === "root") status = children.some((c) => c.status === "running") ? "running" : children.length && children.every((c) => c.status === "completed") ? "done" : "pending";
    else {
      const deps = edges.filter((edge) => edge.to === node.id).map((edge) => nodes.find((n) => n.id === edge.from)).filter(Boolean);
      const depStatuses = deps.map((dep) => resolve(dep, seen));
      status = depStatuses.includes("failed") ? "blocked" : depStatuses.every((s) => s === "done") ? "ready" : "blocked";
    }
    statusOf.set(node.id, status);
    return status;
  };
  for (const node of nodes) resolve(node);
  for (const node of nodes) node.status = statusOf.get(node.id);
  for (const edge of edges) {
    const from = nodes.find((n) => n.id === edge.from);
    const to = nodes.find((n) => n.id === edge.to);
    edge.active = from?.status === "done" && (to?.status === "running" || to?.status === "ready");
    edge.settled = to?.status === "done" || from?.status === "done";
    edge.waiting = from?.status !== "done" && to?.status === "blocked";
  }
  return { nodes, edges };
}

/**
 * Positions in px at zoom 1. Depth becomes a column (horizontal, for a wide
 * panel) or a row (vertical, for a sidebar); a column taller than four cards
 * wraps into lanes beside it, and in vertical mode the cards narrow so a
 * level's cards fit the panel.
 */
export function layout(graph, options = {}) {
  const vertical = Boolean(options.vertical);
  const depth = new Map();
  const visiting = new Set();
  const depthOf = (node) => {
    if (depth.has(node.id)) return depth.get(node.id);
    if (visiting.has(node.id)) return 0;
    visiting.add(node.id);
    const preds = graph.edges.filter((edge) => edge.to === node.id).map((edge) => graph.nodes.find((n) => n.id === edge.from)).filter(Boolean);
    const d = preds.length ? 1 + Math.max(...preds.map(depthOf)) : 0;
    visiting.delete(node.id);
    depth.set(node.id, d);
    return d;
  };
  for (const node of graph.nodes) depthOf(node);
  const levels = new Map();
  for (const node of graph.nodes) {
    const d = depth.get(node.id);
    if (!levels.has(d)) levels.set(d, []);
    levels.get(d).push(node);
  }
  const order = [...levels.keys()].sort((a, b) => a - b);
  const pos = new Map();
  let width;
  let height;
  let cardW = CARD_W;
  if (vertical) {
    // Cards no narrower than MIN_CARD_W; a level with more cards than fit wraps into further rows.
    const room = (options.width ?? CARD_W) - 2 * PAD;
    const widestLevel = Math.max(1, ...order.map((d) => levels.get(d).length));
    const lanes = Math.max(1, Math.min(widestLevel, Math.floor((room + GAP_X) / (MIN_CARD_W + GAP_X))));
    cardW = Math.max(MIN_CARD_W, Math.min(CARD_W, Math.floor((room - (lanes - 1) * GAP_X) / lanes)));
    let y = PAD;
    let widest = 1;
    for (const d of order) {
      const list = levels.get(d);
      widest = Math.max(widest, Math.min(lanes, list.length));
      list.forEach((node, index) => {
        const row = Math.floor(index / lanes);
        const column = index % lanes;
        pos.set(node.id, { x: PAD + column * (cardW + GAP_X), y: y + row * (CARD_H + GAP_Y) });
      });
      y += Math.ceil(list.length / lanes) * (CARD_H + GAP_Y) - GAP_Y + GAP_LEVEL;
    }
    height = y - GAP_LEVEL + PAD;
    width = PAD + widest * cardW + (widest - 1) * GAP_X + PAD;
  } else {
    let nextX = PAD;
    let maxBottom = PAD;
    for (const d of order) {
      const list = levels.get(d);
      const lanes = Math.max(1, Math.ceil(list.length / 4));
      const perLane = Math.ceil(list.length / lanes);
      for (let lane = 0; lane < lanes; lane++) {
        let y = PAD;
        for (const node of list.slice(lane * perLane, (lane + 1) * perLane)) {
          pos.set(node.id, { x: nextX, y });
          y += CARD_H + GAP_Y;
        }
        maxBottom = Math.max(maxBottom, y - GAP_Y + PAD);
        nextX += CARD_W + GAP_X;
      }
    }
    width = nextX - GAP_X + PAD;
    height = maxBottom;
  }
  return { pos, width, height, cardW, cardH: CARD_H, vertical, columns: levels.size };
}

/** The line an edge draws: out of the source's edge toward the target, a smooth S-curve; vertical or horizontal with the layout. */
export function edgeCurve(edge, pos, L) {
  const a = pos.get(edge.from);
  const b = pos.get(edge.to);
  if (!a || !b) return null;
  if (L?.vertical) {
    const x1 = a.x + L.cardW / 2;
    const y1 = a.y + L.cardH;
    const x2 = b.x + L.cardW / 2;
    const y2 = b.y;
    const bend = Math.max(16, (y2 - y1) / 2);
    return { x1, y1, ax: x1, ay: y1 + bend, bx: x2, by: y2 - bend, x2, y2, vertical: true };
  }
  const x1 = a.x + (L?.cardW ?? CARD_W);
  const y1 = a.y + (L?.cardH ?? CARD_H) / 2;
  const x2 = b.x;
  const y2 = b.y + (L?.cardH ?? CARD_H) / 2;
  const bend = Math.max(24, (x2 - x1) / 2);
  return { x1, y1, ax: x1 + bend, ay: y1, bx: x2 - bend, by: y2, x2, y2, vertical: false };
}

/** A status as the UI colours and labels it. */
export function statusView(status) {
  switch (status) {
    case "running":
      return { color: "accent", glyph: "run", label: "working" };
    case "done":
      return { color: "done", glyph: "done", label: "done" };
    case "failed":
      return { color: "blocked", glyph: "failed", label: "failed" };
    case "ready":
      return { color: "working", glyph: "ready", label: "ready" };
    case "blocked":
      return { color: "idle", glyph: "wait", label: "waits" };
    default:
      return { color: "idle", glyph: "pending", label: "pending" };
  }
}

/** The second line of a card: what the child is doing, or did, or the task itself. */
export function activityOf(node, now = Date.now()) {
  const child = node.child;
  if (!child) return node.kind === "task" ? node.task?.acceptance ?? "" : "";
  if (child.status === "running" && child.lastCall) return child.lastCall.summary;
  if (child.status === "running") return child.lastText?.slice(0, 80) ?? "thinking…";
  if (child.status === "failed" || child.status === "aborted") return child.error ?? "failed";
  return child.finalText?.split("\n")[0]?.slice(0, 80) ?? child.lastText?.slice(0, 80) ?? "";
}

/** The facts line of a card: time, calls, tokens. */
export function factsOf(node, now = Date.now()) {
  const child = node.child;
  if (!child) return [];
  const parts = [];
  const start = child.startedAt;
  if (start) parts.push(elapsed((child.endedAt ?? (child.status === "running" ? now : start)) - start, now));
  if (child.calls) parts.push(`${child.calls} call${child.calls === 1 ? "" : "s"}`);
  const t = (child.usage?.input ?? 0) + (child.usage?.output ?? 0);
  if (t) parts.push(tokens(t));
  if (child.usage?.cost) parts.push(`$${child.usage.cost.toFixed(3)}`);
  return parts;
}

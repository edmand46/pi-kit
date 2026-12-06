---
description: Run an approved plan from .pikit/plans with the subagent pool — sequential, parallel only for disjoint files, review after every task
argument-hint: "[plan file]"
---
Execute the plan `${@:-the most recently modified .pikit/plans/*.md}` with the subagent pool, following the "Execute a plan (the pool)" procedure of the grilling skill (read `skills/grilling/SKILL.md` in the pi-kit package if you need the details).

In short:

1. Read the plan. Its frontmatter must say `status: approved`; if it says `draft`, stop and say so — it is approved at the end of a grilling round, or by editing the frontmatter. Skip rows already marked `done` or `self`.
2. Order the remaining rows by `Depends on`; run one at a time, several at once (one `subagent` call in `tasks` mode, at most 4) only when their `Files` are disjoint.
3. Delegate each row with `subagent({ agent: <worker|solver>, spec: "<plan path>", task: <the row's "### Task N" section> })`.
4. Review every result from the working tree — `git diff --stat`, the diff of the listed files, the row's acceptance check — not from the agent's summary. A `## Notes` with a spec problem means the agent stopped: fix the section, then send it again. At most one fix-up per row; after that do it yourself and mark the row `self`.
5. Mark each row in the plan as it lands; set `status: done` when the last one does. Commit nothing.

Finish with one message: what landed, what you did yourself, what is open, and the plan path.

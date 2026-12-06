---
description: Run an approved plan from .pikit/plans with the subagent pool — sequential, parallel only for disjoint files, review after every task
argument-hint: "[plan file]"
---
Execute the plan `${@:-the most recently modified .pikit/plans/*.md}` with the subagent pool, following the "Execute a plan (the pool)" procedure of the grilling skill (read `skills/grilling/SKILL.md` in the pi-kit package if you need the details).

In short:

1. Read the plan. Its frontmatter must say `status: approved`; if it says `draft`, stop and say so — it is approved at the end of a grilling round, or by editing the frontmatter. If the plan is not active yet, `/flow <plan>` activates it.
2. Call `plan_next({ plan })` — or `plan_next({})` for the active plan. It returns the next wave: rows whose dependencies are done and whose files do not overlap, at most 4, and the exact call to send.
3. Send exactly what it returned: `subagent({ tasks: [{ agent, spec, task: "Task N" }, …] })`. A child sent `task: "Task N"` gets that section of the plan.
4. Review every result from the working tree — `git diff --stat`, the diff of the listed files, the row's acceptance check — not from the agent's summary. A `## Notes` with a spec problem means the agent stopped: fix the section, then send it again. At most one fix-up per row; after that do it yourself and mark the row `self done`.
5. Append ` done` to each row's `Agent` cell as it lands; the extension sets `status: done` when the last one does. Commit nothing.

Repeat from step 2 until `plan_next` says nothing is ready. Finish with one message: what landed, what you did yourself, what is open, and the plan path.

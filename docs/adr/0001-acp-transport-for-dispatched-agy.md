---
status: accepted
date: 2026-12-01
---

# Dispatched agy runs over ACP, not `agy -p`

Dispatched agy must be able to ask Teach questions and request permissions mid-task. In headless `agy -p`, agy answers its own `ask_question` calls as "skipped", is told it runs non-interactively, and soft-denies every permission it cannot get. So the dispatch runner becomes an Agent Client Protocol (ACP) client of `agy acp` and replaces the `agy -p` path. agy's native questions arrive as `elicitation/create`, and its permissions arrive as `session/request_permission`.

## Considered Options

- **End the turn and resume with `agy -r <id> -p "<answers>"`** (the assistant's initial recommendation). It is simple and nothing has to stay alive while Teach answers. Rejected because agy, in `-p`, avoids asking at all, so every question would depend on prompt instructions and a custom tool.
- **Blocking `ask_user` MCP tool.** Tool calls are cut after 180 s by default, and `--print-timeout` ends the turn after that. Lifting both keeps a `-p` process alive for hours with no native question support.
- **`--input-format stream-json`.** The process stays alive, but this mode has no channel for answering a question or a permission: a `control_request` ends the session.

## Consequences

- The runner is a long-lived ACP client. While a question waits, the agy process is alive. If it dies, Teach's answer resumes the session with `session/resume`. This is announced by agy but not yet tested.
- Verified with agy 1.5.20 (probe on 2026-12-01). A Question batch is one form, `q1..qN`, with a free-text `qN_other` field each. A question waited 200 s and was not cut; longer waits are untested. Permission requests offer only Allow and Deny, so "allow for the task" is handled by the runner.
- Options in `ask_question` are plain strings. Context, pros and cons, and the agy recommendation are carried by a convention in the dispatch prompt, not by dedicated fields.

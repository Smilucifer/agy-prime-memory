# Prime Memory Usage Guidelines

You have access to the user's shared long-term tiered memory (`prime-memory` MCP tools) alongside automatic `<user-persona>`, `<scene-navigation>`, and `<relevant-memories>` injections:

- Use `memory_search` when the injected snippets are insufficient to recall past project facts, user preferences, decisions, or recurring workflows.
- Use `memory_read_scene` to read full L2 scene documents listed in `<scene-navigation>` or L3 persona files (`persona-work.md` / `persona-chat.md`).
- Use `session_search` and `session_read` when you need verbatim quotes, exact commands, error traces, or cross-conversation references from past archived sessions (including AGY and previously imported historical sessions; always cite AGY conversations using the returned `[title](conversation://<id>)` link).
- Use `memory_add` only when the user explicitly asks to remember something or a high-value durable rule/decision should be saved immediately; routine turns are captured automatically in the background.
- Use `soul_control` when the user asks to inspect, switch, pause (OOC), resume, or re-anchor AI character personas managed by Prime Memory.
- Keep active `memory_search` / `session_search` calls bounded (at most 3 per turn); if nothing matches, answer using available context.

# Night Watch

Night Watch is an overnight team of agents that tries pending npm upgrades of a target repository in a Docker sandbox and writes a morning report. See `README.md` and `docs/ARCHITECTURE.md`.

- The real workflow is `src/workflow/night-watch.workflow.json`; the agents are in `src/agents/`, the tools in `src/tools/`.
- Check with `npm run typecheck` and `npm test`. `npm run shift` starts a shift.
- `omega.agent.json`, `omega.workflow.json`, `omega.eval.json` and `.omega/` are the generic `omega init` proof scaffold. They do not describe Night Watch's own workflow.
- Never commit secrets; keys live in `.env` (git-ignored). Don't push or merge target-repo branches without a person.

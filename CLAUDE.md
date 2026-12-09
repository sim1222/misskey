# v12-mod-maintain

This branch maintains a Misskey v12 fork. Start every session by reading `docs/maintenance/README.md`
(purpose, rules, how to run the gates), then `docs/maintenance/status.md` (current phase, open owner
decisions, remaining work) and `docs/maintenance/decisions.md` (what the owner already decided).

Hard rules (details and reasons are in `docs/maintenance/README.md`):

- Improve security, performance and quality without adding features or changing the UI, the API or any
  externally visible behavior. The only allowed schema changes are indexes, under the rules in
  `docs/maintenance/indexes.md`; unique indexes wait for the guard planned in `gap-audit.md` (M10).
- Do not fix existing v12 bugs or apply security fixes that change behavior on your own: record them in
  `docs/maintenance/v12-defects.md` with a severity and ask the owner. Record each owner decision in
  `docs/maintenance/decisions.md`.
- Run installs, builds and tests only inside `scripts/maintenance-env` (Docker), never on the host.
- Pin behavior first: when the gates do not observe what a change could affect, add the observation and its
  baseline in an earlier `test(regression)` commit, then make the change. Never overwrite a baseline without
  reviewing the diff.
- After finishing work, update `docs/maintenance/status.md` (and the item state in `gap-audit.md`).
- Docs are written in Japanese; commit messages and code comments in English, as `type(scope): summary`.

These replace the generic quality checks of a personal CLAUDE.md for this repository: the checks to pass
before committing are the gates (`docker compose -f scripts/maintenance-env/compose.yml exec runner gates`,
or the relevant steps), and "write tests first" means "pin the current behavior in the gates first".
CI (`Maintenance validation`, `Screen comparison`) is the final authority.

The root `CONTRIBUTING.md`, `ROADMAP.md` and `docker-compose.yml` are upstream Misskey files and do not describe
how this branch is maintained.

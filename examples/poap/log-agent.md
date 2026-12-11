<!-- Copy to .github/log-agent.md in the repository: the agent reads it before each investigation. -->

- **Code**: application code is in `apps/**` and `packages/**`, a pnpm and Turborepo monorepo
  (e.g. `@poap/api`). Stack lines point to `src/...ts` files of these packages.
- **Logs**: `docs/observability.md` explains the log schema (`event`, `err_type`, `context`,
  `trace_id`, `version`): read its "For agents" section.
- **Checks** for a package you changed, all three must pass:
  - `pnpm --filter <package> test`
  - `pnpm --filter <package> lint`
  - `pnpm --filter <package> check-types`

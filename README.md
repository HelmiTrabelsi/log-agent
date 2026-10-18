# poap-agent

An automated agent that reads POAP's production errors in Grafana Cloud and, for each new one,
looks for the root cause in [HelmiTrabelsi/poap](https://github.com/HelmiTrabelsi/poap). A fix
becomes a pull request; anything else becomes an issue with its findings. It is a GitHub App
(PRs show as `app/<app-name>`, commits as `<app-name>[bot]`), and every PR or issue links the
Actions run that produced it. It never merges.

```
weekly / manual ─► collect: Loki errors, grouped, minus those with an open PR or issue
                    └─► fix (one job per finding, in parallel)
                          Claude Code reads the code, fixes, tests, writes a report
                          the workflow checks the change ─► pull request, or issue
```

| File                                                                     | Role                                                 |
| ------------------------------------------------------------------------ | ---------------------------------------------------- |
| [`scripts/collect.mjs`](scripts/collect.mjs)                             | Grafana Loki errors to findings (grouped, sanitized) |
| [`prompts/fix-finding.md`](prompts/fix-finding.md)                       | The agent's instructions and limits                  |
| [`.github/workflows/investigate.yml`](.github/workflows/investigate.yml) | Schedule, collect, investigate, open PRs and issues  |

## How it stays safe

- **The model holds no credentials.** Grafana is queried by `collect.mjs`; GitHub tokens are only
  used by workflow steps. The checkout keeps no token, and the agent has no web access and a fixed
  list of commands (read, edit, git read-only, `pnpm --filter`/`turbo run`).
- **Logs are untrusted.** They can carry user input, so findings are sanitized and truncated, and
  the prompt tells the model to treat them as data and report anything that looks like an
  instruction.
- **The workflow decides what leaves the runner.** A change to `.github/`, `deploy/`, the
  Dockerfile, environment files, lockfiles or `package.json` is discarded and becomes an issue.
- **Humans merge.** Protect `main` on the target repo so PRs need a review; the App cannot approve
  its own PRs. CI runs on its PRs (unlike PRs opened with the built-in `GITHUB_TOKEN`).
- **No duplicates.** Each finding has a fingerprint (service, event, error type, message shape),
  written in its PR or issue (`poap-agent:<fingerprint>`): while one is open, the finding is
  skipped. Closing it lets the agent try again if the error comes back.
- **No cost when quiet.** Without new errors, the run stops before any model call.

## Set up

1. **GitHub App.** github.com → Settings → Developer settings → GitHub Apps → _New GitHub App_:
   - name: e.g. `poap-agent`; homepage: this repo; webhook: off;
   - repository permissions: **Contents** read and write, **Pull requests** read and write,
     **Issues** read and write, **Metadata** read;
   - _Install_ it on `HelmiTrabelsi/poap` only;
   - **Credentials** (left sidebar of the App's settings) → **Key pairs** → **New key**: the .pem.
2. **Grafana Cloud read token.** grafana.com → your stack → _Access policies_ → a policy with
   `logs:read` only → a token. The Loki URL and user (instance id) are on the stack's _Loki →
   Details_ page.
3. **This repo's settings** → Secrets and variables → Actions:

   | Kind     | Name                 | Value                                    |
   | -------- | -------------------- | ---------------------------------------- |
   | Secret   | `APP_PRIVATE_KEY`    | the .pem content                         |
   | Secret   | `ANTHROPIC_API_KEY`  | an Anthropic API key                     |
   | Secret   | `GRAFANA_READ_TOKEN` | the `logs:read` token                    |
   | Variable | `APP_ID`             | the App's id                             |
   | Variable | `LOKI_URL`           | e.g. `https://logs-prod-XXX.grafana.net` |
   | Variable | `LOKI_USER`          | the Loki instance id (a number)          |
   | Variable | `CLAUDE_MODEL`       | optional, default `claude-opus-5-5`      |

4. **Target repo:** a branch ruleset on `main` requiring a pull request review.
5. **Try it:** Actions → _Investigate_ → _Run workflow_ (e.g. `window_hours: 24`,
   `max_findings: 1`).

## Develop

```bash
node --test "scripts/*.test.mjs"   # the collector's grouping and sanitizing
```

To run the collector against Grafana locally, set `LOKI_URL`, `LOKI_USER` and
`GRAFANA_READ_TOKEN`, then `node scripts/collect.mjs`.

## Costs

Runs weekly (Mondays 06:23 UTC, over the past week) or by hand (Actions → *Investigate* → *Run workflow*, with a window in hours). Every run is one short collect job (seconds). Each new finding costs one agent run: model usage
(bounded by `--max-turns 60`) and up to 45 minutes of Actions time. `max_findings` (3) and
`max-parallel` (2) cap a burst.

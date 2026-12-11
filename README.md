# poap-agent

An automated agent that reads POAP's production errors in Grafana Cloud and, for each new one,
looks for the root cause in [HelmiTrabelsi/poap](https://github.com/HelmiTrabelsi/poap). A fix
becomes a pull request; a code bug it could not fix becomes an issue with its findings; anything
else (an outage, a failing health check, configuration, infrastructure) is only logged in the run.
It is a GitHub App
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
  skipped. Closing it lets the agent try again if the error comes back. A finding the agent
  judged not a code bug is skipped for 28 days: its report is kept as the run's
  `not-code-<fingerprint>` artifact.
- **No model on infrastructure noise.** Connection refused or reset, timeouts, DNS failures,
  502/503/504 and failed health checks are counted and dropped by `collect.mjs` (`NOISE`).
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

   | Kind     | Name                      | Value                                                                                  |
   | -------- | ------------------------- | -------------------------------------------------------------------------------------- |
   | Secret   | `APP_PRIVATE_KEY`         | the .pem content                                                                       |
   | Secret   | `CLAUDE_CODE_OAUTH_TOKEN` | a Claude subscription token (`claude setup-token`); or `ANTHROPIC_API_KEY`, an API key |
   | Secret   | `GRAFANA_READ_TOKEN`      | the `logs:read` token                                                                  |
   | Variable | `APP_ID`                  | the App's id                                                                           |
   | Variable | `LOKI_URL`                | e.g. `https://logs-prod-XXX.grafana.net`                                               |
   | Variable | `LOKI_USER`               | the Loki instance id (a number)                                                        |
   | Variable | `CLAUDE_MODEL`            | optional, default `claude-opus-5-5`                                                    |

   Without either Claude credential, the agent is skipped and no PR or issue is opened: the raw
   finding is only printed in the run (no model, no cost).

4. **Target repo:** a branch ruleset on `main` requiring a pull request review (enforced on private
   repos with GitHub Pro).
5. **Try it:** see [Run](#run).

### The Claude token

`claude setup-token` prints a long token (`sk-ant-oat…`) that terminals wrap across lines; a
copy with a line break, or a partial one, is refused with `401 Invalid bearer token`. Check it
and store it from the same terminal:

```bash
read -rs -p "Token: " TOK; TOK=$(printf '%s' "$TOK" | tr -d '[:space:]'); echo "${TOK:0:12}… (${#TOK} chars)"
T=$(mktemp -d) && HOME=$T CLAUDE_CODE_OAUTH_TOKEN="$TOK" claude -p "reply with just: ok"; rm -rf $T
printf '%s' "$TOK" | gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo HelmiTrabelsi/poap-agent && unset TOK
```

With a subscription token nothing is billed per run: runs use the subscription's usage limits,
shared with your own Claude Code sessions. The `cost` a run prints is Claude Code's estimate at API
prices.

## Run

**Weekly**, on Mondays at 06:23 UTC, over the errors of the past week (168 hours).

**By hand**, any time:

```bash
gh workflow run investigate.yml --repo HelmiTrabelsi/poap-agent                       # the past week
gh workflow run investigate.yml --repo HelmiTrabelsi/poap-agent -f window_hours=72 -f max_findings=2
gh run watch --repo HelmiTrabelsi/poap-agent                                          # follow it
```

Or in the browser: Actions → _Investigate_ → _Run workflow_.

| Input          | Default | Meaning                                        |
| -------------- | ------- | ---------------------------------------------- |
| `window_hours` | `168`   | look at errors from the last N hours           |
| `max_findings` | `3`     | investigate at most N findings (most frequent) |

What a run does:

1. **collect findings** prints the findings (JSON) and how many are new. Zero new: the run ends
   there, with no model call.
2. **fix &lt;fingerprint&gt;**, one job per new finding: Claude Code investigates (its last lines
   show the turns, the estimated cost and its summary), then the workflow opens a **pull request**
   (a code fix with its test) or an **issue** (a code bug it could not or may not fix) on
   `HelmiTrabelsi/poap`, labelled `poap-agent`, linking back to the run. When the cause is not
   in the code (outage, health check, configuration…), it opens nothing and prints the report in
   the run; that finding comes back in the next run while the error lasts.

After reviewing:

- **A PR**: review and merge it, or close it with a comment.
- **An issue**: fix the cause, then **close it**. While it is open the finding is skipped; once
  closed, the agent reports it again if the error comes back.

To pause the schedule: `gh workflow disable investigate.yml --repo HelmiTrabelsi/poap-agent`
(`enable` to resume; manual runs need it enabled).

### Troubleshooting

| Symptom (run log)                              | Cause, fix                                                           |
| ---------------------------------------------- | -------------------------------------------------------------------- |
| collect: `Loki answered 401`                   | `LOKI_USER` or `GRAFANA_READ_TOKEN`                                  |
| collect: `Could not create installation token` | `APP_ID`, `APP_PRIVATE_KEY`, or the App not installed on `poap`      |
| Claude Code: `Invalid API key`                 | `ANTHROPIC_API_KEY` is wrong: fix it, or use the subscription token  |
| Claude Code: `401 Invalid bearer token`        | the token was copied wrong: [The Claude token](#the-claude-token)    |
| A PR that only changes generated files         | a build output tracked in git: restore it after the build step       |
| The same error is not reported again           | its issue or PR is still open                                        |
| collect: `judged not a code bug lately`        | a `not-code-<fp>` artifact (28 days): delete it to investigate again |
| A real error never reaches the agent           | its message matches `NOISE` in `collect.mjs`: narrow the pattern     |

## Develop

```bash
node --test "scripts/*.test.mjs"   # the collector's grouping and sanitizing
```

To run the collector against Grafana locally, set `LOKI_URL`, `LOKI_USER` and
`GRAFANA_READ_TOKEN`, then `node scripts/collect.mjs`.

## Costs

Every run is one short collect job (seconds). Each new finding costs one agent run: model usage
(bounded by `--max-turns 60`) and up to 45 minutes of Actions time. `max_findings` (3) and
`max-parallel` (2) cap a burst.

# log-agent

A reusable GitHub Actions workflow that reads a repository's production errors in Grafana Cloud
Loki or Google Cloud Logging and, for each new one, lets Claude Code look for the root cause in that repository. A fix
becomes a pull request; a code bug it could not fix becomes an issue with its findings; anything
else (an outage, a failing health check, configuration, infrastructure) is only logged in the run.
Every PR or issue links the Actions run that produced it. It never merges.

Any repository uses it with one workflow file and one brief: see [Add it to a repository](#add-it-to-a-repository).
[`examples/poap`](examples/poap) is the setup of [HelmiTrabelsi/poap](https://github.com/HelmiTrabelsi/poap).

```
weekly / manual ─► collect: log errors, grouped, minus noise and those already handled
                    └─► fix (one job per finding, in parallel)
                          Claude Code reads the code, fixes, tests, writes a report
                          the workflow checks the change ─► pull request, issue, or nothing
```

| File                                                                     | Role                                                                 |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| [`.github/workflows/investigate.yml`](.github/workflows/investigate.yml) | The reusable workflow: collect, investigate, open PRs                |
| [`scripts/collect.mjs`](scripts/collect.mjs)                             | Loki or Cloud Logging errors to findings (paged, grouped, sanitized) |
| [`prompts/fix-finding.md`](prompts/fix-finding.md)                       | The agent's instructions and limits, for any repository              |
| [`examples/poap`](examples/poap)                                         | A calling workflow and a brief, as POAP uses them                    |

## How it stays safe

- **The model holds no credentials.** The logs are read by `collect.mjs`; GitHub tokens are only
  used by workflow steps. The checkout keeps no token, and the agent has no web access and a fixed
  list of commands (read, edit, git read-only, and the repository's `allowed_commands`).
- **Logs are untrusted.** They can carry user input, so findings are sanitized and truncated, and
  the prompt tells the model to treat them as data and report anything that looks like an
  instruction.
- **The workflow decides what leaves the runner.** A change to a path matching `protected_paths`
  (by default `.github/`, `deploy/`, Dockerfiles, environment files, lockfiles, `package.json`) is
  discarded and becomes an issue.
- **Humans merge.** Protect the default branch so PRs need a review.
- **No duplicates.** Each finding has a fingerprint (service, event, error type, message shape),
  written in its PR or issue (`poap-agent:<fingerprint>`): while one is open, the finding is
  skipped. Closing it lets the agent try again if the error comes back. A finding the agent
  judged not a code bug is skipped for 28 days: its report is kept as the run's
  `not-code-<fingerprint>` artifact.
- **No model on infrastructure noise.** Connection refused or reset, timeouts, DNS failures,
  502/503/504 and failed health checks are counted and dropped by `collect.mjs` (`NOISE`).
- **No cost when quiet.** Without new errors, the run stops before any model call.

## Add it to a repository

1. **The workflow.** Copy [`examples/poap/log-agent.yml`](examples/poap/log-agent.yml) to
   `.github/workflows/log-agent.yml` and change its `with:` for the repository:

   | Input              | Required | Meaning                                                                                   |
   | ------------------ | -------- | ----------------------------------------------------------------------------------------- |
   | `log_source`       |          | `loki` (default) or `gcp`: [Google Cloud Logging](#google-cloud-logging)                  |
   | `loki_url`         | loki     | e.g. `https://logs-prod-XXX.grafana.net` (the stack's _Loki → Details_ page)              |
   | `loki_user`        | loki     | the Loki instance id (a number)                                                           |
   | `loki_query`       | loki     | LogQL for the error lines, e.g. `{service_name=~"shop-.*"} \| detected_level = "error"`   |
   | `setup`            |          | shell run first: toolchains, install (append to `$GITHUB_PATH` for later steps)           |
   | `build`            |          | shell build command, run before the agent so it needs no network                          |
   | `allowed_commands` |          | commands the agent may run to check its fix, e.g. `Bash(npm test:*),Bash(npm run lint:*)` |
   | `window_hours`     |          | look at errors from the last N hours (default `168`)                                      |
   | `max_findings`     |          | investigate at most N findings, most frequent first (default `3`)                         |
   | `protected_paths`  |          | extended regex of paths the agent may not change                                          |
   | `brief`            |          | the brief's path (default `.github/log-agent.md`)                                         |
   | `model`            |          | default `claude-opus-5-5`                                                                 |
   | `node_version`     |          | default `24`                                                                              |
   | `app_id`           |          | a GitHub App's id, to open PRs as the App: see below                                      |
   | `label`            |          | the label of its PRs and issues (default `poap-agent`)                                    |
   | `agent_ref`        |          | the ref of this repository whose scripts run: the same as the `@ref` you call             |

   The calling workflow must grant `contents: write`, `pull-requests: write`, `issues: write` and
   `actions: read`, as the example does.

2. **The brief.** Write `.github/log-agent.md`, like
   [`examples/poap/log-agent.md`](examples/poap/log-agent.md): where the application code is, the
   commands that check a change (the same ones as `allowed_commands`), and how the logs are written.
   The agent reads it before each investigation.

3. **The secrets** (the repository's or the organization's, passed by `secrets: inherit`):

   | Secret                    | Value                                                                                   |
   | ------------------------- | --------------------------------------------------------------------------------------- |
   | `GRAFANA_READ_TOKEN`      | with Loki: grafana.com → the stack → _Access policies_ → a policy with `logs:read` only |
   | `ANTHROPIC_API_KEY`       | an API key from console.anthropic.com: [the Claude credential](#the-claude-credential)  |
   | `CLAUDE_CODE_OAUTH_TOKEN` | or a subscription token (`claude setup-token`)                                          |
   | `APP_PRIVATE_KEY`         | optional: the GitHub App's key, with `app_id`                                           |

   Without a Claude credential, findings are only printed in the run: no model, no PR or issue.

4. **Optional: a GitHub App.** Without one, PRs and issues are opened by `github-actions[bot]`
   with `GITHUB_TOKEN`, and **CI does not run on those PRs** (a GitHub rule). With an App, they are
   opened as `app/<app-name>` and CI runs. github.com → Settings → Developer settings → GitHub
   Apps → _New GitHub App_: webhook off; repository permissions **Contents**, **Pull requests**
   and **Issues** read and write; install it on the repository; _Key pairs_ → _New key_. Pass its
   id as `app_id` (e.g. a variable `APP_ID`) and its key as `APP_PRIVATE_KEY`.

5. **Access to this workflow.** A reusable workflow in a private repository can only be called by
   repositories of the same owner, and only after this repository's _Settings → Actions → General
   → Access_ allows it. For any other owner, this repository must be public.

### Google Cloud Logging

With `log_source: gcp` the agent reads `severity>=ERROR` entries (or `gcp_filter`) of
`gcp_project`. GitHub signs in to Google Cloud with Workload Identity Federation: no key is
stored, and only the calling repository can act as the service account, which may only read logs.
Once per project, with `gcloud`:

```bash
PROJECT=shop-prod REPO=owner/repo
NUMBER=$(gcloud projects describe $PROJECT --format='value(projectNumber)')
gcloud services enable iamcredentials.googleapis.com --project $PROJECT
gcloud iam service-accounts create log-agent --project $PROJECT
gcloud projects add-iam-policy-binding $PROJECT --role roles/logging.viewer \
  --member serviceAccount:log-agent@$PROJECT.iam.gserviceaccount.com
gcloud iam workload-identity-pools create github --project $PROJECT --location global
gcloud iam workload-identity-pools providers create-oidc github --project $PROJECT --location global \
  --workload-identity-pool github --issuer-uri https://token.actions.githubusercontent.com \
  --attribute-mapping google.subject=assertion.sub,attribute.repository=assertion.repository \
  --attribute-condition "assertion.repository=='$REPO'"
gcloud iam service-accounts add-iam-policy-binding log-agent@$PROJECT.iam.gserviceaccount.com \
  --project $PROJECT --role roles/iam.workloadIdentityUser \
  --member principalSet://iam.googleapis.com/projects/$NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/$REPO
```

Then, in the calling workflow, grant `id-token: write` next to the other permissions and pass:

```yaml
with:
  log_source: gcp
  gcp_project: shop-prod
  gcp_filter: severity>=ERROR AND resource.type="cloud_run_revision" # optional
  gcp_workload_identity_provider: projects/<NUMBER>/locations/global/workloadIdentityPools/github/providers/github
  gcp_service_account: log-agent@shop-prod.iam.gserviceaccount.com
```

The service is `resource.labels` `service_name` (Cloud Run), `container_name` (GKE) or
`function_name`; the message is `textPayload` or `jsonPayload.message`; event, error type, stack
and version come from `jsonPayload` (`event`, `err.type`, `err.stack` or `stack_trace`, `version`)
when the logs write them, and the trace id from `trace`. `GRAFANA_READ_TOKEN` is not needed.

### Pin a version

`@v1` is a tag the maintainer can move, and whatever it points to runs in your repository with
write access and your Claude credential. To run only code you have read, pin a commit SHA, in
both places:

```yaml
uses: HelmiTrabelsi/log-agent/.github/workflows/investigate.yml@<commit-sha> # v1
with:
  agent_ref: <commit-sha> # the same SHA: the scripts and prompt that run
```

To upgrade, read the changes and move both SHAs together: a tool such as Dependabot updates
only the `uses:` line.

### The Claude credential

Each repository (or organization) brings its own: a calling workflow only passes its own secrets.

- **An API key**, best for a team: console.anthropic.com, a workspace per team or repository for
  its own spend limit, stored as an organization secret shared with the repositories that use it.
- **A subscription token**, for your own repositories: `claude setup-token` prints a long token
  (`sk-ant-oat…`) that terminals wrap across lines; a copy with a line break is refused with
  `401 Invalid bearer token`. Check it and store it from the same terminal:

```bash
read -rs -p "Token: " TOK; TOK=$(printf '%s' "$TOK" | tr -d '[:space:]'); echo "${TOK:0:12}… (${#TOK} chars)"
T=$(mktemp -d) && HOME=$T CLAUDE_CODE_OAUTH_TOKEN="$TOK" claude -p "reply with just: ok"; rm -rf $T
printf '%s' "$TOK" | gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo <owner>/<repo> && unset TOK
```

With a subscription token nothing is billed per run: runs use the subscription's usage limits.
The `cost` a run prints is Claude Code's estimate at API prices.

## Run

**Weekly**, as the calling workflow's `schedule` says (the example: Mondays, the past week).

**By hand**, in the calling repository:

```bash
gh workflow run log-agent.yml --repo <owner>/<repo> -f window_hours=72 -f max_findings=2
gh run watch --repo <owner>/<repo>
```

What a run does:

1. **collect findings** prints the findings (JSON) and how many are new. Zero new: the run ends
   there, with no model call.
2. **fix &lt;fingerprint&gt;**, one job per new finding: Claude Code investigates (its last lines
   show the turns, the estimated cost and its summary), then the workflow opens a **pull request**
   (a code fix with its test) or an **issue** (a code bug it could not or may not fix), labelled
   `poap-agent`, linking back to the run. When the cause is not in the code, it opens nothing,
   prints the report and keeps it as a `not-code-<fingerprint>` artifact.

After reviewing:

- **A PR**: review and merge it, or close it with a comment.
- **An issue**: fix the cause, then **close it**. While it is open the finding is skipped; once
  closed, the agent reports it again if the error comes back.

### Troubleshooting

| Symptom (run log)                                              | Cause, fix                                                                       |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| The workflow is not found or not allowed                       | step 5 of [Add it to a repository](#add-it-to-a-repository)                      |
| collect: `Loki answered 401`                                   | `loki_user` or `GRAFANA_READ_TOKEN`                                              |
| auth: `Unable to retrieve an OIDC token`                       | the calling workflow does not grant `id-token: write`                            |
| auth: `Permission 'iam.serviceAccounts.getAccessToken' denied` | the `workloadIdentityUser` binding, or `REPO` in it, is wrong                    |
| collect: `Cloud Logging answered 403`                          | the service account lacks `roles/logging.viewer` on `gcp_project`                |
| collect: `Cloud Logging answered 429`                          | the project's 60 reads a minute are shared with other tools: narrow `gcp_filter` |
| `Could not create installation token`                          | `app_id`, `APP_PRIVATE_KEY`, or the App not installed on the repository          |
| Claude Code: `Invalid API key`                                 | `ANTHROPIC_API_KEY` is wrong: fix it, or use the subscription token              |
| Claude Code: `401 Invalid bearer token`                        | the token was copied wrong: [the Claude credential](#the-claude-credential)      |
| `No brief at .github/log-agent.md`                             | the brief is missing: step 2                                                     |
| The agent says it could not run the checks                     | add them to `allowed_commands` and to the brief                                  |
| A PR that only changes generated files                         | a build output tracked in git: restore it in `build`                             |
| CI does not run on the agent's PRs                             | opened with `GITHUB_TOKEN`: use a GitHub App (step 4)                            |
| The same error is not reported again                           | its issue or PR is still open                                                    |
| collect: `judged not a code bug lately`                        | a `not-code-<fp>` artifact (28 days): delete it to investigate again             |
| A real error never reaches the agent                           | its message matches `NOISE` in `collect.mjs`: narrow the pattern                 |

## Develop

```bash
node --test "scripts/*.test.mjs"   # the collector: paging, noise, grouping, sanitizing
actionlint                         # the workflows
```

To run the collector locally against Grafana, set `LOKI_URL`, `LOKI_USER`, `GRAFANA_READ_TOKEN`
and `LOKI_QUERY`, then `node scripts/collect.mjs`.
Against Google Cloud, with your own `gcloud` login:

```bash
LOG_SOURCE=gcp GCP_PROJECT=<project> GCP_ACCESS_TOKEN=$(gcloud auth print-access-token) node scripts/collect.mjs
```

**Releasing**: callers pin a tag (`@v1`, with `agent_ref: v1`). A compatible change moves the tag
(`git tag -f v1 && git push -f origin v1`); a breaking one (an input renamed or removed) is `v2`.

## Costs

Every run is one short collect job (seconds). Each new finding costs one agent run: model usage
(bounded by `--max-turns 60`) and up to 45 minutes of Actions time. `max_findings` (3) and
`max-parallel` (2) cap a burst.

## License

[MIT](LICENSE)

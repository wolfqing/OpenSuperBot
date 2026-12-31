# Headless coding tasks

Use the CLI for one coding task in an existing directory. It runs OpenSuperBot’s
`runTurn` loop with a coding prompt, the standard file tools and, optionally,
Bash. Each process starts with an empty in-memory database. There is no browser,
web server, account setup, persistent chat history, connector or background job.

## Install before the trial

Check out a fixed Git commit containing this CLI. Record the commit with the
results. The previously published v0.9.2 predates this entry point. From the
checkout root on Linux with Node 22 and pnpm 10.33.2, run

```sh
git rev-parse HEAD
pnpm --filter @opensuperbot/gateway install --frozen-lockfile
pnpm --filter @opensuperbot/gateway build
node gateway/dist/cli.js --help
```

Keep the installed checkout separate from the task repository. The compiled
entry point needs its installed dependencies, including the native SQLite
binding for the target system. Install on the target platform. Only the model
endpoint needs to be reachable by the CLI during a run.

## Run in a disposable Linux container

**Only use `--container-shell` inside a task container you have already isolated.**
It runs `/bin/bash` directly with the privileges of the CLI process. The flag
checks for Linux and Bash. The caller is responsible for container isolation,
network policy and resource limits. The working directory does not confine
Bash. Use a clean container without host credentials, sensitive mounts or a
Docker socket. Use a short-lived inference-only proxy key. The child environment
omits model credentials, but processes in the same container may have other
ways to inspect one another.

Set `OPENAI_BASE_URL` to the evaluator’s OpenAI-compatible base URL (including
`/v1` if required), `OPENAI_MODEL` to its model identifier and `OPENAI_API_KEY`
through the runner's secret environment. A key is optional for a local endpoint
that accepts unauthenticated requests. The CLI appends `/chat/completions`.
Use a model that supports function calling. The evaluator can set reasoning
effort at its proxy.

In this example, the runner supplies the task directory, the path to a UTF-8
prompt file and both model limits. Run from the installed checkout root.

```sh
node gateway/dist/cli.js run \
  --workspace "$TASK_DIR" \
  --prompt-file "$TASK_FILE" \
  --context-window "$CONTEXT_WINDOW" \
  --max-output-tokens "$MAX_OUTPUT_TOKENS" \
  --container-shell --json
```

Omit `--container-shell` to limit tools to `read_file` and `write_file`. These
can modify real files. Use a disposable checkout even for a file-only trial.

```sh
node gateway/dist/cli.js run --workspace "$TASK_DIR" \
  --prompt 'Read README.md and summarize the build instructions.'
```

- Supply exactly one of `--prompt TEXT`, `--prompt-file PATH` or `--prompt-file -`
  (piped stdin). Relative CLI paths use the caller’s current directory.
  File tools use the workspace, which defaults to the current directory.
  `/workspace` is a virtual alias for file tools. Bash starts in the real directory.
- `--base-url` and `--model` override the corresponding environment variables.
  `OPENSUPERBOT_API_BASE`, `OPENSUPERBOT_MODEL` and `OPENSUPERBOT_API_KEY`
  take precedence over their `OPENAI_*` counterparts. Pass credentials only
  through the environment. Use a clean environment with one matching set.
- `--context-window` sets the context budget for tool-result pruning. It defaults
  to model-based inference. `--max-output-tokens` sets an upper bound on
  `max_tokens` per request, reduced by the estimated input size when needed.
  If omitted, the endpoint sets the reply limit. Environment equivalents are
  `OPENSUPERBOT_CONTEXT_WINDOW` and `OPENSUPERBOT_MAX_OUTPUT_TOKENS`.
- `--max-steps` (or `OPENSUPERBOT_MAX_STEPS`, default 40) and `--timeout-ms`
  (default 1200000) bound the agent loop. Pass positive integers. Set these
  explicitly when the evaluation protocol calls for different limits.
  Each Bash call defaults to 60 seconds and can request up to 600 seconds.
  Background processes in its process group are stopped when the command ends.
- Actions requiring human approval return a blocked tool result immediately.
  The agent can continue within the remaining budget. No approvals are granted.

## Results

Standard output contains the final answer. With `--json`, stdout contains
one JSON object with `outcome`, `answer` on success or `error` on failure, and
aggregated `usage` when available. Token counts use the provider’s reports
and default to zero when omitted. Plain-text errors go to stderr.

| Exit | Meaning |
| --- | --- |
| 0 | The agent returned a final answer. Run the external grader to determine correctness. |
| 1 | Execution error or step limit reached |
| 2 | Invalid options or task input |
| 124 | Task timeout |
| 130 | Interrupted by SIGINT or SIGTERM during the run |

For an offline integration check, run
`pnpm --filter @opensuperbot/gateway exec vitest run test/cli.test.ts` after
installation. It uses a local scripted Chat Completions endpoint. The Linux
cases also exercise real shell execution, guardrail rejection and cancellation.

See the [Harness Leaderboard FAQ](https://harness-hub-harness-leaderboard.hf.space/#faq)
for the evaluation requirements.

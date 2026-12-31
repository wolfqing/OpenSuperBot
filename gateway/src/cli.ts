#!/usr/bin/env node
import { access, readFile, realpath, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { parse, resolve } from 'node:path'
import { text } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
import { DEFAULT_MAX_STEPS, DEFAULT_TURN_MS, runTurn } from './agent.js'
import { createLocalComputer } from './computer-local.js'
import { estimateMessagesTokens, estimateToolsTokens, inferContextWindow } from './context-budget.js'
import { ensureDmThread, openDb, upsertBot } from './db.js'
import { createLLM, type LLM, type Usage } from './llm.js'
import { runInTaskContainer } from './sandbox.js'

const help = `OpenSuperBot | Run a single coding task
Usage: node gateway/dist/cli.js run (--prompt TEXT | --prompt-file PATH) [options]

  --prompt-file -       Read the task from stdin until EOF
  --workspace DIR       Existing task directory (default: current directory)
  --base-url URL        OpenAI-compatible API base including /v1 when needed
  --model NAME          Model served by that endpoint
  --context-window N    Model context size in tokens (default: inferred)
  --max-output-tokens N Maximum tokens per reply (default: endpoint policy)
  --max-steps N         Maximum agent steps (default: ${DEFAULT_MAX_STEPS})
  --timeout-ms N        Total run timeout in ms (default: ${DEFAULT_TURN_MS})
  --container-shell     Allow bash in an ALREADY ISOLATED Linux task container.
                        No additional OS sandbox. Off by default.
  --json                Print one JSON result instead of plain text
  -h, --help            Show this help

Set OPENSUPERBOT_API_BASE, OPENSUPERBOT_MODEL and OPENSUPERBOT_API_KEY
or OPENAI_BASE_URL, OPENAI_MODEL and OPENAI_API_KEY. Keys are optional
for unauthenticated endpoints and are accepted only via the environment.`

function positive(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback
  const n = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1 || n > 2_147_483_647) {
    throw new Error(`${name} must be a positive integer up to 2147483647.`)
  }
  return n
}

async function parseTask(argv: string[], env: NodeJS.ProcessEnv) {
  if (argv[0] !== 'run') throw new Error('Expected the run command. See --help.')
  const { values } = parseArgs({
    args: argv.slice(1),
    options: {
      prompt: { type: 'string' },
      'prompt-file': { type: 'string' },
      workspace: { type: 'string' },
      'base-url': { type: 'string' },
      model: { type: 'string' },
      'context-window': { type: 'string' },
      'max-output-tokens': { type: 'string' },
      'max-steps': { type: 'string' },
      'timeout-ms': { type: 'string' },
      'container-shell': { type: 'boolean' },
      json: { type: 'boolean' },
    },
  })
  const model = (values.model ?? env.OPENSUPERBOT_MODEL ?? env.OPENAI_MODEL)?.trim()
  if (!model || model === 'stub') throw new Error('Specify a served model with --model.')
  const base = values['base-url'] ?? env.OPENSUPERBOT_API_BASE ?? env.OPENAI_BASE_URL
  const url = base && URL.canParse(base) ? new URL(base) : null
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Specify an HTTP(S) API base with --base-url, without credentials, query or fragment.')
  }
  const workspace = await realpath(resolve(values.workspace ?? '.'))
  if (workspace === parse(workspace).root || !(await stat(workspace)).isDirectory()) {
    throw new Error('Choose an existing task directory other than the filesystem root.')
  }
  const shell = values['container-shell'] === true
  if (shell) {
    if (process.platform !== 'linux') throw new Error('--container-shell requires an isolated Linux task container.')
    await access('/bin/bash', constants.X_OK)
  }

  const contextWindow = positive('--context-window', values['context-window'] ?? env.OPENSUPERBOT_CONTEXT_WINDOW, inferContextWindow(model))
  const maxOutput = positive('--max-output-tokens', values['max-output-tokens'] ?? env.OPENSUPERBOT_MAX_OUTPUT_TOKENS, 0)
  const maxSteps = positive('--max-steps', values['max-steps'] ?? env.OPENSUPERBOT_MAX_STEPS, DEFAULT_MAX_STEPS)
  const timeoutMs = positive('--timeout-ms', values['timeout-ms'], DEFAULT_TURN_MS)
  const file = values['prompt-file']
  if ((file === undefined) === (values.prompt === undefined)) throw new Error('Supply exactly one of --prompt or --prompt-file.')
  if (file === '-' && process.stdin.isTTY) throw new Error('Pipe a task to stdin when using --prompt-file -.')
  const prompt = values.prompt ?? (file === '-' ? await text(process.stdin) : await readFile(file!, 'utf8'))
  if (!prompt.trim()) throw new Error('The task must not be empty.')
  return { prompt, workspace, shell, model, baseURL: url.href.replace(/\/+$/, ''), contextWindow, maxOutput, maxSteps, timeoutMs }
}

type Task = Awaited<ReturnType<typeof parseTask>>

function taskModel(task: Task, apiKey: string): LLM {
  return {
    chat(messages, tools, opts) {
      const extraBody: Record<string, unknown> = {}
      if (task.maxOutput) {
        // A provider may advertise the full window as the longest possible reply.
        const room = task.contextWindow - estimateMessagesTokens(messages) - estimateToolsTokens(tools)
        if (room < 1) throw new Error('Context window exceeded by the task and tool history.')
        extraBody.max_tokens = Math.min(room, task.maxOutput)
      }
      return createLLM({
        baseURL: task.baseURL, model: task.model, apiKey, extraBody,
        llmTimeoutMs: task.timeoutMs, llmRetries: 2,
      }).chat(messages, tools, opts)
    },
  }
}

async function execute(task: Task, apiKey: string, redact: (value: string) => string) {
  const computer = createLocalComputer({
    workspaceDir: task.workspace,
    profileDir: '', executablePath: '',
    launch: async () => { throw new Error('Browser unavailable in coding tasks.') },
    shell: task.shell ? {
      enabled: () => true,
      run: (cmd, ms, signal) => runInTaskContainer(task.workspace, cmd, ms, signal),
    } : undefined,
  })
  const bot = { id: 'coder', name: 'OpenSuperBot', role: 'coding', emoji: '', soul_path: '' }
  const soul = [
    'You are OpenSuperBot, running one unattended coding task. Work directly in the supplied directory.',
    'Read relevant files before editing. File tool paths are relative to the task directory (/workspace is a virtual alias).',
    task.shell
      ? `Bash starts in ${JSON.stringify(task.workspace)}. Inspect the environment and run relevant tests to verify your changes.`
      : 'Only file tools are available. You cannot run commands or tests.',
    'No human is available. Respect blocked actions. End with a concise text answer describing the result and any unverified work.',
  ].join('\n')
  const db = openDb(':memory:')
  const stop = new AbortController()
  const cancel = () => stop.abort('cancelled')
  const timer = setTimeout(() => stop.abort('timeout'), task.timeoutMs)
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  const usage: Usage = { prompt: 0, completion: 0, cached: 0 }
  let answer = ''
  let error = ''
  try {
    upsertBot(db, bot)
    const outcome = await runTurn({
      db, bot, soul, threadId: ensureDmThread(db, bot.id), codingTask: true,
      llm: taskModel(task, apiKey), modelName: task.model, contextWindow: task.contextWindow,
      computer: { kind: 'local', shell: task.shell }, getComputer: async () => computer,
      signal: stop.signal, maxSteps: task.maxSteps, turnTimeoutMs: 0, redactOutput: redact,
      onFinalText: (value) => { answer = value },
      onUsage: (value) => {
        usage.prompt += value.prompt
        usage.completion += value.completion
        usage.cached += value.cached
      },
    }, task.prompt, {
      onStatus: () => {},
      onMessage: (message) => {
        if (message.sender === bot.id && message.kind === 'text') error = message.content
      },
    })
    if (stop.signal.reason === 'timeout') return { outcome: 'timeout', error: 'Task timed out.', usage }
    if (outcome === 'replied') return { outcome, answer, usage }
    return { outcome, error: outcome === 'limit' ? 'Step limit reached.' : error || 'Task stopped.', usage }
  } finally {
    clearTimeout(timer)
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    db.close()
    await computer.dispose()
  }
}

async function main(argv: string[]) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    console.log(help)
    return argv.length ? 0 : 2
  }
  const apiKey = process.env.OPENSUPERBOT_API_KEY ?? process.env.OPENAI_API_KEY ?? ''
  const redact = (value: string) => apiKey ? value.replaceAll(apiKey, '[redacted]') : value
  const json = argv.includes('--json')
  let parsed = false
  try {
    const task = await parseTask(argv, process.env)
    parsed = true
    const result = await execute(task, apiKey, redact)
    if (json) console.log(JSON.stringify(result))
    else if (result.answer) console.log(result.answer)
    else console.error(result.error)
    return result.outcome === 'replied' ? 0 : result.outcome === 'timeout' ? 124 : result.outcome === 'stopped' ? 130 : 1
  } catch (err) {
    const message = (err as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS')
      ? 'Invalid options. See --help.'
      : redact(err instanceof Error ? err.message : String(err))
    if (json) console.log(JSON.stringify({ outcome: 'error', error: message }))
    else console.error(message)
    return parsed ? 1 : 2
  }
}

process.exitCode = await main(process.argv.slice(2))

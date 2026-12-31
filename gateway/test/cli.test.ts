import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatMsg, ToolDef } from '../src/llm.js'

const gateway = fileURLToPath(new URL('..', import.meta.url))
let workspace: string
let baseURL: string
let requests: { model: string; messages: ChatMsg[]; max_tokens?: number; tools: ToolDef[] }[]
let replies: unknown[]
let server: ReturnType<typeof createServer>

const call = (name: string, args: object) => ({
  role: 'assistant', content: null,
  tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
})
const done = { role: 'assistant', content: 'Finished.' }

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'opensuperbot-cli-'))
  requests = []
  replies = []
  server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    const reply = replies.shift()
    if (!reply || req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer test-only-marker') {
      res.writeHead(400).end('Rejected test-only-marker')
      return
    }
    if (reply === 'hang') return
    res.end(JSON.stringify({
      choices: [{ message: reply }], usage: { prompt_tokens: 20, completion_tokens: 5 },
    }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test endpoint')
  baseURL = `http://127.0.0.1:${address.port}/v1`
})

afterEach(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await rm(workspace, { recursive: true, force: true })
})

function run(args: string[], input = '', json = true) {
  const child = spawn(process.execPath, [
    '--import', 'tsx', 'src/cli.ts', 'run', '--workspace', workspace, ...(json ? ['--json'] : []), ...args,
  ], {
    cwd: gateway,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: workspace,
      OPENAI_API_KEY: 'test-only-marker', OPENAI_BASE_URL: baseURL, OPENAI_MODEL: 'test-model',
    },
    timeout: 10_000,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (data) => { stdout += data })
  child.stderr.on('data', (data) => { stderr += data })
  child.stdin.end(input)
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => resolve({ code, stdout, stderr }))
  })
}

describe('headless coding CLI', { timeout: 15_000 }, () => {
  it('executes a file round trip with a task file and the requested model limits', async () => {
    await writeFile(join(workspace, 'task.txt'), 'Fix the file.\nCheck the result.')
    replies.push(call('write_file', { path: 'lib/code.txt', content: 'fixed' }),
      call('read_file', { path: 'lib/code.txt' }), done)
    const result = await run(['--prompt-file', join(workspace, 'task.txt'), '--model', 'override',
      '--context-window', '8192', '--max-output-tokens', '512'])
    expect(result.code, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      outcome: 'replied', answer: 'Finished.', usage: { prompt: 60, completion: 15 },
    })
    expect(await readFile(join(workspace, 'lib/code.txt'), 'utf8')).toBe('fixed')
    expect(requests).toHaveLength(3)
    expect(requests[0].messages.at(-1)?.content).toContain('Fix the file.\nCheck the result.')
    expect(requests[2].messages.at(-1)?.content).toBe('fixed')
    for (const req of requests) {
      expect(req.model).toBe('override')
      expect(req.max_tokens).toBe(512)
      expect(req.tools.map((t) => t.function.name).sort()).toEqual(['read_file', 'write_file'])
    }
  })

  it('leaves room for the prompt and growing tool history when the maximum reply spans the context', async () => {
    replies.push(call('read_file', { path: 'missing' }), done)
    const result = await run(['--prompt', 'Try', '--context-window', '4096', '--max-output-tokens', '4096'], '', false)
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toBe('Finished.\n')
    expect(requests[0].max_tokens).toBeLessThan(4096)
    expect(requests[1].max_tokens).toBeLessThan(requests[0].max_tokens!)
    expect(requests[1].max_tokens).toBeGreaterThan(0)
  })

  it('refuses unadvertised tools and paths outside the task, even on fabricated calls', async () => {
    replies.push(call('shell', { cmd: 'echo unsafe > escaped' }),
      call('ask_operator', { question: 'Approve?' }), call('read_file', { path: '../outside' }), done)
    const result = await run(['--prompt-file', '-'], 'Use only the workspace.')
    expect(result.code, result.stderr).toBe(0)
    expect(requests[1].messages.at(-1)?.content).toContain('unavailable')
    expect(requests[2].messages.at(-1)?.content).toContain('unavailable')
    expect(requests[3].messages.at(-1)?.content).toContain('escapes workspace')
    await expect(readFile(join(workspace, 'escaped'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('exits nonzero on model errors without disclosing credentials', async () => {
    const result = await run(['--prompt', 'Try'])
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout).outcome).toBe('error')
    expect(result.stdout + result.stderr).not.toContain('test-only-marker')
    expect(result.stdout + result.stderr).toContain('400')
  })

  it('does not send an extra wrap-up request at the step limit', async () => {
    replies.push(call('read_file', { path: 'none' }))
    const result = await run(['--prompt', 'Try', '--max-steps', '1'])
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout).outcome).toBe('limit')
    expect(requests).toHaveLength(1)
  })

  it('aborts an in-flight request at the wall clock limit', async () => {
    replies.push('hang')
    const result = await run(['--prompt', 'Try', '--timeout-ms', '500'])
    expect(result.code).toBe(124)
    expect(JSON.parse(result.stdout).outcome).toBe('timeout')
    expect(requests).toHaveLength(1)
  })

  it.each([
    ['--prompt', '  '],
    ['--prompt', 'a', '--prompt-file', '-'],
    ['--prompt', 'a', '--max-steps', '0'],
    ['--prompt', 'a', '--context-window', 'NaN'],
    ['--prompt', 'a', '--base-url', 'file:///tmp'],
  ])('rejects invalid arguments without contacting a model (%s %s)', async (...args) => {
    const result = await run(args)
    expect(result.code, result.stderr).toBe(2)
    expect(requests).toHaveLength(0)
  })

  it.runIf(process.platform === 'linux')('runs bash in place without passing model credentials or approving guarded commands', async () => {
    replies.push(call('shell', { cmd: 'printf ok > result && test -z "$OPENAI_API_KEY"' }),
      call('shell', { cmd: 'rm -rf result' }), done)
    const result = await run(['--prompt', 'Try', '--container-shell'])
    expect(result.code, result.stderr).toBe(0)
    expect(requests[0].tools.map((t) => t.function.name)).toContain('shell')
    expect(requests[1].messages.at(-1)?.content).toContain('exit 0')
    expect(await readFile(join(workspace, 'result'), 'utf8')).toBe('ok')
    expect(requests[2].messages.at(-1)?.content).toContain('Blocked by safety guardrail')
  })

  it.runIf(process.platform === 'linux')('terminates a running shell on timeout', async () => {
    replies.push(call('shell', { cmd: 'echo started > marker && sleep 30' }))
    const result = await run(['--prompt', 'Try', '--container-shell', '--timeout-ms', '1000'])
    expect(result.code, result.stderr).toBe(124)
    expect(await readFile(join(workspace, 'marker'), 'utf8')).toBe('started\n')
    expect(requests).toHaveLength(1)
  })
})

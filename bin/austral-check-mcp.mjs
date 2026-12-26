#!/usr/bin/env node
// MCP server (stdio) for the Austral V4 workspace: one tool, austral_check, which runs `bin/check <repo>`
// (the CI checks in Docker, on a copy of the repository) and returns its output.
//
// No --fix: the tool never writes in a repository. No --committed / --matrix either.
// No dependency: the MCP protocol (JSON-RPC 2.0, one message per line on stdin/stdout) is handled here.
//
// Usage: node server.mjs <absolute path of the dev/ folder>

import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const DEV_ROOT = resolve(process.argv[2] ?? '');
const CHECK = join(DEV_ROOT, 'bin', 'check');
const BUNDLES = join(DEV_ROOT, 'bundles');
const TIMEOUT_MS = 15 * 60 * 1000;
const MAX_OUTPUT = 200_000;

if (!process.argv[2] || !existsSync(CHECK) || !existsSync(BUNDLES)) {
  process.stderr.write(`austral-check: bin/check or bundles/ not found in "${DEV_ROOT}"\n`);
  process.exit(1);
}

let running = false;

/** The repositories that can be checked: the folders of bundles/ with a .git. */
function repositories() {
  return readdirSync(BUNDLES)
    .filter((name) => /^[a-z0-9][a-z0-9-]*$/.test(name))
    .filter((name) => statSync(join(BUNDLES, name)).isDirectory() && existsSync(join(BUNDLES, name, '.git')))
    .sort();
}

/** Runs bin/check on one repository (no shell, fixed arguments) and resolves with its exit code and output. */
function runCheck(repo, verbose) {
  return new Promise((done) => {
    const args = [repo];
    if (verbose) args.push('--verbose');
    const child = spawn(CHECK, args, { cwd: DEV_ROOT, env: { ...process.env, NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const append = (chunk) => {
      output += chunk.toString();
      if (output.length > MAX_OUTPUT) output = '[… start cut …]\n' + output.slice(-MAX_OUTPUT);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => { append('\n[timeout: stopped after 15 minutes]\n'); child.kill('SIGTERM'); }, TIMEOUT_MS);
    child.on('error', (error) => { clearTimeout(timer); done({ code: -1, output: output + `\n${error.message}\n` }); });
    child.on('close', (code) => { clearTimeout(timer); done({ code: code ?? -1, output }); });
  });
}

// eslint-disable-next-line no-control-regex
const stripAnsi = (text) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

const TOOLS = [{
  name: 'austral_check',
  description: 'Runs the Austral CI checks (bin/check, in Docker, on a copy of the repository, uncommitted changes included) on one repository of bundles/ and returns the output: composer validate, PHP-CS-Fixer (dry run), PHPStan, PHPUnit, composer-require-checker, README. Read-only for the repository. Full logs: v4/.cache/check/logs/<repo>/ (next to dev/, AUSTRAL_CHECK_CACHE).',
  inputSchema: {
    type: 'object',
    properties: {
      repo: { type: 'string', description: 'Folder name in bundles/, e.g. seo-bundle.' },
      verbose: { type: 'boolean', description: 'Output of every step, not only the failing ones. Default false.' },
    },
    required: ['repo'],
    additionalProperties: false,
  },
}];

async function callTool(name, args) {
  if (name !== 'austral_check') throw { code: -32602, message: `Unknown tool: ${name}` };
  const repo = typeof args?.repo === 'string' ? args.repo : '';
  if (!repositories().includes(repo)) {
    return { isError: true, content: [{ type: 'text', text: `Unknown repository "${repo}". Available: ${repositories().join(', ')}` }] };
  }
  if (running) return { isError: true, content: [{ type: 'text', text: 'A check is already running; try again when it is done.' }] };
  running = true;
  try {
    const { code, output } = await runCheck(repo, args?.verbose === true);
    return { isError: code !== 0, content: [{ type: 'text', text: `exit ${code}\n\n${stripAnsi(output)}` }] };
  } finally {
    running = false;
  }
}

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

async function handle(message) {
  const { id, method, params } = message;
  if (id === undefined) return; // notification (initialized, cancelled…)
  try {
    let result;
    switch (method) {
      case 'initialize':
        result = {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'austral-check', version: '1.0.0' },
        };
        break;
      case 'ping': result = {}; break;
      case 'tools/list': result = { tools: TOOLS }; break;
      case 'tools/call': result = await callTool(params?.name, params?.arguments); break;
      default: throw { code: -32601, message: `Method not found: ${method}` };
    }
    send({ id, result });
  } catch (error) {
    send({ id, error: { code: error?.code ?? -32603, message: error?.message ?? String(error) } });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { send({ id: null, error: { code: -32700, message: 'Parse error' } }); return; }
  handle(message);
});

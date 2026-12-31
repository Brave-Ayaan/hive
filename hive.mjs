#!/usr/bin/env node
// hive · all your coding agents in one window, working for you.
//
//   quick      Claude plans a few tasks, Claude Code, Codex and the intern do them. Minutes.
//   all night  Claude and Codex design and review, the intern (free, NVIDIA's Nemotron through OpenCode)
//              writes every line, and the hub keeps them going for hours without you.
//
// Agents never chat. Each gets one job and answers with a small JSON report; the hub (this program, no AI,
// no tokens) files those, passes them on, runs the tests itself and takes back whatever breaks the app.
// Shared memory: HANDOFF.md and PROMPT.md in the project, the rest in <project>/.hive.
//
//   hive                 open the window here                  hive new <name>   start a project
//   speed      a slider (Ctrl+S): from one agent at a time up to a swarm of 24, each in its own copy.
//
//   hive run "…" [--yes] one quick job without the window      hive undo         put files back
//   hive setup | key | doctor | selftest | status
//
// No dependencies: Node 18+ and whichever of `claude`, `codex`, `opencode` you have.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

const VERSION = '3.0.0';
const WIN = process.platform === 'win32';
const HOME = os.homedir();
const SELF = fileURLToPath(import.meta.url);
const CONF_DIR = process.env.HIVE_HOME || path.join(HOME, '.config', 'hive');
const NAMES = ['claude', 'codex', 'opencode'];
const LABEL = { claude: 'Claude', codex: 'Codex', opencode: 'Intern', user: 'you', hive: 'hive' };
const MAX_TASKS = 14, MAX_TRIES = 3, MAX_ASKS = 2, MAX_FIXES = 2, MAX_FACTS = 24;

// ── small helpers ──────────────────────────────────────────────────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// agent text is shown in a terminal: no escape codes or control characters get through
const clean = s => String(s ?? '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
const line = (s, n = 200) => { const t = clean(s).replace(/\s+/g, ' ').trim(); return [...t].length > n ? [...t].slice(0, n - 1).join('') + '…' : t; };
const clip = (s, n) => { const t = clean(s).trim(); return t.length > n ? t.slice(0, n) + '\n…' : t; };
const list = v => Array.isArray(v) ? v : [];
const slug = s => clean(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'project';
const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\ufeff/, '')); } catch { return d; } };
const span = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`; };
const kilo = n => n < 1000 ? `${n}` : n < 99500 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;

// write to a side file, then swap it in, so a crash never leaves half a file.
// Windows can briefly lock a file (antivirus, an editor), so the swap is retried.
function write(file, data, mode) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, mode ? { mode } : undefined);
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; }
    catch (e) {
      if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) { try { fs.unlinkSync(tmp); } catch {} throw e; }
      sleepSync(25);
    }
  }
}

// the first {...} in a text that parses (models sometimes wrap JSON in words or a code fence)
function findJson(text) {
  const s = String(text ?? '');
  for (let i = s.indexOf('{'); i >= 0; i = s.indexOf('{', i + 1)) {
    let depth = 0, str = false;
    for (let j = i; j < s.length; j++) {
      const c = s[j];
      if (str) { if (c === '\\') j++; else if (c === '"') str = false; continue; }
      if (c === '"') str = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) { try { return JSON.parse(s.slice(i, j + 1)); } catch { break; } }
    }
  }
  return null;
}

// ── settings: ~/.config/hive/config.json ───────────────────────────────────────
function defaults() {
  return {
    projects: path.join(HOME, 'Documents', 'hive'), // where new projects go
    mode: 'night',          // what typing starts: night or quick (Shift+Tab in the window)
    speed: 'low',           // low, medium, high, ultra or max (Ctrl+S in the window)
    approve: true,          // quick: show each plan and wait for Enter
    parallel: 2,            // how many agents may work at once (only on separate files)
    timeoutMin: 30,         // a task running longer than this is stopped and given to another agent
    planner: { model: 'opus', effort: 'medium' },
    night: { hours: 10, limit: 90, rounds: 8, passes: 5 }, // limit: Claude and Codex rest at this % of their usage
    nvidia: { model: 'auto' },
    agents: {
      claude: { on: true, model: 'sonnet', effort: 'medium', mode: 'auto', path: '' },
      codex: { on: true, model: 'auto', effort: 'medium', sandbox: 'workspace-write', path: '' },
      opencode: { on: true, model: '', path: '' },
    },
  };
}
function loadConfig() {
  const file = path.join(CONF_DIR, 'config.json'), d = defaults();
  let c = {};
  if (fs.existsSync(file)) {
    c = readJson(file);
    if (!c) throw new Error(`${file} isn't valid JSON. Fix it, or delete it to get the defaults back.`);
  } else write(file, d);
  const out = { ...d, ...c, planner: { ...d.planner, ...c.planner }, night: { ...d.night, ...c.night }, nvidia: { ...d.nvidia, ...c.nvidia }, agents: {} };
  for (const n of NAMES) out.agents[n] = { ...d.agents[n], ...c.agents?.[n] };
  const num = (k, lo, hi) => { out.night[k] = Math.min(hi, Math.max(lo, +out.night[k] || d.night[k])); }; num('hours', 0.1, 72); num('limit', 5, 100); num('rounds', 1, 50); num('passes', 1, 50);
  if (out.agents.codex.model === '') out.agents.codex.model = 'auto';
  // never the modes that switch every safety check off
  if (/bypass/i.test(out.agents.claude.mode)) out.agents.claude.mode = 'auto';
  if (/danger/i.test(out.agents.codex.sandbox)) out.agents.codex.sandbox = 'workspace-write';
  if (!LEVELS.some(l => l.name === out.speed)) out.speed = 'low';
  out.parallel = Math.min(3, Math.max(1, +out.parallel || 1));
  out.timeoutMin = Math.max(1, +out.timeoutMin || 30);
  return out;
}

// ── finding and starting programs ──────────────────────────────────────────────
// npm puts .cmd files on PATH in Windows. Running those means passing text through cmd.exe, which mangles
// quotes, so hive reads the .cmd and starts the program behind it directly.
function behindShim(cmdFile) {
  let text; try { text = fs.readFileSync(cmdFile, 'utf8'); } catch { return null; }
  const hits = [...text.matchAll(/"%(?:~dp0|dp0%)\\?([^"%]+\.(?:c?js|mjs|exe))"/gi)].map(m => m[1]).filter(p => !/(^|\\)node\.exe$/i.test(p));
  if (!hits.length) return null;
  const target = path.join(path.dirname(cmdFile), ...hits.at(-1).split(/[\\/]+/));
  if (!fs.existsSync(target)) return null;
  return /\.exe$/i.test(target) ? { file: target, pre: [] } : { file: process.execPath, pre: [target] };
}
function which(name, override = '') {
  const dirs = [...(process.env.PATH || process.env.Path || '').split(path.delimiter), path.join(HOME, '.local', 'bin')]
    .map(d => d.replace(/^"|"$/g, '')).filter(d => d && path.isAbsolute(d));
  const tries = override ? [override] : dirs.flatMap(d => (WIN ? ['.exe', '.cmd'] : ['']).map(x => path.join(d, name + x)));
  for (const f of tries) {
    try { if (!fs.statSync(f).isFile()) continue; if (!WIN && !override) fs.accessSync(f, fs.constants.X_OK); } catch { continue; }
    if (/\.(cmd|bat)$/i.test(f)) { const t = behindShim(f); if (t) return t; continue; }
    if (/\.[cm]?js$/i.test(f)) return { file: process.execPath, pre: [f] };
    return { file: f, pre: [] };
  }
  return null;
}
const program = (name, cfg) => process.env.HIVE_FAKE ? { file: process.execPath, pre: process.env.HIVE_FAKE_FILE ? [process.env.HIVE_FAKE_FILE, name] : [SELF, '__fake', name] } : which(name, cfg?.agents?.[name]?.path);

function killTree(child) {
  if (!child?.pid || child.exitCode !== null) return;
  try {
    if (WIN) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch { try { child.kill('SIGKILL'); } catch {} }
}
const CHILDREN = new Set();
process.on('exit', () => { for (const c of CHILDREN) killTree(c); });

function childEnv() {
  const e = { ...process.env };
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_SESSION_ID', 'NVIDIA_API_KEY']) delete e[k]; // hive may be started from inside Claude Code
  return e;
}
// start a program, feed it stdin, hand its output over line by line
function start({ file, args, cwd, input = '', timeout, onLine, shell = false, env = {} }) {
  let child, why = '';
  const done = new Promise(resolve => {
    const out = [], err = []; let size = 0, settled = false, timer;
    const finish = r => { if (settled) return; settled = true; clearTimeout(timer); CHILDREN.delete(child); resolve({ out: out.join('\n'), err: clean(err.join('')).trim(), why, ...r }); };
    try {
      child = spawn(file, args, { cwd, env: { ...childEnv(), ...env }, windowsHide: true, detached: !WIN, shell, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { return finish({ code: -1, why: e.message }); }
    CHILDREN.add(child);
    const dec = new StringDecoder('utf8'), decE = new StringDecoder('utf8'); let rest = '';
    const push = l => { l = l.replace(/\r$/, ''); size += l.length; if (size < 30e6) out.push(l); if (l && onLine) { try { onLine(l); } catch {} } };
    child.stdout.on('data', b => { rest += dec.write(b); let i; while ((i = rest.indexOf('\n')) >= 0) { push(rest.slice(0, i)); rest = rest.slice(i + 1); } });
    child.stderr.on('data', b => { err.push(decE.write(b)); if (err.length > 400) err.splice(0, 200); });
    child.stdin.on('error', () => {});
    child.on('error', e => finish({ code: -1, why: e.code === 'ENOENT' ? 'not found' : e.message }));
    child.on('close', code => { if (rest) push(rest); finish({ code: code ?? -1 }); });
    // a grandchild can keep the pipes open after the program itself has gone: don't wait for it for ever
    child.on('exit', code => setTimeout(() => { if (rest) { push(rest); rest = ''; } finish({ code: code ?? -1 }); }, 5000).unref());
    child.stdin.end(input);
    if (timeout) timer = setTimeout(() => { why = 'timeout'; killTree(child); }, timeout);
  });
  return { done, stop(reason = 'stopped') { why ||= reason; killTree(child); } };
}

// ── the two JSON shapes agents speak ───────────────────────────────────────────
const S = { type: 'string' }, A = items => ({ type: 'array', items });
const obj = props => ({ type: 'object', additionalProperties: false, properties: props, required: Object.keys(props) });
const PLAN = obj({
  note: S, ask: S, check: S, facts: A(S),
  tasks: A(obj({ id: S, title: S, agent: { type: 'string', enum: NAMES }, needs: A(S), files: A(S), do: S })),
});
const REPORT = obj({
  status: { type: 'string', enum: ['done', 'blocked', 'failed'] }, summary: S, files: A(S), facts: A(S),
  notes: A(obj({ to: { type: 'string', enum: NAMES }, text: S })),
  ask_to: { type: 'string', enum: [...NAMES, 'user', ''] }, ask: S,
  tasks: A(obj({ title: S, agent: { type: 'string', enum: NAMES }, files: A(S), do: S })),
});

// ── the gate: the free model's key stays in hive ───────────────────────────────
// The intern runs commands by himself, so he never gets the key: he talks to this small server on your own PC,
// and it adds the key on the way out. It also spreads the requests, because the free key allows about 40 a minute.
const gate = { port: 0, pass: randomBytes(24).toString('hex'), times: [], perMinute: 36, opening: null, line: Promise.resolve() };
function turn() { // resolves when there's room for one more request this minute
  return gate.line = gate.line.then(async () => {
    for (;;) { const now = Date.now(); gate.times = gate.times.filter(t => now - t < 60e3); if (gate.times.length < gate.perMinute) { gate.times.push(now); return; } await sleep(Math.max(50, 60e3 - (now - gate.times[0]))); }
  });
}
function openGate() {
  return gate.opening ||= new Promise((res, rej) => {
    const srv = http.createServer(async (q, r) => {
      const no = (code, message) => { if (!r.headersSent) r.writeHead(code, { 'content-type': 'application/json' }); r.end(JSON.stringify({ error: { message } })); };
      if (q.headers.authorization !== `Bearer ${gate.pass}`) return no(401, 'not for you');
      if (q.method !== 'POST' || q.url !== '/v1/chat/completions') return no(404, 'only chat');
      const stop = new AbortController(); r.on('close', () => stop.abort());
      try {
        const parts = []; for await (const b of q) parts.push(b); const body = Buffer.concat(parts);
        for (let i = 0; ; i++) {
          await turn(); if (stop.signal.aborted) return;
          const a = await fetch(`${NIM()}/chat/completions`, { method: 'POST', body, signal: stop.signal, headers: { 'content-type': 'application/json', accept: q.headers.accept || '*/*', authorization: `Bearer ${nvidiaKey()}` } });
          if (a.status === 429 && i < 3) { await a.body?.cancel(); await sleep(Math.min(60e3, (+a.headers.get('retry-after') || 5 * 2 ** i) * 1000)); continue; }
          r.writeHead(a.status, { 'content-type': a.headers.get('content-type') || 'application/json' }); if (!a.body) return r.end();
          return Readable.fromWeb(a.body).on('error', () => r.destroy()).pipe(r);
        }
      } catch (e) { if (!stop.signal.aborted) no(502, `NVIDIA can't be reached: ${line(e.cause?.message || e.message, 120)}`); }
    });
    srv.on('error', e => { gate.opening = null; rej(e); }); srv.listen(0, '127.0.0.1', () => { gate.port = srv.address().port; srv.unref(); res(); });
  });
}

// ── running one agent once ─────────────────────────────────────────────────────
// job: { prompt, schema, look (only read), model, dir, hive }. Resolves to { ok, data, text, tokens, error, fault }
// fault: limit | auth | missing | timeout | stopped | crash
function runAgent(name, job, cfg, onActivity) {
  if (name !== 'opencode' || gate.port || process.env.HIVE_FAKE) return startAgent(name, job, cfg, onActivity);
  let run, off = ''; return { done: openGate().then(() => off ? { ok: false, fault: 'stopped', error: 'stopped', tokens: 0 } : (run = startAgent(name, job, cfg, onActivity)).done, e => ({ ok: false, fault: 'crash', error: `can't open a local port: ${e.message}`, tokens: 0 })), stop(why) { off = 'stopped'; run?.stop(why); } };
}
function startAgent(name, job, cfg, onActivity = () => {}) {
  const prog = program(name, cfg), a = cfg.agents[name];
  if (!prog) return { done: Promise.resolve({ ok: false, fault: 'missing', error: `${name} isn't installed`, tokens: 0 }), stop() {} };
  const { schema, look } = job; let env = {};
  const tmp = path.join(job.hive, 'tmp'); fs.mkdirSync(tmp, { recursive: true });
  const tag = `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const last = path.join(tmp, `${tag}.txt`), schemaFile = path.join(tmp, `${tag}.schema.json`);
  let args, prompt = job.prompt, data = null, text = '', error = '', tokens = 0, cost = 0;
  const ev = l => { try { return JSON.parse(l); } catch { return null; } };
  let onLine;

  if (name === 'claude') {
    const m = { model: job.model || a.model, effort: job.effort ?? a.effort };
    args = ['-p', '--output-format', 'stream-json', '--verbose', '--json-schema', JSON.stringify(schema),
      '--permission-mode', look ? 'dontAsk' : a.mode, '--permission-prompts', 'none', '--no-session-persistence', '--strict-mcp-config', '--no-chrome'];
    args.push('--tools', look ? 'Read,Glob,Grep' : 'Read,Glob,Grep,Edit,Write,Bash,PowerShell,WebFetch,WebSearch'); // fewer tools, fewer tokens
    if (m.model) args.push('--model', m.model);
    if (m.effort) args.push('--effort', m.effort);
    onLine = l => {
      const e = ev(l); if (!e) return;
      if (e.type === 'assistant') for (const c of list(e.message?.content)) {
        if (c.type === 'tool_use' && c.name !== 'StructuredOutput') onActivity(doing(c.name, c.input?.file_path || c.input?.command || c.input?.pattern || c.input?.description));
      }
      if (e.type === 'result') {
        const u = e.usage || {};
        tokens = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
        const each = Object.entries(e.modelUsage || {}); // helpers can run on another model
        cost = each.length ? each.reduce((s, [m, x]) => s + units({ fresh: x.inputTokens, write: x.cacheCreationInputTokens, cached: x.cacheReadInputTokens, out: x.outputTokens }, m), 0) : units({ fresh: u.input_tokens, write: u.cache_creation_input_tokens, cached: u.cache_read_input_tokens, out: u.output_tokens }, m.model);
        data = e.structured_output || null; text = e.result || '';
        if (e.is_error || (e.subtype && e.subtype !== 'success')) error = text || list(e.errors).join(' ') || e.subtype;
      }
    };
  } else if (name === 'codex') {
    write(schemaFile, schema);
    args = ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '-s', look ? 'read-only' : a.sandbox, '-C', job.dir, '--output-schema', schemaFile, '-o', last, '--color', 'never', '-c', 'approval_policy=never', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false']; // it can't ask, so what the sandbox blocks stays blocked
    const m = job.model ?? (a.model === 'auto' ? '' : a.model); if (m) args.push('-m', m);
    const eff = job.effort ?? a.effort; if (eff) args.push('-c', `model_reasoning_effort=${eff}`);
    args.push('-');
    onLine = l => {
      const e = ev(l); if (!e) return;
      const it = e.item;
      if (e.type === 'item.started' && it?.type === 'command_execution') onActivity(doing('Bash', it.command));
      if (e.type === 'item.completed' && it?.type === 'file_change') onActivity(doing('Edit', it.changes?.[0]?.path));
      if (e.type === 'item.completed' && it?.type === 'agent_message') text = it.text || '';
      if (e.type === 'turn.completed') { const u = e.usage || {}; tokens += Math.max(0, (u.input_tokens || 0) - (u.cached_input_tokens || 0)) + (u.output_tokens || 0); cost += units({ fresh: (u.input_tokens || 0) - (u.cached_input_tokens || 0), cached: u.cached_input_tokens, out: u.output_tokens }, m); error = ''; }
      if (e.type === 'turn.failed') error = e.error?.message || 'the turn failed';
      if (e.type === 'error') error = e.message || error;
    };
  } else {
    args = ['run', '--format', 'json', '--dir', job.dir];
    if (look) args.push('--agent', 'plan');
    env = internEnv(cfg, look); if (env.HIVE_MODEL) args.push('-m', env.HIVE_MODEL); else if (a.model) args.push('-m', a.model);
    args.push('Do the task below. Your final message must be only the JSON object it describes.');
    prompt += `\n\nThe JSON must match this schema exactly:\n${JSON.stringify(schema)}\n`;
    onLine = l => {
      const e = ev(l); if (!e) return;
      if (e.type === 'text') text = e.part?.text || text;
      if (e.type === 'tool_use') onActivity(doing(e.part?.tool, e.part?.state?.input?.filePath || e.part?.state?.input?.command));
      if (e.type === 'step_finish') { const t = e.part?.tokens || {}; tokens += (t.input || 0) + (t.output || 0) + (t.reasoning || 0); }
      if (e.type === 'error') error = e.error?.data?.message || e.error?.message || e.error?.name || 'error';
    };
  }

  const p = start({ file: prog.file, args: [...prog.pre, ...args], cwd: job.dir, input: prompt, timeout: cfg.timeoutMin * 60e3, onLine, env });
  const done = p.done.then(r => {
    if (name === 'codex') { try { text = fs.readFileSync(last, 'utf8') || text; } catch {} }
    for (const f of [last, schemaFile]) { try { fs.unlinkSync(f); } catch {} }
    if (job.log) { try { fs.appendFileSync(job.log, `\n── ${new Date().toISOString()} ${name} exit ${r.code} ${r.why}\n${clip(r.out, 200000)}\n${r.err}\n`); } catch {} }
    data ||= findJson(text); if (cost && !process.env.HIVE_FAKE) UUC.note(name, cost, 0, !!job.look);
    if (r.why === 'stopped' || r.why === 'timeout') return { ok: false, fault: r.why, error: r.why === 'timeout' ? `took longer than ${cfg.timeoutMin} minutes` : 'stopped', tokens };
    if (r.code === 0 && !error && (data || text)) return { ok: true, data, text, tokens };
    const msg = error || r.why || r.err.split('\n').filter(Boolean).slice(-3).join(' ') || `ended with code ${r.code} and no answer`;
    const fault = r.why === 'not found' ? 'missing'
      : /(usage|session|weekly|hourly|rate|spend\w*).{0,20}limit|limit (reached|exceeded)|hit your .{0,30}limit|quota|too many requests|\b429\b|out of (credits|usage)|insufficient.{0,12}(credit|balance)/i.test(msg) ? 'limit'
      : /not logged in|log ?in|unauthori[sz]ed|\b401\b|authenticat|api key|credentials/i.test(msg) ? 'auth' : 'crash';
    return { ok: false, fault, error: line(msg, 300), tokens };
  });
  return { done, stop: p.stop };
}
// the intern's settings: NVIDIA's free model, and what it may never do while nobody is watching
function internEnv(cfg, look) {
  const no = ['git push*', 'git reset --hard*', '*npm publish*', '*cargo publish*', '*install -g*', '*i -g *', 'winget *', 'scoop *', 'choco *', 'shutdown*', 'format *', 'diskpart*', 'reg *', 'setx *', 'schtasks*', 'sc *', 'net user*'];
  const c = { autoupdate: false, share: 'disabled', permission: { edit: look ? 'deny' : 'allow', bash: { '*': 'allow', ...Object.fromEntries(no.map(p => [p, 'deny'])) }, webfetch: 'allow', external_directory: 'deny', doom_loop: 'deny', task: 'deny', question: 'deny' } };
  const key = !cfg.agents.opencode.model && nvidiaKey(), env = {};
  if (key) {
    const id = cfg.nvidia.model !== 'auto' ? cfg.nvidia.model : freeModel || 'nvidia/nemotron-3-ultra-550b-a55b';
    c.provider = { hivefree: { npm: '@ai-sdk/openai-compatible', name: 'NVIDIA', options: { baseURL: `http://127.0.0.1:${gate.port}/v1`, apiKey: gate.pass }, models: { [id]: { name: id, limit: { context: 256000, output: 32000 } } } } };
    env.HIVE_MODEL = `hivefree/${id}`;
  }
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(c); return env;
}
function doing(tool, what) {
  const t = String(tool || '').toLowerCase(), w = line(what, 120);
  const verb = /edit|write|patch/.test(t) ? 'editing' : /read|glob|grep|list|search|find/.test(t) ? 'reading' : /bash|shell|command|powershell/.test(t) ? 'running' : t;
  return `${verb} ${/editing|reading/.test(verb) && /[\\/]/.test(w) ? w.split(/[\\/]/).pop() : w}`.trim();
}

// ── snapshots: a private git history in .hive/git, separate from the project's own ──
class Snapshots {
  constructor(root) { this.root = root; this.dir = path.join(root, '.hive', 'git'); this.git = which('git'); }
  run(args, o = {}) {
    const r = spawnSync(this.git.file, [...this.git.pre, `--git-dir=${this.dir}`, `--work-tree=${o.tree || this.root}`,
      '-c', 'core.autocrlf=false', '-c', 'core.longpaths=true', '-c', 'core.quotepath=false', '-c', 'gc.auto=0', '-c', 'commit.gpgsign=false', '-c', 'core.fsmonitor=false',
      '-c', 'user.name=hive', '-c', 'user.email=hive@localhost', ...args], { cwd: o.tree || this.root, encoding: 'utf8', windowsHide: true, maxBuffer: 64e6, env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/.test(k))), ...(o.index && { GIT_INDEX_FILE: o.index }) } });
    if (o.any) return r;
    if (r.status !== 0) throw new Error(line(r.stderr || r.error?.message || 'git failed', 200));
    return r.stdout;
  }
  take(label) {
    if (!this.git) return null;
    if (!fs.existsSync(path.join(this.dir, 'HEAD'))) {
      fs.mkdirSync(this.dir, { recursive: true });
      this.run(['init', '-q', '--template=']);
      write(path.join(this.dir, 'info', 'exclude'), ['.hive/', 'node_modules/', 'target/', '.venv/', '__pycache__/', ''].join('\n'));
      write(path.join(this.dir, 'info', 'attributes'), '* -text -filter -ident\n'); // keep every byte as it is, line endings too
    }
    for (let i = 0; this.run(['add', '-A', ...(i > 3 ? ['--ignore-errors'] : [])], { any: true }).status && i < 5; i++) sleepSync(150 * (i + 1)); // a locked file (antivirus, an open program) mustn't stop everything
    this.run(['commit', '-q', '--allow-empty', '--no-verify', '-m', label]);
    return this.run(['rev-parse', 'HEAD']).trim();
  }
  changed(from) { return this.run(['diff', '--name-only', '-z', from, 'HEAD']).split('\0').filter(Boolean); }
  lines(from, to = 'HEAD') { return this.run(['diff', '--numstat', from, to]).split('\n').reduce((a, l) => { const m = /^(\d+)\t\d+\t(.*)/.exec(l); return a + (m && !/lock|\.min\.|HANDOFF\.md|PROMPT\.md/.test(m[2]) ? Math.min(+m[1], 5000) : 0); }, 0); }
  back(to) { for (let i = 0; ; i++) { try { return void this.run(['read-tree', '-u', '--reset', to]); } catch (e) { if (i > 5) throw e; sleepSync(200 * (i + 1)); } } }
  // put one saved step on top of what's there now; null when both changed the same lines
  join(step, label, base = '') {
    this.take('before a merge'); const head = this.run(['rev-parse', 'HEAD']).trim();
    const r = this.run(['merge-tree', '--write-tree', ...(base ? [`--merge-base=${base}`] : []), head, step], { any: true });
    if (r.status === 1) return null; if (r.status !== 0) throw new Error(/unknown option|usage:/i.test(r.stderr) ? 'your git is too old for more than one worker: winget upgrade Git.Git' : line(r.stderr || 'git failed', 200));
    const now = this.run(['commit-tree', r.stdout.split('\n')[0].trim(), '-p', head, '-m', label]).trim(); this.back(now); this.run(['update-ref', 'HEAD', now]); return now;
  }
  without(step) { try { return this.join(this.run(['rev-parse', `${step}^`]).trim(), 'one piece taken out', step); } catch { return null; } }
}

// ── which tasks may run side by side: only ones that own different files ────────
function owns(files) {
  const p = list(files).map(f => clean(f).replace(/\\/g, '/').replace(/^\.?\/+/, '').toLowerCase().split('*')[0]);
  return !p.length || p.some(x => !x) ? null : p; // null: could touch anything
}
function clash(a, b) {
  if (a.readOnly || b.readOnly) return false;
  const x = owns(a.files), y = owns(b.files);
  return !x || !y || x.some(p => y.some(q => p === q || p.startsWith(q.replace(/\/?$/, '/')) || q.startsWith(p.replace(/\/?$/, '/'))
    || (/[/]$/.test(p) && q.startsWith(p)) || (/[/]$/.test(q) && p.startsWith(q))));
}

// ── the hub ────────────────────────────────────────────────────────────────────
// mode: idle · planning · approve · ask · running · paused
class Hub extends EventEmitter {
  constructor(root, cfg) {
    super();
    this.root = root; this.cfg = cfg; this.dir = path.join(root, '.hive');
    this.live = new Map(); this.activity = {}; this.queue = []; this.feed = [];
    this.uuc = new UUC(cfg);
    this.panes = { claude: [], codex: [], opencode: [], hive: [] }; this.used = {};
    this.bench = {}; // agent → why it's sitting out
    this.has = Object.fromEntries(NAMES.map(n => [n, !!program(n, cfg)]));
    fs.mkdirSync(this.dir, { recursive: true });
    for (const d of ['tasks', 'reports', 'logs', 'inbox', 'tmp']) fs.mkdirSync(path.join(this.dir, d), { recursive: true });
    if (!fs.existsSync(path.join(this.dir, '.gitignore'))) write(path.join(this.dir, '.gitignore'), '*\n'); // git ignores the whole folder
    for (const f of fs.readdirSync(path.join(this.dir, 'tmp'))) { try { fs.unlinkSync(path.join(this.dir, 'tmp', f)); } catch {} }
    this.s = { mode: 'idle', goal: '', note: '', ask: '', askTask: '', check: '', fixes: 0, facts: [], tasks: [], n: 0, tokens: {}, log: [], start: 0, end: 0, snap: null, ...readJson(path.join(this.dir, 'state.json'), {}) };
    this.snaps = new Snapshots(root);
    try { this.feed = fs.readFileSync(path.join(this.dir, 'bus.jsonl'), 'utf8').trim().split('\n').slice(-60).map(l => JSON.parse(l)); } catch {}
    // picked up after a crash or a closed window: what was running starts over
    let cut = false;
    for (const t of this.s.tasks) if (t.status === 'running') { t.status = 'ready'; cut = true; }
    if (this.s.mode === 'planning') this.s.mode = 'idle';
    if (this.s.mode === 'running' || cut) { this.s.mode = 'paused'; this.s.note = 'This job was interrupted.'; }
    if (this.s.restore && this.snaps.git) { try { this.snaps.back(this.s.restore); } catch {} delete this.s.restore; } // closed while looking for a bad piece
    this.lock();
  }
  static busy(root) { // is another hive open here? its lock file is touched every 2 s
    try { return Date.now() - fs.statSync(path.join(root, '.hive', 'hub.lock')).mtimeMs < 8000; } catch { return false; }
  }
  lock() {
    this.lockFile = path.join(this.dir, 'hub.lock');
    fs.writeFileSync(this.lockFile, String(process.pid));
    this.beat = setInterval(() => {
      const now = new Date(); try { fs.utimesSync(this.lockFile, now, now); } catch { try { fs.writeFileSync(this.lockFile, String(process.pid)); } catch {} }
      this.readInbox();
    }, 1000);
  }
  close() {
    clearInterval(this.beat); this.closing = true;
    for (const r of this.live.values()) r.stop('stopped');
    if (this.s.restore) { try { this.snaps.back(this.s.restore); delete this.s.restore; } catch {} }
    this.planner?.stop('stopped'); this.checker?.stop('stopped');
    this.save(); try { fs.unlinkSync(this.lockFile); } catch {}
  }
  save() { try { write(path.join(this.dir, 'state.json'), this.s); } catch (e) { this.say('hive', `couldn't save the state: ${e.message}`); } this.emit('change'); }
  // the bus: every message between agents, one JSON line each, and the feed on the board
  say(from, text, to = '') {
    const m = { t: new Date().toISOString(), from, to, text: line(text, 400) };
    try { fs.appendFileSync(path.join(this.dir, 'bus.jsonl'), JSON.stringify(m) + '\n'); } catch {}
    this.feed.push(m); if (this.feed.length > 300) this.feed.shift();
    this.emit('say', m); this.emit('change');
  }
  out(who, text, kind = '') { // a line in someone's pane; '#3 …' belongs to piece 3 and keeps to one line that changes as it goes
    const p = this.panes[who]; if (!p) return; const id = /^#\d+ /.exec(text)?.[0] || '', job = kind !== 'job' && p.findLast(l => l.kind === 'job' && l.text.startsWith(id));
    if (id && job) { const t = line(text, 400).slice(id.length); if (!kind) job.now = t; else { job.kind = kind; job.now = kind === 'bad' || !/^(done|wrote it|ok)$/i.test(t) ? t : ''; job.took = Date.now() - job.t; } return void this.emit('change'); }
    p.push({ text: line(text, 400), kind, t: Date.now(), took: kind === 'end' && job ? Date.now() - job.t : 0 }); if (p.length > 400) p.shift(); this.emit('change');
  }
  usable(n) { const b = this.bench[n]; if (b?.until && Date.now() > b.until) delete this.bench[n]; return this.has[n] && this.cfg.agents[n].on && !this.bench[n]; }
  pick(want, not = []) { const o = [want, ...NAMES].filter(n => n && this.usable(n)); return o.find(n => !not.includes(n)) || o[0] || null; }
  task(id) { return this.s.tasks.find(t => t.id === id); }
  count(n, k) { this.s.tokens[n] = (this.s.tokens[n] || 0) + (k || 0); }

  // ── shared context: short, plain, the same for everyone ──
  addFacts(from, facts) {
    for (const f of list(facts).slice(0, 6)) {
      const t = line(f, 220); if (!t || this.s.facts.some(x => x.text.toLowerCase() === t.toLowerCase())) continue;
      this.s.facts.push({ by: from, text: t }); this.say(from, t, 'all');
    }
    if (this.s.facts.length > MAX_FACTS) this.s.facts.splice(0, this.s.facts.length - MAX_FACTS);
  }
  context() {
    const s = this.s, done = s.log.slice(-8);
    return [`Goal: ${s.goal || '(none yet)'}`,
      s.facts.length ? 'Facts:\n' + s.facts.map(f => `- ${f.text}`).join('\n') : '',
      done.length ? 'Done so far:\n' + done.map(d => `- ${d}`).join('\n') : ''].filter(Boolean).join('\n\n');
  }
  saveContext() { try { write(path.join(this.dir, 'context.md'), `# Shared context\n\n${this.context()}\n`); } catch {} }
  tree(most = 120) {
    const out = [], skip = /^(\.git|\.hive|node_modules|target|dist|build|\.venv|__pycache__|\.next|\.cache|\.idea|\.vs)$/i;
    const walk = (d, rel, depth) => {
      let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of es.sort((a, b) => a.isDirectory() - b.isDirectory() || a.name.localeCompare(b.name))) {
        if (out.length >= most) return; if (skip.test(e.name)) continue;
        if (e.isDirectory()) { if (depth < 6) walk(path.join(d, e.name), `${rel}${e.name}/`, depth + 1); } else if (e.isFile()) out.push(rel + e.name);
      }
    };
    walk(this.root, '', 0);
    return out.length ? out.join('\n') + (out.length >= most ? '\n(more files not listed)' : '') : '(empty folder)';
  }

  // ── from you ──
  message(text, plan = null) {
    text = clean(text).trim(); if (!text && !plan) return;
    if (this.s.mode === 'ask' && !plan) return this.answer(text);
    if (this.s.mode === 'running' || this.s.mode === 'planning' || this.s.mode === 'paused' || (plan && this.s.mode !== 'idle')) {
      this.queue.push({ text, plan }); this.say('hive', `queued: ${line(text || 'a plan from Claude', 80)}`); return;
    }
    if (plan) { this.say('claude', 'sent a plan', 'hive'); return this.setPlan(plan, text); }
    this.plan(text);
  }
  readInbox() { // plans written by /hive inside a normal Claude Code session
    const box = path.join(this.dir, 'inbox'); let fs_; try { fs_ = fs.readdirSync(box).filter(f => f.endsWith('.json')).sort(); } catch { return; }
    for (const f of fs_) {
      const p = path.join(box, f), m = readJson(p); try { fs.unlinkSync(p); } catch { continue; }
      if (m) this.message(m.goal || '', m);
    }
  }
  next() { const q = this.queue.shift(); if (q) setImmediate(() => this.message(q.text, q.plan)); }

  // ── planning: Claude (or whoever is available) turns your words into tasks ──
  async plan(text) {
    const s = this.s, again = s.mode === 'approve';
    const who = this.pick('claude');
    if (!who) { this.say('hive', this.noAgents()); return this.save(); }
    const old = again ? s.tasks.filter(t => t.status !== 'done').map(({ id, title, agent, needs, files, do: d }) => ({ id, title, agent, needs, files, do: d })) : null;
    s.mode = 'planning'; s.note = ''; this.say('user', text, who); this.activity[who] = 'planning'; this.out(who, `plan: ${text}`, 'job'); this.save();
    const team = NAMES.filter(n => this.usable(n));
    const skills = { claude: 'claude: strongest at design, tricky logic and large changes; costs the most, so use it where it matters', codex: 'codex: strong at well-specified code, tests and debugging', opencode: 'opencode: the intern: free and tireless but weaker; give it as much of the plain code writing as you can, with exact instructions' };
    const prompt = `# HIVE PLAN
You plan work for a team of coding agents. You do not do the work and you do not talk to the user: your whole reply is one JSON object. A program (not a person) hands your tasks out.

## The user says
${clip(text, 8000)}
${again ? `\nThey are changing this plan, which was for "${s.goal}":\n${JSON.stringify(old)}\n` : ''}
## Shared context
${again ? this.context().replace(/^Goal:.*\n*/, '') || '(empty)' : s.log.length || s.facts.length ? this.context() : '(new project)'}

## Files
${this.tree()}

## Agents you can use
${team.map(n => '- ' + skills[n]).join('\n')}

${this.uuc.brief()}

## How to fill the JSON
- tasks: as few as the job really needs (1 is fine, ${MAX_TASKS - 6} at most). "do" is everything the agent will know apart from the shared context: be exact about names, interfaces and what finished means, but don't write the code. "files": every file or folder the task may create or change; tasks that run at the same time must not share any. "needs": ids of tasks that must finish first.
- facts: decisions every agent must follow (language, layout, names, interfaces). Short.
- check: one command that proves the result works and then exits, run from the project folder in ${WIN ? 'Windows cmd' : 'sh'} (tests or a build; never a server, an install or anything that deletes). "" if there isn't one.
- note: one short line for the user. If they only asked a question, answer it here in a sentence or two and leave tasks empty.
- ask: only if you truly can't plan without an answer; otherwise "". When you ask, leave tasks empty.`;
    this.planner = runAgent(who, { prompt, schema: PLAN, look: true, model: who === 'claude' ? this.cfg.planner.model : who === 'codex' ? await codexModel(this.cfg) : undefined, dir: this.root, hive: this.dir, log: path.join(this.dir, 'logs', 'plan.log') }, this.cfg, a => { this.activity[who] = a; this.out(who, a); });
    const r = await this.planner.done; this.planner = null; delete this.activity[who]; this.count(who, r.tokens);
    if (this.closing) return; this.out(who, r.ok ? r.data?.note || 'plan ready' : r.error, r.ok ? 'end' : 'bad');
    if (!r.ok) {
      s.mode = again ? 'approve' : 'idle';
      if (r.fault === 'stopped') { this.say('hive', 'planning stopped'); return this.save(); }
      this.benchIf(who, r); this.say(who, `couldn't plan: ${r.error}`);
      if (this.bench[who] && this.pick('claude')) { this.say('hive', `asking ${LABEL[this.pick('claude')]} to plan instead`); if (!again) s.mode = 'idle'; this.save(); return this.plan(text); }
      this.failed = true; this.save(); return this.next();
    }
    s.mode = again ? 'approve' : 'idle';
    this.setPlan(r.data || { note: line(r.text, 300), tasks: [] }, again ? s.goal : text, who);
  }
  // checks a plan and tidies it: real agents, real dependencies, no loops. Throws if there's nothing usable
  static tidy(plan, nextId, usable) {
    const raw = list(plan?.tasks).filter(t => t && typeof t === 'object' && line(t.do || t.title)).slice(0, MAX_TASKS - 4), ids = new Map();
    raw.forEach((t, i) => ids.set(String(t.id ?? i), `T${nextId + i}`));
    const tasks = raw.map((t, i) => ({
      id: `T${nextId + i}`, title: line(t.title || t.do, 90), agent: NAMES.includes(t.agent) ? t.agent : usable[0], do: clip(t.do || t.title, 12000),
      files: list(t.files).map(f => line(f, 200)).filter(Boolean).slice(0, 60),
      needs: [...new Set(list(t.needs).map(n => ids.get(String(n))).filter(n => n && n !== `T${nextId + i}`))], status: 'ready', tries: 0, asks: 0, notes: [],
    }));
    const seen = {}; // a loop would wait for ever: cut the link that closes it
    const walk = t => { seen[t.id] = 1; t.needs = t.needs.filter(n => { const d = tasks.find(x => x.id === n); if (seen[n] === 1) return false; if (!seen[n]) walk(d); return true; }); seen[t.id] = 2; };
    for (const t of tasks) if (!seen[t.id]) walk(t);
    return tasks;
  }
  setPlan(plan, goal, by = 'claude') {
    const s = this.s, tasks = Hub.tidy(plan, s.n + 1, NAMES.filter(n => this.usable(n)));
    s.note = line(plan.note, 500); s.ask = tasks.length ? '' : line(plan.ask, 400); s.askTask = ''; if (s.ask) s.lastAsk = s.ask;
    if (!tasks.length) {
      if (s.mode !== 'approve') s.mode = s.ask ? 'ask' : 'idle'; else s.note = s.ask || s.note;
      s.pending = s.ask ? goal : '';
      this.say(by, s.ask || s.note || 'nothing to do', 'user'); this.save(); this.emit('bell'); if (s.mode === 'idle') this.next(); return;
    }
    for (const t of tasks) if (!this.usable(t.agent)) t.agent = this.pick(t.agent) || t.agent;
    s.goal = line(goal, 600) || s.note; s.tasks = tasks; s.n += tasks.length; s.check = safeCommand(plan.check); if (!s.check && line(plan.check)) this.say('hive', `won't run this check by itself: ${line(plan.check, 100)}`); s.fixes = 0; s.start = s.end = 0; s.planFacts = list(plan.facts); s.planBy = by;
    s.mode = 'approve'; this.say(by, `${tasks.length} task${tasks.length > 1 ? 's' : ''}: ${tasks.map(t => `${t.id} ${t.agent}`).join(', ')}`, 'hive'); this.save(); this.emit('bell');
    if (!this.cfg.approve) this.go();
  }
  cancel() {
    const s = this.s;
    if (s.mode === 'planning') return this.planner?.stop('stopped');
    if (['approve', 'ask', 'paused'].includes(s.mode)) { s.mode = 'idle'; s.ask = ''; for (const t of s.tasks) if (t.status !== 'done') t.status = 'dropped'; this.say('hive', 'dropped'); this.save(); this.next(); }
  }
  answer(text) {
    const s = this.s, t = this.task(s.askTask); this.say('user', text, t ? t.agent : 'claude');
    if (t) { t.notes.push({ from: 'user', text: `You asked: ${t.question}\nThe user answered: ${text}` }); t.status = 'ready'; s.ask = ''; s.askTask = ''; s.mode = 'running'; this.save(); return this.pump(); }
    const first = s.pending; s.ask = ''; s.mode = 'idle'; this.plan(`${first}\n\n(You asked: ${s.lastAsk || 'for more detail'} The answer: ${text})`);
  }

  // ── running ──
  go() {
    const s = this.s; if (!['approve', 'paused'].includes(s.mode)) return;
    if (s.mode === 'approve') {
      s.start = Date.now(); s.end = 0;
      this.addFacts(s.planBy || 'claude', s.planFacts); s.planFacts = [];
      try { s.snap = this.snaps.take(`before: ${line(s.goal, 60)}`); s.snapGoal = s.goal; } catch (e) { s.snap = null; this.say('hive', `no undo point this time: ${e.message}`); }
    }
    this.bench = Object.fromEntries(Object.entries(this.bench).filter(([, b]) => b.fault === 'missing'));
    s.mode = 'running'; s.note = ''; this.saveContext(); this.save(); this.pump();
  }
  stop() {
    if (this.s.mode === 'planning') return this.cancel();
    if (this.s.mode !== 'running') return;
    this.s.mode = 'paused'; this.s.note = 'Stopped.';
    for (const r of this.live.values()) r.stop('stopped'); this.checker?.stop('stopped');
    this.say('hive', 'stopped'); this.save();
  }
  pump() { // give out every task that can start now
    const s = this.s; if (s.mode !== 'running' || this.closing) return;
    for (const t of s.tasks) if (t.status === 'ready' && t.needs.some(n => ['failed', 'skipped'].includes(this.task(n)?.status))) { t.status = 'skipped'; t.summary = 'needs a task that failed'; }
    const going = () => s.tasks.filter(t => t.status === 'running');
    for (const t of s.tasks) {
      if (t.status !== 'ready' || going().length >= this.cfg.parallel) continue;
      if (t.needs.some(n => this.task(n) && this.task(n).status !== 'done')) continue;
      if (going().some(r => clash(r, t))) continue;
      const who = this.pick(t.agent, t.not || []);
      if (!who) { if (!going().length) { s.mode = 'paused'; s.note = this.noAgents(); this.say('hive', s.note); this.save(); this.emit('bell'); } return; }
      if (going().some(r => r.by === who)) continue;
      this.work(t, who);
    }
    if (going().length) return this.save();
    if (s.tasks.some(t => t.status === 'ready' || t.status === 'waiting')) {
      const w = s.tasks.find(t => t.status === 'waiting' && t.askUser);
      if (w) { s.mode = 'ask'; s.ask = w.question; s.askTask = w.id; w.askUser = false; this.save(); this.emit('bell'); return; }
      s.mode = 'paused'; s.note = 'Nothing can start: the remaining tasks wait for each other.'; this.save(); return;
    }
    this.finish();
  }
  prompt(t, who) {
    const deps = t.needs.map(n => this.task(n)).filter(Boolean);
    return `# HIVE TASK ${t.id}
You are ${LABEL[who]}, one of several coding agents working in this folder. Nobody reads prose: do the task with your tools, then your whole final message is one JSON report. Don't write progress messages, explanations or summary files.

## Shared context
${this.context()}
${deps.length ? '\n## Finished tasks you build on\n' + deps.map(d => `- ${d.id} (${d.by}): ${d.summary || d.title}${d.changed?.length ? ` [${d.changed.slice(0, 12).join(', ')}]` : ''}`).join('\n') + '\n' : ''}${t.notes.length ? '\n## Notes for you\n' + t.notes.map(n => `- from ${LABEL[n.from] || n.from}: ${n.text}`).join('\n') + '\n' : ''}
## Your task: ${t.title}
${t.do}
${t.readOnly ? '\nOnly read. Change nothing. Put the answer in "summary".' : `
Files you may create or change: ${t.files.length ? t.files.join(', ') : 'any'}. Others may be working on the rest right now: need a change there? Send a note or add a task.`}
Stay inside this folder. Don't commit, don't touch .hive, don't start anything that keeps running.

## The report
status: done, blocked (you need an answer) or failed. summary: what changed, at most 2 sentences. files: paths you changed. facts: only things other agents must know and can't see from the task list (interfaces, names, commands). notes: a message for one agent (${NAMES.filter(n => this.usable(n)).join(', ')}). ask_to and ask: a question when blocked, for an agent or "user"; prefer deciding yourself. tasks: extra work you found that someone else should do. Leave what you don't need empty.`;
  }
  async work(t, who) {
    const s = this.s; t.status = 'running'; t.by = who; t.tries++; t.start = Date.now(); this.activity[who] = 'starting';
    write(path.join(this.dir, 'tasks', `${t.id}.json`), { id: t.id, title: t.title, agent: who, needs: t.needs, files: t.files, do: t.do, notes: t.notes });
    this.say('hive', `${t.id} ${t.title}`, who); this.out(who, t.title, 'job'); this.save();
    let r;
    try {
      const run = runAgent(who, { prompt: this.prompt(t, who), schema: REPORT, look: !!t.readOnly, model: who === 'codex' ? await codexModel(this.cfg) : undefined, dir: this.root, hive: this.dir, log: path.join(this.dir, 'logs', `${t.id}.log`) }, this.cfg, a => { this.activity[who] = a; this.out(who, a); });
      this.live.set(t.id, run); r = await run.done;
    } catch (e) { r = { ok: false, fault: 'crash', error: e.message, tokens: 0 }; }
    this.live.delete(t.id); delete this.activity[who]; this.count(who, r.tokens); t.tokens = (t.tokens || 0) + (r.tokens || 0); t.end = Date.now();
    if (this.closing) return;
    if (r.fault === 'stopped') { t.status = 'ready'; t.tries--; return this.save(); }
    this.out(who, r.ok ? r.data?.summary || 'done' : r.error, r.ok ? 'end' : 'bad');
    if (!r.ok) return this.trouble(t, who, r);
    this.report(t, who, r.data && typeof r.data === 'object' ? r.data : { status: 'done', summary: line(r.text, 300) });
  }
  benchIf(who, r) { if (['limit', 'auth', 'missing'].includes(r.fault)) this.bench[who] = { fault: r.fault, why: { limit: 'usage limit', auth: 'needs sign-in', missing: 'not installed' }[r.fault], until: r.fault === 'limit' ? Date.now() + 30 * 60e3 : 0 }; }
  trouble(t, who, r) {
    this.benchIf(who, r); const benched = !!this.bench[who];
    this.say(who, `${t.id} ${benched ? this.bench[who].why : 'failed'}: ${r.error}`, 'hive');
    if (benched) t.tries--; else t.not = [...new Set([...(t.not || []), who])];   // not its fault: doesn't count as a try
    if (t.tries >= MAX_TRIES) { t.status = 'failed'; t.summary = r.error; }
    else {
      t.status = 'ready'; const to = this.pick(t.agent, t.not || []);
      if (!benched) t.notes.push({ from: 'hive', text: `An earlier try by ${LABEL[who]} ended with: ${r.error}. Check what it left behind before you start.` });
      if (to && to !== who) this.say('hive', `${t.id} goes to ${LABEL[to]}`, to);
    }
    this.save(); this.pump();
  }
  report(t, who, d) {
    const s = this.s, st = ['done', 'blocked', 'failed'].includes(d.status) ? d.status : 'done';
    t.summary = line(d.summary, 400); t.changed = list(d.files).map(f => line(f, 160)).filter(Boolean).slice(0, 40);
    write(path.join(this.dir, 'reports', `${t.id}.json`), { id: t.id, by: who, status: st, summary: t.summary, files: t.changed, facts: list(d.facts), notes: list(d.notes), ask_to: d.ask_to || '', ask: d.ask || '', tasks: list(d.tasks) });
    this.addFacts(who, d.facts);
    for (const n of list(d.notes).slice(0, 4)) { // a note reaches the next task that agent gets
      const text = line(n?.text, 500); if (!text || !NAMES.includes(n.to) || n.to === who) continue;
      this.say(who, text, n.to);
      const target = s.tasks.find(x => ['ready', 'waiting'].includes(x.status) && x.agent === n.to);
      if (target) target.notes.push({ from: who, text }); else this.s.facts.push({ by: who, text: line(text, 220) });
    }
    const ask = line(d.ask, 600);
    if (st === 'blocked' && ask && t.asks < MAX_ASKS) {
      t.asks++; t.tries = Math.max(0, t.tries - 1); t.question = ask; t.status = 'waiting';
      const to = NAMES.includes(d.ask_to) && d.ask_to !== who && this.usable(d.ask_to) ? d.ask_to : d.ask_to === 'user' ? 'user' : this.pick(null, [who]);
      if (!to || to === 'user' || to === who || s.tasks.length >= MAX_TASKS) { t.askUser = true; this.say(who, ask, 'user'); }
      else {
        this.say(who, ask, to);
        s.tasks.splice(s.tasks.indexOf(t), 0, { id: `T${++s.n}`, title: `answer ${LABEL[who]}: ${line(ask, 60)}`, agent: to, do: `${LABEL[who]} is working on "${t.title}" and asks:\n${ask}`, files: [], needs: [], status: 'ready', tries: 0, asks: MAX_ASKS, notes: [], readOnly: true, for: t.id });
      }
    } else if (st === 'done') {
      t.status = 'done';
      if (t.for) { // an answer goes straight back to whoever asked
        const q = this.task(t.for); this.say(who, t.summary, q?.by);
        if (q) { q.notes.push({ from: who, text: `You asked: ${q.question}\nAnswer: ${t.summary}` }); q.status = 'ready'; }
      } else {
        s.log.push(`${t.title}: ${t.summary || 'done'}`); if (s.log.length > 40) s.log.shift();
        this.say(who, `${t.id} done${t.summary ? ': ' + t.summary : ''}`, 'hive');
        for (const x of list(d.tasks).slice(0, 3)) {
          if (s.tasks.length >= MAX_TASKS || !line(x?.do || x?.title)) break;
          const nt = { id: `T${++s.n}`, title: line(x.title || x.do, 90), agent: this.pick(NAMES.includes(x.agent) ? x.agent : 'codex') || who, do: clip(x.do || x.title, 6000), files: list(x.files).map(f => line(f, 200)).filter(Boolean), needs: [t.id], status: 'ready', tries: 0, asks: 0, notes: [], extra: true };
          s.tasks.push(nt); this.say(who, `new task ${nt.id}: ${nt.title}`, nt.agent);
        }
      }
    } else { this.saveContext(); return this.trouble(t, who, { fault: 'crash', error: t.summary || ask || 'reported a failure' }); }
    this.saveContext(); this.save(); this.pump();
  }
  // ── the end: the hub proves it works, without spending tokens ──
  async finish() {
    const s = this.s, bad = s.tasks.filter(t => ['failed', 'skipped'].includes(t.status));
    let check = '';
    if (!bad.length && s.check) {
      this.activity.hive = `checking: ${s.check}`; this.say('hive', `checking: ${s.check}`); this.save();
      this.checker = start({ file: s.check, args: [], cwd: this.root, timeout: 10 * 60e3, shell: true });
      const r = await this.checker.done; this.checker = null; delete this.activity.hive;
      if (this.closing || s.mode !== 'running') return;
      const out = clip((r.out + '\n' + r.err).trim(), 1e6).slice(-3500);
      try { write(path.join(this.dir, 'logs', 'check.log'), `${s.check}\ncode ${r.code} ${r.why}\n\n${out}\n`); } catch {}
      if (r.code !== 0) {
        const who = this.pick(s.fixes ? 'claude' : 'codex');
        this.say('hive', `the check failed (${r.why || 'code ' + r.code})`);
        if (s.fixes < MAX_FIXES && who) {
          s.fixes++;
          s.tasks.push({ id: `T${++s.n}`, title: `fix the failing check (try ${s.fixes})`, agent: who, do: `"${s.check}" fails (${r.why || 'code ' + r.code}). Find the cause and fix it, then run it yourself to be sure. Don't weaken or delete tests to make it pass. End of its output:\n\n${out}`, files: [], needs: [], status: 'ready', tries: 0, asks: 0, notes: [] });
          this.save(); return this.pump();
        }
        check = 'the check still fails';
      } else check = 'the check passes';
    }
    s.mode = 'idle'; s.end = Date.now();
    const ok = s.tasks.filter(t => t.status === 'done').length;
    s.note = bad.length ? `${ok} of ${s.tasks.length} tasks done. Not done: ${bad.map(t => t.id).join(', ')} (/show ${bad[0].id})` : `Done${check ? ' · ' + check : ''}.`;
    let files = []; try { if (s.snap) { this.snaps.take(`after: ${line(s.goal, 60)}`); files = this.snaps.changed(s.snap); } } catch {}
    s.files = files; s.result = bad.length || check === 'the check still fails' ? 'trouble' : 'ok';
    this.say('hive', `${s.note} ${files.length} file${files.length === 1 ? '' : 's'} changed in ${span(s.end - s.start)}`, 'user');
    this.saveContext(); this.save(); this.emit('bell'); this.emit('finished'); this.next();
  }
  undoInfo() {
    if (!this.s.snap) throw new Error('there is nothing to undo here');
    if (this.s.mode === 'running') throw new Error('stop the job first (/stop)');
    this.undoFrom = this.snaps.take('before undo'); return this.snaps.changed(this.s.snap);
  }
  undo() { // the state before the undo is kept too, so undoing twice brings the work back
    const to = this.s.snap; this.snaps.back(to); this.s.snap = this.undoFrom; this.s.end = 0; this.s.note = 'The files are back to how they were.';
    this.say('hive', 'files are back to how they were · /undo again brings the work back'); this.save();
  }
  noAgents() {
    const w = NAMES.map(n => `${n}: ${!this.cfg.agents[n].on ? 'off' : !this.has[n] ? 'not installed' : this.bench[n]?.why || 'ready'}`).join(' · ');
    return `No agent can work right now (${w}).`;
  }
}

// ── folders ────────────────────────────────────────────────────────────────────
// agents may change anything in the project folder, so it can't be your home folder, a drive or a shared one
function notAProject(dir) {
  const d = path.resolve(dir), same = p => p && path.resolve(p).toLowerCase() === d.toLowerCase();
  if (d === path.parse(d).root || same(HOME)) return true;
  if (['Documents', 'Desktop', 'Downloads', 'Pictures', 'Music', 'Videos', 'AppData', '.config'].some(n => same(path.join(HOME, n)))) return true;
  if (HOME.toLowerCase().startsWith(d.toLowerCase() + path.sep)) return true;
  return [process.env.WINDIR, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData].some(p => p && (d + path.sep).toLowerCase().startsWith(p.toLowerCase() + path.sep));
}
const RECENT = path.join(CONF_DIR, 'recent.json');
const recent = () => list(readJson(RECENT, [])).filter(p => typeof p === 'string' && fs.existsSync(path.join(p, '.hive', 'state.json'))).slice(0, 5).map(p => { const s = readJson(path.join(p, '.hive', 'state.json'), {}) || {}; let t = 0; try { t = fs.statSync(path.join(p, '.hive', 'state.json')).mtimeMs; } catch {} return { p, name: path.basename(p), t, how: s.mode === 'idle' ? (s.result === 'trouble' ? 'needs a look' : s.end ? 'finished' : 'nothing yet') : 'can go on' }; });
function remember(root) { try { write(RECENT, [root, ...list(readJson(RECENT, [])).filter(p => p !== root)].slice(0, 12)); } catch {} }
function newProject(name, cfg) {
  const base = slug(name); let dir = path.join(cfg.projects, base), n = 2;
  while (fs.existsSync(dir) && fs.readdirSync(dir).length) dir = path.join(cfg.projects, `${base}-${n++}`);
  fs.mkdirSync(dir, { recursive: true }); return dir;
}
const guessName = text => { const c = text.split(',')[0].trim(); if (text.includes(',') && c.split(/\s+/).length <= 4) return slug(c); return slug(text.toLowerCase().replace(/\b(make|build|create|write|me|a|an|the|please|app|that|i|want|to|for|you|can|with|my)\b/g, ' ').trim().split(/\s+/).slice(0, 3).join(' ')); };

// ── the free brain: NVIDIA's API, for the small questions code can't answer itself ─────
const NIM = () => process.env.HIVE_NVIDIA_URL || 'https://integrate.api.nvidia.com/v1';
const KEY_FILE = path.join(CONF_DIR, 'nvidia.key');
const PS = script => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script];
let keyCache;
// on Windows the key is encrypted for your account (DPAPI); it's only ever handed to the free coder
function saveKey(key) {
  let text = 'plain:' + key;
  if (WIN) {
    const r = spawnSync('powershell.exe', PS('$k=[Console]::In.ReadToEnd().Trim(); ConvertTo-SecureString $k -AsPlainText -Force | ConvertFrom-SecureString'), { input: key, encoding: 'utf8', windowsHide: true });
    if (r.status === 0 && /^[0-9a-f]{100,}\s*$/i.test(r.stdout || '')) text = 'dpapi:' + r.stdout.trim();
  }
  write(KEY_FILE, text + '\n', 0o600); keyCache = key; return text.startsWith('dpapi:') ? 'encrypted for your Windows account' : WIN ? 'NOT encrypted, because Windows refused: ' + KEY_FILE : 'readable only by you: ' + KEY_FILE;
}
function nvidiaKey() {
  if (keyCache !== undefined) return keyCache;
  if (process.env.NVIDIA_API_KEY) return keyCache = process.env.NVIDIA_API_KEY.trim();
  let t = ''; try { t = fs.readFileSync(KEY_FILE, 'utf8').trim(); } catch {}
  if (t.startsWith('dpapi:')) {
    const r = spawnSync('powershell.exe', PS('$s=[Console]::In.ReadToEnd().Trim() | ConvertTo-SecureString; [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))'), { input: t.slice(6), encoding: 'utf8', windowsHide: true });
    return keyCache = r.status === 0 ? r.stdout.trim() : '';
  }
  return keyCache = t.replace(/^plain:/, '');
}
let freeModel;
async function pickFreeModel(cfg) {
  if (cfg.nvidia.model !== 'auto') return cfg.nvidia.model;
  if (freeModel) return freeModel;
  const want = [/nemotron-3-ultra/, /nemotron.*ultra/, /nemotron.*super(?!.*vl)/, /deepseek-v4/, /glm-5/];
  try {
    const r = await fetch(`${NIM()}/models`, { headers: { authorization: `Bearer ${nvidiaKey()}` }, signal: AbortSignal.timeout(20e3) });
    const ids = list((await r.json()).data).map(m => m.id);
    for (const w of want) { const id = ids.find(i => w.test(i)); if (id) return freeModel = id; }
  } catch {}
  return 'nvidia/nemotron-3-ultra-550b-a55b';
}
async function brain(prompt, cfg, stopped = () => false) { // → { ok, data, error }
  if (process.env.HIVE_FAKE && !process.env.HIVE_NVIDIA_URL) return { ok: true, data: fakeBrain(prompt), tokens: 0 };
  if (!nvidiaKey()) return { ok: false, fault: 'auth', error: 'no NVIDIA key yet (/key)' };
  const model = await pickFreeModel(cfg); let error = '';
  for (let i = 0; i < 5 && !stopped(); i++) {
    if (i) await sleep(Math.min(60e3, 4000 * 2 ** i)); await turn();
    try {
      const r = await fetch(`${NIM()}/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(240e3), headers: { 'content-type': 'application/json', authorization: `Bearer ${nvidiaKey()}` },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: 0.2, max_tokens: 6000, stream: false }) });
      if (r.status === 401 || r.status === 403) return { ok: false, fault: 'auth', error: 'NVIDIA refused the key (/key to change it)' };
      if (!r.ok) { error = `NVIDIA answered ${r.status}`; if (r.status < 500 && ![408, 429].includes(r.status)) break; continue; }
      const j = await r.json(), data = findJson(j.choices?.[0]?.message?.content);
      if (data) return { ok: true, data, tokens: j.usage?.total_tokens || 0, model };
      error = 'NVIDIA answered without usable JSON';
    } catch (e) { error = line(e.cause?.message || e.message, 120); }
  }
  return { ok: false, fault: 'crash', error };
}

// ── how much of your limits is used (asking costs no tokens) ───────────────────
// → { percent, reset, windows } with the fullest window first, or null when the agent doesn't say
async function usageOf(name, cfg) {
  if (process.env.HIVE_FAKE) return name === 'claude' ? tightest([{ percent: +process.env.HIVE_FAKE_USED || 12, reset: Date.now() + 3600e3, mins: 300 }]) : tightest([{ percent: 20, reset: Date.now() + 9e6, mins: 300 }]);
  const p = program(name, cfg); if (!p) return null;
  const ask = name === 'claude'
    ? { args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--no-chrome'],
      say: [{ type: 'control_request', request_id: 'i', request: { subtype: 'initialize' } }, { type: 'control_request', request_id: 'u', request: { subtype: 'get_usage', skip_behaviors: true } }] }
    : { args: ['app-server'], say: [{ id: 1, method: 'initialize', params: { clientInfo: { name: 'hive', title: 'hive', version: VERSION } } }, { method: 'initialized' }, { id: 2, method: 'account/rateLimits/read' }] };
  const m = await talk(p, ask, o => o.response?.request_id === 'u' ? o.response : o.id === 2 ? o : null);
  const seen = [];
  if (name === 'claude') for (const [k, w] of Object.entries(m?.response?.rate_limits || {})) { if (typeof w?.utilization === 'number' && /^(five_hour|seven_day)$/.test(k)) seen.push({ percent: w.utilization_precise ?? w.utilization, reset: when(w.resets_at), mins: k === 'five_hour' ? 300 : 10080 }); }
  else for (const w of [m?.result?.rateLimits?.primary, m?.result?.rateLimits?.secondary]) if (typeof w?.usedPercent === 'number') seen.push({ percent: w.usedPercent, reset: when(w.resetsAt), mins: w.windowDurationMins || 0 });
  return tightest(seen);
}
const when = t => typeof t === 'number' ? (t > 1e12 ? t : t * 1000) : +new Date(t || 0) || 0;
const tightest = w => { if (!w.length) return null; const t = [...w].sort((a, b) => b.percent - a.percent)[0]; return { percent: t.percent, reset: t.reset, windows: w }; };
// a short JSON-lines conversation with a program, over as soon as the wanted answer arrives
function talk(p, { args, say }, want, ms = 30e3) {
  return new Promise(res => {
    let c, rest = '', over = false; const end = v => { if (over) return; over = true; clearTimeout(t); CHILDREN.delete(c); killTree(c); res(v); }, t = setTimeout(() => end(null), ms);
    try { c = spawn(p.file, [...p.pre, ...args], { cwd: os.tmpdir(), env: childEnv(), windowsHide: true, detached: !WIN, stdio: ['pipe', 'pipe', 'ignore'] }); } catch { return end(null); }
    CHILDREN.add(c); c.on('error', () => end(null)); c.on('close', () => end(null)); c.stdin.on('error', () => {}); c.stdout.setEncoding('utf8');
    c.stdout.on('data', d => { rest += d; let i; while ((i = rest.indexOf('\n')) >= 0) { const l = rest.slice(0, i); rest = rest.slice(i + 1); try { const v = want(JSON.parse(l)); if (v) return end(v); } catch {} } });
    c.stdin.write(say.map(x => JSON.stringify(x)).join('\n') + '\n');
  });
}
// a middle Codex model, not the flagship: most basic plans don't have (or quickly run out of) that one
let codexModels;
async function codexModel(cfg) {
  const a = cfg.agents.codex; if (a.model !== 'auto') return a.model;
  if (process.env.HIVE_FAKE) return 'pretend';
  if (!codexModels) {
    const p = program('codex', cfg);
    const m = p && await talk(p, { args: ['app-server'], say: [{ id: 1, method: 'initialize', params: { clientInfo: { name: 'hive', title: 'hive', version: VERSION } } }, { method: 'initialized' }, { id: 3, method: 'model/list', params: {} }] }, o => o.id === 3 ? o : null);
    const all = list(m?.result?.data).filter(x => !x.hidden), rest = all.filter(x => !x.isDefault && !/legacy|previous/i.test(x.description || ''));
    codexModels = [...new Set([rest.find(x => /go-to|everyday/i.test(x.description))?.id, rest.find(x => /affordable|fast/i.test(x.description))?.id, ''].filter(x => x !== undefined))];
  }
  return codexModels[0] || '';
}

// ── UUC: the unified usage counter ─────────────────────────────────────────────
// 20% of Codex and 20% of Claude aren't the same amount of work, so hive turns both into one unit:
//   1 UUC = the usage it takes that agent to get one line of code written, thinking and reading included.
// Three things go in, and none of them costs tokens:
//   1. the exact percentage, from Claude Code and Codex themselves
//   2. the tokens behind that percentage, from their logs on this PC (and hive's own): used ÷ percent = the whole limit
//   3. the lines of code those tokens produced, from the same logs: the price of a line for each agent
// (1) is exact, 2 and 3 are measured, so the result is an estimate that gets better the more you use them.
const price = m => { m = String(m || ''); return /haiku/.test(m) ? 0.2 : /sonnet/.test(m) ? 0.6 : /fable|mythos/.test(m) ? 2 : /luna|mini|nano/.test(m) ? 0.3 : /astra/.test(m) ? 2 : 1; }; // bigger models use a limit up faster; rough ratios
const units = (u, model) => ((u.fresh || 0) + 1.25 * (u.write || 0) + 0.1 * (u.cached || 0) + 5 * (u.out || 0)) * price(model);
const about = n => { if (n < 100) return Math.round(n / 10) * 10; const p = 10 ** (Math.floor(Math.log10(n)) - 1); return Math.round(n / p) * p; };
const big = n => about(n).toLocaleString('en-US');
const DAY = 864e5, LEDGER = path.join(CONF_DIR, 'ledger.jsonl'), TYPICAL = 400; // units per line until there's something measured

class UUC {
  constructor(cfg) { this.cfg = cfg; this.now = null; this.seen = new Map(); }
  static note(agent, units_, lines = 0, look = false) { if (!(units_ > 0 || lines > 0)) return; try { fs.mkdirSync(CONF_DIR, { recursive: true }); fs.appendFileSync(LEDGER, JSON.stringify({ t: Date.now(), agent, units: Math.round(units_), lines, ...(look && { look: 1 }) }) + '\n'); } catch {} }
  // every log file of the last 8 days, read once and again only when it has grown
  async history() {
    const since = Date.now() - 8 * DAY, ev = { claude: [], codex: [], opencode: [] }, files = [];
    const walk = (d, kind, depth = 0) => { let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) { if (depth < 6) walk(p, kind, depth + 1); } else if (e.name.endsWith('.jsonl')) { try { const st = fs.statSync(p); if (st.mtimeMs > since) files.push({ p, kind, size: st.size, m: st.mtimeMs }); } catch {} } } };
    if (!process.env.HIVE_FAKE) { walk(path.join(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), 'projects'), 'claude'); walk(path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'sessions'), 'codex'); }
    files.sort((a, b) => b.m - a.m); let total = 0;
    for (const f of files) {
      const old = this.seen.get(f.p); if (old?.size === f.size) { ev[f.kind].push(...old.ev); continue; }
      total += f.size; if (total > 600e6) { this.partial = true; break; } // newest first, so what's missed is the oldest
      const got = await readLog(f.p, f.kind); this.seen.set(f.p, { size: f.size, ev: got }); ev[f.kind].push(...got);
    }
    const ids = new Set(); ev.claude = ev.claude.filter(e => !e.id || (!ids.has(e.id) && ids.add(e.id))); // resumed chats repeat old messages
    if (process.env.HIVE_FAKE) for (const n of ['claude', 'codex']) ev[n].push({ t: Date.now() - 6e4, units: n === 'claude' ? 480e3 : 200e3, lines: 1200 });
    try { for (const l of fs.readFileSync(LEDGER, 'utf8').split('\n')) { if (!l) continue; try { const e = JSON.parse(l); if (e.t > since && ev[e.agent]) ev[e.agent].push(e); } catch {} } } catch {}
    try { if (fs.statSync(LEDGER).size > 4e6) write(LEDGER, fs.readFileSync(LEDGER, 'utf8').split('\n').slice(-20000).join('\n')); } catch {}
    return ev;
  }
  async refresh(given = {}) {
    if (this.busy) return this.busy; this.busy = this.work(given).catch(() => this.now).finally(() => { this.busy = null; }); return this.busy;
  }
  async work(given) {
    const ev = await this.history(), store = path.join(CONF_DIR, process.env.HIVE_FAKE ? 'uuc-test.json' : 'uuc.json'), mem = readJson(store, {}) || {}, out = {};
    for (const n of ['claude', 'codex']) {
      if (!this.cfg.agents[n].on) continue;
      const u = n in given ? given[n] : await usageOf(n, this.cfg); if (!u) { out[n] = null; continue; }
      const E = ev[n], sum = (from, k) => E.reduce((a, e) => a + (e.t >= from ? e[k] || 0 : 0), 0);
      const lines = sum(0, 'lines'), used = E.reduce((a, e) => a + (e.look ? 0 : e.units || 0), 0), yield_ = lines >= 200 && used ? lines / used : 1 / TYPICAL;
      let left = Infinity, whole = null, sure = lines >= 500, limit = null; mem[n] ||= {};
      for (const w of u.windows) {
        if (w.reset > Date.now() && w.mins && w.percent >= 3) { // the whole limit = what was used in this window ÷ how much of it that is
          const spent = sum(w.reset - w.mins * 6e4, 'units'), s = mem[n][w.mins] ||= [], i = s.findIndex(x => Math.abs(x.reset - w.reset) < 3e5);
          const x = { reset: w.reset, percent: w.percent, cap: spent / (w.percent / 100) }; if (spent > 2000) { if (i < 0) s.push(x); else s[i] = x; if (s.length > 30) s.shift(); }
        }
        const s = [...(mem[n][w.mins] || [])].sort((a, b) => a.cap - b.cap); if (!s.length) continue;
        // use hive can't see (claude.ai, another PC) only ever makes the limit look smaller, so lean to the upper end
        const weight = s.reduce((a, x) => a + x.percent, 0); let a = 0, cap = s.at(-1).cap; for (const x of s) { a += x.percent; if (a >= weight * 0.7) { cap = x.cap; break; } }
        const l = Math.max(0, 100 - w.percent) / 100 * cap * yield_; if (weight < 10) sure = false;
        if (l < left) { left = l; whole = cap * yield_; limit = w; }
      }
      const tight = [...u.windows].sort((a, b) => b.percent - a.percent)[0] || u; limit ||= tight;
      out[n] = { left: whole === null ? null : left, whole, sure: sure && whole !== null, percent: 100 - limit.percent, reset: limit.reset, mins: limit.mins, perLine: Math.round(1 / yield_), measured: lines >= 200, windows: u.windows };
    }
    try { write(store, mem); } catch {}
    const known = ['claude', 'codex'].map(n => out[n]?.left).filter(x => x !== null && x !== undefined);
    return this.now = { ...out, intern: ev.opencode.reduce((a, e) => a + (e.lines || 0), 0), total: known.length ? known.reduce((a, b) => a + b, 0) : null, at: Date.now() };
  }
  say(n) { // "about 30,000 UUC (70% of the 5-hour limit left, resets in 2h 10m)"
    const x = this.now?.[n]; if (n === 'opencode') return 'unlimited'; if (!x) return 'unknown';
    const w = x.mins ? (x.mins >= 1440 ? `${x.mins >= 9000 ? 'weekly' : Math.round(x.mins / 1440) + '-day'} limit` : `${Math.round(x.mins / 60)}-hour limit`) : 'limit', r = x.reset > Date.now() ? `, resets in ${ago(x.reset - Date.now())}` : '';
    return `${x.left === null ? 'still measuring' : `about ${big(x.left)} UUC`} (${Math.round(x.percent)}% of the ${w} left${r})`;
  }
  brief() { // what every agent is told
    if (!this.now) return ''; const t = this.now.total;
    return `## Work left (UUC)\n1 UUC = about one finished line of code, thinking and reading included, so these can be compared:\n${NAMES.filter(n => this.cfg.agents[n].on).map(n => `- ${LABEL[n]}: ${this.say(n)}`).join('\n')}${t ? `\nTogether about ${big(t)} UUC, plus the intern, who never runs out.` : ''}\nPlan with this: whatever the intern can do goes to him. Never do worse or skip work because of it.`;
  }
}
const ago = ms => { const m = Math.max(1, Math.round(ms / 6e4)); return m < 60 ? `${m}m` : m < 2880 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.round(m / 1440)} days`; };
const rows = s => { const t = String(s ?? ''); return t.trim() ? t.replace(/\n+$/, '').split('\n').length : 0; };
function readLog(file, kind) { // one log → [{ t, units, lines }]
  return new Promise(res => {
    const out = [], by = new Map(); let rest = '', model = '', lines = 0; const dec = new StringDecoder('utf8');
    const each = l => {
      if (kind === 'claude') {
        if (!l.includes('"assistant"') || !l.includes('"usage"')) return; let o; try { o = JSON.parse(l); } catch { return; } const m = o.message, u = m?.usage; if (o.type !== 'assistant' || !u || /synthetic/.test(m.model || '')) return;
        let e = by.get(m.id); if (!e) { e = { t: +new Date(o.timestamp), id: m.id, units: 0, lines: 0 }; by.set(m.id, e); out.push(e); }
        e.units = Math.max(e.units, units({ fresh: u.input_tokens, write: u.cache_creation_input_tokens, cached: u.cache_read_input_tokens, out: u.output_tokens }, m.model)); // a message is spread over several lines, each with the same usage
        for (const c of list(m.content)) if (c.type === 'tool_use') e.lines += c.name === 'Write' ? rows(c.input?.content) : c.name === 'Edit' ? rows(c.input?.new_string) : c.name === 'MultiEdit' ? list(c.input?.edits).reduce((a, x) => a + rows(x.new_string), 0) : 0;
      } else {
        if (l.includes('"turn_context"')) { try { const o = JSON.parse(l); if (o.type === 'turn_context') model = o.payload?.model || model; } catch {} return; }
        if (l.includes('*** Begin Patch') && l.includes('"response_item"')) { try { const p = JSON.parse(l).payload; if (/call/.test(p?.type || '') && !/output/.test(p.type)) lines += patchLines(p.arguments ?? p.input ?? JSON.stringify(p.action ?? '')); } catch {} return; }
        if (!l.includes('"token_count"')) return; let o; try { o = JSON.parse(l); } catch { return; } const u = o.payload?.info?.last_token_usage; if (o.payload?.type !== 'token_count' || !u) return;
        const key = JSON.stringify(o.payload.info.total_token_usage); if (by.has(key)) return; by.set(key, 1); // the same count is sometimes logged twice
        out.push({ t: +new Date(o.timestamp), units: units({ fresh: (u.input_tokens || 0) - (u.cached_input_tokens || 0), cached: u.cached_input_tokens, out: u.output_tokens }, model), lines }); lines = 0;
      }
    };
    const s = fs.createReadStream(file, { highWaterMark: 1 << 20 }); s.on('error', () => res(out)); s.on('end', () => { if (rest) each(rest); res(out.filter(e => e.t > 0)); });
    s.on('data', b => { rest += dec.write(b); const p = rest.split('\n'); rest = p.pop(); for (const l of p) if (l) each(l); });
  });
}
const patchLines = t => { const s = String(t).replace(/\\\\n|\\n/g, '\n'); let n = 0, on = false; for (const l of s.split('\n')) { if (l.includes('*** Begin Patch')) on = true; else if (l.includes('*** End Patch')) on = false; else if (on && l[0] === '+' && l.length > 1) n++; } return n; };
function uucTable(u) {
  const row = (n, a, b, c) => `${pad(n, 10)}${pad(a, 20)}${pad(b, 34)}${c}`, x = u.now; if (!x) return ['Nothing measured yet.'];
  const o = NAMES.filter(n => u.cfg.agents[n].on).map(n => { if (n === 'opencode') return row(LABEL[n], '∞ UUC', 'free', x.intern ? `has written ${big(x.intern)} lines` : ''); const y = x[n]; if (!y) return row(LABEL[n], 'unknown', 'not signed in, or an API key', ''); return row(LABEL[n], y.left === null ? 'measuring…' : `${y.sure ? '' : '~'}${big(y.left)} UUC`, y.windows.map(w => `${Math.round(100 - w.percent)}% of ${w.mins >= 9000 ? 'week' : Math.round(w.mins / 60) + 'h'}`).join(' · ') + ' left', y.left === null ? 'needs at least 3% used to compare' : `${y.measured ? '' : 'typical '}${kilo(y.perLine)} per line${y.sure ? '' : ' · rough'}`); });
  if (x.total !== null) o.push(row('Total', `${big(x.total)} UUC`, 'plus the intern', ''));
  o.push('1 UUC = one finished line of code. The percentages are exact; UUC is worked out from your own logs and gets better with use.'); return o;
}

// keeps the PC awake while a night shift runs (the screen may still turn off)
function stayAwake() {
  if (!WIN) return () => {};
  const c = spawn('powershell.exe', PS(`Add-Type -Name P -Namespace H -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'; while (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) { [void][H.P]::SetThreadExecutionState([uint32]"0x80000001"); Start-Sleep 30 }`), { windowsHide: true, stdio: 'ignore' });
  c.on('error', () => {}); CHILDREN.add(c); return () => { CHILDREN.delete(c); try { c.kill(); } catch {} };
}

// commands hive runs by itself must be plain build, test or run commands
const TOOLS_OK = /^(npm|npx|pnpm|yarn|bun|node|deno|tsc|vite|vitest|jest|eslint|cargo|rustc|python|python3|py|pytest|uv|go|dotnet|cmake|ctest|make|mingw32-make|ninja|gcc|g\+\+|clang|clang\+\+|java|javac|gradle|gradlew|mvn|zig|cat|type)(\.exe|\.cmd)?$/i;
function safeCommand(c) {
  c = line(c, 300); if (!c || process.env.HIVE_FAKE) return c;
  if (/[|<>`;%$^]|&(?!&)/.test(c.replace(/&&/g, ''))) return '';
  if (/\b(publish|deploy|push|shutdown|format|rimraf)\b|\brm\b|\bdel\b/i.test(c)) return '';
  if (/\s(-g|--global)\b/i.test(c) || /\bcargo\s+install\b/i.test(c)) return '';
  return c.split('&&').every(p => { p = p.trim(); if (/^cd (\/d )?"?[\w .\/\\-]+"?$/i.test(p)) return !/\.\.|cd (\/d )?"?[\\\/]/.test(p); return TOOLS_OK.test((/^"([^"]+)"|^\S+/.exec(p) || ['']).filter(Boolean).pop().split(/[\\/]/).pop()); }) ? c : ''; // cd only further into the project
}

// ── the night shift ────────────────────────────────────────────────────────────
// structure (free) → design (Claude) → refine (Codex) → build (intern) → review (Claude ⇄ Codex, intern fixes)
// → 10x (once each) → break it (intern hunts, seniors judge) → speed (only measured wins stay) → last look
// One agent works at a time. After every change the hub runs the check; a change that breaks a working app is
// taken back, so however long this runs, the app never ends up worse.
const STAGES = ['structure', 'design', 'refine', 'build', 'review', '10x', 'break', 'speed', 'final'];
const REVIEW = obj({ summary: S, issues: A(obj({ file: S, problem: S, fix: S, severity: { type: 'string', enum: ['high', 'medium', 'low'] } })) });
const DESIGN = obj({ spec: S, facts: A(S), check: S, bench: S, run: S, tasks: A(obj({ title: S, files: A(S), needs: A({ type: 'integer' }), do: S })) });
const JUDGE = obj({ verdicts: A(obj({ n: { type: 'integer' }, real: { type: 'boolean' }, fix: S })) });
const DONE = obj({ status: { type: 'string', enum: ['done', 'failed'] }, summary: S, files: A(S) });
const STRUCT = obj({ name: S, stack: S, folders: A(obj({ path: S, purpose: S })), check: S, note: S });
const CODE_EXT = /\.(js|mjs|cjs|jsx|ts|tsx|rs|py|go|c|cc|cpp|h|hpp|cs|java|kt|swift|lua|html|css|vue|svelte|zig|rb|php)$/i;
class Halt extends Error {}

const RULES = `# PROMPT.md

You are one agent in an automatic pipeline. No person reads what you write.

- Don't answer, explain, greet or report progress. Work with your tools, then output only the JSON asked for, as short as it can be.
- One agent works at a time, and right now that's you. Don't start sub-agents or helpers.
- HANDOFF.md is the shared memory: what the app is, the decisions, what's done, what's open. The hub keeps it up to date, so don't edit HANDOFF.md or any PROMPT.md.
- Stay in this folder. Don't commit, push, publish, install things globally or leave anything running.
- Finish the whole job you're given. No placeholders, no "TODO", no pretending something works.
- Never weaken, skip or delete a test to make it pass.
`;

class Night extends Hub {
  constructor(root, cfg) { super(root, cfg); this.uses = {}; }
  hands() { return ['opencode']; }
  async before() { // stopped or closed in the middle of a change: what's half there only stays if the app still works
    const n = this.n; if (!n.half) return; const half = n.half;
    if (n.green && !(await this.test()).ok) { this.snaps.take('half a change'); this.snaps.back(half); this.say('hive', 'took back a change that was only half done'); }
    delete n.half; this.save();
  }
  designNote() { return ''; }
  count2() { this.uuc.refresh(Object.fromEntries(Object.entries(this.uses).map(([k, x]) => [k, x.v]))).then(() => this.emit('change')); }
  get n() { return this.s.night; }
  begin(idea, plan) { // plan: the structure the free brain already worked out
    const s = this.s;
    s.night = { idea: clip(idea, 8000), stage: 'design', short: !!plan.short, name: line(plan.name, 60) || path.basename(this.root), stack: line(plan.stack, 300), folders: [], check: safeCommand(plan.check), bench: '', spec: '', facts: [], tasks: [], i: 0, green: false,
      round: 0, clean: 0, open: [], pass: 0, files: [], fi: 0, real: 0, found: [], sf: 0, wins: 0, laps: 0, fixed: 0, undone: 0, stats: {}, start: Date.now(), used: 0, done: [] };
    s.goal = line(idea, 600); s.tasks = []; s.note = ''; s.end = 0; s.mode = 'running'; s.tenx ||= {};
    s.snap = this.snaps.take('before this job'); s.snapGoal = s.goal; // before anything is written, so undo takes everything back
    for (const f of list(plan.folders).slice(0, 20)) {
      const rel = line(f?.path, 120).replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, ''); if (!rel || /(^|\/)\.\.?(\/|$)|:|^\.hive/.test(rel)) continue;
      const dir = path.join(this.root, ...rel.split('/')); fs.mkdirSync(dir, { recursive: true }); const pf = path.join(dir, 'PROMPT.md');
      if (!fs.existsSync(pf)) write(pf, `# ${rel}\n\n${line(f.purpose, 400)}\n\nThe rules are in the main PROMPT.md. What's going on is in HANDOFF.md.\n`);
      this.n.folders.push(`${rel}/ ${line(f.purpose, 160)}`);
    }
    if (!fs.existsSync(path.join(this.root, 'PROMPT.md'))) write(path.join(this.root, 'PROMPT.md'), RULES);
    this.say('hive', `${s.night.short ? 'quick job' : 'night shift'}: ${s.goal}`); this.handoff(); this.save(); this.loop();
  }
  go() { if (!this.n || this.n.stage === 'end') return super.go(); if (this.s.mode !== 'paused') return; this.s.mode = 'running'; this.s.note = ''; this.bench = {}; this.n.start = Date.now(); this.save(); this.loop(); }
  cancel() { if (this.n && this.n.stage !== 'end' && this.s.mode === 'paused') { this.n.stage = 'end'; this.s.mode = 'idle'; this.say('hive', 'night shift ended'); return this.save(); } super.cancel(); }
  stop() { const night = this.n && this.n.stage !== 'end' && this.s.mode === 'running'; super.stop(); if (night) { this.n.used += Date.now() - this.n.start; this.n.start = Date.now(); this.save(); } }
  close() { if (this.n && this.n.stage !== 'end' && this.s.mode === 'running') { this.n.used += Date.now() - this.n.start; this.n.start = Date.now(); } super.close(); }
  pump() { if (this.n && this.n.stage !== 'end') return; super.pump(); }
  halted() { if (this.closing || this.s.mode !== 'running') throw new Halt(); }
  worked() { return this.n.used + (this.s.mode === 'running' ? Date.now() - this.n.start : 0); }
  late() { return this.worked() > this.cfg.night.hours * 3600e3; }
  stage(x) { this.n.stage = x; this.say('hive', { design: 'Claude designs it', refine: 'Codex improves the design', build: this.fast ? 'everyone builds' : 'the intern builds it', review: this.fast ? 'the seniors review, all at once' : 'the seniors review, the intern fixes', polish: 'the swarm polishes, a few lines each', '10x': 'the hunt for the 10x fix', break: 'the intern tries to break it', speed: 'every microsecond counts', final: this.n.short ? 'last check' : 'last look' }[x] || x); this.save(); }

  async loop() {
    if (this.looping) return; this.looping = true; const awake = stayAwake();
    try {
      for (;;) {
        this.halted();
        if (this.late() && !['final', 'end'].includes(this.n.stage)) { this.say('hive', `${this.cfg.night.hours} hours are up, wrapping up`); this.stage('final'); }
        if (this.n.stage === 'end') break;
        await this.before(); await this[`do_${this.n.stage}`](); this.handoff(); this.save();
      }
    } catch (e) {
      if (!(e instanceof Halt)) { this.say('hive', `something went wrong: ${e.message}`); try { fs.appendFileSync(path.join(this.dir, 'logs', 'hive.log'), `${new Date().toISOString()} ${e.stack}\n`); } catch {} if (this.s.mode === 'running') { this.s.mode = 'paused'; this.s.note = `Paused: ${line(e.message, 160)}`; this.emit('bell'); } }
    } finally { awake(); this.looping = false; if (!this.closing) this.save(); }
  }

  // ── asking someone, whoever is free ──
  async room(n) { // is this agent under its limit?
    if (n === 'opencode') return true;
    const u = this.uses[n]; if (!u || Date.now() - u.at > (this.fast ? 45e3 : 120e3)) { const v = await usageOf(n, this.cfg); this.uses[n] = { at: Date.now(), v }; this.used[n] = v; this.count2(); }
    const v = this.uses[n].v; if (!v || v.percent < this.cfg.night.limit) return true;
    this.bench[n] = { fault: 'limit', why: `${Math.round(v.percent)}% used, resting`, until: v.reset > Date.now() ? v.reset + 60e3 : Date.now() + 30 * 60e3 };
    this.say(n, `at ${Math.round(v.percent)}% of the limit, stepping back`, 'hive'); return false;
  }
  async nap(ms) { const end = Date.now() + ms; while (Date.now() < end) { this.halted(); await sleep(500); } }
  async ask(chain, { title, body, schema, look = false, big = false, notes = '' }) {
    // the senior with a lot more work left goes first when the other is nearly out
    const L = this.uuc.now?.[chain[0]]?.left, R = this.uuc.now?.[chain[1]]?.left; if (!title.startsWith('the 10x') && L !== null && R > 0 && L < R * 0.1) chain = [chain[1], chain[0], ...chain.slice(2)];
    const tries = {}; let waits = 0;
    for (;;) {
      this.halted(); let who = null;
      for (const n of chain) if (this.usable(n) && (tries[n] || 0) < 3 && await this.room(n)) { who = n; break; }
      this.halted();
      if (!who) {
        if (chain.some(n => (tries[n] || 0) >= 3)) return null;
        const b = chain.map(n => this.bench[n]).filter(x => x?.until).map(x => x.until);
        if (b.length && waits++ < 60) { this.activity.hive = 'waiting for a free agent'; await this.nap(Math.min(10 * 60e3, Math.max(5000, Math.min(...b) - Date.now()))); delete this.activity.hive; continue; }
        this.s.mode = 'paused'; this.s.note = this.noAgents(); this.say('hive', this.s.note); this.emit('bell'); throw new Halt();
      }
      this.out(who, title, 'job'); this.activity[who] = line(title, 60); this.emit('change');
      const rules = (() => { try { return fs.readFileSync(path.join(this.root, 'PROMPT.md'), 'utf8'); } catch { return RULES; } })();
      const job = { schema, look, dir: this.root, hive: this.dir, log: path.join(this.dir, 'logs', 'night.log'), model: who === 'codex' ? await codexModel(this.cfg) : who === 'claude' && big ? this.cfg.planner.model : undefined,
        prompt: `${clip(rules, 4000)}\n---\n${this.memory()}\n---\n# ${title}\n\n${body}\n${notes}` };
      const run = runAgent(who, job, this.cfg, a => { this.activity[who] = a; this.out(who, a); });
      this.live.set('night', run); const r = await run.done; this.live.delete('night'); delete this.activity[who]; this.count(who, r.tokens); delete this.uses[who];
      if (r.fault === 'stopped') throw new Halt(); this.halted();
      if (r.ok && r.data) { this.out(who, line(r.data.summary || r.data.note || (list(r.data.issues).length ? `${r.data.issues.length} problems found` : 'done'), 200), 'end'); return { who, d: r.data }; }
      const msg = r.error || 'answered without the JSON'; this.out(who, msg, 'bad');
      if (who === 'codex' && /model/i.test(msg) && /not (supported|available|found|exist)|access|does not exist/i.test(msg) && codexModels?.length > 1) { codexModels.shift(); continue; }
      if (r.fault === 'limit') { const wait = who === 'opencode' ? Math.min(600e3, 30e3 * 2 ** Math.min(5, waits++)) : 30 * 60e3; const v = this.uses[who]?.v; this.bench[who] = { fault: 'limit', why: 'at its limit', until: v?.reset > Date.now() ? v.reset : Date.now() + wait }; this.say(who, 'at the limit for now', 'hive'); }
      else if (r.fault === 'auth' || r.fault === 'missing') { this.benchIf(who, r); this.say(who, `${this.bench[who].why}: ${msg}`, 'hive'); }
      else { tries[who] = (tries[who] || 0) + 1; await this.nap(process.env.HIVE_FAKE ? 10 : 3000); }
    }
  }
  memory() {
    const n = this.n, o = n.open.slice(0, 12);
    return [`# HANDOFF.md`, `App: ${n.idea}`, n.stack && `Built with: ${n.stack}`, n.folders.length ? `Folders:\n${n.folders.map(f => '- ' + f).join('\n')}` : '', n.spec && `## Design\n${n.spec}`,
      n.facts.length ? `## Decisions\n${n.facts.map(f => '- ' + f).join('\n')}` : '', n.done.length ? `## Done\n${n.done.slice(-20).map(f => '- ' + f).join('\n')}` : '',
      o.length ? `## Open bugs\n${o.map(f => `- ${f.file}: ${f.problem}`).join('\n')}` : '', n.check ? `Check command (must pass): ${n.check}` : '', n.run ? `Start the app: ${n.run}` : '', this.uuc.brief()].filter(Boolean).join('\n\n');
  }
  handoff() { try { write(path.join(this.root, 'HANDOFF.md'), this.memory() + `\n\nStage: ${this.n.stage === 'end' ? 'finished' : this.n.stage}\n`); } catch {} }

  // ── commands the hub runs itself ──
  async command(cmd, ms) {
    this.activity.hive = this.hunt || `running ${cmd}`; this.emit('change'); const t = Date.now();
    this.checker = start({ file: cmd, args: [], cwd: this.root, timeout: ms, shell: true }); const r = await this.checker.done; this.checker = null; delete this.activity.hive; this.halted();
    return { ok: r.code === 0, ms: Date.now() - t, out: (clean(r.out) + '\n' + r.err).trim().slice(-3500), why: r.why };
  }
  async test() { if (!this.n.check) return { ok: true, none: true, out: '' }; const r = await this.command(this.n.check, 10 * 60e3); this.out('hive', r.ok ? 'check passes' : 'check fails', r.ok ? 'end' : 'bad'); return r; }
  // one change by an agent, kept only if the app still works afterwards
  async change(title, body, { chain = this.hands(), rescue = false, big = false } = {}) {
    const n = this.n, before = this.snaps.take(`before: ${line(title, 60)}`); n.half = before; this.save();
    try { return await this.change_(title, body, chain, rescue, big, before); } finally { if (this.s.mode === 'running' && !this.closing) delete n.half; } // stopped in the middle: half stays, see before()
  }
  async change_(title, body, chain, rescue, big, before) {
    const n = this.n;
    const r = await this.ask(chain, { title, body, schema: DONE, big });
    if (!r) { this.say('hive', `skipped: ${title}`); return { ok: false }; }
    if (!process.env.HIVE_FAKE) { this.snaps.take('written'); UUC.note(r.who, 0, this.snaps.lines(before)); }
    let c = await this.test();
    for (let k = 0; !c.ok && k < 3; k++) { if (!await this.ask(this.hands(), { title: 'fix the failing check', body: `You were doing: ${title}\n"${n.check}" now fails${c.why ? ` (${c.why})` : ''}. Find the real cause and fix it. End of its output:\n\n${c.out}`, schema: DONE })) break; c = await this.test(); }
    if (!c.ok && rescue && (this.usable('claude') || this.usable('codex'))) { await this.ask(['codex', 'claude'], { title: 'get the check passing', body: `The intern couldn't get "${n.check}" to pass after: ${title}. Fix it. End of its output:\n\n${c.out}`, schema: DONE }); c = await this.test(); }
    if (!c.ok && n.green) { this.snaps.take('didn\'t work'); this.snaps.back(before); n.undone++; this.say('hive', `took back: ${title} (it broke the check)`); return { ok: false, undone: true, r }; }
    if (c.ok && !c.none) n.green = true;
    return { ok: c.ok, r, before };
  }

  // ── the stages ──
  async do_design() {
    const n = this.n;
    const r = await this.ask(['claude', 'codex', 'opencode'], { title: 'design the app', big: true, look: true, schema: DESIGN, body: `You're the lead developer. Think hard about what would make this app great, then decide everything: features, how it's built, file by file, names, data, how errors are handled, how it looks. A cheap, tireless coder who can't make decisions writes all the code from what you put here, so leave nothing open. Write no code yourself.

Files here now:\n${this.tree()}

spec: the full design in Markdown, exact but compact (at most about 1,500 words). facts: short decisions everyone must follow. tasks: the build in order, each one finishable in one sitting (usually 6 to 20), the first one setting the project up so the check command works; "do" says exactly what to write, "files" which files, "needs" the numbers of the tasks that must be finished first. The build must include real automated tests. check: one command that builds and tests everything and then exits${WIN ? ' (Windows cmd)' : ''}, only common build tools joined with &&. bench: one command that runs the app's hot path on a fixed workload for about 1 to 5 seconds and exits, or "" if speed doesn't matter here; if it needs a script, make that one of the tasks. run: the command a person types in this folder to start the app.${this.designNote()}` });
    if (!r) throw new Error('nobody could write the design'); this.take(r.d); this.say(r.who, `design ready: ${n.tasks.length} tasks`, 'all'); this.stage('refine');
  }
  take(d) {
    const n = this.n, t = list(d.tasks).filter(x => line(x?.do)).slice(0, 60).map(x => ({ needs: list(x.needs).map(Number).filter(k => k > 1), title: line(x.title || x.do, 90), files: list(x.files).map(f => line(f, 160)).slice(0, 30), do: clip(x.do, 8000) }));
    if (line(d.spec)) n.spec = clip(d.spec, 16000); if (list(d.facts).length) n.facts = d.facts.map(f => line(f, 240)).filter(Boolean).slice(0, 30); if (t.length) n.tasks = t;
    if (line(d.check) && !safeCommand(d.check)) this.say('hive', `won't run this check by itself: ${line(d.check, 100)}`);
    n.run = line(d.run, 120) || n.run || '';
    n.check = safeCommand(d.check) || n.check; n.bench = safeCommand(d.bench) || n.bench;
    if (!n.tasks.length) throw new Error('the design has no tasks');
  }
  async do_refine() {
    const r = await this.ask(['codex', 'claude', 'opencode'], { title: 'improve the design', look: true, schema: DESIGN, body: `Another senior developer wrote the design above. Review it like a peer: what's missing, vague, wrong or needlessly complicated? Which feature would make it clearly better? Then return the improved version of everything, complete, in the same shape. Change what's worth changing and keep the rest.

The tasks as they are:\n${JSON.stringify(this.n.tasks)}\ncheck: ${this.n.check}\nbench: ${this.n.bench}\nrun: ${this.n.run || ''}${this.designNote()}` });
    if (r) { this.take(r.d); this.say(r.who, `design improved: ${this.n.tasks.length} tasks`, 'all'); } this.stage('build');
  }
  async do_build() {
    const n = this.n; if (n.i >= n.tasks.length) return this.stage('review');
    const t = n.tasks[n.i]; this.say('hive', `${n.i + 1}/${n.tasks.length} ${t.title}`, 'opencode');
    const r = await this.change(`task ${n.i + 1} of ${n.tasks.length}: ${t.title}`, `Write this completely, line by line:\n${t.do}\n\nFiles: ${t.files.join(', ') || 'as the design says'}. All the thinking is done; follow the design exactly.`, { rescue: n.i > 0 });
    n.done.push(`${t.title}${r.ok ? '' : ' (check not passing yet)'}`); n.i++;
    const extra = this.queue.shift(); if (extra?.text) { n.tasks.push({ title: line(extra.text, 90), files: [], do: extra.text }); }
  }
  issues(d) { return list(d?.issues).filter(x => line(x?.problem)).slice(0, 15).map(x => ({ file: line(x.file, 160), problem: line(x.problem, 500), fix: line(x.fix, 700), severity: x.severity })); }
  async fixAll(from) { // the intern works through the open bugs, a few at a time
    const n = this.n;
    while (n.open.length) {
      const b = n.open.slice(0, 4);
      const r = await this.change(`fix ${b.length} bug${b.length > 1 ? 's' : ''}`, `${from} went through the code and found these. Fix every one, completely, and add a test for each where that's possible:\n${b.map((x, i) => `${i + 1}. ${x.file}: ${x.problem}${x.fix ? `\n   Fix: ${x.fix}` : ''}`).join('\n')}`);
      if (r.ok) n.fixed += b.length; n.open = n.open.slice(b.length); this.handoff(); this.save();
    }
  }
  async do_review() {
    const n = this.n; if (this.queue.length) { const q = this.queue.shift(); if (q.text) { n.tasks.push({ title: line(q.text, 90), files: [], do: q.text }); n.clean = 0; return this.stage('build'); } } if (n.open.length) { await this.fixAll('The senior developers'); }
    if (n.round >= this.cfg.night.rounds || n.clean >= 2) return this.stage('10x');
    const chain = n.round % 2 ? ['claude', 'codex', 'opencode'] : ['codex', 'claude', 'opencode'];
    const r = await this.ask(chain, { title: `code review, round ${n.round + 1}`, look: true, schema: REVIEW, body: `You're a senior developer reviewing the intern's code. Read the code itself. Look for bugs, missing or half-done features from the design, bad error handling, security holes and code that's much worse than it should be. Report only real problems you can point at, most important first, at most 12, each with an exact fix the intern can follow without thinking. If it's good, return no issues; don't invent any.${n.round ? ' Earlier rounds were fixed already.' : ''}` });
    n.round++; const list_ = r ? this.issues(r.d) : []; n.open = list_; n.clean = list_.length ? 0 : n.clean + 1;
    if (r) this.say(r.who, list_.length ? `round ${n.round}: ${list_.length} things to fix` : `round ${n.round}: nothing left to complain about`, 'opencode');
  }
  // told to each senior once per project, never again
  async tenx(who) {
    const s = this.s; if (s.tenx[who] || !this.usable(who) || !await this.room(who)) return false; s.tenx[who] = true; this.save();
    const r = await this.change('the 10x fix', `Hey, I'm back. A friend of mine looked through this app and says there's a 10x fix in it: one change that makes it ten times better. He won't tell me what it is. Find it and build it, and don't stop until you've really got it. Think about what the app does, how it does it, and what everyone has overlooked. Everything that works now must keep working. In the summary: what it was.`, { chain: [who], big: true });
    if (r.r?.d) { const t = line(r.r.d.summary, 300); this.say(who, r.ok ? `10x: ${t}` : `tried a 10x fix, but it broke things: ${t}`, 'all'); if (r.ok) this.n.done.push(`10x fix (${LABEL[who]}): ${t}`); }
    return true;
  }
  async do_10x() { await this.tenx('claude'); await this.tenx('codex'); this.stage('break'); }
  code() { const out = this.tree(400).split('\n').filter(f => CODE_EXT.test(f) && !/\.min\.|(^|\/)(vendor|third_party|generated)\//.test(f)); return out.filter(f => { try { return fs.statSync(path.join(this.root, f)).size < 80e3; } catch { return false; } }).slice(0, 120); }
  async do_break() {
    const n = this.n;
    if (n.open.length) { await this.fixAll('A bug hunt'); return; }
    if (!n.files.length || n.fi >= n.files.length) {
      if (n.files.length) { await this.judge(); if (n.open.length) return; n.pass++; this.say('hive', `pass ${n.pass}: ${n.real} real bug${n.real === 1 ? '' : 's'}`); if (!n.real || n.pass >= this.cfg.night.passes) { n.files = []; return this.stage('speed'); } }
      n.files = this.code(); n.fi = 0; n.real = 0; if (!n.files.length) return this.stage('speed');
      await this.change(n.pass ? 'be a million more users' : 'be a million users', `Act like a million users who press every button, a thousand times, in every wrong order. Write automated tests that do that to this app: every input with empty, huge, negative, broken, Unicode and hostile values; every action repeated thousands of times, too fast, twice at once, in random order with a fixed seed; files missing, locked or corrupt. They must run as part of the check command and finish within a minute. Fix everything they break.`);
      return;
    }
    const f = n.files[n.fi]; n.fi++;
    const r = await this.ask(['opencode'], { title: `tear apart ${f}`, look: true, schema: REVIEW, body: `This code is terrible and I don't know who wrote it. Go through ${f} line by line, every single line, and find what's wrong: wrong results, crashes, edge cases, races, leaks, dead code, things that are slower than they need to be. Follow the calls into other files when you need to. Give the line, what goes wrong with which input, and the exact fix.` });
    for (const x of this.issues(r?.d)) n.found.push({ ...x, file: x.file || f });
    if (n.found.length >= 10) await this.judge();
  }
  async judge() { // the intern finds a lot, and some of it isn't true: a senior decides
    const n = this.n; if (!n.found.length) return; const b = n.found.slice(0, 15);
    const r = await this.ask(['claude', 'codex', 'opencode'], { title: `are these ${b.length} bugs real?`, look: true, schema: JUDGE, body: `The intern says he found these bugs. He's often wrong. Look at the code and decide for each: real or not? For the real ones give the correct fix.\n${b.map((x, i) => `${i + 1}. ${x.file}: ${x.problem} (his fix: ${x.fix})`).join('\n')}` });
    const v = list(r?.d.verdicts).filter(x => x?.real && b[x.n - 1]); n.found = n.found.slice(b.length);
    n.open.push(...v.map(x => ({ ...b[x.n - 1], fix: line(x.fix, 700) || b[x.n - 1].fix }))); n.real += v.length;
    this.say(r?.who || 'hive', `${v.length} of ${b.length} bugs are real`, 'opencode'); if (n.found.length) await this.judge();
  }
  async bench_() { // five runs; the middle one counts
    const t = []; for (let i = 0; i < 5; i++) { const r = await this.command(this.n.bench, 90e3); if (!r.ok) return null; t.push(r.ms); } t.sort((a, b) => a - b); return { mid: t[2], best: t[0] };
  }
  async do_speed() {
    const n = this.n; if (!n.bench || !n.green) return this.stage('final');
    if (!n.base) { const b = await this.bench_(); if (!b) { this.say('hive', 'the speed test doesn\'t run, skipping speed'); n.bench = ''; return; } n.base = b; n.first ??= b.mid; n.sfiles = this.code().filter(f => !/test|spec|bench/i.test(f)).slice(0, 40); n.sf = 0; n.won = 0; this.say('hive', `speed test takes ${b.mid} ms`); }
    if (n.sf >= n.sfiles.length) { if (n.won && n.laps < this.cfg.night.passes) { n.laps++; n.sf = 0; n.won = 0; n.sfiles = this.code().filter(f => !/test|spec|bench/i.test(f)).slice(0, 40); return; } return this.stage('final'); }
    const f = n.sfiles[n.sf]; n.sf++;
    const r = await this.change(`make ${f} faster`, `"${n.bench}" takes ${n.base.mid} ms. Go through ${f} line by line and make it as fast as it can possibly be without changing what it does: better algorithms first, then less work in hot loops, fewer allocations and copies. Don't touch the speed test or the tests. If nothing here is worth changing, change nothing.`);
    if (!r.ok) return; const now = this.snaps.take('speed'); if (!this.snaps.git || !this.snaps.changed(r.before).length) return void now;
    const b = await this.bench_();
    if (b && b.mid < n.base.mid * 0.97 && b.best < n.base.best) { this.say('opencode', `${f}: ${n.base.mid} → ${b.mid} ms`, 'all'); n.base = b; n.won++; n.wins++; }
    else { this.snaps.back(r.before); n.undone++; this.out('hive', `${f}: not measurably faster, taken back`); }
  }
  async do_final() {
    const n = this.n;
    if (n.open.length) await this.fixAll('The last review');
    if (!n.looked) { n.looked = true; const r = await this.ask(['claude', 'codex', 'opencode'], { title: 'the last bug hunt', look: true, big: true, schema: REVIEW, body: `The app is finished and has been reviewed many times. Go deep one last time: follow every path from start to end, compare it with the design, and find what everyone missed. Only real problems, with exact fixes. No issues is a fine answer.` }); n.open = this.issues(r?.d); if (r) this.say(r.who, n.open.length ? `last look: ${n.open.length} things` : 'last look: it\'s good', 'opencode'); return; }
    if (!this.late()) { await this.tenx('claude'); await this.tenx('codex'); }
    const c = await this.test(), s = this.s; n.used += Date.now() - n.start; n.start = Date.now(); n.stage = 'end';
    try { this.snaps.take('after the night shift'); s.files = this.snaps.changed(s.snap); } catch { s.files = []; }
    const parts = [n.peak > 1 ? `${n.pieces || n.tasks.length} pieces, up to ${n.peak} at once` : `${n.i} task${n.i === 1 ? '' : 's'} built`, `${n.fixed} bug${n.fixed === 1 ? '' : 's'} fixed`, n.first && n.base && n.base.mid < n.first ? `${Math.round((1 - n.base.mid / n.first) * 100)}% faster` : '', c.none ? 'no check command' : c.ok ? 'the check passes' : 'the check does NOT pass'].filter(Boolean);
    s.mode = 'idle'; s.end = Date.now(); s.start = s.end - n.used; s.result = c.ok ? 'ok' : 'trouble'; s.note = `Finished after ${span(n.used)}: ${parts.join(' · ')}.`; n.done.push(s.note);
    this.say('hive', s.note, 'user'); this.emit('bell'); this.emit('finished');
  }
}
async function structure(idea, cfg, tree, stopped) { // → the project's name, folders and check, worked out by the free brain
  const prompt = `# HIVE STRUCTURE\nA program (not a person) is about to have an app built by coding agents. Decide the basics. Answer with one JSON object and nothing else.\n\nThe app, in the owner's words (dictated, so some words may be misheard):\n${clip(idea, 8000)}\n\nFiles already there:\n${tree}\n\nname: short folder name in lowercase-with-dashes. stack: language, framework and main libraries, chosen for a ${WIN ? 'Windows' : process.platform} PC, simple and well known, following what the owner asked for. folders: the project's folders (3 to 8, relative paths) and what belongs in each. check: one command that will build and test it and then exit. note: one short line for the owner.\n\nSchema:\n${JSON.stringify(STRUCT)}`;
  const r = await brain(prompt, cfg, stopped); if (r.ok) return { ...r.data, by: 'nvidia' };
  return { name: guessName(idea), stack: '', folders: [], check: '', note: '', error: r.error };
}

// ── speed: from one careful agent to a swarm ───────────────────────────────────
// Every worker gets its own copy of the project, so nobody trips over anybody. When a piece is finished the hub
// merges it as one saved step. The check runs once everything is in; if it breaks, the hub finds the piece that
// did it by trying the saved steps, halving what's left each time, and that piece alone is fixed or taken out.
const LEVELS = [
  { name: 'low', does: 'One agent at a time, down the pipeline. The careful way.', meters: [1, 1, 1], crew: {} },
  { name: 'medium', does: 'Free interns side by side, only on parts that share no files. Faster, for about the same usage.', meters: [2, 1, 1], crew: { opencode: 3 }, spare: { claude: 2, codex: 1 }, eyes: 2 },
  { name: 'high', does: 'Everyone builds at once: Claude, Codex and the interns, each on their own files.', meters: [3, 3, 2], crew: { opencode: 2, claude: 3, codex: 2 }, eyes: 4, snap: true },
  { name: 'ultra', does: 'Twice the crew, and a worker whose piece is too big splits it up and gets helpers.', meters: [4, 4, 3], crew: { opencode: 3, claude: 6, codex: 3 }, eyes: 6, snap: true, split: 1, share: true, risky: true },
  { name: 'max', does: 'The swarm. Up to 24 workers, most of them Haiku, on tiny pieces, then polished a few lines at a time until nobody finds anything.', meters: [5, 5, 5], crew: { opencode: 3, claude: 16, codex: 5 }, eyes: 8, snap: true, split: 2, share: true, tiny: true, polish: 3, risky: true },
];
const levelOf = cfg => Math.max(0, LEVELS.findIndex(l => l.name === cfg.speed));
const HEAVY = { opencode: 1.0e9, claude: 0.35e9, codex: 0.25e9 }; // memory one worker needs, measured and rounded up
function roomFor(n, busy) { // always leave 2 GB for the rest of the PC. macOS counts almost nothing as free, so there it's half of all memory
  if (process.env.HIVE_FAKE) return true; if (process.platform !== 'darwin') return os.freemem() > HEAVY[n] + 2e9;
  return Object.entries(busy).reduce((a, [k, c]) => a + HEAVY[k] * c, HEAVY[n]) < os.totalmem() / 2;
}
const PIECE = obj({ status: { type: 'string', enum: ['done', 'failed', 'split'] }, summary: S, files: A(S), parts: A(obj({ title: S, files: A(S), do: S })) });
const SNAP = obj({ status: { type: 'string', enum: ['done', 'too_big'] }, summary: S, files: A(S) });
const norm = f => clean(f).replace(/\\/g, '/').replace(/^\.?\/+/, '');

// a worker's own copy of the project: only files, no link to any git history
class Copies {
  constructor(snaps) { this.snaps = snaps; this.base = path.join(WIN && process.env.LOCALAPPDATA || os.tmpdir(), 'hive', Buffer.from(snaps.root).toString('hex').slice(-24) + '-' + process.pid); this.n = 0; }
  make() {
    const id = ++this.n, dir = path.join(this.base, String(id)), index = path.join(this.snaps.dir, `copy-${process.pid}-${id}.idx`), base = this.snaps.run(['rev-parse', 'HEAD']).trim(), o = { index, tree: dir };
    fs.mkdirSync(dir, { recursive: true }); this.snaps.run(['read-tree', base], o); this.snaps.run(['checkout-index', '-a', '-f', '-u'], o);
    const links = []; for (const l of ['node_modules', '.venv']) { const from = path.join(this.snaps.root, l), to = path.join(dir, l); if (fs.existsSync(from)) { try { fs.symlinkSync(from, to, 'junction'); links.push(to); } catch {} } }
    return { dir, index, base, links, o };
  }
  unlink(c) { for (const l of c.links) { try { if (fs.lstatSync(l).isSymbolicLink()) fs.unlinkSync(l); } catch (e) { if (e.code !== 'ENOENT') c.keep = true; } } } // links first, so deleting the copy can never reach the real folder
  collect(c, title) { // → the saved step with this worker's changes, or null
    this.unlink(c); const g = (a) => this.snaps.run(a, c.o);
    for (const f of g(['ls-files', '-z', '--', 'HANDOFF.md', 'PROMPT.md', '*/PROMPT.md']).split('\0').filter(Boolean)) g(['checkout-index', '-f', '--', f]); // the hub keeps these
    g(['add', '-A']); const tree = g(['write-tree']).trim(); if (tree === this.snaps.run(['rev-parse', `${c.base}^{tree}`]).trim()) return null;
    return this.snaps.run(['commit-tree', tree, '-p', c.base, '-m', title]).trim();
  }
  drop(c) { this.unlink(c); try { fs.unlinkSync(c.index); } catch {} if (!c.keep) { try { fs.rmSync(c.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } }
  static sweep() { // copies left behind by a hive that was closed or crashed; links go first here too
    const root = path.join(WIN && process.env.LOCALAPPDATA || os.tmpdir(), 'hive'); let all = []; try { all = fs.readdirSync(root); } catch { return; }
    for (const d of all) {
      const pid = +/^[0-9a-f]+-(\d+)$/.exec(d)?.[1]; if (!pid || pid === process.pid) continue; try { process.kill(pid, 0); continue; } catch (e) { if (e.code !== 'ESRCH') continue; }
      let safe = true; for (const n of fs.readdirSync(path.join(root, d))) for (const l of ['node_modules', '.venv']) { const p = path.join(root, d, n, l); try { if (fs.lstatSync(p).isSymbolicLink()) fs.unlinkSync(p); } catch (e) { if (e.code !== 'ENOENT') safe = false; } }
      if (safe) { try { fs.rmSync(path.join(root, d), { recursive: true, force: true }); } catch {} }
    }
  }
}

class Swarm extends Night {
  constructor(root, cfg) { super(root, cfg); this.copies = new Copies(this.snaps); try { Copies.sweep(); } catch {}
    const s = this.s; if (s.quick) { try { this.snaps.take('half a quick change'); this.snaps.back(s.snap); } catch {} delete s.quick; s.mode = 'idle'; s.note = 'The last quick change was interrupted, so nothing has changed.'; s.end = 0; s.files = []; this.save(); }
  }
  get L() { return LEVELS[levelOf(this.cfg)]; }
  get fast() { return levelOf(this.cfg) > 0; }
  crew() { const L = this.L, c = {}; for (const [n, k] of Object.entries(L.crew)) if (this.usable(n)) c[n] = k; return Object.keys(c).length ? c : Object.fromEntries(Object.entries({ claude: 2, codex: 1, opencode: 2, ...L.spare }).filter(([n]) => this.usable(n))); }
  hands() { return !this.fast ? super.hands() : this.L.crew.claude ? ['claude', 'codex', 'opencode'] : ['opencode', 'codex', 'claude']; }
  stage(x) {
    const n = this.n; if (n.short && x === 'refine') x = 'build';
    if (x === '10x' && this.L.polish && !n.polished) { n.polished = true; n.lap = 0; return super.stage('polish'); }
    if (n.short && ['10x', 'break', 'speed'].includes(x)) { n.looked = true; x = 'final'; }
    super.stage(x);
  }
  go() { if (!this.s.quick) super.go(); } // a stopped quick change cleans up after itself, there's nothing to go on with
  async tenx(who) { return this.n.short ? false : super.tenx(who); }
  designNote() {
    if (!this.fast) return ''; const k = Object.values(this.crew()).reduce((a, b) => a + b, 0);
    return `\n\nThis one is built at speed: up to ${k} developers work at the same moment, each in their own copy, and none of them can see what the others are writing. So:
- Task 1 is done alone, first: the project files, installed packages, everything shared (types, constants, settings)${this.L.tiny ? ', and every other file with its complete list of functions as empty stubs' : ''}, and a check command that already passes.
- In the spec, give the exact exports and signatures of every file, so nobody has to wait for anybody.
- needs: only the numbers of tasks that must really be finished first. Task 1 always counts as finished.
- ${this.L.tiny ? 'Cut the rest into as many small tasks as makes sense, at most 60: about one function each, 10 to 40 lines, plus its test in a test file of its own. Several tasks may fill in different functions of the same file.' : 'No two tasks change the same file. Even-sized tasks finish soonest.'}`;
  }

  // ── the pool: pieces in, saved steps out ──
  // piece: { title, do, files, needs, kind: build | fix | polish | look }
  seat(p, busy) { // the least busy kind of worker with a free seat, the free ones first
    const crew = p.kind === 'look' ? this.eyes() : this.crew(); let best = null, low = 1;
    for (const n of ['opencode', 'claude', 'codex']) {
      const k = crew[n] || 0, b = busy[n] || 0; if (!k || b >= k || p.no?.includes(n) || (this.total(busy) && !roomFor(n, busy))) continue; // always leave 2 GB for the rest of the PC
      if (b / k < low) { low = b / k; best = n; }
    }
    return best;
  }
  total(b) { return Object.values(b).reduce((x, y) => x + y, 0); }
  eyes() { const k = this.L.eyes, c = {}; if (this.usable('claude')) c.claude = Math.ceil(k / 2); if (this.usable('codex')) c.codex = Math.ceil(k / 2); return Object.keys(c).length ? c : { opencode: 3 }; }
  async pool(work, label) {
    const P = work.map((w, i) => ({ needs: [], files: [], kind: 'build', depth: 0, ...w, id: i + 1, st: 'wait', tries: 0 })), jobs = new Map(), n = this.n, looking = work.every(w => w.kind === 'look');
    this.sw = { P, label, start: Date.now(), peak: 0 }; if (!looking && !n.steps?.length) { this.snaps.take('before the swarm'); n.steps = []; n.from = this.snaps.run(['rev-parse', 'HEAD']).trim(); } const steps = looking ? [] : n.steps; // kept in the saved state, so a stop loses nothing
    const settled = p => ['done', 'failed'].includes(p.st) && P.every(k => k.of !== p.id || settled(k));
    let fail = null, waits = 0;
    try {
      for (;;) {
        this.halted(); if (fail) throw fail; const busy = {}; for (const p of P) if (p.st === 'work') busy[p.who] = (busy[p.who] || 0) + 1;
        let open = 0;
        for (const p of P) {
          if (p.st !== 'wait') continue; open++;
          if (p.needs.some(i => P[i - 1] && !settled(P[i - 1])) || p.kind !== 'look' && (!this.L.share || p.alone) && P.some(q => q.st === 'work' && clash(p, q))) continue;
          const who = this.seat(p, busy); if (!who) continue; if (!await this.room(who)) continue; this.halted(); if (!this.usable(who)) continue;
          p.st = 'work'; p.who = who; p.start = Date.now(); busy[who] = (busy[who] || 0) + 1; this.sw.peak = Math.max(this.sw.peak, this.total(busy)); this.n && (this.n.peak = Math.max(this.n.peak || 0, this.sw.peak));
          jobs.set(p, this.piece(p, P, steps).catch(e => { fail ||= e; }).finally(() => { jobs.delete(p); for (const q of P) if (q.t && q.st === 'done' && settled(q)) q.t.ok = true; this.save(); }));
        }
        if (!jobs.size) {
          if (!open) break;
          const stuck = P.filter(p => p.st === 'wait'), someone = this.total(this.crew());
          if (someone && stuck.every(p => p.needs.some(i => P[i - 1] && !settled(P[i - 1])))) { for (const p of stuck) p.needs = []; continue; } // tasks that wait for each other
          if (someone && stuck.some(p => p.no?.length)) { for (const p of stuck) p.no = []; continue; }
          const b = NAMES.map(n => this.bench[n]?.until).filter(Boolean);
          if (!someone && (!b.length || waits++ > 60)) { this.s.mode = 'paused'; this.s.note = this.noAgents(); this.say('hive', this.s.note); this.emit('bell'); throw new Halt(); }
          this.activity.hive = 'waiting for a free agent'; await this.nap(b.length ? Math.min(600e3, Math.max(3000, Math.min(...b) - Date.now())) : 1000); delete this.activity.hive; continue;
        }
        this.emit('change'); await Promise.race([...jobs.values(), sleep(700)]);
      }
    } finally {
      for (const [k, r] of this.live) if (String(k).startsWith('w')) r.stop('stopped');
      await Promise.allSettled([...jobs.values()]); for (const n of NAMES) delete this.activity[n]; this.sw.end = Date.now();
    }
    return { P, steps };
  }
  async model(who) { // max runs on the small, quick models
    if (who === 'claude') return this.L.tiny ? 'haiku' : undefined; if (who !== 'codex') return undefined;
    const m = await codexModel(this.cfg); return this.L.tiny && this.cfg.agents.codex.model === 'auto' && codexModels?.[1] || m;
  }
  async piece(p, P, steps) {
    const look = p.kind === 'look', c = look ? null : this.copies.make(), who = p.who, tag = `#${p.id}`, n = this.n;
    const show = () => { const mine = P.filter(q => q.st === 'work' && q.who === who); this.activity[who] = mine.length > 1 ? `${mine.length} working` : line(p.title, 60); };
    try {
      this.out(who, `${tag} ${p.title}`, 'job'); show();
      const rules = (() => { try { return fs.readFileSync(path.join(this.root, 'PROMPT.md'), 'utf8'); } catch { return RULES; } })().replace(/^- One agent works at a time.*$/m, '- Many agents are working at the same moment, each in their own copy of the project. Don\'t start sub-agents or helpers.');
      const can = !look && this.L.split && p.depth < this.L.split && p.kind === 'build';
      const how = look ? '' : `\n\nFiles: ${p.files.join(', ') || 'as the design says'}. Change nothing else: others are changing other parts right now, and what they write may be missing or empty in your copy. Trust the design for what it will do. Don't install packages and don't run the whole check, the hub does that once everyone's work is together. Quick tests of your own part are fine.${can ? '\n\nOnly if this is really too big for one sitting: change nothing, answer with status "split" and 2 to 6 parts that can be done at the same time without touching the same lines, each with exact instructions. They go to helpers. Otherwise parts stays empty.' : ' parts stays empty.'}${p.again ? `\n\n${p.again}` : ''}`;
      const job = { schema: look ? REVIEW : PIECE, look, dir: c ? c.dir : this.root, hive: this.dir, log: path.join(this.dir, 'logs', 'swarm.log'), model: await this.model(who), effort: this.L.tiny ? (who === 'claude' ? '' : 'low') : undefined,
        prompt: `${clip(rules, 4000)}\n---\n${this.memory()}\n---\n# ${p.kind} ${tag}: ${p.title}\n\n${p.do}${how}\n` };
      const run = runAgent(who, job, this.cfg, a => this.out(who, `${tag} ${a}`)); this.live.set('w' + p.id, run); const r = await run.done; this.live.delete('w' + p.id); this.count(who, r.tokens);
      if (r.fault === 'stopped') { p.st = 'wait'; return this.out(who, `${tag} stopped`, 'bad'); }
      if (!r.ok || !r.data) {
        const msg = r.error || 'answered without the JSON'; this.out(who, `${tag} ${msg}`, 'bad'); p.st = 'wait';
        if (who === 'codex' && /model/i.test(msg) && /not (supported|available|found|exist)|access|does not exist/i.test(msg) && codexModels?.length > 1) { if (codexModels[0] === job.model || codexModels[1] === job.model) codexModels.splice(codexModels.indexOf(job.model), 1); return; }
        if (r.fault === 'limit') { if (!this.bench[who]) { const v = this.uses[who]?.v; this.hits = who === 'opencode' ? (this.hits || 0) + 1 : this.hits; this.bench[who] = { fault: 'limit', why: 'at its limit', until: who === 'opencode' ? Date.now() + Math.min(600e3, 20e3 * 2 ** Math.min(5, this.hits)) : v?.reset > Date.now() ? v.reset : Date.now() + 30 * 60e3 }; this.say(who, 'at the limit for now', 'hive'); } return; }
        if (['auth', 'missing'].includes(r.fault)) { if (!this.bench[who]) { this.benchIf(who, r); this.say(who, `${this.bench[who].why}: ${msg}`, 'hive'); } return; }
        (p.no ||= []).push(who); if (++p.tries >= 3) { p.st = 'failed'; this.out('hive', `${tag} given up: ${msg}`, 'bad'); } return;
      }
      if (who === 'opencode') this.hits = 0;
      const d = r.data, note = line(d.summary, 200) || 'done';
      if (look) { p.d = d; p.st = 'done'; return this.out(who, `${tag} ${list(d.issues).length ? `${d.issues.length} problem${d.issues.length > 1 ? 's' : ''}` : 'all good'}`, 'end'); }
      const parts = can && d.status === 'split' ? list(d.parts).filter(x => line(x?.do)).slice(0, 6) : [];
      if (parts.length > 1) {
        for (const x of parts) P.push({ title: line(x.title || x.do, 90), files: list(x.files).map(f => line(f, 160)), do: clip(x.do, 8000), needs: p.needs, kind: p.kind, depth: p.depth + 1, of: p.id, id: P.length + 1, st: 'wait', tries: 0 });
        p.st = 'done'; p.split = parts.length; this.out(who, `${tag} split into ${parts.length}`, 'end'); return this.say(who, `${tag} is too big, split into ${parts.length}`, 'hive');
      }
      const step = this.copies.collect(c, `${tag} ${line(p.title, 80)}`);
      if (d.status === 'failed' && !step) { this.out(who, `${tag} ${note}`, 'bad'); (p.no ||= []).push(who); p.st = ++p.tries >= 3 ? 'failed' : 'wait'; return; }
      if (!step) { p.st = 'done'; p.same = true; return this.out(who, `${tag} ${note}`, 'end'); }
      const now = this.snaps.join(step, `${tag} ${line(p.title, 80)}`);
      if (!now) { // someone else changed the same lines in the meantime
        this.sw.clashes = (this.sw.clashes || 0) + 1; if (p.kind === 'polish') { p.st = 'done'; p.same = true; p.lost = true; return this.out(who, `${tag} someone else changed this too, dropped`); }
        this.out(who, `${tag} someone else changed the same lines, once more`, 'bad'); p.alone = true; p.st = ++p.tries >= 4 ? 'failed' : 'wait';
        p.again = `You did this before, but someone else changed the same lines meanwhile. Your copy now has their work. Do yours again so both work. What you changed last time:\n${clip(this.snaps.run(['diff', '--no-color', c.base, step]), 6000)}`; return;
      }
      steps.push({ sha: now, p: { title: p.title, do: p.do } }); p.st = 'done'; p.lines = this.snaps.lines(c.base, step); if (!process.env.HIVE_FAKE) UUC.note(who, 0, p.lines); this.out(who, `${tag} ${note}`, 'end');
    } finally { if (p.st === 'work') p.st = 'wait'; if (c) this.copies.drop(c); delete this.activity[who]; const left = P.filter(q => q !== p && q.st === 'work' && q.who === who).length; if (left) this.activity[who] = left > 1 ? `${left} working` : 'working'; }
  }
  // everything is merged: does it still work, and if not, whose piece was it?
  async settle() {
    const n = this.n, { steps, from } = n; if (!steps.length) return []; let c = await this.test(); if (c.none) return []; if (c.ok) { n.green = true; return []; }
    this.snaps.take('all pieces together'); const end = this.snaps.run(['rev-parse', 'HEAD']).trim(); let guilty = null;
    if (n.green && steps.length > 1) {
      let lo = -1, hi = steps.length - 1, runs = 0; const at = async i => { this.snaps.back(i < 0 ? from : steps[i].sha); runs++; return (await this.test()).ok; };
      this.s.restore = end; this.save(); try { while (hi - lo > 1) { const m = (lo + hi) >> 1; this.hunt = `looking for the bad piece, ${hi - lo} left`; if (await at(m)) lo = m; else hi = m; } } finally { this.hunt = ''; if (this.s.restore) { this.snaps.back(end); delete this.s.restore; } }
      guilty = steps[hi]; this.say('hive', `found it: "${guilty.p.title}" broke the check (${runs} tries for ${steps.length} pieces)`);
    } else if (n.green) guilty = steps[0];
    const diff = guilty ? clip(this.snaps.run(['diff', '--no-color', `${guilty.sha}^`, guilty.sha]), 8000) : '';
    for (let k = 0; k < (guilty ? 2 : 4) && !c.ok; k++) {
      if (!await this.ask(this.hands(), { title: 'fix the failing check', schema: DONE, body: `${steps.length} pieces were written at the same time and put together. "${n.check}" now fails${c.why ? ` (${c.why})` : ''}. ${guilty ? `It broke with this piece: "${guilty.p.title}". What that piece changed:\n${diff}\n\n` : 'Look first at how the pieces fit together: names, signatures, imports. '}Find the real cause and fix it. End of its output:\n\n${c.out}` })) break;
      c = await this.test();
    }
    if (c.ok) { n.green = true; return []; }
    if (!guilty) { n.open.unshift({ file: '', problem: `the check "${n.check}" fails: ${line(c.out.slice(-400), 400)}`, fix: '', severity: 'high' }); return []; }
    // still broken: take that one piece out, keep everybody else's
    this.snaps.take('fixes that didn\'t work'); this.snaps.back(end); this.snaps.take('back to all pieces'); const out = this.snaps.without(guilty.sha); n.undone++;
    if (out && (await this.test()).ok) { this.say('hive', `took out: ${guilty.p.title}. The other ${steps.length - 1} pieces stay`); return [guilty.p]; }
    const i = steps.indexOf(guilty); this.snaps.back(i ? steps[i - 1].sha : from); this.snaps.take('last one that worked'); this.say('hive', `back to the last version that works, doing ${steps.length - i} piece${steps.length - i > 1 ? 's' : ''} again one by one`); return steps.slice(i).map(s => s.p);
  }
  async run_(work, label) { // the pool, the check, and what had to be taken out once more, one at a time
    const r = await this.pool(work, label); r.steps = [...r.steps]; const bad = await this.finish_(); r.again = bad.n; for (const p of r.P) if (bad.titles.has(p.title)) p.st = 'failed';
    this.handoff(); this.save(); return r;
  }
  async finish_() {
    const n = this.n, titles = new Set(); let k = 0; if (n.steps?.length) { const again = await this.settle(); n.redo = again; } n.steps = []; this.save();
    while (n.redo?.length) { const p = n.redo[0]; k++; if (!(await this.change(p.title, p.do)).ok) titles.add(p.title); n.redo.shift(); this.save(); } return { n: k, titles };
  }
  async before() { // stopped or closed halfway: check what was already merged first, unless more of it is still to come
    await super.before(); const n = this.n; if ((n.steps?.length || n.redo?.length) && !(n.stage === 'build' && this.fast && n.tasks.some(t => !t.ok) && !n.redo?.length)) await this.finish_();
  }

  // ── the stages, when there's more than one worker ──
  async do_design() { if (this.n.short && this.n.check && this.code().length) { const c = await this.test(); this.n.green = c.ok && !c.none; } return super.do_design(); }
  async do_build() {
    const n = this.n; while (n.tasks[n.i]?.ok) n.i++; if (!this.fast) return super.do_build();
    for (let q; (q = this.queue.shift());) if (q.text) n.tasks.push({ title: line(q.text, 90), files: [], do: q.text });
    if (n.i >= n.tasks.length) return this.stage('review');
    if (!n.i && !this.code().length) { // the first task lays the ground for everyone else
      const t = n.tasks[0]; this.say('hive', `1/${n.tasks.length} ${t.title}`); const r = await this.change(`task 1 of ${n.tasks.length}: ${t.title}`, `Write this completely, line by line:\n${t.do}\n\nFiles: ${t.files.join(', ') || 'as the design says'}. All the thinking is done; follow the design exactly. Many developers start from what you leave here.`);
      t.ok = true; n.done.push(`${t.title}${r.ok ? '' : ' (check not passing yet)'}`); n.i = 1; return;
    }
    const todo = n.tasks.map((t, i) => ({ t, i })).filter(x => !x.t.ok), at = new Map(todo.map((x, k) => [x.i + 1, k + 1]));
    this.say('hive', `${todo.length} pieces for ${this.total(this.crew())} workers`);
    const { P, again } = await this.run_(todo.map(({ t }) => ({ title: t.title, files: t.files, needs: list(t.needs).map(x => at.get(x)).filter(Boolean), do: `Write this completely, line by line:\n${t.do}\n\nAll the thinking is done; follow the design exactly.`, t })), 'build');
    for (const { t } of todo) { const p = P.find(p => p.t === t); const was = t.said; t.ok = t.said = true; if (!was) n.done.push(`${t.title}${p.st === 'failed' ? ' (NOT done)' : ''}`); if (p.st === 'failed') n.open.push({ file: t.files[0] || '', problem: `not built yet: ${t.title}`, fix: clip(t.do, 700), severity: 'high' }); }
    n.pieces = (n.pieces || 0) + P.length; this.say('hive', `${P.length} pieces in ${span(this.sw.end - this.sw.start)}, up to ${this.sw.peak} at once${again ? `, ${again} done again` : ''}`);
  }
  async fixAll(from) {
    const n = this.n; if (!this.fast || n.open.length < 2) return super.fixAll(from);
    const by = new Map(); for (const b of n.open) { const k = norm(b.file).split(':')[0] || '?'; by.set(k, [...(by.get(k) || []), b]); }
    if (by.size < 2) return super.fixAll(from);
    const { P } = await this.run_([...by].map(([f, b]) => ({ kind: 'fix', title: `${b.length} bug${b.length > 1 ? 's' : ''} in ${f === '?' ? 'the app' : f}`, files: f === '?' ? [] : [f], do: `${from} went through the code and found these. Fix every one, completely:\n${b.map((x, i) => `${i + 1}. ${x.file}: ${x.problem}${x.fix ? `\n   Fix: ${x.fix}` : ''}`).join('\n')}`, b })), 'fix');
    for (const p of P) if (p.b && p.st === 'done') n.fixed += p.b.length; n.open = []; this.handoff(); this.save();
  }
  share(files, k) { const out = Array.from({ length: Math.min(k, files.length) }, () => ({ f: [], n: 0 })); for (const f of files.map(f => ({ f, n: (() => { try { return fs.statSync(path.join(this.root, f)).size; } catch { return 0; } })() })).sort((a, b) => b.n - a.n)) { const s = out.reduce((a, b) => b.n < a.n ? b : a); s.f.push(f.f); s.n += f.n; } return out.map(x => x.f); }
  async do_review() {
    const n = this.n; if (!this.fast) return super.do_review();
    if (this.queue.length) return this.stage('build');
    if (n.open.length) await this.fixAll('The senior developers');
    if (n.round >= (n.short ? 1 : this.cfg.night.rounds) || n.clean >= 1) return this.stage('10x');
    const what = 'Look for bugs, missing or half-done features from the design, bad error handling and security holes. Report only real problems you can point at, most important first, at most 12, each with an exact fix someone can follow without thinking. If it\'s good, return no issues; don\'t invent any.';
    const files = this.code(), work = [{ kind: 'look', title: 'how the pieces fit together', do: `The parts of this app were written at the same time by people who couldn't see each other's work. Check only the seams: imports, names, signatures, data shapes, the same thing built twice, things nobody built. ${what}` }, ...this.share(files, this.L.eyes - 1).map(f => ({ kind: 'look', title: `review ${f.length > 1 ? `${f.length} files` : f[0]}`, do: `You're a senior developer reviewing this code. Read these files completely: ${f.join(', ')}. ${what}` }))];
    const { P } = await this.pool(work, 'review'); n.round++; n.open = P.flatMap(p => this.issues(p.d)).slice(0, 60); n.clean = n.open.length ? 0 : n.clean + 1;
    this.say('hive', n.open.length ? `round ${n.round}: ${n.open.length} things to fix` : `round ${n.round}: nothing left to complain about`);
  }
  async do_polish() { // max: a few lines each, again and again, until nobody finds anything
    const n = this.n, L = this.L; if (!L.polish || n.lap >= L.polish) return this.stage('10x'); n.lap++;
    const files = this.code().map(f => ({ f, l: rows(fs.readFileSync(path.join(this.root, f), 'utf8')) })).filter(x => x.l), size = Math.max(10, Math.ceil(files.reduce((a, x) => a + x.l, 0) / 48)), work = []; // at most about 48 a lap
    for (const { f, l } of files) for (let a = 1; a <= l; a += size) { let b = Math.min(l, a + size - 1); if (l - b < size / 2) b = l; work.push({ kind: 'polish', title: `${f}:${a}-${b}`, files: [f], do: `Lines ${a} to ${b} of ${f} are yours, nothing else. Read around them for context. Make them right: bugs, edge cases, clumsy or slow code, unclear names inside them. What they do for the rest of the app stays the same. If they're already good, change nothing.` }); if (b === l) break; }
    if (!work.length) return this.stage('10x'); this.say('hive', `lap ${n.lap}: ${work.length} pieces of about ${size} lines`);
    const { steps } = await this.run_(work, 'polish'); this.say('hive', steps.length ? `lap ${n.lap}: ${steps.length} got better` : `lap ${n.lap}: nobody found anything`); if (!steps.length) n.lap = L.polish;
  }
  async do_break() { // reading files can be done by several at once
    const n = this.n; if (!this.fast || n.open.length || !n.files.length || n.fi >= n.files.length) return super.do_break();
    const crew = this.crew(), eyes = this.eyes; this.eyes = () => crew;
    try { const { P } = await this.pool(n.files.slice(n.fi).map(f => ({ kind: 'look', title: `tear apart ${f}`, f, do: `This code is terrible and I don't know who wrote it. Go through ${f} line by line, every single line, and find what's wrong: wrong results, crashes, edge cases, races, leaks, dead code, things that are slower than they need to be. Follow the calls into other files when you need to. Give the line, what goes wrong with which input, and the exact fix.` })), 'break'); n.fi = n.files.length; for (const p of P) for (const x of this.issues(p.d)) n.found.push({ ...x, file: x.file || p.f }); } finally { this.eyes = eyes; }
  }

  // ── a small change to an app that's already there: one quick worker, no meetings ──
  async quick(text) {
    const s = this.s, plan = { name: path.basename(this.root), check: this.n?.check || s.check || '', short: true };
    if (!this.L.snap || !this.code().length) return this.begin(text, plan);
    s.mode = 'running'; s.goal = line(text, 600); s.note = ''; s.tasks = []; s.start = Date.now(); s.end = 0; s.snap = this.snaps.take(`before: ${line(text, 60)}`); s.snapGoal = s.goal; s.quick = true; this.say('user', s.goal, 'hive'); this.save();
    const over = (note, result) => { delete s.quick; try { this.snaps.take('after'); s.files = this.snaps.changed(s.snap); } catch { s.files = []; } delete this.activity.hive; s.mode = 'idle'; s.end = Date.now(); s.result = result; s.note = note; this.say('hive', note, 'user'); this.save(); this.emit('bell'); this.emit('finished'); const q = this.queue.shift(); if (q?.text) setImmediate(() => this.quick(q.text)); };
    try {
      let why = ''; const tried = [];
      for (const who of ['claude', 'codex', 'opencode']) {
        if (!this.usable(who) || !await this.room(who)) continue; tried.push(who); this.halted();
        const fire = async (title, body) => { this.out(who, title, 'job'); this.activity[who] = line(title, 60); const m = who === 'codex' ? (await codexModel(this.cfg), codexModels?.[1] || codexModel(this.cfg)) : who === 'claude' ? 'haiku' : undefined;
          const run = runAgent(who, { schema: SNAP, dir: this.root, hive: this.dir, log: path.join(this.dir, 'logs', 'swarm.log'), model: await m, effort: who === 'claude' ? '' : 'low', prompt: `You're one agent in an automatic pipeline. No person reads what you write: work with your tools, then output only the JSON. Stay in this folder. Don't commit, publish or install anything.\n---\nFiles:\n${this.tree(200)}\n---\n# ${title}\n\n${body}\n` }, this.cfg, a => { this.activity[who] = a; this.out(who, a); });
          this.live.set('snap', run); const r = await run.done; this.live.delete('snap'); delete this.activity[who]; this.count(who, r.tokens); delete this.uses[who]; if (r.ok && r.data) this.out(who, line(r.data.summary, 200) || 'done', 'end'); else this.out(who, r.error || 'no answer', 'bad'); return r; };
        const r = await fire('one quick change', `${clip(text, 8000)}\n\nFind the place yourself and do it now, in as few steps as you can. If it's really a big job (many files, a new feature with parts), change nothing and answer "too_big".`);
        if (r.fault === 'stopped') throw new Halt(); this.halted();
        if (!r.ok || !r.data) { why = r.error || 'no answer'; if (r.fault === 'limit') this.bench[who] = { fault: 'limit', why: 'at its limit', until: Date.now() + 30 * 60e3 }; else this.benchIf(who, r); this.snaps.take('unfinished'); this.snaps.back(s.snap); continue; }
        if (r.data.status === 'too_big') { this.snaps.back(s.snap); this.say(who, 'that\'s more than a quick change, getting the others', 'hive'); delete s.quick; return this.begin(text, plan); }
        this.snaps.take('written'); if (!process.env.HIVE_FAKE) UUC.note(who, 0, this.snaps.lines(s.snap));
        const t0 = Date.now() - s.start, sum = line(r.data.summary, 200), check = async () => { if (!plan.check || !this.n?.green) return { ok: true }; const c = await this.command(plan.check, 10 * 60e3); this.out('hive', c.ok ? 'check passes' : 'check fails', c.ok ? 'end' : 'bad'); return c; };
        let c = await check(); if (!c.ok) { await fire('fix the failing check', `You just did: ${line(text, 600)}\n"${plan.check}" now fails. Fix it. End of its output:\n\n${c.out}`); this.halted(); c = await check(); }
        if (!c.ok) { this.snaps.take('didn\'t work'); this.snaps.back(s.snap); return over(`Taken back after ${span(Date.now() - s.start)}: it broke the check.`, 'trouble'); }
        return over(`Done in ${span(t0)}: ${sum}`, 'ok');
      }
      if (tried.length) return over(`Nothing changed: ${why}`, 'trouble'); s.note = this.noAgents(); over(s.note, 'trouble');
    } catch (e) { for (const n of NAMES) delete this.activity[n]; if (this.closing) return; try { this.snaps.take('stopped'); this.snaps.back(s.snap); } catch {} over(e instanceof Halt ? 'Stopped. Nothing has changed.' : `Nothing changed: ${line(e.message, 160)}`, 'trouble'); }
  }
}

// ── the window: every agent in its own pane, one text box ───────────────────────
const rgb = h => `\x1b[38;2;${parseInt(h.slice(0, 2), 16)};${parseInt(h.slice(2, 4), 16)};${parseInt(h.slice(4, 6), 16)}m`;
const C = { hi: rgb('FAFAFA'), text: rgb('D4D4D8'), dim: rgb('80808A'), low: rgb('52525B'), line: rgb('3F3F46'), pink: rgb('DF8CA3'), b: '\x1b[1m', r: '\x1b[0m' };
const wide = c => { const p = c.codePointAt(0); return p >= 0x1100 && (p <= 0x115f || (p >= 0x2e80 && p <= 0xa4cf) || (p >= 0xac00 && p <= 0xd7a3) || (p >= 0xf900 && p <= 0xfaff) || (p >= 0xfe30 && p <= 0xfe6f) || (p >= 0xff00 && p <= 0xff60) || (p >= 0x1f300 && p <= 0x1faff)) ? 2 : /\p{M}|[\u200b-\u200f\ufe0f]/u.test(c) ? 0 : 1; };
const width = s => { let n = 0; for (const c of s.replace(/\x1b\[[0-9;]*m/g, '')) n += wide(c); return n; };
function fit(s, w) { // cut plain or coloured text to w columns
  const cut = width(s) > w; let out = '', n = 0;
  for (const m of s.matchAll(/\x1b\[[0-9;]*m|[^]/gu)) { const t = m[0]; if (t[0] === '\x1b') { out += t; continue; } const k = wide(t); if (cut && n + k > w - 1) return w > 0 ? out + '…' + C.r : ''; out += t; n += k; }
  return out;
}
const pad = (s, w) => { const f = fit(s, w); return f + ' '.repeat(Math.max(0, w - width(f))); };
function wrap(s, w) { const out = []; for (const para of s.split('\n')) { let l = ''; for (const word of para.split(' ')) { if (l && width(l) + 1 + width(word) > w) { out.push(l); l = word; } else l = l ? `${l} ${word}` : word; while (width(l) > w) { out.push([...l].slice(0, w).join('')); l = [...l].slice(w).join(''); } } out.push(l); } return out; }
const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const PANES = ['claude', 'codex', 'opencode', 'hive'];

class Board {
  constructor(cfg, root, first) {
    this.cfg = cfg; this.input = ''; this.cur = 0; this.past = []; this.at = 0; this.info = null; this.shown = []; this.tick = 0; this.zoom = null; this.known = {};
    for (const n of NAMES) this.known[n] = !!program(n, cfg);
    if (root) this.open(root); else this.hub = null;
    if (first) setImmediate(() => this.enter(first));
  }
  get all() { return this.cfg.mode === 'night'; }
  open(root) {
    if (Hub.busy(root)) throw new Error(`hive is already open in ${root}`);
    this.hub = new Swarm(root, this.cfg);
    this.hub.on('change', () => this.soon()); this.hub.on('bell', () => process.stdout.write('\x07'));
    remember(root); this.hub.readInbox(); this.lookUp();
  }
  async lookUp() { // models and limits for the pane titles; costs no tokens
    this.model = { claude: this.cfg.agents.claude.model, opencode: nvidiaKey() ? 'nemotron · free' : this.cfg.agents.opencode.model || '' }; this.soon();
    if (this.known.codex) this.model.codex = await codexModel(this.cfg); if (nvidiaKey()) this.model.opencode = (await pickFreeModel(this.cfg)).split('/').pop().replace(/-\d+b.*$/, '') + ' · free';
    for (const n of ['claude', 'codex']) if (this.known[n] && this.cfg.agents[n].on && this.hub) { const v = await usageOf(n, this.cfg); if (this.hub) (this.hub.used ??= {})[n] = v; this.soon(); }
    if (this.hub) { await this.hub.uuc.refresh({ ...this.hub.used }); this.soon(); }
  }
  run() {
    process.stdout.write('\x1b[?1049h\x1b[?2004h\x1b[?25l');
    process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('utf8');
    process.stdin.on('data', d => this.keys(d)); process.stdout.on('resize', () => { this.shown = []; this.draw(); });
    this.timer = setInterval(() => { this.tick++; if (this.thinking || this.slide !== undefined || (this.hub && ['running', 'planning'].includes(this.hub.s.mode))) this.draw(); }, 200);
    if (!this.hub) this.lookUp(); this.draw();
  }
  quit(code = 0) { this.leave(); this.hub?.close(); process.exit(code); }
  leave() { clearInterval(this.timer); if (this.left) return; this.left = true; try { process.stdout.write('\x1b[?2004l\x1b[?25h\x1b[0 q\x1b[?1049l\x1b]0;\x07'); process.stdin.setRawMode(false); } catch {} }
  soon() { if (this.wait) return; this.wait = setTimeout(() => { this.wait = null; this.draw(); }, 40); }

  // ── keys ──
  keys(d) {
    if (this.paste !== undefined || d.includes('\x1b[200~')) { // pasted text goes in as text, new lines and all
      this.paste = (this.paste ?? '') + d; const end = this.paste.indexOf('\x1b[201~'); if (end < 0) return;
      const all = this.paste, a = all.indexOf('\x1b[200~'); this.paste = undefined;
      if (a > 0) this.keys(all.slice(0, a)); this.type(all.slice(a + 6, end)); if (all.length > end + 6) this.keys(all.slice(end + 6)); return this.draw();
    }
    if (d.length > 3 && !d.includes('\x1b') && /[\r\n]./s.test(d)) { this.type(d.replace(/[\r\n]+$/, '')); return this.draw(); } // a paste without markers
    for (const m of d.matchAll(/\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Z]|\x1b|[^]/gu)) this.key(m[0]);
    this.draw();
  }
  type(t) { t = clean(t.replace(/\r\n?/g, '\n')).replace(/\s*\n\s*/g, ' ').replace(/\t/g, ' '); const c = [...this.input]; c.splice(this.cur, 0, ...t); this.input = c.join(''); this.cur += [...t].length; }
  key(k) {
    if (this.slide !== undefined && k !== '\x03') return this.slideKey(k);
    const c = [...this.input];
    if (k !== '\x03') this.leaving = false;
    switch (k) {
      case '\x03': {
        const busy = this.hub && ['running', 'planning'].includes(this.hub.s.mode);
        if (this.input) { this.input = ''; this.cur = 0; return; }
        if (!busy || this.leaving) return this.quit();
        this.leaving = true; this.info = ['Agents are still working. Ctrl+C again stops them and leaves; the job can go on next time.']; return;
      }
      case '\r': case '\n': return this.enter(this.input);
      case '\t': { const o = [null, ...PANES]; this.zoom = o[(o.indexOf(this.zoom) + 1) % o.length]; this.shown = []; return; }
      case '\x1b[Z': return this.toggle();
      case '\x13': this.slide = levelOf(this.cfg); this.info = null; return;
      case '\x1b':
        if (this.secret) { this.secret = false; this.input = ''; this.cur = 0; } else if (this.input) { this.input = ''; this.cur = 0; } else if (this.info || this.confirm) { this.info = null; this.confirm = null; } else if (this.thinking) this.thinking = null; else if (this.zoom) { this.zoom = null; this.shown = []; } else this.hub?.cancel(); return;
      case '\x7f': case '\b': if (this.cur) { c.splice(--this.cur, 1); this.input = c.join(''); } return;
      case '\x1b[3~': c.splice(this.cur, 1); this.input = c.join(''); return;
      case '\x15': this.input = c.slice(this.cur).join(''); this.cur = 0; return;
      case '\x17': { let i = this.cur; while (i && c[i - 1] === ' ') i--; while (i && c[i - 1] !== ' ') i--; c.splice(i, this.cur - i); this.input = c.join(''); this.cur = i; return; }
      case '\x0c': this.shown = []; return;
      case '\x1b[D': case '\x1bOD': this.cur = Math.max(0, this.cur - 1); return;
      case '\x1b[C': case '\x1bOC': this.cur = Math.min(c.length, this.cur + 1); return;
      case '\x1b[H': case '\x1bOH': case '\x01': this.cur = 0; return;
      case '\x1b[F': case '\x1bOF': case '\x05': this.cur = c.length; return;
      case '\x1b[A': case '\x1bOA': case '\x1b[B': case '\x1bOB': {
        const n = this.at + (/A$/.test(k) ? -1 : 1); if (this.secret || n < 0 || n > this.past.length) return;
        this.at = n; this.input = this.past[n] || ''; this.cur = [...this.input].length; return;
      }
    }
    if (k >= ' ' && k[0] !== '\x1b') { c.splice(this.cur, 0, k); this.input = c.join(''); this.cur++; }
  }
  // ── the speed slider ──
  slideKey(k) {
    const top = LEVELS.length - 1;
    if (/^(\x1b\[|\x1bO)D$|^[h-]$/.test(k)) this.slide = Math.max(0, this.slide - 1);
    else if (/^(\x1b\[|\x1bO)C$|^[l+=]$/.test(k)) this.slide = Math.min(top, this.slide + 1);
    else if (/^[1-5]$/.test(k)) this.slide = k - 1;
    else if (k === '\r' || k === '\n') { this.setSpeed(LEVELS[this.slide].name); this.slide = undefined; }
    else if (k === '\x1b' || k === '\x13') this.slide = undefined;
  }
  setSpeed(name) {
    const l = LEVELS.find(x => x.name === name); if (!l) throw new Error(`speeds: ${LEVELS.map(x => x.name).join(', ')}`);
    this.cfg.speed = name; const f = path.join(CONF_DIR, 'config.json'), c = readJson(f) || {}; c.speed = name; try { write(f, c); } catch {}
    this.info = [`Speed: ${name}. ${l.does}`]; if (this.hub?.s.mode === 'running') this.info.push('It counts from the next step on.');
  }
  welcome(w, h) { // nothing open yet: who's here, and where you left off
    const o = [], P = C.pink, L = C.line, D = C.low, mid = t => ' '.repeat(Math.max(0, (w - width(t)) >> 1)) + t + C.r;
    const hex = [`${L}⬡   ⬡`, `${L}⬡   ${P}⬢   ${L}⬡`, `${L}⬡   ⬡`];
    const word = [`${C.hi}█ █ █ █ █ █▀▀`, `${C.hi}█▀█ █ ▀▄▀ ██▄`], ready = n => this.known[n] && this.cfg.agents[n].on, r = this.recents ??= recent();
    const team = NAMES.map(n => `${ready(n) ? P + '●' : D + '○'}${C.r} ${ready(n) ? C.text : D}${LABEL[n]}${this.model?.[n] && ready(n) ? ` ${D}${this.model[n]}` : ready(n) ? '' : ` ${D}${this.cfg.agents[n].on ? 'not installed' : 'off'}`}`).join('    ');
    if (h >= 17) o.push(...hex.map(mid), ''); if (h >= 9) o.push(...word.map(mid), '');
    o.push(mid(`${C.dim}All your coding agents in one window.`), '', mid(fit(team, w)));
    if (this.known.opencode && this.cfg.agents.opencode.on && !nvidiaKey() && !this.cfg.agents.opencode.model) o.push(mid(`${D}the intern works for free once you add an NVIDIA key: ${C.dim}/key`));
    if (r.length && h - o.length > 3) { const n = Math.min(r.length, h - o.length - 2), k = Math.max(...r.slice(0, n).map(x => width(x.name))); o.push(''); for (const [i, x] of r.slice(0, n).entries()) o.push(mid(fit(`${P}/open ${i + 1}${C.r}  ${C.text}${pad(x.name, Math.min(k, 40))}${C.r}  ${D}${pad(x.how, 12)}  ${ago(Date.now() - x.t)} ago`, w))); }
    const top = Math.max(0, (h - o.length) >> 1); return [...Array(top).fill(''), ...o].slice(0, h).concat(Array(Math.max(0, h - top - o.length)).fill(''));
  }
  slider(w) {
    const at = this.slide, L = LEVELS[at], n = LEVELS.length, W = Math.max(28, Math.min(w - 4, 72)), stop = i => Math.round(i * (W - 1) / (n - 1)), end = stop(at), o = [];
    const mix = t => { const a = [82, 82, 91], b = [223, 140, 163]; return `\x1b[38;2;${a.map((x, i) => Math.round(x + (b[i] - x) * Math.min(1, Math.max(0, t)))).join(';')}m`; };
    let names = ''; LEVELS.forEach((l, i) => { const c = i === at ? C.hi + C.b : C.low, x = Math.min(W - l.name.length, Math.max(0, stop(i) - (i === n - 1 ? l.name.length - 1 : i ? l.name.length >> 1 : 0))); names += ' '.repeat(Math.max(1, x - width(names))).slice(i ? 0 : 1) + c + l.name + C.r; });
    let bar = ''; for (let x = 0; x < W; x++) {
      const wave = at === n - 1 ? 0.55 + 0.45 * Math.sin(x / 4 - this.tick * 0.9) : at === n - 2 ? 0.75 + 0.25 * Math.sin(x / 6 - this.tick * 0.5) : 1; // it starts to move at the fast end
      bar += x === end ? `${C.hi}●` : x < end ? `${mix((0.25 + 0.75 * x / W) * wave)}━` : LEVELS.some((_, i) => stop(i) === x) ? `${C.low}•` : `${C.line}─`;
    }
    const meter = (t, v) => `${C.dim}${t} ${mix(v / 4)}${'▰'.repeat(v)}${C.line}${'▱'.repeat(5 - v)}${C.r}`;
    o.push('', ` ${names}`, ` ${bar}${C.r}`, '', ` ${['speed', 'usage', 'risk'].map((t, i) => meter(t, L.meters[i])).join('   ')}`); for (const l of wrap(L.does, w - 2)) o.push(` ${C.text}${l}${C.r}`);
    if (L.risky) for (const l of wrap('Risky, and it burns through your limits. More hands at once means more that doesn\'t fit together: hive finds the bad piece itself, but not every bug shows up in the tests.', w - 2)) o.push(` ${C.pink}${l}${C.r}`);
    o.push(` ${C.low}← → moves it · Enter keeps it · Esc leaves it as it was${C.r}`); return o;
  }
  dash(text) { // quick, with more than one worker: no questions, it just starts
    if (!which('git')) throw new Error('more than one worker needs git: winget install Git.Git');
    if (!NAMES.some(n => this.known[n] && this.cfg.agents[n].on)) throw new Error('no agent is installed: hive doctor');
    if (!this.hub) this.open(newProject(guessName(text), this.cfg)); this.hub.quick(text);
  }
  toggle() {
    this.cfg.mode = this.all ? 'quick' : 'night'; const f = path.join(CONF_DIR, 'config.json'), c = readJson(f) || {}; c.mode = this.cfg.mode; try { write(f, c); } catch {}
    this.info = [this.all ? 'All night: Claude and Codex design and review, the free intern builds, for hours, by itself.' : levelOf(this.cfg) ? 'Quick: it starts at once and stops when the job is done.' : 'Quick: a plan of a few tasks, done in minutes.'];
  }
  enter(text) {
    text = text.trim(); this.input = ''; this.cur = 0;
    if (this.secret) { this.secret = false; if (text) this.takeKey(text); return this.draw(); }
    if (text) { this.past.push(text); this.at = this.past.length; }
    try { this.act(text); } catch (e) { this.info = [e.message]; }
    this.draw();
  }
  async takeKey(k) {
    this.info = ['Trying the key…']; this.draw(); keyCache = k;
    const r = await brain(`Answer with exactly this JSON: {"ok": true}`, this.cfg);
    if (r.ok) { this.info = [`The key works (${r.model || 'ok'}). It's saved, ${saveKey(k)}.`]; this.lookUp(); } else { keyCache = undefined; this.info = [`That key didn't work: ${r.error}`]; }
    this.draw();
  }
  act(text) {
    if (this.confirm) { const f = this.confirm; this.confirm = null; this.info = null; if (!text) return f(); }
    if (text.startsWith('/')) return this.command(...text.slice(1).split(/\s+/));
    this.info = null; const s = this.hub?.s;
    if (!text) { if (s && ['approve', 'paused'].includes(s.mode)) this.hub.go(); return; }
    if (this.thinking) return;
    if (!this.all && levelOf(this.cfg) && (!s || s.mode === 'idle')) return this.dash(text);
    if (s && (s.mode !== 'idle' || !this.all)) return this.hub.message(text);
    if (this.all) return this.night(text);
    this.thinking = 'picking a name'; // no project yet: the free brain names it
    structure(text, this.cfg, '(empty)', () => !this.thinking).then(p => { if (!this.thinking) return; this.thinking = null; try { this.open(newProject(p.name, this.cfg)); this.hub.message(text); } catch (e) { this.info = [e.message]; } this.draw(); });
  }
  night(text) { // one Enter, then nobody is needed until it's done
    if (!which('git')) throw new Error('the night shift needs git, so it can take back changes that don\'t work');
    const lv = LEVELS[levelOf(this.cfg)], slow = !levelOf(this.cfg);
    if (slow && (!this.known.opencode || !this.cfg.agents.opencode.on)) throw new Error('the intern isn\'t here: install OpenCode with  npm install -g opencode-ai  and start hive again');
    if (slow && !nvidiaKey() && !this.cfg.agents.opencode.model && !process.env.HIVE_FAKE) throw new Error('the intern needs a free NVIDIA key: type /key');
    const N = this.cfg.night;
    this.info = [`All night: "${line(text, 160)}"`, `Up to ${N.hours} hours, in ${this.hub ? this.hub.root : 'a new project folder'}. Claude and Codex rest at ${N.limit}% of their limits; the intern never does.`, ...(slow ? [] : [`Speed: ${lv.name}. ${lv.does}${lv.risky ? ' Risky, and it burns through your limits.' : ''}`]), 'Agents run commands in that folder without asking you. Enter starts it · Esc doesn\'t'];
    this.confirm = () => {
      this.thinking = 'working out the project';
      structure(text, this.cfg, this.hub ? this.hub.tree() : '(empty)', () => !this.thinking).then(p => {
        if (!this.thinking) return; this.thinking = null;
        try { if (!this.hub) this.open(newProject(p.name, this.cfg)); if (p.error) this.hub.say('hive', `the free brain didn't answer (${p.error}), Claude decides the structure`); else { this.hub.out('hive', `structure by ${(p.by || 'hive').toUpperCase()}: ${line(p.stack, 100)}`); } this.hub.begin(text, p); } catch (e) { this.info = [e.message]; }
        this.draw();
      });
    };
  }
  command(cmd, ...rest) {
    const h = this.hub;
    switch (cmd) {
      case 'q': case 'quit': case 'exit': return this.quit();
      case 'night': if (!this.all) this.toggle(); return;
      case 'quick': if (this.all) this.toggle(); return;
      case 'open': {
        if (h && ['running', 'planning'].includes(h.s.mode)) throw new Error('stop the job first (/stop)'); const r = recent(); if (!r.length) throw new Error('no projects yet');
        const to = /^\d+$/.test(rest[0] || '') ? r[rest[0] - 1] : r.find(x => x.name.toLowerCase().includes(rest.join(' ').toLowerCase())) ; if (!rest.length || !to) { this.info = r.map((x, i) => `${i + 1}  ${x.name} · ${x.how} · ${ago(Date.now() - x.t)} ago`).concat('/open 1'); return; }
        h?.close(); this.hub = null; this.shown = []; return this.open(to.p);
      }
      case 'speed': if (rest[0]) this.setSpeed(rest[0].toLowerCase()); else this.slide = levelOf(this.cfg); return;
      case 'key': this.secret = true; this.info = ['Paste your NVIDIA key (build.nvidia.com → Settings → API Keys). It stays hidden. Esc forgets it.']; return;
      case 'new': if (h && ['running', 'planning'].includes(h.s.mode)) throw new Error('stop the job first (/stop)'); { const dir = rest.length ? newProject(rest.join(' '), this.cfg) : null; h?.close(); this.hub = null; this.shown = []; if (dir) this.open(dir); } return;
      case 'agents': {
        const n = { intern: 'opencode' }[rest[0]] || rest[0], v = rest[1];
        if (NAMES.includes(n) && ['on', 'off'].includes(v)) {
          this.cfg.agents[n].on = v === 'on'; this.known[n] = !!program(n, this.cfg); if (h) { delete h.bench[n]; h.has[n] = this.known[n]; }
          const f = path.join(CONF_DIR, 'config.json'), c = readJson(f) || {}; c.agents = { ...c.agents, [n]: { ...c.agents?.[n], on: v === 'on' } }; write(f, c);
        }
        this.info = NAMES.map(x => `${pad(LABEL[x], 10)}${!this.cfg.agents[x].on ? 'off' : !this.known[x] ? 'not installed' : h?.bench[x]?.why || 'ready'}`).concat('/agents codex off · /agents codex on (also retries one that hit its limit)'); return;
      }
      case 'uuc': { if (!h) throw new Error('open a project first, or type  hive uuc  in the terminal'); this.info = ['Counting…']; h.uuc.refresh().then(() => { this.info = uucTable(h.uuc); this.draw(); }); return; }
      case 'help': case '': this.info = [
        'Type what you want. Shift+Tab switches between quick (minutes) and all night (hours, by itself).',
        'Ctrl+S opens the speed slider: from one careful agent to a swarm.',
        'Tab shows one agent big, then the next. Esc goes back.',
        '/stop pause · Enter go on · /undo files back to before the job · /show T2 one task (quick)',
        '/uuc how much work everyone has left · /key your free NVIDIA key · /agents who works · /new [name] another project · /open a recent one · /quit']; return;
    }
    if (!h) throw new Error('say what you want to make first, or /help');
    switch (cmd) {
      case 'stop': return h.stop();
      case 'go': return h.go();
      case 'undo': { const f = h.undoInfo(); if (!f.length) { this.info = ['Nothing has changed since then.']; return; } this.info = [`This puts ${f.length} file${f.length > 1 ? 's' : ''} back to how they were before "${line(h.s.snapGoal, 60)}":`, '  ' + f.slice(0, 8).join(', ') + (f.length > 8 ? ' …' : ''), 'Enter does it · Esc leaves them']; this.confirm = () => h.undo(); return; }
      case 'show': {
        const t = h.task(String(rest[0] || '').toUpperCase()); if (!t) throw new Error('which one? /show T2');
        this.info = [`${t.id} · ${t.title} · ${LABEL[t.by || t.agent]} · ${t.status}`, t.summary || '', t.changed?.length ? `files: ${t.changed.join(', ')}` : '', '', ...clip(t.do, 1500).split('\n'), '', `everything it did: ${path.join(h.dir, 'logs', t.id + '.log')}`].filter((x, i, a) => x || a[i - 1]); return;
      }
    }
    throw new Error(`no /${cmd} here · /help`);
  }

  // ── drawing ──
  box(name, w, h) { // one pane, drawn like a little terminal of its own
    const hub = this.hub, s = hub?.s, act = hub?.activity[name], live = !!act || (name === 'hive' && this.thinking), spin = SPIN[this.tick % 10], edge = live ? C.low : C.line, I = w - 4;
    let right = '', sub = '';
    if (name === 'hive') { sub = s ? { idle: '', planning: 'planning', approve: 'your turn', ask: 'a question', running: 'working', paused: 'paused' }[s.mode] : ''; right = s && (s.night && s.night.stage !== 'end' ? span(hub.worked?.() || 0) : s.mode === 'running' && s.start ? span(Date.now() - s.start) : ''); }
    else {
      sub = !this.cfg.agents[name].on ? 'off' : !this.known[name] ? 'not installed' : hub?.bench[name]?.why || this.model?.[name] || '';
      const u = hub?.used?.[name], tok = s?.tokens[name], x = hub?.uuc.now?.[name]; right = name === 'opencode' ? '∞ UUC' : [x && x.left !== null ? `${x.sure ? '' : '~'}${kilo(about(x.left))} UUC` : tok ? kilo(tok) + ' tok' : '', u ? `${Math.round(100 - u.percent)}% left` : ''].filter(Boolean).join(' · ');
    }
    const t = ` ${live ? C.pink + spin : (this.known[name] || name === 'hive') && !hub?.bench[name] ? C.dim + '●' : C.low + '○'}${C.r} ${live ? C.hi + C.b : C.text}${LABEL[name]}${C.r}${sub ? ` ${C.dim}${fit(sub, Math.max(4, w - 15 - width(LABEL[name]) - width(right)))}${C.r}` : ''} `, e = right ? ` ${C.dim}${right}${C.r} ` : '';
    const out = [`${edge}╭─${C.r}${t}${edge}${'─'.repeat(Math.max(0, w - 4 - width(t) - width(e)))}${C.r}${e}${edge}─╮${C.r}`];
    let body = name === 'hive' ? this.hivePane(I, h - 2) : list(hub?.panes[name]).slice(-(h - 2)).map(l => l.kind === 'job' ? `${C.pink}▸${C.r} ${C.hi}${l.text}${l.now ? `${C.low}  ${l.now}` : ''}` : l.kind === 'end' ? `${C.dim}✓ ${C.text}${l.took > 999 && I > 30 ? pad(l.text + (l.now ? `${C.dim}  ${l.now}` : ''), I - 11) + C.low + span(l.took).padStart(9) : l.text + (l.now ? `${C.dim}  ${l.now}` : '')}` : l.kind === 'bad' ? `${C.pink}✗${C.r} ${C.text}${l.text}${l.now ? `${C.dim}  ${l.now}` : ''}` : `${C.low}  ${l.text}`);
    if (!body.length && name !== 'hive') body = [`${C.low}${{ claude: 'Senior developer: designs, reviews, decides.', codex: 'Senior developer: reviews and argues with Claude.', opencode: 'The intern: writes every line, all night, for free.' }[name]}`];
    if (!body.length) body = [`${C.low}The hub: no AI, no tokens. Hands out the work, merges it, runs the tests.`];
    body = body.slice(-(h - 2));
    for (let i = 0; i < h - 2; i++) out.push(`${edge}│${C.r} ${pad(body[i] || '', I)}${C.r} ${edge}│${C.r}`);
    const u = name !== 'hive' && hub?.used?.[name], g = Math.min(20, w - 16); let foot = '';
    if (u && g >= 8) { const lim = this.cfg.night.limit, full = Math.round((100 - u.percent) / 100 * g), stop = Math.round((100 - lim) / 100 * g); for (let i = 0; i < g; i++) foot += (i < full ? (i < stop ? C.low : u.percent >= lim - 10 ? C.pink : C.dim) : C.line) + '━'; foot = ` ${foot}${C.r} `; } // what's left of the limit
    out.push(`${edge}╰${'─'.repeat(Math.max(0, w - 3 - width(foot)))}${C.r}${foot}${edge}─╯${C.r}`); return out;
  }
  hivePane(w, h) {
    const hub = this.hub, s = hub?.s, o = [], spin = SPIN[this.tick % 10]; if (!hub) return this.thinking ? [`${C.pink}${spin}${C.r} ${C.text}${this.thinking}`] : [`${C.low}The hub: no AI, no tokens. Passes the work around.`];
    if (hub.activity.hive) o.push(`${C.pink}${spin}${C.r} ${C.text}${hub.activity.hive}`);
    const sw = hub.sw; if (sw && !sw.end && s.mode === 'running') { // the swarm: one square per piece
      const st = p => p.st === 'work' ? 0 : p.st === 'wait' ? 1 : p.st === 'failed' ? 2 : 3, k = [0, 0, 0, 0]; for (const p of sw.P) k[st(p)]++;
      o.push(`${C.hi}${C.b}${k[3]}${C.r}${C.dim}/${sw.P.length} ${sw.label} · ${C.pink}${k[0]} working${C.dim}${k[1] ? ` · ${k[1]} waiting` : ''}${k[2] ? ` · ${k[2]} given up` : ''} · ${span(Date.now() - sw.start)}${C.r}`);
      const per = Math.max(4, w >> 1), most = Math.max(1, Math.min(4, h - 5)) * per; let l = '';
      sw.P.slice(0, most).forEach((p, i) => { const c = st(p); l += (c === 0 ? ((this.tick + p.id) % 4 < 2 ? C.pink : C.dim) + '■' : c === 1 ? C.line + '■' : c === 2 ? C.pink + '✗' : (p.split ? C.low + '◆' : C.text + '■')) + ' '; if ((i + 1) % per === 0) { o.push(l + C.r); l = ''; } }); if (l) o.push(l + C.r);
      if (h - o.length > 1) o.push('');
    }
    if (!(s.night && s.night.stage !== 'end') && s.tasks.length && (s.mode !== 'idle' || (s.end && s.tasks.some(t => t.status === 'done')))) {
      const max = Math.max(2, Math.min(s.tasks.length, h - 3)); let from = 0;
      if (s.tasks.length > max) { const i = s.tasks.findIndex(t => ['running', 'ready', 'waiting'].includes(t.status)); from = Math.max(0, Math.min((i < 0 ? s.tasks.length : i) - 1, s.tasks.length - max)); }
      for (const t of s.tasks.slice(from, from + max)) {
        const run = t.status === 'running', [ic, co] = { done: ['✓', C.dim], running: [spin, C.pink], ready: ['○', C.low], waiting: ['?', C.pink], failed: ['✗', C.pink], skipped: ['–', C.low], dropped: ['–', C.low] }[t.status];
        const wait = t.status === 'ready' ? t.needs.filter(n => hub.task(n)?.status !== 'done') : [];
        o.push(`${co}${ic}${C.r} ${C.low}${pad(t.id, 4)}${C.r}${pad((run ? C.hi : t.status === 'done' ? C.dim : C.text) + t.title, Math.max(8, w - 28))}${C.r} ${C.dim}${pad(LABEL[t.by || t.agent], 9)}${C.low}${(run ? span(Date.now() - t.start) : wait.length ? `after ${wait[0]}` : t.status === 'done' && t.end ? span(t.end - t.start) : t.status === 'waiting' ? 'asking' : '').padStart(11).slice(-11)}`);
      }
      if (s.check && s.mode === 'approve') o.push(`${C.low}then runs: ${C.text}${s.check}`);
    }
    const left = h - o.length, k = Math.min(17, w >> 2), feed = [];
    if (left > 0) for (const m of hub.feed.slice(-left)) { const who = m.to ? `${LABEL[m.from] || m.from} → ${m.to === 'all' ? 'all' : LABEL[m.to] || m.to}` : LABEL[m.from] || m.from, own = m.from === 'hive' && !m.to; wrap(m.text, w - k - 1).slice(0, 3).forEach((l, i) => feed.push(`${own ? C.low : C.dim}${pad(i ? '' : who, k)}${C.r} ${own ? C.dim : C.text}${l}`)); }
    o.push(...feed.slice(-Math.max(0, left)).slice(left > 0 ? 0 : feed.length));
    return o;
  }
  stages(w) { // where the night shift is
    const n = this.hub.s.night, ST = n.short ? ['design', 'build', 'review', ...(n.polished ? ['polish'] : []), 'final'] : n.polished ? STAGES.flatMap(x => x === '10x' ? ['polish', x] : [x]) : STAGES, at = ST.indexOf(n.stage === 'end' ? 'x' : n.stage), many = this.hub.sw && !this.hub.sw.end;
    const more = many ? '' : { polish: ` ${n.lap}`, build: ` ${Math.min(n.i + 1, n.tasks.length)}/${n.tasks.length}`, review: ` ${Math.min(n.round + 1, this.cfg.night.rounds)}`, break: ` ${n.fi}/${n.files.length || '?'}`, speed: ` ${n.sf}/${n.sfiles?.length || '?'}` }[n.stage] || '';
    return fit(ST.map((x, i) => at < 0 || i < at ? `${C.dim}✓ ${x}` : i === at ? `${C.pink}● ${C.hi}${C.b}${x}${more}${C.r}` : `${C.low}${x}`).join(`${C.line} ─ `) + C.r, w);
  }
  draw() {
    if (this.left) return;
    const W = Math.max(40, process.stdout.columns || 100), H = Math.max(12, process.stdout.rows || 30), w = W - 2, h = this.hub, s = h?.s, o = [], night = s?.night && (s.night.stage !== 'end' || s.mode === 'idle' && s.end);
    const tot = h?.uuc.now?.total, uu = tot === null || tot === undefined ? '' : `${C.dim}total ${C.hi}${C.b}${kilo(about(tot))}${C.r}${C.pink} UUC${C.dim} left`;
    o.push(pad(`${C.pink}⬢${C.r} ${C.hi}${C.b}hive${C.r}  ${C.dim}${h ? h.root : 'no project yet'}${C.r}`, w - width(uu)) + uu + C.r); if (night) o.push(this.stages(w));
    const foot = [], ask = (q, help) => { for (const l of wrap(q, w - 2)) foot.push(`${C.hi}${l}${C.r}`); foot.push(`${C.dim}${help}${C.r}`); };
    if (this.slide !== undefined) foot.push(...this.slider(w));
    else if (this.info) for (const l of this.info.flatMap(x => wrap(x, w)).slice(0, Math.max(3, H - 14))) foot.push(`${C.text}${l}${C.r}`);
    else if (this.thinking) foot.push(`${C.pink}${SPIN[this.tick % 10]}${C.r} ${C.dim}${this.thinking} · Esc stops it${C.r}`);
    else if (!h) ask('What do you want to make?', 'plain words are fine · /help');
    else if (s.mode === 'approve') ask(s.note || 'Start this plan?', 'Enter starts it · type to change the plan · Esc drops it');
    else if (s.mode === 'ask') ask(s.ask, `${s.askTask ? LABEL[h.task(s.askTask)?.by] || 'an agent' : 'Claude'} is waiting for your answer`);
    else if (s.mode === 'paused') ask(s.note || 'Paused.', 'Enter goes on · Esc drops it');
    else if (s.mode === 'planning') foot.push(`${C.dim}planning · Esc stops it${C.r}`);
    else if (s.mode === 'running') foot.push(`${C.dim}${night ? 'goes on by itself, you can leave it · ' : ''}/stop pauses · Tab shows one agent big${C.r}`);
    else if (s.note) { if (s.end && s.result === 'ok' && s.night?.run && s.night.stage === 'end') foot.push(`${C.dim}Start it with  ${C.pink}${s.night.run}${C.r}`); ask(s.note, `${s.end ? `${list(s.files).length} files changed · /undo puts them back · ` : ''}what next?`); }
    else foot.push(`${C.dim}What do you want to do here? · /help${C.r}`);
    const all = H - o.length - 2; if (foot.length > all - 5) { for (let i = foot.length; i-- && foot.length > all - 5;) if (!foot[i].trim()) foot.splice(i, 1); foot.length = Math.min(foot.length, Math.max(1, all)); } // a tiny window: the text box always stays
    const M = all - foot.length; // rows for the panes
    const one = this.zoom || (M < 12 ? PANES.find(p => h?.activity[p]) || 'hive' : null);
    if (M < 3) o.push(...Array(Math.max(0, M)).fill(''));
    else if (!h && !this.zoom && !this.thinking) o.push(...this.welcome(w, M));
    else if (one) o.push(...this.box(one, w, M));
    else if (W >= 90) {
      const a = Math.floor(w / 2), b = w - a, top = Math.floor(M / 2);
      for (const [l, r, k] of [['claude', 'codex', top], ['opencode', 'hive', M - top]]) { const x = this.box(l, a, k), y = this.box(r, b, k); x.forEach((q, i) => o.push(q + y[i])); }
    } else { const k = Math.floor(M / 4); PANES.forEach((p, i) => o.push(...this.box(p, w, i === 3 ? M - k * 3 : k))); }
    const lv = levelOf(this.cfg), tag = `${C.pink}${'▰'.repeat(lv + 1)}${C.line}${'▱'.repeat(4 - lv)} ${lv ? C.pink : C.dim}${LEVELS[lv].name}${C.low} · ctrl+s   ${this.all ? C.pink + 'all night' : C.dim + 'quick'}${C.low} · shift+tab`, tl = width(tag);
    o.push(...foot, `${C.line}${'─'.repeat(Math.max(0, w - tl - 3))} ${tag}${C.line} ─${C.r}`);
    const chars = this.secret ? [...'•'.repeat([...this.input].length)] : [...this.input], room = w - 3; let off = 0; while (width(chars.slice(off, this.cur).join('')) > room) off++;
    const before = chars.slice(off, this.cur).join(''), after = fit(chars.slice(this.cur + 1).join(''), Math.max(0, room - width(before) - 1));
    o.push(`${C.pink}❯${C.r} ${C.hi}${before}\x1b[7m${chars[this.cur] ?? ' '}\x1b[27m${after}${C.r}`);
    let out = `\x1b[?2026h\x1b]0;hive${s && s.mode !== 'idle' ? ' · ' + (night ? s.night.stage : s.mode) : ''}\x07`; // redraw only the lines that changed
    for (let i = 0; i < H; i++) { const l = o[i] === undefined ? '' : ` ${fit(o[i], W - 1)}`; if (this.shown[i] !== l) { out += `\x1b[${i + 1};1H${l}\x1b[0m\x1b[K`; this.shown[i] = l; } }
    process.stdout.write(out + '\x1b[?2026l');
  }
}

// ── one job without the window (hive run) ───────────────────────────────────────
async function runPlain(root, text, cfg, yes) {
  if (Hub.busy(root)) throw new Error(`hive is already open in ${root}`);
  const many = yes && levelOf(cfg) > 0, hub = new (many ? Swarm : Hub)(root, { ...cfg, approve: true }); const p = m => console.log(`${C.dim}${pad(m.to ? `${LABEL[m.from]} → ${m.to === 'all' ? 'all' : LABEL[m.to] || m.to}` : LABEL[m.from] || m.from, 21)}${C.r}${m.text}`);
  hub.on('say', p);
  if (['approve', 'ask', 'paused'].includes(hub.s.mode)) hub.cancel();
  if (many) hub.quick(text); else hub.message(text);
  for (;;) {
    await sleep(100); const s = hub.s;
    if (s.mode === 'approve') {
      for (const t of s.tasks) console.log(`  ${pad(t.id, 5)}${pad(LABEL[t.agent], 10)}${t.title}${t.needs.length ? ` ${C.dim}(after ${t.needs.join(' ')})${C.r}` : ''}`);
      if (s.check) console.log(`  then runs: ${s.check}`);
      if (!yes) { console.log('\nThat is the plan. Run it with --yes, or open the board with: hive'); hub.close(); return 0; }
      hub.go();
    }
    if (s.mode === 'ask') { hub.close(); return 2; }
    if (s.mode === 'paused') { console.log(s.note); hub.close(); return 1; }
    if (many && s.mode === 'idle' && s.end && !hub.looping) { hub.close(); return s.result === 'ok' ? 0 : 1; }
    if (s.mode === 'idle' && !hub.queue.length) { hub.close(); return hub.failed ? 1 : s.result === 'trouble' || !s.end ? (s.tasks.length ? 1 : 0) : 0; }
  }
}

// ── setup, doctor, submit ──────────────────────────────────────────────────────
const SKILL = file => `---
name: hive
description: Hand a job to the hive, so a team of agents does it instead of this conversation.
disable-model-invocation: true
argument-hint: what you want done
allowed-tools: Read, Glob, Grep, Write, Bash(node "${file}" submit *)
---
The user wants this done by the hive (a program that shares work between Claude Code, Codex and OpenCode):

$ARGUMENTS

Don't do the work yourself and don't explain it. You only write the plan:

1. Write \`.hive/draft.json\` in the project folder. Shape:
   {"goal": "what the user wants, complete", "note": "one short line for the user", "facts": ["decisions every agent must follow"], "check": "one command that proves it works and exits, or empty", "tasks": [{"id": "1", "title": "short", "agent": "claude | codex | opencode", "needs": ["ids that must finish first"], "files": ["every file or folder it may change"], "do": "all the agent needs to know"}]}
   Use as few tasks as the job needs. claude: hard parts. codex: well-specified code and tests. opencode: the free intern, plain code with exact instructions. Tasks that can run at once must not share files. Include anything from this conversation the agents need, because they can't see it.
2. Run: node "${file}" submit .hive/draft.json
3. If it prints a problem, fix the file and run it again. Otherwise reply with exactly: Sent to the hive.
`;
function setup() {
  const npm = /[\\/]node_modules[\\/]/.test(SELF); // installed with npm: npm keeps the command up to date, so no second copy
  const dest = npm ? SELF : path.join(CONF_DIR, 'hive.mjs'), slashed = dest.replace(/\\/g, '/'), wrote = [];
  if (path.resolve(SELF).toLowerCase() !== path.resolve(dest).toLowerCase()) { write(dest, fs.readFileSync(SELF, 'utf8')); wrote.push(dest); }
  loadConfig(); wrote.push(path.join(CONF_DIR, 'config.json'));
  const bin = path.join(HOME, '.local', 'bin'), cmd = path.join(bin, WIN ? 'hive.cmd' : 'hive');
  if (!npm) { write(cmd, WIN ? `@echo off\r\nnode "${dest}" %*\r\n` : `#!/bin/sh\nexec node "${dest}" "$@"\n`); if (!WIN) fs.chmodSync(cmd, 0o755); wrote.push(cmd); }
  const skill = path.join(HOME, '.claude', 'skills', 'hive', 'SKILL.md'); write(skill, SKILL(slashed)); wrote.push(skill);
  console.log('hive is set up. It wrote:'); for (const f of wrote) console.log('  ' + f);
  if (npm) return console.log('\nNext: hive selftest');
  const onPath = (process.env.PATH || process.env.Path || '').split(path.delimiter).some(d => d && path.resolve(d.replace(/^"|"$/g, '')).toLowerCase() === bin.toLowerCase());
  console.log(onPath ? '\nNext: open a new terminal and type  hive selftest' : `\n${bin} isn't on your PATH yet, so "hive" won't be found.\nAdd it: Start → "Edit environment variables for your account" → Path → New.\nUntil then this works too:  node "${dest}"`);
}
async function typeKey() {
  if (!process.stdin.isTTY) throw new Error('run this in a terminal');
  process.stdout.write('Paste your NVIDIA key (build.nvidia.com → Settings → API Keys), then Enter. It stays hidden: ');
  process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('utf8'); let k = '';
  await new Promise(res => process.stdin.on('data', d => { for (const c of clean(d.replace(/\x1b\[20[01]~/g, '')) + (/[\r\n]/.test(d) ? '\r' : '') + (d.includes('\x03') ? '\x03' : '')) { if (c === '\r') return res(); if (c === '\x03') process.exit(1); k = k.concat(c); } }));
  process.stdin.setRawMode(false); process.stdin.pause(); console.log('\nTrying it…'); k = k.trim(); if (!k) throw new Error('nothing typed'); keyCache = k;
  const r = await brain('Answer with exactly this JSON: {"ok": true}', loadConfig()); if (!r.ok) throw new Error(r.error); console.log(`It works, with ${r.model}. Saved, ${saveKey(k)}.`);
}
async function doctor(cfg) {
  const row = (ok, n, t) => console.log(`${ok ? C.dim + '✓' : C.pink + '✗'}${C.r} ${pad(n, 11)}${t}`);
  console.log(`hive ${VERSION}\n`);
  row(+process.versions.node.split('.')[0] >= 18, 'Node', process.version);
  const g = which('git'); 
  const gv = g ? line((await start({ file: g.file, args: [...g.pre, '--version'], cwd: os.tmpdir(), timeout: 20e3 }).done).out, 40).replace(/^git version /, '') : '', [ga, gb] = gv.split('.').map(Number), gok = ga > 2 || ga === 2 && gb >= 38;
  row(!!g && gok, 'git', !g ? 'not found: nights, /undo and more than one worker need it (winget install Git.Git)' : gok ? gv : `${gv} is too old for more than one worker: winget upgrade Git.Git`);
  for (const n of NAMES) {
    const p = program(n, cfg); if (!cfg.agents[n].on) { row(true, LABEL[n], 'off in the settings'); continue; }
    if (!p) { row(false, LABEL[n], 'not found'); continue; }
    const r = await start({ file: p.file, args: [...p.pre, '--version'], cwd: os.tmpdir(), timeout: 40e3 }).done;
    row(r.code === 0, LABEL[n], r.code === 0 ? line(r.out, 60) : `found but doesn't start: ${line(r.err || r.why, 120)}`);
  }
  row(!!nvidiaKey(), 'NVIDIA', nvidiaKey() ? `key saved, using ${await pickFreeModel(cfg)}` : 'no key yet: hive key');
  for (const n of ['claude', 'codex']) if (program(n, cfg) && cfg.agents[n].on) { const u = await usageOf(n, cfg); row(true, `${LABEL[n]} use`, u ? `${Math.round(u.percent)}% of the limit used` : 'doesn\'t say how much is used: hive will only notice when the limit is hit'); }
  if (program('codex', cfg)) row(true, 'Codex uses', await codexModel(cfg) || 'its default model');
  const al = which('alacritty', WIN && fs.existsSync('C:\\Program Files\\Alacritty\\alacritty.exe') ? 'C:\\Program Files\\Alacritty\\alacritty.exe' : ''); row(!!al, 'Alacritty', al ? 'found' : 'not found: only /hive inside Claude Code needs it, to open a window');
  console.log(`\nsettings  ${path.join(CONF_DIR, 'config.json')}\nprojects  ${cfg.projects}`);
  console.log(`\nThis doesn't check that you're signed in. Run each agent once by hand for that.`);
}
function submit(file) { // from /hive in Claude Code: check the plan, drop it in the inbox, make sure a window is open
  const plan = readJson(path.resolve(file || '')); if (!plan) throw new Error(`can't read ${file} as JSON`);
  if (!line(plan.goal)) throw new Error('"goal" is missing');
  if (!list(plan.tasks).length) throw new Error('"tasks" is empty');
  for (const t of plan.tasks) { if (!line(t?.do)) throw new Error(`a task has no "do": ${line(t?.title || t?.id)}`); if (!NAMES.includes(t.agent)) throw new Error(`"agent" must be claude, codex or opencode: ${line(t.agent)}`); }
  const root = path.basename(path.dirname(path.resolve(file))) === '.hive' ? path.dirname(path.dirname(path.resolve(file))) : process.cwd();
  if (notAProject(root)) throw new Error(`${root} isn't a project folder. Make one first and write .hive/draft.json there.`);
  write(path.join(root, '.hive', 'inbox', `${Date.now()}.json`), plan); try { fs.unlinkSync(path.resolve(file)); } catch {}
  if (Hub.busy(root)) return console.log('ok: sent to the open hive');
  const al = which('alacritty', WIN && fs.existsSync('C:\\Program Files\\Alacritty\\alacritty.exe') ? 'C:\\Program Files\\Alacritty\\alacritty.exe' : '');
  if (!al || process.env.HIVE_NO_WINDOW) return console.log(`ok: saved. Tell the user to run "hive" in ${root}`);
  const c = spawn(al.file, ['--working-directory', root, '-e', process.execPath, SELF], { detached: true, stdio: 'ignore', env: childEnv() }); c.on('error', () => {}); c.unref();
  console.log('ok: sent, and a hive window is opening');
}

// ── selftest: the whole machine with pretend agents, no tokens ──────────────────
// The pretend agents are started exactly like the real ones, so this proves starting programs, passing text,
// reading JSON, handing over, limits, questions, the check and undo all work on this PC.
async function fake(name, args) {
  let input = ''; for await (const c of process.stdin) input += c;
  if (args.includes('--version')) return console.log('pretend 1.0');
  const put = o => process.stdout.write(JSON.stringify(o) + '\n'), mode = process.env.HIVE_FAKE;
  const id = /# HIVE TASK (T\d+)/.exec(input)?.[1], title = /## Your task: (.*)/.exec(input)?.[1] || '';
  const R = o => ({ status: 'done', summary: '', files: [], facts: [], notes: [], ask_to: '', ask: '', tasks: [], ...o });
  const job = /\n---\n# (.*)\n\n(?![^]*\n---\n# )/.exec(input)?.[1];
  let d;
  if (job) d = await fakeNight(name, job, input);
  else if (/# HIVE PLAN/.test(input)) {
    if (/just a question/.test(input)) d = { note: 'It is "42", naïvely.', ask: '', check: '', facts: [], tasks: [] };
    else d = { note: 'A tiny test job.', ask: '', facts: ['Greeting lives in greet.txt ✓'], check: `"${process.execPath}" -e "const f=require('fs');process.exit(f.readFileSync('greet.txt','utf8').includes('fixed')&&f.existsSync('b.txt')&&f.existsSync('c.txt')?0:1)"`, tasks: [
      { id: 'a', title: 'write the greeting', agent: 'claude', needs: [], files: ['greet.txt'], do: 'Write "héllo" & \'quotes\' | pipes % to greet.txt' },
      { id: 'b', title: 'write b', agent: 'codex', needs: ['a'], files: ['b.txt'], do: 'Write b.txt' },
      { id: 'c', title: 'write c', agent: 'opencode', needs: ['a'], files: ['c.txt'], do: 'Write c.txt' }] };
  } else {
    await sleep(+process.env.HIVE_FAKE_MS || 150);
    if (name === 'codex' && title === 'write b' && mode === 'limit') { put({ type: 'error', message: "You've hit your usage limit. Try again later." }); process.exit(1); }
    if (title === 'write the greeting') { fs.writeFileSync('greet.txt', 'héllo\n'); d = R({ summary: 'Wrote greet.txt', files: ['greet.txt'], notes: [{ to: 'codex', text: 'b.txt must mention greet.txt' }] }); }
    else if (title === 'write b') { if (!/b\.txt must mention/.test(input)) process.exit(3); fs.writeFileSync('b.txt', 'see greet.txt\n'); d = R({ summary: `Wrote b.txt as ${name}`, files: ['b.txt'] }); }
    else if (title === 'write c') { if (!/answer(ed)?: .*blue/i.test(input)) d = R({ status: 'blocked', ask_to: 'claude', ask: 'Which colour goes in c.txt?' }); else { fs.writeFileSync('c.txt', 'blue\n'); d = R({ summary: 'Wrote c.txt', files: ['c.txt'] }); } }
    else if (/^answer /.test(title)) d = R({ summary: 'Use blue.' });
    else if (/failing check/.test(title)) { fs.appendFileSync('greet.txt', 'fixed\n'); d = R({ summary: 'Fixed greet.txt', files: ['greet.txt'] }); }
    else d = R({ summary: `did ${id}` });
  }
  const text = JSON.stringify(d);
  if (name === 'claude') put({ type: 'result', subtype: 'success', is_error: false, result: text, structured_output: d, usage: { input_tokens: 100, output_tokens: 20 } });
  else if (name === 'codex') { fs.writeFileSync(args[args.indexOf('-o') + 1], text); put({ type: 'turn.completed', usage: { input_tokens: 90, cached_input_tokens: 40, output_tokens: 10 } }); }
  else { put({ type: 'text', part: { text: 'Here you go:\n```json\n' + text + '\n```' } }); put({ type: 'step_finish', part: { tokens: { input: 50, output: 5 } } }); }
}
const fakeBrain = p => /STRUCTURE/.test(p) ? { name: 'Tiny Adder!', stack: 'Node', folders: [{ path: 'src', purpose: 'the code' }, { path: '../evil', purpose: 'x' }], check: 'x', note: '' } : { ok: true };
async function fakeNight(name, job, input) { // a pretend night: builds a tiny app with a bug, breaks it, reviews it
  if (process.env.HIVE_FAKE === 'swarm') return fakeSwarm(name, job, input);
  await sleep(+process.env.HIVE_FAKE_MS || 60); const ran = t => fs.appendFileSync(path.join(process.cwd(), '.hive', 'jobs.txt'), `${name}|${t}\n`), put = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
  ran(job); const src = () => fs.readFileSync('src/add.js', 'utf8'), ok = summary => ({ status: 'done', summary, files: ['src/add.js'] }), none = { summary: '', issues: [] };
  const check = `"${process.execPath}" test.js`, tasks = [{ title: 'set up', files: ['test.js'], do: 'write test.js' }, { title: 'add function', files: ['src/add.js'], do: 'write add' }];
  if (/design/.test(job)) return { spec: 'It adds.', facts: ['plain Node'], check, bench: `"${process.execPath}" bench.js`, tasks: /improve/.test(job) ? [...tasks, { title: 'speed test', files: ['bench.js'], do: 'write bench.js' }] : tasks };
  if (/set up$/.test(job)) { put('test.js', "const a=require('./src/add.js');if(a(1,2)!==3||a.broken)process.exit(1)\n"); return ok('test ready'); }
  if (/add function/.test(job)) { put('src/add.js', 'let ms=0;module.exports=(a,b)=>a+b;module.exports.broken=1\n'); return ok('add'); }
  if (/speed test/.test(job)) { put('bench.js', "const s=require('fs').readFileSync('src/add.js','utf8');const w=/slow=(\\d+)/.exec(s);Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,w?+w[1]:400)\n"); return ok('bench'); }
  if (/failing check/.test(job)) { if (/10x|the check passing/.test(input) && /BOOM/.test(src())) return { status: 'failed', summary: 'no idea', files: [] }; put('src/add.js', src().replace(';module.exports.broken=1', '')); return ok('fixed'); }
  if (/review/.test(job)) return /round 1/.test(job) ? { summary: '', issues: [{ file: 'src/add.js', problem: 'no comment', fix: 'add one', severity: 'low' }] } : none;
  if (/10x/.test(job)) { if (name === 'codex') { put('src/add.js', 'BOOM('); return ok('rewrote everything'); } put('src/add.js', src() + '// 10x\n'); return ok('made it 10x'); }
  if (/^fix \d/.test(job)) { put('src/add.js', src() + '// fixed\n'); return ok('fixed them'); }
  if (/tear apart src/.test(job)) return { summary: '', issues: /pass2/.test(src()) ? [] : [{ file: 'src/add.js', problem: 'real one', fix: 'x', severity: 'high' }, { file: 'src/add.js', problem: 'made up', fix: 'y', severity: 'low' }] };
  if (/bugs real/.test(job)) { put('.hive/tmp/x', ''); return { verdicts: [{ n: 1, real: !/pass2/.test(src()), fix: 'do x' }, { n: 2, real: false, fix: '' }, { n: 99, real: true, fix: '' }] }; }
  if (/million more/.test(job)) { put('src/add.js', src() + '// pass2\n'); return ok('more'); }
  if (/src\/add.js faster/.test(job)) { put('src/add.js', src() + (/slow=/.test(src()) ? '// pointless\n' : '// slow=30\n')); return ok('faster'); }
  return /hunt|look/.test(job) ? none : ok('nothing to do');
}
async function fakeSwarm(name, job, input) { // a pretend swarm: 12 pieces at once, one too big, two on the same lines, one that breaks the app
  await sleep(+process.env.HIVE_FAKE_MS || 100 + Math.random() * 200); const root = process.env.HIVE_FAKE_ROOT; fs.appendFileSync(path.join(root, '.hive', 'jobs.txt'), `${name}|${job}|${fs.existsSync('.hive') ? 'root' : 'copy'}|${Date.now()}\n`);
  const put = (f, t) => { fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true }); fs.writeFileSync(f, t); }, ok = (summary, more) => ({ status: 'done', summary, files: [], parts: [], ...more }), k = /piece (\d+)/.exec(job)?.[1];
  if (/quick change/.test(job)) { if (/huge/.test(input)) return ok('', { status: 'too_big' }); put('src/blue.js', 'module.exports="blue"\n'); return ok('the button is blue'); }
  if (/design the app/.test(job)) return { spec: 'Twelve parts.', facts: [], check: `"${process.execPath}" test.js`, bench: '', run: 'node app.js', tasks: [{ title: 'set up', files: [], needs: [], do: 'x' }, ...Array.from({ length: 12 }, (_, i) => ({ title: `piece ${i + 1}`, files: [i > 9 ? 'src/both.js' : `src/p${i + 1}.js`], needs: i === 5 ? [2] : [], do: 'write it' }))] };
  if (/set up$/.test(job)) { put('test.js', "const fs=require('fs');for(const f of fs.readdirSync('src'))if(fs.readFileSync('src/'+f,'utf8').includes('BAD')){console.log('bad file');process.exit(1)}\n"); put('src/both.js', '// both\n'); return ok('ready'); }
  if (k === '3' && !fs.existsSync('src/p1.js') && /status "split"/.test(input)) return ok('', { status: 'split', parts: [{ title: 'half a', files: ['src/a.js'], do: 'a' }, { title: 'half b', files: ['src/b.js'], do: 'b' }] });
  if (/half (a|b)$/.test(job)) { put(`src/${job.slice(-1)}.js`, '1\n'); return ok('half'); }
  if (k > 10) { fs.appendFileSync('src/both.js', `// from ${k}\n`); return ok('added a line'); }
  if (k) { const again = fs.existsSync('.hive'); put(`src/p${k}.js`, k === '7' && !again ? 'BAD\n' : `// ${k}\n`); return ok('wrote it'); }
  if (/failing check/.test(job)) { if (!/broke with this piece: "piece 7"/.test(input)) put('src/wrong.txt', ''); return ok('no idea', { status: 'failed' }); }
  if (/^look/.test(job)) return { summary: '', issues: /fit together/.test(job) && !fs.existsSync('src/fix.txt') ? [{ file: 'src/p1.js', problem: 'x', fix: 'y', severity: 'low' }, { file: 'src/p2.js', problem: 'x', fix: 'y', severity: 'low' }] : [] };
  if (/^fix #/.test(job)) { fs.appendFileSync(/src\/p\d/.exec(job)[0] + '.js', '// fixed\n'); put('src/fix.txt', ''); return ok('fixed'); }
  if (/^polish.*p1\.js/.test(job) && !/polished/.test(fs.readFileSync('src/p1.js', 'utf8'))) { fs.appendFileSync('src/p1.js', '// polished\n'); return ok('nicer'); }
  return /hunt|review/.test(job) ? { summary: '', issues: [] } : ok('fine as it is');
}
async function selftest() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive test ')); process.env.HIVE_FAKE = 'limit';
  const cfg = defaults(), hub = new Hub(dir, cfg), seen = []; hub.on('say', m => seen.push(m));
  fs.writeFileSync(path.join(dir, 'mine.txt'), 'yours\r\n');
  let bad = 0; const ok = (c, t) => { console.log(`${c ? C.dim + '✓' : C.pink + '✗'}${C.r} ${t}`); if (!c) bad++; };
  const until = async (f, ms = 60e3) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await sleep(50); return f(); };
  console.log('Trying the whole machine with pretend agents (no tokens)…\n');
  hub.message('test job with "quotes" & ümlauts'); ok(await until(() => hub.s.mode === 'approve'), 'your words become a plan');
  hub.go(); const fin = await until(() => hub.s.mode === 'idle');
  const file = f => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return ''; } };
  ok(fin && hub.s.result === 'ok', 'every task finishes');
  ok(file('greet.txt').startsWith('héllo'), 'an agent starts, reads its task and writes files');
  ok(file('b.txt') && hub.bench.codex?.fault === 'limit' && hub.s.tasks.find(t => t.title === 'write b').by !== 'codex', 'an agent at its limit hands its task to another');
  ok(seen.some(m => m.from === 'claude' && m.to === 'codex'), 'agents send each other notes');
  ok(file('c.txt') === 'blue\n', 'one agent asks another and uses the answer');
  ok(hub.s.fixes === 1 && file('greet.txt').includes('fixed'), 'a failing check gets fixed and passes');
  if (hub.snaps.git) { const n = hub.undoInfo(); hub.undo(); ok(n.length === 3 && !file('greet.txt') && !file('b.txt') && file('mine.txt') === 'yours\r\n', 'undo puts files back and leaves yours alone'); hub.undoInfo(); hub.undo(); ok(file('c.txt') === 'blue\n', 'undo can be undone'); }
  else console.log(`${C.low}– undo not tested: git isn't installed${C.r}`);
  hub.close(); await sleep(100);
  console.log('\nA whole pretend night…\n');
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'hive night ')), nh = new Night(d2, cfg); process.env.HIVE_FAKE = 'ok';
  if (nh.snaps.git) {
    nh.on('say', m => seen.push(m)); nh.begin('an app that adds', await structure('an app that adds', cfg, '')); ok(fs.existsSync(path.join(d2, 'src', 'PROMPT.md')) && fs.existsSync(path.join(d2, 'HANDOFF.md')) && !fs.existsSync(path.join(d2, '..', 'evil')), 'folders, PROMPT.md and HANDOFF.md appear');
    ok(await until(() => nh.n.stage === 'end', 240e3), 'it runs from design to the end by itself'); const jobs = (() => { try { return fs.readFileSync(path.join(d2, '.hive', 'jobs.txt'), 'utf8'); } catch { return ''; } })(), code = (() => { try { return fs.readFileSync(path.join(d2, 'src', 'add.js'), 'utf8'); } catch { return ''; } })();
    ok(/claude\|design the app/.test(jobs) && /codex\|improve the design/.test(jobs) && !/(claude|codex)\|task/.test(jobs), 'the seniors design, only the intern builds');
    ok(/codex\|code review, round 1/.test(jobs) && /claude\|code review, round 2/.test(jobs) && /opencode\|fix 1 bug/.test(jobs), 'the seniors take turns reviewing, the intern fixes');
    ok((jobs.match(/\|the 10x fix/g) || []).length === 2 && code.includes('10x') && !code.includes('BOOM'), 'each senior hears about the 10x fix once, and a bad one is taken back');
    ok(/claude\|are these 2 bugs real/.test(jobs) && nh.n.pass === 2, 'a senior throws out bugs the intern made up');
    ok(code.includes('slow=30') && !code.includes('pointless') && nh.n.base.mid < nh.n.first, 'only changes that are measurably faster stay');
    ok(nh.uuc.now?.claude?.left > 0 && nh.uuc.now.total > nh.uuc.now.claude.left && /unlimited/.test(nh.memory()) && /UUC/.test(nh.memory()), 'UUC counts the work left and tells every agent');
  } nh.close(); await sleep(100);
  if (nh.snaps.git) {
    console.log('\nA pretend swarm…\n');
    const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'hive swarm ')); Object.assign(process.env, { HIVE_FAKE: 'swarm', HIVE_FAKE_ROOT: fs.realpathSync(d3) }); fs.mkdirSync(path.join(d3, 'node_modules')); fs.writeFileSync(path.join(d3, 'node_modules', 'keep.txt'), 'x');
    const sh = new Swarm(d3, { ...cfg, speed: 'max' }), said = []; sh.on('say', m => said.push(m.text)); sh.quick('twelve parts');
    ok(await until(() => sh.n?.stage === 'end', 240e3) && sh.s.result === 'ok', 'a swarm builds an app by itself'); const rd = f => { try { return fs.readFileSync(path.join(d3, f), 'utf8'); } catch { return ''; } }, jobs = rd('.hive/jobs.txt').split('\n');
    ok(sh.n.peak >= 3 && jobs.filter(j => /\|build #/.test(j)).every(j => /\|copy\|/.test(j)), `several work at once (${sh.n.peak} here), each in its own copy`);
    ok(rd('src/both.js').includes('from 11') && rd('src/both.js').includes('from 12'), 'two that change the same lines both end up in');
    ok(rd('src/a.js') && rd('src/b.js'), 'a piece that\'s too big gets split');
    ok(said.some(t => /found it: "piece 7" broke/.test(t)) && rd('src/p7.js') === '// 7\n' && rd('src/p8.js') === '// 8\n', 'hive finds the one bad piece by itself and only does that one again');
    ok(rd('src/p1.js').includes('fixed') && rd('src/p2.js').includes('fixed') && rd('src/p1.js').includes('polished'), 'bugs get fixed at the same time, then it\'s polished');
    ok(rd('node_modules/keep.txt') === 'x' && !fs.readdirSync(d3).includes('NUL') && (() => { try { return !fs.readdirSync(sh.copies.base).length; } catch { return true; } })(), 'the copies are cleaned up and nothing of yours goes with them');
    sh.quick('make the button blue'); ok(await until(() => sh.s.mode === 'idle') && rd('src/blue.js') && /^Done in/.test(sh.s.note), 'a small change is one quick step'); sh.close(); await sleep(100);
    try { fs.rmdirSync(sh.copies.base); } catch {} try { fs.rmSync(d3, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  } try { fs.rmSync(d2, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  console.log(bad ? `\n${bad} thing${bad > 1 ? 's' : ''} didn't work here.` : '\nEverything works on this PC. Next: hive doctor'); return bad ? 1 : 0;
}

// ── start ──────────────────────────────────────────────────────────────────────
async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === '__fake') return fake(rest[0], rest.slice(1));
  if (cmd === '--version' || cmd === '-v') return console.log(VERSION);
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    return console.log(`hive ${VERSION}\n
  hive                     open the window in this folder (in your home folder it starts a new project)
  hive "make a timer"      the same, starting with that
  hive new <name>          a new project folder, then the window
  hive run "…" [--yes]     one job as plain text; without --yes it only shows the plan
  hive run "…" --speed high --yes   low, medium, high, ultra or max
  hive status              what's going on in this folder
  hive undo [--yes]        put this folder's files back to before the last job
  hive uuc                 how much work Claude and Codex have left, in lines of code
  hive key                 save your free NVIDIA key (typed hidden)
  hive setup               install the command and /hive for Claude Code
  hive doctor              what's installed          hive selftest   try it all without using tokens`);
  }
  if (cmd === 'setup') return setup();
  if (cmd === 'key') return typeKey();
  if (cmd === 'submit') return submit(rest[0]);
  if (cmd === 'selftest') return process.exit(await selftest());
  const cfg = loadConfig(), here = process.cwd();
  if (cmd === 'doctor') return doctor(cfg);
  if (cmd === 'uuc') { const u = new UUC(cfg); await u.refresh(); return console.log(uucTable(u).join('\n')); }
  if (cmd === 'status') {
    const s = readJson(path.join(here, '.hive', 'state.json')); if (!s) return console.log('No hive here.');
    console.log(`${s.goal}\n${s.mode}${s.note ? ' · ' + s.note : ''}\n`); for (const t of s.tasks) console.log(`  ${pad(t.id, 5)}${pad(t.status, 9)}${pad(LABEL[t.by || t.agent], 10)}${t.title}`); return;
  }
  if (cmd === 'undo') {
    if (!fs.existsSync(path.join(here, '.hive', 'state.json'))) throw new Error('No hive here.');
    if (Hub.busy(here)) throw new Error('hive is open here: use /undo in it');
    const hub = new Hub(here, cfg); try { const f = hub.undoInfo(); console.log(f.length ? f.map(x => '  ' + x).join('\n') : 'Nothing has changed.'); if (f.length) { if (rest.includes('--yes')) { hub.undo(); console.log('\nPut back.'); } else console.log(`\n${f.length} file(s) would go back. Do it with: hive undo --yes`); } } finally { hub.close(); } return;
  }
  if (cmd === 'run') {
    const k = rest.indexOf('--speed'); if (k >= 0) { const v = rest.splice(k, 2)[1]; if (!LEVELS.some(l => l.name === v)) throw new Error(`speeds: ${LEVELS.map(l => l.name).join(', ')}`); cfg.speed = v; }
    if (notAProject(here)) throw new Error('go into a project folder first, or use: hive new <name>');
    return process.exit(await runPlain(here, rest.filter(x => x !== '--yes').join(' '), cfg, rest.includes('--yes')));
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('the window needs a terminal. For scripts: hive run "…"');
  let root = notAProject(here) ? null : here, first = '';
  if (cmd === 'new') root = newProject(rest.join(' ') || 'project', cfg); else first = [cmd, ...rest].filter(Boolean).join(' ');
  const board = new Board(cfg, root, first);
  for (const sig of ['SIGTERM', 'SIGHUP', 'SIGBREAK']) { try { process.on(sig, () => board.quit()); } catch {} }
  const crash = e => { board.leave(); try { board.hub?.close(); } catch {} console.error(e?.stack || e); process.exit(1); };
  process.on('uncaughtException', crash); process.on('unhandledRejection', crash);
  board.run();
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF)) main().catch(e => { console.error(`hive: ${e.message}`); process.exit(1); });

export { gate, openGate, turn, LEVELS, Swarm, Copies, UUC, readLog, units, patchLines, uucTable, Night, Board, safeCommand, structure, brain, usageOf, codexModel, internEnv, Hub, Snapshots, behindShim, findJson, clash, owns, notAProject, guessName, slug, runAgent, defaults, which, clean, line, fit, width, PLAN, REPORT };

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive unit ')), at = (...p) => path.join(tmp, ...p), put = (f, t) => { fs.mkdirSync(path.dirname(at(f)), { recursive: true }); fs.writeFileSync(at(f), t); return at(f); };
Object.assign(process.env, { HIVE_HOME: at('conf'), CLAUDE_CONFIG_DIR: at('claude'), CODEX_HOME: at('codex'), NVIDIA_API_KEY: 'nvapi-pretend' });
const h = await import('../hive.mjs');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

test('starts the program behind an npm .cmd file directly', () => {
  put('npm/node_modules/@x/y/bin/y.js', ''); put('npm/node_modules/@x/y/bin/y.exe', '');
  assert.equal(h.behindShim(put('npm/y.cmd', '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@x\\y\\bin\\y.js" %*\r\n')).pre[0], at('npm', 'node_modules', '@x', 'y', 'bin', 'y.js'));
  assert.match(h.behindShim(put('npm/z.cmd', '"%dp0%\\node_modules\\@x\\y\\bin\\y.exe"   %*\r\n')).file, /y\.exe$/);
  assert.equal(h.behindShim(put('npm/o.cmd', '@"%~dp0\\node.exe" "%~dp0\\node_modules\\@x\\y\\bin\\y.js" %*')).file, process.execPath);
  assert.equal(h.behindShim(put('npm/n.cmd', '@echo hi')), null);
});
test('finds JSON inside whatever a model writes', () => {
  assert.deepEqual(h.findJson('x {bad} ```json\n{"a":"}{","b":[1]}``` y'), { a: '}{', b: [1] });
  for (const t of ['none', '{', '{"a":', null, undefined, '{{{{']) assert.equal(h.findJson(t), null);
});
test('knows which pieces would get in each other\'s way', () => {
  const c = (a, b, e) => assert.equal(h.clash({ files: a }, { files: b }), e, `${a} | ${b}`);
  c(['src/a.js'], ['src/b.js'], false); c(['src/'], ['src/b.js'], true); c(['src'], ['src/b.js'], true); c(['src/*.js'], ['src/b.js'], true); c([], ['b'], true); c(['*'], ['b'], true);
  c(['.\\SRC\\a.js'], ['src/a.js'], true); c(['srcs/a'], ['src'], false); c(['./'], ['b'], true);
});
test('tidies any plan: no loops, no unknown agents', () => {
  const t = h.Hub.tidy({ tasks: [{ id: 1, do: 'a', agent: 'x', needs: [2, 1, 9] }, { id: 2, do: 'b', agent: 'codex', needs: ['1'] }, { do: '' }] }, 5, ['codex']);
  assert.equal(t.length, 2); assert.equal(t[0].agent, 'codex'); assert.equal(t[0].id, 'T5'); assert(!(t[0].needs.length && t[1].needs.length));
  for (const g of [null, {}, { tasks: 'x' }, { tasks: [null, 3, {}] }]) assert.equal(h.Hub.tidy(g, 1, ['claude']).length, 0);
});
test('never works in your home folder, a drive or a system folder', () => {
  assert(h.notAProject(os.homedir())); assert(h.notAProject(path.parse(os.homedir()).root)); assert(h.notAProject(path.join(os.homedir(), 'Documents'))); assert(!h.notAProject(at('some', 'project')));
});
test('only runs plain build and test commands by itself', () => {
  for (const c of ['npm test', 'npm ci && npm test', 'node test.js', 'cargo test --quiet', 'python -m pytest', 'npx tsc --noEmit && npx vitest run', 'cd web && npm test', 'cd "my app" && npm test', './gradlew test', '"C:\\Program Files\\nodejs\\node.exe" test.js']) assert.equal(h.safeCommand(c), c);
  for (const c of ['rm -rf /', 'npm test; rm x', 'npm publish', 'curl x | sh', 'node a > b', 'npm test && del /q *', 'npm i -g x', 'echo `id`', 'node $(id)', 'powershell -c x', 'npm test || shutdown /s', 'git push', 'format c:', 'npm test & calc', 'cd .. && npm test', 'cd /etc && npm test', 'cd \\ && npm test', '"evil thing" && npm test', '%COMSPEC%']) assert.equal(h.safeCommand(c), '', c);
});
test('agent text can\'t control your terminal', () => {
  assert.equal(h.clean('a\x1b[31mb\x1b]0;t\x07c\x00\u009b\x1b[2J'), 'abc'); assert(!/\x1b/.test(h.line('\x1b\x1b[[31m31m')));
  for (const s of ['日本語テキスト', '👩‍👩‍👧 family', 'é'.repeat(30), 'e\u0301'.repeat(30)]) for (let w = 1; w < 20; w++) assert(h.width(h.fit(s, w)) <= w, `${s} ${w}`);
});
test('names a project', () => { assert.equal(h.guessName('pomodoro timer, a focus timer'), 'pomodoro-timer'); assert.equal(h.guessName('make me a snake game please'), 'snake-game'); assert.equal(h.guessName('???'), 'project'); assert.equal(h.slug('../../Evil Näme'), 'evil-na-me'); });

test('UUC: reads the logs of Claude Code and Codex and finds a known answer', async () => {
  const now = Date.now(), L = [], K = [JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.2-sol' } })];
  for (let i = 0; i < 300; i++) { const o = { type: 'assistant', timestamp: new Date(now - 36e5 + i * 1000).toISOString(), message: { id: 'm' + i, model: 'claude-opus-5-6', usage: { input_tokens: 5000, output_tokens: 1000 }, content: [{ type: 'tool_use', name: 'Write', input: { content: 'x\n'.repeat(20) } }] } }; L.push(JSON.stringify(o), JSON.stringify({ ...o, message: { ...o.message, content: [{ type: 'text', text: 'hi' }] } })); }
  for (let i = 1; i <= 100; i++) K.push(JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', input: '*** Begin Patch\n*** Add File: a\n' + '+l\n'.repeat(16) + '*** End Patch' } }), JSON.stringify({ timestamp: new Date(now - 36e5 + i * 1000).toISOString(), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { t: i }, last_token_usage: { input_tokens: 3000, cached_input_tokens: 0, output_tokens: 200 } } } }));
  put('claude/projects/p/a.jsonl', L.join('\n')); put('claude/projects/p/copy.jsonl', L.slice(0, 100).join('\n') + '\n{broken'); put('codex/sessions/2026/12/31/r.jsonl', K.join('\n'));
  const g = { claude: { percent: 30, windows: [{ percent: 30, reset: now + 4 * 36e5, mins: 300 }] }, codex: { percent: 20, windows: [{ percent: 20, reset: now + 4 * 36e5, mins: 300 }, { percent: 5, reset: now + 5 * 864e5, mins: 10080 }] } };
  const u = new h.UUC(h.defaults()), near = (a, b) => assert(Math.abs(a / b - 1) < 0.02, `${a} is not ${b}`);
  await u.refresh(g); near(u.now.claude.left, 14000); near(u.now.codex.left, 6400); near(u.now.total, 20400); assert.match(u.brief(), /Claude: about 14,000 UUC \(70% of the 5-hour limit left/);
  g.claude = { percent: 1, windows: [{ percent: 1, reset: now + 9 * 36e5, mins: 300 }] }; await u.refresh(g); near(u.now.claude.left, 19800); // a fresh window: it remembers the size
});

test('the gate keeps the key, checks who asks, retries, streams and paces', async () => {
  let hits = 0, auth = ''; const up = http.createServer((q, r) => { hits++; auth = q.headers.authorization; if (hits === 2) { r.writeHead(429, { 'retry-after': '0.05' }); return r.end('{}'); } r.writeHead(200, { 'content-type': 'text/event-stream' }); r.write('data: 1\n\n'); setTimeout(() => r.end('data: 2\n\n'), 30); });
  await new Promise(r => up.listen(0, '127.0.0.1', r)); process.env.HIVE_NVIDIA_URL = `http://127.0.0.1:${up.address().port}/v1`; await h.openGate();
  const go = (pass = h.gate.pass, p = '/v1/chat/completions') => fetch(`http://127.0.0.1:${h.gate.port}${p}`, { method: 'POST', headers: { authorization: `Bearer ${pass}` }, body: '{}' });
  let r = await go(); assert.equal(await r.text(), 'data: 1\n\ndata: 2\n\n'); assert.equal(auth, 'Bearer nvapi-pretend');
  assert.equal((await go('wrong')).status, 401); assert.equal((await go(undefined, '/v1/keys')).status, 404); assert.equal(hits, 1, 'refused requests never go out');
  r = await go(); assert.equal(r.status, 200); await r.text(); assert.equal(hits, 3, 'a 429 is tried again');
  assert(!JSON.stringify(h.internEnv(h.defaults(), false)).includes('nvapi-pretend'), 'the intern never gets the key');
  h.gate.times = Array.from({ length: h.gate.perMinute }, () => Date.now() - 59700); const t = Date.now(); await h.turn(); assert(Date.now() - t > 200, 'waits when the minute is full'); up.close();
});

test('snapshots, copies and merging', () => {
  const d = at("a project's földer"); fs.mkdirSync(d); const w = (f, t) => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), t); }, rd = f => fs.readFileSync(path.join(d, f), 'utf8');
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`); w('a.txt', lines.join('\r\n')); w('node_modules/lib/x.js', 'lib'); w('HANDOFF.md', 'notes'); const s = new h.Snapshots(d), first = s.take('first'), c = new h.Copies(s);
  const one = c.make(), two = c.make(), three = c.make(), edit = (k, i, t) => fs.writeFileSync(path.join(k.dir, 'a.txt'), lines.map((l, j) => j === i ? t : l).join('\r\n'));
  assert.equal(fs.readFileSync(path.join(one.dir, 'a.txt'), 'utf8'), lines.join('\r\n'), 'line endings stay'); assert(fs.existsSync(path.join(one.dir, 'node_modules', 'lib', 'x.js'))); assert(!fs.existsSync(path.join(one.dir, '.git')));
  edit(one, 2, 'ONE'); edit(two, 20, 'TWO'); edit(three, 2, 'THREE'); fs.writeFileSync(path.join(one.dir, 'HANDOFF.md'), 'mine now'); fs.writeFileSync(path.join(two.dir, 'ñew file.txt'), 'n');
  const a = s.join(c.collect(one, 'one'), 'one'); assert(a); assert(s.join(c.collect(two, 'two'), 'two')); assert.equal(s.join(c.collect(three, 'three'), 'three'), null, 'the same line twice is a clash');
  assert.match(rd('a.txt'), /ONE[^]*TWO/); assert.equal(rd('HANDOFF.md'), 'notes', 'workers can\'t rewrite the notes'); assert.equal(rd('ñew file.txt'), 'n');
  const same = c.make(); assert.equal(c.collect(same, 'x'), null, 'no change is no step');
  assert(s.without(a)); assert(!/ONE/.test(rd('a.txt')) && /TWO/.test(rd('a.txt')), 'one piece comes out, the others stay');
  for (const k of [one, two, three, same]) c.drop(k); assert.equal(rd('node_modules/lib/x.js'), 'lib', 'cleaning up never reaches the real folder'); assert(!fs.existsSync(one.dir));
  s.take('x'); s.back(first); assert.equal(rd('a.txt'), lines.join('\r\n')); assert(!fs.existsSync(path.join(d, 'ñew file.txt')));
});

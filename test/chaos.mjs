// Runs whole jobs with badly behaved agents while the window is stopped, closed and reopened at random.
// Whatever happens: it ends, "ok" is never a lie, your own files stay as they are, undo brings everything back.
//   node test/chaos.mjs [how many runs] [how bad, 0 to 1]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), runs = +process.argv[2] || 5, bad = process.argv[3] || '0.35';
Object.assign(process.env, { HIVE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'hive conf ')), HIVE_FAKE: 'chaos', HIVE_FAKE_FILE: path.join(here, 'chaos-agent.mjs'), CHAOS: bad });
const { Swarm, LEVELS, defaults } = await import('../hive.mjs');
const sleep = ms => new Promise(r => setTimeout(r, ms)), r = Math.random, pick = a => a[Math.floor(r() * a.length)];
const files = dir => { const o = {}; const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (['.hive', 'node_modules'].includes(e.name)) continue; if (e.isDirectory()) walk(p); else o[path.relative(dir, p)] = fs.readFileSync(p).toString('base64'); } }; walk(dir); return o; };
const seen = {}; let left = [];
process.on('uncaughtException', e => { console.error('CRASHED', e); process.exit(2); }); process.on('unhandledRejection', e => { console.error('CRASHED', e); process.exit(2); });

for (let i = 1; i <= runs; i++) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hive cháos it's ")), speed = LEVELS[i % 5].name, short = speed !== 'low' && r() < 0.6;
  fs.writeFileSync(path.join(dir, 'mine.txt'), 'yours\r\n\x00\xff'); fs.mkdirSync(path.join(dir, 'my folder')); fs.writeFileSync(path.join(dir, 'my folder', 'ñ.txt'), 'keep');
  if (r() < 0.5) { fs.mkdirSync(path.join(dir, 'node_modules', 'lib'), { recursive: true }); fs.writeFileSync(path.join(dir, 'node_modules', 'lib', 'index.js'), 'lib'); }
  const lib = fs.existsSync(path.join(dir, 'node_modules')), start = files(dir), cfg = { ...defaults(), speed, timeoutMin: 0.05 }; cfg.night = { hours: 0.02, limit: 90, rounds: 2, passes: 1 };
  let h = new Swarm(dir, cfg), log = [], stops = 0, reopened = 0; const hear = () => h.on('say', m => log.push(m.text)); hear();
  const t0 = Date.now(); if (short) h.quick('twelve parts'); else h.begin('twelve parts', { name: 'x', folders: [{ path: 'src', purpose: 'code' }], check: '' });
  const first = h.s.snap;
  for (;;) {
    await sleep(40); const s = h.s;
    if (Date.now() - t0 > 600e3) { console.error(log.slice(-30).join('\n'), s.mode, s.night?.stage, h.sw?.P.map(p => p.st).join()); throw new Error(`run ${i} (${speed}) never ends`); }
    if (s.mode === 'idle' && !h.looping) break;
    if (s.mode === 'paused' && !h.looping) { h.bench = {}; h.go(); continue; }
    if (s.mode === 'running' && r() < 0.004) { h.stop(); stops++; }
    else if (s.mode === 'running' && r() < 0.003) { h.close(); await sleep(150); h = new Swarm(dir, cfg); hear(); reopened++; }
    else if (r() < 0.003) h.message('and one more thing');
    if (r() < 0.05) h.bench = {}; // limits pass sooner here
    if (r() < 0.01) cfg.speed = pick(LEVELS).name; // someone plays with the slider
  }
  // small changes to the finished app, also stopped and closed at random: done and working, or nothing at all
  let quicks = 0; const works = () => { try { execFileSync(process.execPath, ['test.js'], { cwd: dir, stdio: 'ignore' }); return true; } catch { return false; } };
  if (h.s.result === 'ok' && fs.existsSync(path.join(dir, 'test.js')) && h.n?.green && works()) for (let q = 0; q < 3; q++) {
    cfg.speed = 'high'; h.bench = {}; h.snaps.take('x'); h.s.end = 0; h.quick('make it blue'); quicks++; const t1 = Date.now();
    while (h.s.mode !== 'idle' || h.looping) { await sleep(20); if (Date.now() - t1 > 400e3) throw new Error('a quick change never ends'); if (h.s.mode === 'paused' && !h.looping) { h.bench = {}; h.go(); } else if (r() < 0.02) h.stop(); else if (r() < 0.02) { h.close(); await sleep(150); h = new Swarm(dir, cfg); hear(); reopened++; } else if (r() < 0.05) h.bench = {}; }
    assert(works() || h.s.result !== 'ok' && !h.n.green, `a quick change left it broken: ${h.s.note}`);
  }
  const s = h.s, note = s.note, end = files(dir), broken = Object.entries(end).some(([f, b]) => f.endsWith('.js') && f !== 'test.js' && Buffer.from(b, 'base64').toString().includes('BAD'));
  assert.equal(end['mine.txt'], start['mine.txt'], 'your file changed'); assert.equal(end[path.join('my folder', 'ñ.txt')], start[path.join('my folder', 'ñ.txt')]);
  if (lib) assert.equal(fs.readFileSync(path.join(dir, 'node_modules', 'lib', 'index.js'), 'utf8'), 'lib', 'node_modules was touched');
  if (s.result === 'ok' && end['test.js']) assert(!broken, 'it says the check passes, but it does not');
  if (s.result === 'ok' && end['test.js'] && s.night?.check) execFileSync(process.execPath, ['test.js'], { cwd: dir });
  if (s.night?.green && s.night.check) assert(works(), `it worked once and now it doesn't: ${note}\n${log.slice(-25).join('\n')}`);
  if (fs.existsSync(h.copies.base)) left = fs.readdirSync(h.copies.base); assert.deepEqual(left, [], 'copies left behind');
  assert.equal(h.live.size, 0, 'an agent is still running');
  assert(!s.restore, 'left in the middle of a search');
  h.snaps.take('t'); h.s.snap = first || h.s.snap; h.undoInfo(); h.undo(); assert.deepEqual(files(dir), start, 'undo did not bring everything back');
  h.close(); seen[s.result] = (seen[s.result] || 0) + 1;
  console.log(`${String(i).padStart(3)} ${speed.padEnd(6)} ${short ? 'quick' : 'night'} ${String(Math.round((Date.now() - t0) / 1000)).padStart(3)}s  ${stops} stops ${reopened} reopened ${quicks} small  ${note.slice(0, 110)}`);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); try { fs.rmdirSync(h.copies.base); } catch {}
}
fs.rmSync(process.env.HIVE_HOME, { recursive: true, force: true }); console.log(`\n${runs} runs survived:`, seen); process.exit(0);

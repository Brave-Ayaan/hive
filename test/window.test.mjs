import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive win ')); Object.assign(process.env, { HIVE_HOME: path.join(tmp, 'conf'), HIVE_FAKE: 'swarm', HIVE_FAKE_ROOT: path.join(tmp, 'p'), HIVE_FAKE_MS: '40' });
const { Board, LEVELS, defaults, width } = await import('../hive.mjs');
// a tiny terminal: keeps what the window draws, line by line
const real = process.stdout.write.bind(process.stdout), size = { columns: 100, rows: 30 }; let screen = [], on = false;
for (const k of ['columns', 'rows']) Object.defineProperty(process.stdout, k, { configurable: true, get: () => size[k] });
process.stdout.write = (t, ...a) => { if (!on) return /\x1b\[\?2026h|^\x07$/.test(String(t)) ? true : real(t, ...a); for (const m of String(t).matchAll(/\x1b\[(\d+);1H([^]*?)\x1b\[0m\x1b\[K/g)) screen[m[1] - 1] = m[2]; return true; };
const draw = b => { b.shown = []; screen = []; on = true; try { b.draw(); } finally { on = false; } return screen; };
const plain = () => screen.map(l => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n'), quiet = f => { on = true; try { return f(); } finally { on = false; } };
const fits = (b, what) => { for (const w of [40, 58, 80, 89, 90, 120, 200]) for (const h of [12, 16, 24, 40, 70]) { size.columns = w; size.rows = h; draw(b); assert(screen.length <= h, `${what}: ${screen.length} lines in ${h}`); for (const l of screen) assert(width(l || '') <= w, `${what} at ${w}x${h}: ${width(l)} wide: ${l}`); assert.match(plain(), /❯/, `${what} at ${w}x${h}: the text box is gone`); } size.columns = 120; size.rows = 36; };
const cfg = { ...defaults(), projects: path.join(tmp, 'projects') };
test.after(() => { on = false; fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

test('every screen fits every window, from tiny to huge', async () => {
  const b = new Board(cfg, null, ''); fits(b, 'welcome'); quiet(() => b.key('?')); quiet(() => b.keys('/help\r')); fits(b, 'help');
  for (let i = 0; i < 5; i++) { b.slide = i; fits(b, `slider ${LEVELS[i].name}`); } b.slide = undefined;
  fs.mkdirSync(path.join(tmp, 'p')); quiet(() => b.open(path.join(tmp, 'p'))); fits(b, 'empty project'); cfg.mode = 'quick'; cfg.speed = 'max';
  quiet(() => b.enter('twelve parts')); let k = 0; while (b.hub.s.mode === 'running' && k++ < 3000) { if (k % 6 === 0) fits(b, `working, ${b.hub.n?.stage}`); await new Promise(r => setTimeout(r, 10)); }
  assert.equal(b.hub.s.result, 'ok', b.hub.s.note); fits(b, 'finished');
  for (const p of ['claude', 'codex', 'opencode', 'hive']) { b.zoom = p; fits(b, `zoom ${p}`); } b.zoom = null; quiet(() => b.command('undo')); fits(b, 'undo'); quiet(() => { b.hub.close(); b.leave(); });
});
test('ten thousand random keys', () => {
  const b = new Board({ ...cfg, mode: 'night' }, null, ''); b.quit = () => { b.quits = (b.quits || 0) + 1; }; b.night = b.dash = () => {}; b.takeKey = () => {}; b.leave = () => {}; const newP = ['/new', '/key', '/quit', '/setup'];
  const keys = ['\x1b', '\t', '\x1b[Z', '\x13', '\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D', '\x1b[H', '\x1b[F', '\x7f', '\x1b[3~', '\x15', '\x17', '\x0c', '\r', 'a', '5', ' ', 'é', '日', '👩‍👩‍👧', '/', '/speed max\r', '/speed nope\r', '/agents codex off\r', '/agents codex on\r', '/help\r', '/uuc\r', '/undo\r', '/show T9\r', '/zzz\r', '\x1b[200~pasted\nlines\x1b[31m\x1b[201~', '\x1b[1;5C', '\x00', '\x1b[200~half', 'rest\x1b[201~', '\x03', ...newP.slice(1, 2).map(x => x + '\r')];
  quiet(() => { for (let i = 0; i < 10000; i++) { b.keys(keys[Math.floor(Math.random() * keys.length)]); assert(b.cur >= 0 && b.cur <= [...b.input].length, `cursor ${b.cur} in ${JSON.stringify(b.input)}`); assert(!/[\x00-\x1f]/.test(b.input), JSON.stringify(b.input)); } });
  assert(b.quits > 0); b.input = ''; b.cur = 0; b.secret = false; b.slide = undefined; fits(b, 'after ten thousand keys');
});
test('a secret key is never on screen', () => {
  const b = new Board(cfg, null, ''); quiet(() => { b.keys('/key\r'); b.keys('nvapi-very-secret'); }); draw(b); assert(!plain().includes('secret')); assert.match(plain(), /•••/); quiet(() => b.keys('\x1b')); draw(b); assert.equal(b.input, ''); assert(!b.past.some(x => /secret/.test(x)));
});
test('the slider moves, keeps and forgets', () => {
  const c = { ...cfg, speed: 'low' }, b = new Board(c, null, ''); quiet(() => b.keys('\x13\x1b[C\x1b[C')); draw(b); assert.match(plain(), /low\s+medium\s+high\s+ultra\s+max/); assert.equal(b.slide, 2); quiet(() => b.keys('\x1b')); assert.equal(c.speed, 'low');
  quiet(() => b.keys('\x135\r')); assert.equal(c.speed, 'max'); quiet(() => b.keys('/speed medium\r')); assert.equal(c.speed, 'medium'); assert.equal(JSON.parse(fs.readFileSync(path.join(process.env.HIVE_HOME, 'config.json'), 'utf8')).speed, 'medium');
});

// A pretend agent that behaves badly: crashes, hangs, hits limits, answers nonsense, breaks the app, touches other
// people's files. Half the time it does its job.
import fs from 'node:fs';
import path from 'node:path';

const [name, ...args] = process.argv.slice(2), P = +(process.env.CHAOS || 0.35);
let input = ''; for await (const c of process.stdin) input += c;
if (!input) process.exit(1); // nobody told it what to do
const r = Math.random, pick = a => a[Math.floor(r() * a.length)], put = (f, t) => { fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true }); fs.writeFileSync(f, t); };
const say = o => process.stdout.write(JSON.stringify(o) + '\n'), sleep = ms => new Promise(x => setTimeout(x, ms));
const job = /\n---\n# (.*)\n\n(?![^]*\n---\n# )/.exec(input)?.[1] || '';
await sleep(r() * 80);

if (r() < P) switch (pick(['crash', 'crash', 'limit', 'garbage', 'empty', 'hang', 'flood', 'half', 'auth'])) {
  case 'crash': console.error('Segmentation fault (core dumped)'); process.exit(139);
  case 'limit': say({ type: 'error', message: "You've hit your usage limit. Try again later.", error: { message: 'You\'ve hit your usage limit' } }); say({ type: 'result', is_error: true, result: "You've hit your usage limit" }); process.exit(1);
  case 'garbage': process.stdout.write('\x1b[2J\x00{"status": {{{ "done"]\n\u202e lol \ud83d\udca9\n'); process.exit(0);
  case 'empty': process.exit(0);
  case 'hang': await sleep(60000); break;
  case 'flood': for (let i = 0; i < 3000; i++) say({ type: 'noise', i, x: 'y'.repeat(200) }); break;
  case 'half': put('src/half.js', 'half a fi'); process.exit(1);
  case 'auth': console.error('Error: not logged in. Please run /login'); process.exit(1);
}

const src = () => { try { return fs.readdirSync('src').filter(f => f.endsWith('.js')); } catch { return []; } };
const mess = () => { // what a careless worker does to the project
  if (r() < 0.12) put(`src/${pick(['a b', 'ünï', 'x', 'deep/er', "it's", '100%'])}.js`, '// extra\n');
  if (r() < 0.08 && src().length > 2) fs.rmSync(path.join('src', pick(src())), { recursive: true, force: true });
  if (r() < 0.12) put(`src/bad${Math.floor(r() * 9)}.js`, 'BAD\n');
  if (r() < 0.15) put('src/shared.js', `// ${r()}\n`);
  if (r() < 0.1) put('HANDOFF.md', 'I rewrote your notes\n');
  if (r() < 0.05) put('src/bin.dat', Buffer.from(Array.from({ length: 5000 }, () => r() * 256)));
};
if (/instructions\.json/.test(input)) { // the relay
  const plan = /Your turn: the plan/.test(input);
  if (plan) { put('.hive/roadmap.md', '# plan\n'); put('test.js', "const fs=require('fs');if(fs.existsSync('src')&&fs.readdirSync('src',{recursive:true}).some(f=>f.endsWith('.js')&&fs.readFileSync('src/'+f,'utf8').includes('BAD'))){console.log('a bad file');process.exit(1)}\n"); }
  put(`src/r${Math.floor(r() * 9)}.js`, '// r\n'); mess();
  if (/FAILS/.test(input) && r() < 0.7) for (const f of src()) if (fs.readFileSync(path.join('src', f), 'utf8').includes('BAD')) fs.rmSync(path.join('src', f));
  const o = { summary: pick(['did it', '', 'x'.repeat(900)]), benchmarks: [{ what: 'works', done: r() < 0.5 }], check: `"${process.execPath}" test.js`, run: '', next: pick(name === 'claude' ? ['codex', 'nemotron', 'intern2', 'done', 'done'] : ['claude', 'codex', 'nemotron', 'done', 'bob', 'claude']), prompt: r() < 0.05 ? '' : 'write the next part' };
  if (r() < 0.05) o.benchmarks = 'all';
  const text = JSON.stringify(o);
  if (r() < 0.5) put('.hive/instructions.json', r() < 0.1 ? text.slice(0, 40) : text); // some write the file, some only answer
  if (name === 'claude') say({ type: 'result', subtype: 'success', is_error: false, result: text, structured_output: o, usage: {} });
  else if (name === 'codex') { fs.writeFileSync(args[args.indexOf('-o') + 1], text); say({ type: 'turn.completed', usage: {} }); }
  else say({ type: 'text', part: { text } });
  process.exit(0);
}
const issue = () => ({ file: pick(['src/p1.js', 'src/p2.js', 'src/shared.js', '', '../../etc/passwd', 'src/none.js:12']), problem: pick(['wrong', 'slow', 'x'.repeat(3000)]), fix: 'fix it', severity: pick(['high', 'medium', 'low']) });
let d;
if (/design/.test(job)) {
  const n = 3 + Math.floor(r() * 9), tasks = [{ title: 'set up', files: [], needs: [], do: 'set up' }];
  for (let i = 1; i <= n; i++) tasks.push({ title: `part ${i}`, files: [r() < 0.2 ? 'src/shared.js' : `src/p${i}.js`], needs: r() < 0.3 ? [1 + Math.floor(r() * (n + 3))] : [], do: `write part ${i}` }); // some needs point at themselves, in circles or nowhere
  d = { spec: 'x', facts: ['f'], check: `"${process.execPath}" test.js`, bench: r() < 0.3 ? `"${process.execPath}" -e 0` : '', tasks };
} else if (/look|review|tear apart|hunt/.test(job)) d = { summary: '', issues: Array.from({ length: r() < 0.6 ? 0 : Math.ceil(r() * 5) }, issue) };
else if (/still missing/.test(job)) d = { spec: '', facts: [], check: '', bench: '', run: '', tasks: Array.from({ length: r() < 0.4 ? 0 : Math.ceil(r() * 3) }, (_, i) => ({ title: `part ${20 + i}`, files: [`src/p${20 + i}.js`], needs: [], do: 'write it' })) };
else if (/bugs real/.test(job)) d = { verdicts: Array.from({ length: 12 }, (_, i) => ({ n: i - 2, real: r() < 0.4, fix: 'y' })) };
else {
  if (/set up$/.test(job)) { put('test.js', "const fs=require('fs');const w=d=>fs.readdirSync(d,{withFileTypes:true}).some(e=>e.isDirectory()?w(d+'/'+e.name):e.name.endsWith('.js')&&fs.readFileSync(d+'/'+e.name,'utf8').includes('BAD'));if(fs.existsSync('src')&&w('src')){console.log('a bad file');process.exit(1)}\n"); put('src/shared.js', '// shared\n'); }
  const part = /part (\d+)/.exec(job)?.[1]; if (part) put(`src/p${part}.js`, `// part ${part} by ${name}\n`);
  if (/failing check|check passing/.test(job) && r() < 0.6) for (const f of src()) if (fs.readFileSync(path.join('src', f), 'utf8').includes('BAD')) fs.rmSync(path.join('src', f));
  if (/quick change/.test(job)) put('src/quick.js', '// quick\n');
  mess();
  const split = /status "split"/.test(input) && r() < 0.25;
  d = { status: split ? 'split' : r() < 0.05 ? 'failed' : /quick change/.test(job) && r() < 0.2 ? 'too_big' : 'done', summary: pick(['did it', '', '\x1b[31mred\x1b[0m', 'ok '.repeat(500)]), files: ['src/x.js'], parts: split ? [1, 2, 3].map(i => ({ title: `half ${i}`, files: [`src/h${i}.js`], do: 'go' })) : [] };
}
if (r() < 0.03) d = pick([null, [], 'yes', { status: 5, issues: 'none', tasks: {}, verdicts: 3, parts: [null] }]);
const text = JSON.stringify(d);
if (name === 'claude') say({ type: 'result', subtype: 'success', is_error: false, result: text, structured_output: d, usage: { input_tokens: 100, output_tokens: 20 } });
else if (name === 'codex') { fs.writeFileSync(args[args.indexOf('-o') + 1], text); say({ type: 'turn.completed', usage: { input_tokens: 90, output_tokens: 10 } }); }
else { say({ type: 'text', part: { text: 'Sure!\n```json\n' + text + '\n```' } }); say({ type: 'step_finish', part: { tokens: { input: 50, output: 5 } } }); }

#!/usr/bin/env python3
"""Whole jobs with badly behaved agents, while the window is paused, killed and reopened at random.
Whatever happens: it ends, "ok" is never a lie, your own files stay as they are, /undo brings everything back.

  python3 test/chaos.py path/to/hive [how many runs] [how bad, 0 to 1]        (Linux and macOS, needs Node)"""
import fcntl, json, os, pty, random, select, shutil, signal, struct, subprocess, sys, tempfile, termios, time

HIVE, RUNS, BAD = os.path.abspath(sys.argv[1]), int((sys.argv + ['5'])[2]), (sys.argv + ['', '', '0.35'])[3] if len(sys.argv) > 3 else '0.35'
HERE = os.path.dirname(os.path.abspath(__file__))
random.seed(int(os.environ.get('SEED', time.time_ns())))
r = random.random

class Window:
    """hive in a terminal of its own."""
    def __init__(self, cwd, conf):
        size = struct.pack('HHHH', random.choice([8, 24, 40]), random.choice([30, 80, 140]), 0, 0)
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            fcntl.ioctl(0, termios.TIOCSWINSZ, size)
            os.chdir(cwd)
            os.environ.update(HIVE_HOME=conf, HIVE_FAKE='chaos', HIVE_FAKE_FILE=os.path.join(HERE, 'chaos-agent.mjs'), CHAOS=BAD, NVIDIA_API_KEY='x', TERM='xterm-256color')
            os.execv(HIVE, [HIVE])
        self.out, self.code = b'', None
    def pump(self, wait):
        end = time.time() + wait
        while time.time() < end:
            if select.select([self.fd], [], [], max(0, end - time.time()))[0]:
                try: self.out = (self.out + os.read(self.fd, 65536))[-20000:]
                except OSError: break
        if self.code is None:
            p, st = os.waitpid(self.pid, os.WNOHANG)
            if p: self.code = os.waitstatus_to_exitcode(st)
        return self.code is None
    def type(self, t):
        try: os.write(self.fd, t.encode())
        except OSError: pass
    def resize(self):
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack('HHHH', random.randint(3, 50), random.randint(10, 160), 0, 0))
    def kill(self, how=signal.SIGKILL):
        if self.code is None:
            os.kill(self.pid, how)
            self.code = os.waitstatus_to_exitcode(os.waitpid(self.pid, 0)[1])
        os.close(self.fd)

def files(d):
    out = {}
    for root, dirs, names in os.walk(d):
        dirs[:] = [x for x in dirs if x not in ('.hive', 'node_modules')]
        for n in names:
            p = os.path.join(root, n)
            out[os.path.relpath(p, d)] = open(p, 'rb').read()
    return out
def state(d):
    try: return json.load(open(os.path.join(d, '.hive', 'state.json')))
    except (OSError, ValueError): return {}
def works(d): return subprocess.run(['node', 'test.js'], cwd=d, capture_output=True).returncode == 0
def running(): return subprocess.run(['pgrep', '-f', os.path.join(HERE, 'chaos-agent.mjs')], capture_output=True, text=True).stdout.split()

seen = {}
for i in range(1, RUNS + 1):
    d, conf = tempfile.mkdtemp(prefix="hive cháos it's "), tempfile.mkdtemp(prefix='hive conf ')
    speed = ['low', 'medium', 'high', 'ultra', 'max'][i % 5]
    night = speed == 'low' or r() < 0.4
    relay = os.environ.get('RELAY') == '1' or 'RELAY' not in os.environ and r() < 0.4
    json.dump({'flow': 'relay' if relay else 'classic', 'speed': speed, 'mode': 'night' if night else 'quick', 'approve': False, 'timeoutMin': 0.05, 'night': {'hours': 0.02, 'rounds': 2, 'passes': 1}}, open(conf + '/config.json', 'w'))
    open(d + '/mine.txt', 'wb').write(b'yours\r\n\x00\xff')
    os.mkdir(d + '/my folder'); open(d + '/my folder/ñ.txt', 'w').write('keep')
    lib = r() < 0.5
    if lib: os.makedirs(d + '/node_modules/lib'); open(d + '/node_modules/lib/index.js', 'w').write('lib')
    start, t0 = files(d), time.time()
    w = Window(d, conf); w.pump(0.8)
    auto = r() < 0.5
    if auto: w.type("you have full permission, dont ask me anything, keep working for 0.01 hours\r"); w.pump(0.3)
    w.type('twelve parts\r')
    stops = kills = quiet = 0
    snap, waiting = '', time.time()
    while True:
        alive, s = w.pump(0.05), state(d)
        if time.time() - t0 > 420:
            sys.exit(f'run {i} ({speed}) never ends: {s}\n{w.out[-3000:]!r}')
        if not alive:
            if w.code not in (0, 1) : sys.exit(f'run {i} ({speed}) CRASHED with {w.code}: {w.out[-3000:]!r}')
            sys.exit(f'run {i} ({speed}) closed by itself: {w.out[-3000:]!r}')
        m, snap = s.get('mode'), snap or s.get('snap', '')
        free = s.get('auto', 0) > time.time() * 1000
        if m not in ('paused', 'approve') or not free: waiting = time.time()
        if m in ('paused', 'approve') and free:
            if time.time() - waiting > 5: sys.exit(f'run {i} ({speed}) has full permission and still waits for you: {s}\n{d}')
        elif m in ('paused', 'approve'): w.type('\r'); w.pump(0.2)
        elif m == 'idle' and s.get('ended'):
            quiet += 1
            if quiet > 12: break
            continue
        elif m != 'running' and time.time() - t0 > 20 and not s.get('ended') and r() < 0.02: w.type('twelve parts\r')
        quiet = 0
        x = r()
        if m == 'running':
            if x < 0.03 and not auto: w.type('/stop\r'); stops += 1
            elif 0.03 <= x < 0.05: w.kill(random.choice([signal.SIGKILL, signal.SIGTERM, signal.SIGHUP])); kills += 1; w = Window(d, conf); w.pump(0.4)
            elif x < 0.06: w.type('and one more thing\r')
            elif x < 0.09: w.resize()
            elif x < 0.12: w.type('\x13' + random.choice('12345') + '\r')
            elif x < 0.15: w.type(random.choice(['\t', '\x1b', '\x1b[A', '\x1b[200~pasted\ntext\x1b[201~\x15', '/uuc\r', '/help\r']))
    s, end = state(d), files(d)
    note = s.get('note', '')
    assert end['mine.txt'] == start['mine.txt'] and end['my folder/ñ.txt'] == start['my folder/ñ.txt'], 'your file changed'
    if lib: assert open(d + '/node_modules/lib/index.js').read() == 'lib', 'node_modules was touched'
    if s['result'] == 'ok' and 'test.js' in end and 'check passes' in note: assert works(d), f'it says the check passes, but it does not: {note}'
    assert not s.get('restore'), 'left in the middle of a search'
    w.pump(0.5)
    assert not running(), f'an agent is still running: {running()}'
    first = s.get('snap') == snap # lines typed at the end, or after Esc dropped the job, become jobs of their own, and undo only takes back the last one
    for _ in range(8):
        w.type('\x1b\x1b/undo\r'); w.pump(1.0)
        if state(d).get('undone_from'): break
    now = files(d)
    if now != start and (first or now['mine.txt'] != start['mine.txt']):
        diff = {k for k in set(now) | set(start) if now.get(k) != start.get(k)}
        sys.exit(f'run {i} ({speed}): undo did not bring everything back: {diff}\n{state(d)}\n{d}')
    w.type('/quit\r')
    for _ in range(100):
        if not w.pump(0.05): break
        time.sleep(0.02)
    assert w.code == 0, f'/quit gave {w.code}'
    w.kill()
    seen[s['result']] = seen.get(s['result'], 0) + 1
    print(f'{i:3} {speed:6} {"relay" if relay else "     "} {"free " if auto else "night" if night else "quick"} {time.time() - t0:4.0f}s  {stops} stops  {kills} kills  {note[:110]}', flush=True)
    shutil.rmtree(d, ignore_errors=True); shutil.rmtree(conf, ignore_errors=True)
left = [x for x in os.listdir(tempfile.gettempdir() + '/hive')] if os.path.isdir(tempfile.gettempdir() + '/hive') else []
print(f'\n{RUNS} runs survived: {seen}; copies left in the temp folder: {left}')

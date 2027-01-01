<div align="center">

<img src="docs/logo.svg" width="380" alt="hive">

### All your coding agents in one window. You say what you want, they build it.

Claude Code and Codex are the senior developers. A free model is the intern who writes the code.<br>
Run one careful agent all night, or slide it up to a swarm of 24.

[![build](https://github.com/Brave-Ayaan/hive/actions/workflows/build.yml/badge.svg)](https://github.com/Brave-Ayaan/hive/actions/workflows/build.yml)
![written in Blood](https://img.shields.io/badge/written_in-Blood-DF8CA3)
![memory](https://img.shields.io/badge/memory-5_MB-80808A)
![license](https://img.shields.io/badge/license-MIT-80808A)

<img src="docs/demo.gif" width="900" alt="Moving the speed slider to max, typing an idea, and a swarm building it piece by piece">

<sub>The real program with scripted pretend agents, so it's much faster than real models are.</sub>

</div>

## Why

You have Claude Code. You have Codex. You have a free model somewhere. And you spend the evening copying text from one to the other.

hive does the passing around. It isn't an AI itself: it's a small program that hands out work, merges it, runs the tests, and takes back whatever breaks the app. So nothing is spent on agents chatting with each other.

- 🎚️ **A speed slider**, from one agent at a time to 24 at once
- 🔍 **It finds the bad piece by itself.** When 30 merged pieces break the tests, hive tracks down the one that did it
- 🌙 **All-night mode**: design, build, review, break, speed up, for hours, without you
- 📏 **UUC**: how much work Claude and Codex have left, in lines of code instead of percentages you can't compare
- ⏪ **`/undo`** takes a whole job back
- 🩸 **One 3 MB program**, written in [Blood](https://github.com/anomalyco/blood). It needs about 5 MB of memory and starts at once

## Start

You need [git 2.38+](https://git-scm.com), and at least one of [Claude Code](https://code.claude.com/docs), [Codex](https://github.com/openai/codex) or [OpenCode](https://opencode.ai), signed in.

With [Scoop](https://scoop.sh):

```powershell
scoop install https://github.com/Brave-Ayaan/hive/releases/latest/download/hive.json
```

To update later, close hive and run `scoop update hive`, or `scoop update *` for everything you have from Scoop.

Without Scoop: get `hive.exe` from [Releases](https://github.com/Brave-Ayaan/hive/releases) and run `.\hive.exe setup` in the folder it's in. That puts it in `~\.local\bin`.

In a new terminal:

```sh
hive selftest    # a whole night and a swarm with pretend agents, no tokens
hive doctor      # what it found and how much of your limits is left
```

Windows may warn you about `hive.exe` because it isn't signed. If you'd rather not trust it, build it from the code.

Want the free intern? Install OpenCode (`npm install -g opencode-ai`), get a free key at [build.nvidia.com](https://build.nvidia.com), and type `hive key`.

Then:

```sh
hive             # say what you want to make
```

## The relay

What you type goes to Claude. He's the boss.

1. hive looks at how much everyone has left, and writes **`.hive/prompt.md`**: who Claude is, his team, what each one is good at and has left, and your exact words in quotation marks. Fresh with every job. Then Claude gets one line: *read it and do what it says*.
2. Claude makes the whole plan (`.hive/roadmap.md`) and decides **who builds first**. Simple app: an intern, right away. Hard one: Claude lays down the structure and the others fill it in.
3. When he's finished, he writes **`.hive/instructions.json`** as the very last thing: who's next and what to tell him. hive sees the file and starts the next one. You press nothing.
4. That one works, ticks off the benchmarks, and writes the instructions for the one after him. One at a time, always from what's really there.
5. It ends with Claude. He reviews it, sends it back if it isn't good enough, and only he can say done. hive runs the tests after every turn, and "done" with failing tests goes back to him.

![Claude, Codex, Nemotron and Claude again](docs/relay.png)

If someone is at his limit, the next best takes his turn. Whatever you type meanwhile goes into the next prompt. Everything everybody was told stays in `.hive/prompts`. In a new folder Claude Code asks once if you trust it: `alt+j`, `↓` to Yes, Enter.

`Shift+Tab` switches to the other two ways of working: **quick** (one job, as fast as the slider says) and **all night**.

## Three pages

**`alt+1` hive** is the overview: who's doing what, who said what, how far it is.

**`alt+2` terminals** are the real programs: Claude Code, Codex and two OpenCodes, side by side. When hive has a job it starts it in one of these windows, so you see the prompt go in and everything that happens after. They're not pictures: click in one and type, press Esc to stop him, scroll up, use his own commands.

**`alt+3` changes** is every file the agents touched since the job started, line by line. Go to a line, type what should be different there and press Enter: it goes to the agents, together with the file and the line.

`alt+p` (or `/`, or `ctrl+p` on pages 1 and 3) lists every command. Type a few letters and press Enter.

Every agent has a sign on all three pages: a spinner while he works, `✓` done, `!` **needs you**. Then hive rings, changes the window title and, in terminals that can, shows a message on the desktop. `alt+j` jumps to him.

![The real programs inside hive](docs/terminals.png)

- hive stays behind them. It knows a job is done because the agent writes his answer to a file, and **it never presses a key for you**: when a program asks for your permission, that question waits for you.
- A window you've typed in during the last minute isn't taken. With more workers than windows, the rest run behind the scenes. So do Codex's reviews, because his read-only mode can't write the answer file.
- Claude's window needs you to say once that you trust the project folder.
- `alt+n` next window, `alt+f` one big, with a list of all four beside it. `/windows off` keeps all jobs behind the scenes.

Start with **`/setup`**: it installs what's missing with npm, opens the sign-ins and asks for the free NVIDIA key.

### Two interns

OpenCode runs twice: once with Nemotron 3 Ultra through your free NVIDIA key, once with a free model OpenCode brings along, no key needed. Nemotron also turns what you said into a short, clear order, so the expensive models don't read every detour. The lead designer still gets your own words. Free models may learn from what they're sent, so keep private code away from them, or turn the second one off with `"second": "off"`.

Why no Freebuff? Its terms don't allow another program to operate it.

## Dynamic

`/dynamic` picks the number of helpers from what's left of your limits: up to 6 Claudes with plenty left, 2 when it's getting low, none when it's nearly gone. In the last hour or so before the 5 hours start over it speeds up, because what's left then is lost anyway. Nobody is cut off: he finishes his piece, there's just no next one.

## The slider

<img src="docs/slider.png" width="800" alt="The speed slider at max">

**Ctrl+S**, then ← →.

| | who works | good for |
|---|---|---|
| **low** | one agent at a time | quality while you sleep |
| **medium** | 3 free interns side by side, on parts that share no files | saving time, not usage |
| **high** | up to 7: Claude, Codex and interns | most things |
| **ultra** | up to 12, and a worker whose piece is too big gets helpers | big apps |
| **max** | up to 24, mostly Haiku, on tiny pieces, then polished about 10 lines at a time | limits that reset soon anyway |

ultra and max are risky and use up your limits much faster. hive says so before you pick them.

From **high** up, a small change to an app you already have ("make the button blue") goes to one quick worker, with no planning round.

### How a swarm doesn't turn into a mess

```mermaid
flowchart LR
  you([your idea]) --> design[Claude designs it<br/>and cuts it up]
  design --> a[worker<br/>own copy]
  design --> b[worker<br/>own copy]
  design --> c[worker<br/>own copy]
  a --> merge{{hive merges<br/>each piece as<br/>one saved step}}
  b --> merge
  c --> merge
  merge --> check{tests<br/>pass?}
  check -- yes --> review[review and polish]
  check -- no --> hunt[find the one<br/>bad piece] --> fix[fix it or<br/>do it again] --> check
```

Every worker gets a copy of the project, so nobody trips over anybody. If the tests break after merging, hive goes back through the saved steps, halving what's left each time. Finding one bad piece among 30 takes about 5 test runs, and only that piece is done again.

It can only find what your tests can see. That's why the design always includes real tests.

## All night

**Shift+Tab** switches between a quick job and all night.

| stage | who | what happens |
|---|---|---|
| design | Claude | every decision, split into tasks |
| refine | Codex | makes the design better |
| build | the intern | writes the code |
| review | Codex and Claude in turn | find problems, the intern fixes them, until both are happy |
| 10x | each senior, once | "a friend found a 10x fix in this, he won't say what" |
| break | the intern | acts like a million users, then goes through every file line by line; a senior throws out made-up bugs |
| speed | the intern | one file at a time; only changes that measure at least 3% faster stay |
| final | Claude | one last deep look |

Once the app works, a change that breaks the tests is fixed or taken back. Close the window whenever you like: open `hive` there again and it goes on.

`HANDOFF.md` in the project is the shared memory. `PROMPT.md` holds the rules every agent gets, and you can edit it.

## Full permission

Going to bed? Say it in your own words:

> you have full permission, don't ask me anything, keep working for 8 hours

or type `/auto 8`. Without a number it's 10 hours. Put it in the same message as the job, before it, or in the middle of one. Until the time is up, hive:

- **never asks.** It picks what fits best and goes on
- **waits out limits** and sign-in problems, and tries errors again, a little later each time
- **goes on after a crash** or a closed window, as soon as you open hive again
- **finds more to do** when the job is done: what you asked for that's missing, what would confuse someone, missing tests. Each round is built, reviewed and tested like the first. It stops early only when two agents in a row find nothing worth doing

It's permission to decide, not to go anywhere: everything under [Safety](#safety) still counts, agents are told never to push or publish, and `/undo` takes the whole night back. `/stop` or `/auto off` ends it. Without the window: `hive run "…" --yes --auto 8`.

## UUC, the unified usage counter

20% of Codex and 20% of Claude aren't the same amount of work. So hive turns both into one unit:

> **1 UUC = one finished line of code**, thinking and reading included.

```
Claude    14,000 UUC          70% of 5h left                    500 per line
Codex     6,400 UUC           80% of 5h · 95% of week left      250 per line
Intern    ∞ UUC               free
Total     20,000 UUC          plus the intern
```

The percentages come from Claude Code and Codex themselves and are exact. UUC is an estimate. Nobody publishes how much a limit really is, so it starts as a guess from your plan and is there at once. Then it moves towards your own numbers, from the logs both programs already keep on your computer: tokens used ÷ percentage used gives the whole limit, and the lines those tokens wrote give the price of a line. hive reads the logs locally and keeps only totals.

Claude and Codex stop at 90% of their limits by default and come back when they reset.

### The calculator

Any number, at once, without asking anyone:

```
/calc claude 98                 about 2,900 lines in these 5 hours, 20 small features or 2 small apps
/calc claude 98 codex 40        both, and together
/calc claude 60 week            of the weekly limit
/calc 3000 lines                how much of each limit that would take
```

Or just type `if claude has 98% left`. In a normal terminal: `hive calc claude 98`. hive reads your plan from Claude Code and Codex; if it has the wrong one, `/plan claude max` or `/plan codex plus`.

### When Claude's usage can't be read

hive asks Claude Code itself, then runs `claude -p /usage`, then opens it in a hidden window and reads its `/usage` screen, then looks at what Claude Code last saved, and at last asks you: `/usage claude 40 62` (used in this session, and this week). `hive usage` shows which ways work on your PC.

Codex works the same way: hive asks Codex itself, then reads its `/status` screen, then looks at what Codex noted in its last chat, and you can type it too: `/usage codex 20 40`. When there's no number, hive says why. Only a ChatGPT sign-in has limits to show; with an API key there are none (`/login codex` changes that).

An `ANTHROPIC_API_KEY` on your PC would make Claude Code use that key instead of your plan. If you're signed in with a plan, hive leaves the key out. `HIVE_USE_API_KEY=1` uses it anyway.

## Keys

| | |
|---|---|
| **Ctrl+S** | the speed slider, for quick and all night |
| **Shift+Tab** | relay, quick or all night |
| **/** or **Ctrl+P** | every command |
| **Alt+1 2 3** | overview, real windows, changes |
| **Alt+J** | to the agent who needs you |
| **Tab** | one agent big, then the next |
| `/stop`, Enter | pause, go on |
| `/auto 8`, `/auto off` | full permission for 8 hours, or the end of it |
| `/undo` | the files as they were before the job |
| `/open` | a recent project |
| `/calc claude 98` | what a percentage is worth |
| `/uuc` | how much work everyone has left |
| `/help` | the rest |

Without the window: `hive run "add a dark mode" --speed high --yes`. From inside Claude Code: `/hive what you want`.

## Safety

Agents run commands in the project folder without asking you. Use hive for projects, not for a folder with things you can't lose.

- Codex works in its own sandbox, and Claude in its `auto` permission mode. hive never uses the modes that switch those off.
- The intern has **no sandbox**. He's refused `git push`, publishing, global installs, registry changes, and editing files outside the project, but that's a list of rules, not a wall.
- Your NVIDIA key isn't handed to the intern. hive keeps it and adds it to his requests itself. It's stored encrypted for your account on Windows, and in a file only you can read elsewhere.
- What the intern reads goes to NVIDIA. Their free key is meant for prototyping, so keep private data out of those projects.
- hive won't open in your home folder, a drive or a system folder.
- `/undo` covers everything except files git ignores.

## Settings

`~/.config/hive/config.json`

| | |
|---|---|
| `projects` | where new projects go |
| `mode`, `speed` | what it starts with |
| `night` | `hours` (10), `limit` in % (90), `rounds` of review (8), `passes` (5) |
| `planner` | Claude's model for design |
| `agents` | model, effort and on/off for each |
| `nvidia.model` | another free model |

hive also starts fewer workers when memory runs low. An intern takes about 1 GB, a Claude or Codex worker much less.

## Releasing

Change the version in `src/config.blood` and `src/package.blood`, commit, then:

```sh
git tag v5.1.1
git push origin main v5.1.1
```

GitHub builds `hive.exe`, tests it and makes the release with the Scoop file in it.

## Build it yourself

Install [Blood](https://github.com/anomalyco/blood) **0.0.28**. On Windows it also needs LLVM and the Visual Studio Build Tools (C++). Then:

```sh
cd src
blood build -o ../hive.exe    # ../hive on Linux
```

Blood is brand new and changes with every version until 1.0, so hive is tied to that one. If you'd rather have something older and calmer, the same app in Node is under the tag [`v3.0`](https://github.com/Brave-Ayaan/hive/tree/v3.0).

| | Node (3.0) | Blood |
|---|---|---|
| memory with the window open | 60 MB | 5 MB |
| time to start | 45 ms | 1 ms |
| needs installed besides git | Node | nothing |

<sub>Measured on Linux. The agents themselves need far more than either.</sub>

### How it's put together

hive runs on one thread. Whoever has to wait calls `App.tick`, which draws the window, reads the keys and keeps the intern's connection going, so nothing ever blocks. A running agent is a `linear` value in Blood: code that could forget to end one doesn't compile.

| | |
|---|---|
| `hub.blood` | the app itself: waiting, asking, checking |
| `relay.blood` | the relay, and what everyone is told |
| `job.blood` | the stages of a quick job and of a night |
| `swarm.blood` | many workers at once, merging, finding the bad piece |
| `git.blood` | snapshots and copies, in a private git folder |
| `agent.blood`, `proc.blood` | starting Claude Code, Codex and OpenCode |
| `gate.blood` | keeps your NVIDIA key away from the intern |
| `term.blood` | the real programs in their windows |
| `usage.blood` | reading the limits, and dynamic mode |
| `setup.blood` | `/setup` |
| `auto.blood` | full permission |
| `uuc.blood`, `calc.blood` | the usage counter and the calculator |
| `changes.blood` | the changes page |
| `ui.blood` | the window |

## Tests

```sh
cd src && blood test                 # unit tests
hive selftest                        # a whole swarm and a whole night with pretend agents
python3 test/chaos.py ./hive 20      # agents that crash, hang, lie and break things, while hive is stopped, killed and reopened
```

What they can't tell you is how good the finished apps are. That depends on the models and on your idea. Start with something small.

## License

[MIT](LICENSE)

<div align="center">

<img src="docs/logo.svg" width="380" alt="hive">

### All your coding agents in one window. You say what you want, they build it.

Claude Code and Codex are the senior developers. A free model is the intern who writes the code.<br>
Run one careful agent all night, or slide it up to a swarm of 24.

[![test](https://github.com/Brave-Ayaan/hive/actions/workflows/test.yml/badge.svg)](https://github.com/Brave-Ayaan/hive/actions/workflows/test.yml)
![one file](https://img.shields.io/badge/one_file-no_dependencies-DF8CA3)
![node](https://img.shields.io/badge/node-18%2B-80808A)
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
- 🪶 **One file, no dependencies**

## Start

You need [Node 18+](https://nodejs.org), [git 2.38+](https://git-scm.com), and at least one of [Claude Code](https://code.claude.com/docs), [Codex](https://github.com/openai/codex) or [OpenCode](https://opencode.ai), signed in.

```sh
npm install -g github:Brave-Ayaan/hive
hive setup       # settings, and /hive inside Claude Code
hive selftest    # a whole night and a swarm with pretend agents: seconds, no tokens
hive doctor      # what it found and how much of your limits is left
```

Want the free intern? Install OpenCode (`npm install -g opencode-ai`), get a free key at [build.nvidia.com](https://build.nvidia.com), and type `hive key`.

Then:

```sh
hive             # say what you want to make
```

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

## UUC, the unified usage counter

20% of Codex and 20% of Claude aren't the same amount of work. So hive turns both into one unit:

> **1 UUC = one finished line of code**, thinking and reading included.

```
Claude    14,000 UUC          70% of 5h left                    500 per line
Codex     6,400 UUC           80% of 5h · 95% of week left      250 per line
Intern    ∞ UUC               free
Total     20,000 UUC          plus the intern
```

The percentages come from Claude Code and Codex themselves and are exact. UUC is an estimate, worked out from the logs both programs already keep on your computer: tokens used ÷ percentage used gives the whole limit, and the lines those tokens wrote give the price of a line. It gets better the more you use them. hive reads the logs locally and keeps only totals.

Claude and Codex stop at 90% of their limits by default and come back when they reset.

## Keys

| | |
|---|---|
| **Ctrl+S** | the speed slider |
| **Shift+Tab** | quick or all night |
| **Tab** | one agent big, then the next |
| `/stop`, Enter | pause, go on |
| `/undo` | the files as they were before the job |
| `/open` | a recent project |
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

## Tests

```sh
npm test         # unit tests, every screen at 35 window sizes, 10,000 random keys, the selftest
npm run chaos    # whole jobs with agents that crash, hang, lie and break things, while hive is stopped and reopened
```

They need no AI and no tokens, and GitHub runs them on Windows, macOS and Linux after every push.

What they can't tell you is how good the finished apps are. That depends on the models and on your idea. Start with something small.

## License

[MIT](LICENSE)

# Terminal sessions (`terminal`)

`terminal` runs a **persistent PTY session** — a real interactive shell that stays alive between calls, so the current directory, exported variables, aliases, functions and background jobs survive. Use it for REPLs, debuggers, database clients, TUI programs, or any workflow that depends on shell state.

| Action | What it does |
| --- | --- |
| `open` | Starts a session and returns its `sessionId`, `pid`, cwd, shell fact and startup output |
| `send` | Writes `text` (with Enter unless `submit: false`) and returns the reply |
| `read` | Reads new output without writing; `waitMs` blocks until the next output arrives, `all: true` dumps the retained scrollback, `offset` re-reads from a whole-stream byte offset |
| `signal` | Delivers a signal to the foreground process group; on this platform only `SIGINT` reaches the shell |
| `close` | Ends the session and waits for the outcome its own terminate produced |
| `list` | The sessions you own |

Every session result carries `shell` (value and `output.schema`), so a context that only holds a later result still knows which local shell it is typing into.

## Backends

The backend is the dialect registry. `shell` names one of the local dialects that declare interactive-session capability — `git_bash`, `wsl_bash`, `msys2_bash` — and each executor supplies its own interactive argv:

- `bash.exe -i`
- `wsl.exe --cd <dir> [-d <distro>] -- bash -i`

`terminal.defaultShell` picks the default; a dialect that declares no session is never offered.

**No remote sessions.** 0.8.0 removed the terminal row's SSH backend: a persistent remote PTY would sit outside the host-authorization gate, so remote work goes through the approval-gated `ssh_shell` (one channel per call, no TTY) and `ssh_scp` (SFTP on the same registry). `terminal` therefore opens local shells only; `shell: "ssh_shell"` is not a valid value, and the old six `sshShell` pins on a terminal row (`sshPath`, `sshHost`, `sshUser`, `sshPort`, `acceptNewHostKeys`, `connectTimeoutMs`) are parsed-and-ignored with one warning so an existing profile still loads.

**One shell per session, using the user's own startup files.** `-i` only — no `--noprofile --norc` — because the aliases and exported functions a session exists to preserve are exactly what those files set up.

## Output and waits

- **A wait that ends on silence is not a finished command.** `send` / `signal` return once output has been silent for `quietMs` and report `waitReason: "quiet"`; a tty echoes input within milliseconds, so silence usually starts long before a command finishes. `timeout` means the wait hit `waitMs` and the session is still running. Either way, `read` again for more.
- **`read` waits only when asked, and says why it is empty.** With a positive `waitMs` (clamped to `maxWaitMs`) it blocks until NEW output arrives and returns that delta the moment it lands; without one the call is an instant snapshot. An empty answer is never bare: it carries `waitReason: "no_output"` (nothing new since the last read), `"timeout"` (the budget ended with nothing new), or `"session_exit"`. The wait is cancelled with the call: an aborted tool call stops polling immediately instead of holding the session for the rest of its budget.
- **`all: true` is the unconditional form of `read`.** It returns the whole retained window (the scrollback) instead of a delta, and does not move the read cursor, so a later delta read still reports everything that arrived after the last delta; its `nextOffset` is therefore that cursor, not the end of the window. It is refused together with `offset` or `waitMs` (at the tool row and in the registry) rather than letting one silently win, and an empty window reports `no_output` like any other empty read.
- **A `send` or `signal` never swallows output.** Its delta starts at the caller's read cursor, not at the moment of the write, so output that arrived between the last read and the call is delivered with it instead of becoming invisible. That means a `send` after a long unread stretch carries the backlog too — bounded by `maxBufferBytes`, and reported by `truncated` / `lossy` like any other read.
- **Output is bounded and honest about it.** Each session retains the last `maxBufferBytes` (default 1 MiB) of **sanitized** text and reports two facts separately: `truncated` (the session dropped output at some point) and `lossy` (the offset this read asked for had already been dropped, so the whole retained tail came back instead of a delta). ANSI escape sequences are stripped; there is no terminal emulator, so a program that redraws one line with carriage returns becomes several lines.

## Lifecycle

- **Capped, reclaimed, process-local.** `maxSessions` (default 8) is per conversation — one conversation cannot exhaust the host for the others — and `maxSessionsTotal` (default 32) is the deployment-wide ceiling across all conversations. Whichever one refuses, the message names it ("this conversation already has N live sessions … (maxSessions)" versus "the host is running N live terminal sessions across all conversations … (maxSessionsTotal)"). A session untouched by `send` / `read` / `signal` — and unwatched in the session header (an open row's `tail` poll counts) — for `idleMs` (default 10 minutes) is terminated, and its id afterwards says it was reclaimed by the idle reaper rather than looking unknown. Setting `idleMs` to **0** turns idle reclamation off entirely: sessions then end only when they exit, are closed, or the plugin row is reloaded. Sessions do **not** survive a `dsh` restart.
- **Two reloads, two outcomes.** A **page refresh** does not touch the host, so every session keeps running and the panel re-lists it. A **plugin reload** (hot reload / the Plugins page) disposes the terminal row, which terminates every live session and drops the retained finished rows: that reload starts with an empty list, by design (the registry is per-row, so nothing survives it).
- **Sessions are not jobs.** They are not registered in `ctx.jobs`, so `job_kill` cannot reach one: `close` is the only way the **model** can end a session; the Session header's Stop (a human) and the idle reaper are the other two paths.
- **`close` reports what its terminate caused.** It waits (bounded by a fixed 1 s grace) for the outcome the session tree produced instead of reading `exitCode` the instant `terminate()` resolves; a force-terminated session reports exit code 1 on Windows (no signal), a natural `exit 0` reports 0.

## Sandbox facts

A PTY session runs **unconfined**, and says so:

- a file sandbox wraps the argv of a spawned command; a terminal session is allocated by a different provider call, and on this host the windows-acl runner cannot start MSYS bash at all (`0xC0000142`);
- every `open` carries `unconfined: true`;
- `terminal.allowUnconfined: false` makes `open` refuse instead of running unprotected;
- a session has no remote branch: every backend is local, so `unconfined: true` is the only fact beside `sandboxMode`.

## Finished sessions

A session that ends is still history. `reclaim` moves it to a bounded **finished** list (8 sessions, oldest evicted first) instead of dropping it, so:

- `list` keeps showing it with `status: exited`, and the Session header's finished section keeps its row expandable;
- `read` answers from the retained ring — the delta since your cursor, or `all: true` for the whole window; `tail` (the panel's expand) returns that window without moving any cursor;
- `send`, `signal` and `close` are refused with the reason it ended (`stopped by the user from the session header`, `closed by the idle reaper after …`, `exited before its first prompt`);
- an evicted id answers `is gone — finished session evicted (retention limit)` (the reason is remembered for the most recent 16 reclaimed ids).

## Session header panel

The browser half adds one control beside the Session title (`conversation.session.header.actions`, the same list the first-party job and subagent entries use), modelled on the first-party **jobs** list (`@deepseek-ai/dsh-client-ui-jobs`):

- the panel is scoped to **its own conversation**: it lists the sessions that conversation opened (the same owner the tool's `list` uses), so another conversation's terminals — even in another workspace — never appear here and cannot be stopped or cleared from here;
- the trigger is a `>_` prompt glyph plus a count (`3 terminal session running`, or `3 terminal sessions` when all have ended) and a chevron; it renders **nothing** while no session is known — a failed probe on an empty registry leaves it hidden, exactly like the job list;
- the popover lists **Running** rows first (filled cards) and a **Finished** section for sessions whose shell already exited. A row is one line like a job row — tone dot, shell badge, name (the cwd when the session is unnamed), status word, elapsed time, expand chevron;
- the status word and the dot's colour come from the ending, not from exited-or-not: `running` (brand), `exited` with code 0 (success), `exit N` with a non-zero code (error), `stopped` by the header (warning), `idle timeout` (warning), `closed`/`disposed`/`cancelled` (muted), `died at startup` (muted), `transport failed` (error). The structured field is `endedReason` in `sessions.list`; `finishedReason` stays the prose a later model read gets, and `terminal list` now carries `endedReason`/`exitCode` too;
- the Finished section header carries a **fold toggle** and **Clear** (`sessions.clear`, which drops the retained rows and remembers each id as cleared, so a stale id still explains itself). It also folds by itself: while any session runs the finished rows fold away, and once nothing runs they unfold again — a manual toggle holds until that running/idle mode flips;
- each **running** row carries a two-press **Stop** (the first press arms it for 3 s and widens into a labelled confirm, the second sends the stop) — the same affordance as the job list's kill;
- rows poll `sessions.list` every 2 s while open (and every 5 s while closed, which is how the trigger appears), an expanded **running** row re-reads `sessions.tail` every 1.5 s (a finished row is read once, plus one final read when it settles), and the elapsed clock ticks every second;
- **any number of rows may be expanded at once** (a deliberate difference from the job list, which keeps one open row): each open row owns its tail poll, its scroll-follow flag and its own output element, so two shells can be watched side by side. Reopening the panel or unfolding the finished section restores each row to the end of its output.

- The list, the stop and the clear use the plugin's `/win-mb` POST route, registered directly on the injected web server: the panel `fetch`es `POST /win-mb/<endpoint>` with a JSON body. On dsh 0.2.3 the host admits the request through its Connection before the handler runs and hands the admitted peer over — the route declares `auth: 'required'`, already the 0.2.3 default, while 0.2.2 ignores the field, so the declaration states intent only — and only then does the route accept a POST (`405` + `Allow: POST` otherwise) whose `Content-Type` is `application/json` (`415` otherwise), with a 64 KiB body cap, and answers `{ ok, value }`. A host that does not admit the route itself is fenced by the handler through the connection's own admission method (`admit`, then `requestRejection` on builds that predate it); with neither the route answers `503`. On hosts that predate the route the client falls back to the legacy `/win-mb` Connection-RPC channel. `sessions.list` answers with the registry's view (each row carrying `endedReason` and `exitCode`; an `ownerKey` payload narrows it to that conversation, and omitting it lists the whole deployment), `sessions.stop` closes one session through the same `reclaim` path as the tool's `close` (the retained finish — and the tombstone after eviction — records `stopped by the user from the session header`, so a later model read names who ended it), and `sessions.clear` empties the retained history of the called owner when given one.
- A deployment without `webServer` (or without `ctx.connection` for request authentication), or a shell that does not declare the slot, registers nothing: the button simply does not appear and every tool keeps working.
- The panel is a reading surface, not a second control plane: the model's `terminal list` / `close` remain the agent-facing contract. A **plugin reload** disposes the row and ends every session with no record, while a page refresh keeps them; see [Lifecycle](#lifecycle).
- A session can end without a tool call — the shell exits, the idle reaper closes it, or a human presses Stop. Each of those posts **one in-session notice** to the agent that opened the session (`terminal: session … was stopped by the user (session header).` / `terminal: session … was closed by the idle reaper after … ms without activity.` / `terminal: session … exited on its own (exit code …).`), so the owner reads it instead of polling. A model's own `close` is not announced: its tool result already said so.
- `quietNoticeMs` (default 60 s) is the **sampling interval** for that state: the state is taken when the agent loop goes idle, then once per interval the session is asked whether it printed since the previous sample — yes is active, no is quiet, and only a change is reported. Two notices are therefore at least one interval apart, a burst that starts and stops inside one interval reads as a single active sample, and the interval is read live, so editing it (or setting it to 0) applies to sessions that are already open. The burst text reports the silence it interrupted (`M s`), not the age of the burst itself. A session **crossing between active and quiet** raises one notice per crossing when it is set: going quiet says `… has printed nothing for M s and is quiet.`; speaking again after a silence says `… printed N bytes after M s without output; read it with action "read".` The first output of a session is not a crossing, and the notice only says "look": the bytes are already in the ring. These are the one kind of notice that **only fire while the agent loop is idle, and may open a turn** — a silent or newly-speaking session is news the model cannot discover by itself and nothing else is running to carry it. The window itself opens **when the loop goes idle, and only crossings inside it count**: a session that was already silent at that moment is marked quiet without a notice (its next output is the real crossing); a session that was speaking and then falls silent is reported; a session that fell silent during a long turn does not fire the instant the turn ends. `0` turns them off.
- An end-of-session notice **never starts a turn**: it is injected into the owner's next-turn inbox (and steered into a turn that is already running), so a shell that exits while the loop is idle does not wake it just to say so — the next turn simply begins with that context. Only a host whose agent object lacks `inject` falls back to the old wake-up (`followup`) path.
- `notices` — the row's **Allow automatic notices** switch, default off — is the **master permission** over every automatic notice this tool sends — the active/quiet crossings above *and* the end-of-session notices before them — so turning it off makes sessions silent in both senses; `quietNoticeMs: 0` keeps its narrower job of silencing only the crossings. It is a permission, not a preference: `open`'s `notify` can only take notices away, so `false` keeps that one session silent while the row allows notices, and `true` merely says "do not mute me" — it cannot turn notices on while the row switch is off. Omitting it means the row's **live** answer applies, so a later edit reaches sessions that are already open. The open result and the `list` row report the **resolved** answer as `notices`. Nothing is queued while a session is silent: a notice that would have fired is dropped.

## Signals

Only `SIGINT` reaches the shell on this platform; the other four are refused **by name**:

- a win32 ConPTY terminal reports pid `0`; the provider's foreground-group lookup returns 0, and its kill path begins `if (pid <= 0) return`. `SIGTERM` would RESOLVE (reporting success) while delivering nothing; `SIGKILL` is refused by the provider for the same reason;
- this tool refuses `SIGTERM` / `SIGKILL` rather than returning a success that reached nothing;
- `SIGTSTP` / `SIGHUP` are refused by the provider with its own raw error, which would contradict this tool's own signal list, so it refuses those by name too;
- `SIGINT` is delivered as a Ctrl+C byte and does interrupt the foreground command (verified: it stops a `sleep 30` while the session stays usable).

Two provider facts: `pid` is `0` on Windows (ConPTY) and is display-only; `inspectActivity()` always answers `unknown`, so readiness falls back to output silence.

## Measured defaults

The defaults were measured, not guessed:

- `quietMs` 500 ms has ~2.3× headroom over the worst inter-chunk gap seen (216 ms, 18 runs of `ls -la /usr/bin | head -80`);
- 1 MiB is the boundary a single `seq 1 200000` crosses (1,489,391 B raw; the plugin's escape stripping leaves 1,289,146 B = 1.229 MiB, and the ring counts that), which is what makes `truncated` observable;
- `waitMs` 10 s was verified with a 40×200 ms ticker that returned partial output while the session stayed alive;
- the 10 s startup budget covers the first prompt: a bare `bash -i` prints in ~0.8 s here, but a session loads the user's startup files, and this repository's prompt runs git — the first prompt measured ~4.0 s, exactly on the old 4 s budget, so every `open` used to pay it and report `timeout`.

All but the startup budget are live-editable on the row's Plugins page; the 10 s startup wait is the module constant `DEFAULT_STARTUP_WAIT_MS`.

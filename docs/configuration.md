# Configuration

Every row carries its own configuration — each tool row its tool-layer switch and backend partition, the core row the self-heal switch and the pwsh policy — and every knob is declared `.volatile()`, which is what makes it addressable by the runtime's settings service.

## Where the configuration lives

The same per-row form is reachable from two places, backed by the same `RowConfigForm` instance and the same staged draft:

- **Settings → Win multi bash** — a segmented tab bar with one tab per row the Host currently serves: the core row plus every loaded tool row. Unloaded rows get no tab, and the bar follows availability while the page is open (a disappearing active row falls back to another served row, and the user's pick returns when that row is served again). The core row is the default tab while it is available; with no served rows the page says so instead of showing an empty form. Each tab keeps its draft while you switch tabs, and leaving the page discards drafts on every tab, not just the visible one.
- **Plugins → dsh-win-multi-bash** — the bundle and row **Configure** pages. The core row's bundle card and each tool row's card share their form with the matching Settings tab, so a draft staged in either place is visible in both.

Within every row form the commonly changed options come first (background jobs, working directory, timeout and sandbox stance on the shell rows; the host table on SSH; the Session group on Terminal), and the rarely adjusted knobs sit in a native **Advanced options** disclosure that is closed by default. No field is dropped: an option the Host serves but the layout does not name stays in the primary group.

## The Plugins page

The Web **Plugins** page edits it: open **Plugins** in the sidebar, open the `dsh-win-multi-bash` bundle, and each row has a **Configure** page.

The browser half (`lib/client.js`, declared as `dsh.client` + the `./client` export) registers that page into the page's `plugins.row.config` slot, keyed `dsh-win-multi-bash#<row id>`; a save goes to the profile's Cordis patch through `settings` / `ctx.configForms` — the same place a hand edit lands, with no HTTP route, no second settings file, and no YAML editing.

That is also why the bundle inserts its core row — `win-mb-plugin`, `name: 'dsh-win-multi-bash'` — and why it is the row it is: `dsh-client-modules` discovers a browser half by resolving a row's **bare package specifier** to its `package.json` and reading `dsh.client` there (`locatePkgJson` → `exactPackageSpecifier`, which answers `undefined` for a subpath). The tool rows are subpaths, so without this core row the client bundle is never served and the rows show no Configure control at all. Its module (`lib/index.js`) is the package main, and it owns the shared prompt section as well — one row for the plugin itself, one row per tool.

## Rows and options

| Row | Options (schema order) |
| --- | --- |
| `git_bash` | Background jobs (`enableRunInBackground`); `cwd`, `timeoutMs`, `maxTimeoutMs`, `maxOutputBytes`, `maxSpillBytes`, `graceMs`; `bashPath`; sandbox stance (`auto` / `none`); `probeTimeoutMs`; `requireSandbox`; unwrapped-run notice (`sandboxNotice`: `once` by default, `always` to keep the short marker on every degraded run) |
| `wsl_bash` | The same tool-layer switch plus the same set under `wslBash`, `wslPath` and `wslDistro`; the stance list adds `bwrap` |
| `msys2_bash` | The same tool-layer switch plus the same set under `msys2Bash`, `bashPath`, and the sandbox knobs (its stance list is MSYS's, so no `bwrap`) |
| `ssh_shell`, `ssh_scp`, `ssh_hosts` | The same tool-layer switch plus the shared command limits under `sshShell` (`cwd`, `timeoutMs`, `maxTimeoutMs`, `maxOutputBytes`, `maxSpillBytes`, `graceMs`) and the host registry `sshShell.hosts` — one entry per host, see [The `ssh_shell` host registry](#the-ssh_shell-host-registry). This one row serves three tools: the command tool `ssh_shell`, the SFTP transfer tool `ssh_scp` (see [File transfer](#file-transfer-ssh_scp)) and the read-only inventory tool `ssh_hosts` (see [Host inventory](#host-inventory-ssh_hosts)); the two extras add no knobs of their own. The transfer reads the row's **hosts and host-key policy only** — not the shared **command** limits and not the output/spill limits (those bound a command's stdout/stderr; a transfer streams the file directly and has no output cap or spill): its own per-call `timeoutMs` (default `300000`) bounds one operation, and it resolves `localPath` against the session's working directory. Its Configure page puts the host registry first, then `requireSandbox` (labelled for what it does on this row: only `danger-full-access` runs), then the shared limits; the local-sandbox stance, `probeTimeoutMs` and `sandboxNotice` are local-only and are omitted on this row. The schema still accepts all four for backward compatibility, but none can fence a remote effect; `requireSandbox` refuses every command under `read-only` / `workspace-write` |
| `terminal` | Interactive sessions: `defaultShell` (which **local** dialect `open` uses by default — `git_bash`, `wsl_bash` or `msys2_bash`); `maxSessions`; `maxSessionsTotal` (deployment-wide ceiling); `idleMs`; `notices` (Allow automatic notices — the master permission for every automatic notice, off by default; an `open` may mute one session further with `notify: false`, never opt one back in); `quietNoticeMs` (active/quiet sampling interval, `0` off); `rows` / `cols`; `maxBufferBytes`; `waitMs` / `quietMs` / `maxWaitMs`; `allowUnconfined` (default `true`: open runs unconfined directly; `false`: opening a session requires one-shot DSH approval, and only `allowed-once` permits it to start; each new session asks again); the page groups these as Session and Output and waiting. There are no per-backend executable fields here: set Git Bash's path, the WSL launcher/distribution, or MSYS2's path on the matching shell's own Configure page (`gitBash.bashPath`, `wslBash.wslPath` / `wslDistro`, `msys2Bash.bashPath`). `terminal` reads those live values when it opens its next session and rebuilds that backend when they change, so the same setting is never edited (or diverges) here. There is no SSH session backend and no SSH pin on this row: remote work goes through the approval-gated `ssh_shell` / `ssh_scp` tools. A profile that still carries the six old pins under `sshShell` on this row, or the old local backend pins (`gitBash.bashPath`, `wslBash.wslPath` / `wslDistro`, `msys2Bash.bashPath`), loads, ignores them and logs one migration warning per ignored group. |
| `win-mb-plugin` (core) | `guardSandboxTemp` (default on), `tempWatchMs` (default 10000 ms, floor 1000), `pwshPolicy` (`off` by default / `prefer` / `hide` — see [The pwsh policy](#the-pwsh-policy)) |

The list is exactly the volatile projection of each row's `Config` schema; the audit pins both sides (`volatilePaths` of the host configs against the browser half's field table), so a knob added to a backend without `.volatile()` cannot silently stay YAML-only, and the page cannot offer a field the Host would refuse. The table lists the schema order; the rendered forms apply the primary/advanced layout described above.

## Live semantics

- **Live reads.** Volatile fields are live references, and the executors read them through `.get()` at use time. A path, distro, stance, timeout or hardening change applies to the next command without reloading the row.
- **Two knobs need the row's next load**, because they shape the tool's *schema*: `enableRunInBackground` (the advertised `run_in_background` argument) and the escalation surface (`sandbox_permissions`, advertised at load from the probe verdict).
- **Promote on timeout** is live too: `promoteOnTimeout` (default on) keeps a foreground command that reaches its timeout running as a background job — visible and killable through the job tools — instead of killing it, matching dsh's own bash. With `enableRunInBackground: false`, or with no job registry composed, a timeout kills the command exactly as before.
- A row's Configure page and Settings tab exist while the Host serves that row's namespace (`whileServed`), so a row that is switched off shows no Configure control and no tab.

## Defaults and switches

Only `git_bash` and `terminal` are enabled by default; three dialects ship switched off:

- `wsl_bash` is opt-in because a WSL deployment is a second toolchain a machine may not have, and the row's first load probes the distro. Enable `win-mb-tool-wsl`; pin `wslBash.wslDistro` to name the one you want: a blank value uses the FIRST distribution `wsl -l -q` lists, which is not necessarily the default distribution.
- `msys2_bash` is opt-in: enable `win-mb-tool-msys2`, and pin `msys2Bash.bashPath` when MSYS2 is installed outside its usual location. It inherits the MSYS mechanism rather than copying it and reports its own facts — `$MSYSTEM`, `pacman` — instead of Git Bash's.
- `ssh_shell` is opt-in for a reason of its own: a deployment has to name its hosts. Enable `win-mb-tool-ssh` and list them under `sshShell.hosts`; a row with no hosts registers the tool and refuses every call with `no hosts are configured`. Authentication is key-only — `keyPath` names a private key file and `passphraseEnv` names an environment variable that holds its passphrase, never the passphrase itself — and host keys are checked against `known_hosts` instead of being trusted on first use. Every foreground result reports `sandbox: { mode, remote: true }`; `requireSandbox: true` makes the row refuse every remote command rather than pretend a local fence (its card says so; the local-only stance, probe timeout and notice are not shown on this row), and the documented way through is a per-call `danger-full-access` escalation (the only case where the row advertises `sandbox_permissions`). The same row also serves `ssh_scp`, a foreground-only SFTP transfer tool with no knobs of its own — same hosts, same pool, same host-key check — and `ssh_hosts`, a read-only sanitized inventory that never connects or asks approval.

## The pwsh policy

The core row's `pwshPolicy` has three choices and is always evaluated for the current agent scope. It never provides or occupies `ctx.shell`: the base bundle's pwsh tool stays registered.

| Value | Effect |
| --- | --- |
| `off` (default) | The policy stays inert: no prompt text, schema change or refusal effect. pwsh behaves as before. |
| `prefer` | When another shell tool is visible in that agent's scope and pwsh is visible to it as well, one extra prompt section asks the model to prefer the other shell over pwsh when it can do the job. The pwsh tool itself is unchanged. |
| `hide` | When another shell tool is visible in that scope, pwsh is restricted for that agent (native and PTC tool lists see no pwsh), the standalone `tool:pwsh` prompt section is cleared for that scope (empty text, so a Session that already admitted it is told the earlier instructions no longer apply), and a global guard rejects a direct pwsh call that still reaches execution. Scopes with no other shell keep pwsh; other agents are unaffected. |

"Another shell" means a visible tool from this plugin's command tools (`git_bash`, `wsl_bash`, `msys2_bash`, `ssh_shell`), the plugin's `terminal`, or dsh's own `bash` and local `terminal_*` tools. It is a visibility fact, not a probe that a particular executable will run. In 0.4 the check asks `tools.getRegistration()`, so it still works when a PTC root makes `getAll()` list only `run_code`. On 0.3, which has no `getRegistration()`, it uses the tools service's per-scope registration lookup (the method 0.4 renamed to `getRegistration`) when present, so a PTC root works there too; only a runtime without either lookup falls back to `getAll(scope)`, which under a PTC root sees just `run_code`.

Changing the choice is live: it is read on the next prompt assembly and guard check, and agent creation/disposal, `tools/change` and settings document updates reconcile the per-agent restrictions. A newly created agent gets the current answer before its first model step. Switching back to `off` (or making the other shell unavailable) removes this plugin's restriction and prompt text.

## The `ssh_shell` host registry

`sshShell.hosts` is the row's whole host inventory: an array of objects, one per host, and the alias a call passes is the only way to choose one. It replaces the previous single-target pins — the tool no longer drives an `ssh.exe` process, so its Configure page carries no client path, host, user or port.

Both `ssh_shell` and `ssh_scp` need the `ssh2` transport, which this package declares as an **optional peer dependency**: installing the plugin neither installs nor builds it, and every row still loads without it. Install it into the same profile before enabling the row — `dsh plugin --profile <profile> add ssh2`, or `pnpm add ssh2` inside `$DSH_HOME/profiles/<profile>`. If pnpm stops with `ERR_PNPM_IGNORED_BUILDS`, approve the pending `ssh2` / `cpu-features` entries on the Plugins page and retry; the blocked script only builds the optional native accelerator, so the transport is usable either way. Without the package every call fails closed with `ssh2 is not installed for this deployment; install the package dependency`.

| Field | Required | Meaning |
| --- | --- | --- |
| `alias` | yes | The name a call passes. Unique within the array, `/^[A-Za-z0-9][A-Za-z0-9._-]*$/`. |
| `host` | yes | Hostname or IP address; no whitespace. |
| `port` | no | `1`–`65535`, default `22`. |
| `user` | yes | The login user. |
| `keyPath` | yes | Absolute path, or `~/...`, to the private key file. Keys are the only credential form in 0.8.0 — no password and no ssh-agent. |
| `passphraseEnv` | no | The name of the environment variable that holds the key's passphrase. The value is never stored: config carries the variable name only. |
| `startupCommand` | no | A POSIX shell snippet run before every command on that host; see [Startup command and shell templates](#startup-command-and-shell-templates). |
| `shellTemplate` | no | Optional wrapper command line. Blank (the default) means precise passthrough: the script is the channel command line and the remote login shell runs it directly. A non-empty value is an explicit wrapper whose command line reads the base64 script from stdin. |
| `connectTimeoutMs` | no | Whole handshake and authentication ceiling for one connection, default `30000`. |
| `approvalTimeoutMs` | no | How long a session-authorization prompt may stay open, default `120000` (2 minutes). `0` waits forever; any other value must be `1000`–`3600000`. On timeout the pending card is withdrawn and the call fails closed with the timeout sentence; nothing is cached, so a later call asks again. |
| `approval` | no | `trusted` or `session` (default). `session` asks the human once per session before the host is used; `trusted` pre-authorizes it and never asks — the only form usable headless. Neither the model nor a call argument can set it; see [Host authorization](#host-authorization). |
| `acceptNewHostKeys` | no | `false` by default. `true` accepts an unknown host key for that connection with a one-time warning; it never writes `known_hosts`. |
| `default` | no | At most one host may carry it; a call may then omit `alias`. |
| `description` | no | Free text for the human (the Configure page and the composition file); it never reaches a call's result. |

The registry is validated once per stored `hosts` value — a live edit re-validates it, and a call reuses that verdict instead of re-reading the array. A missing required field, a malformed or duplicated alias, a port outside the range, or more than one `default` host fails with a message naming the field and the alias (for a duplicate default the message may list the aliases). A broken array leaves the row registered with no hosts, and every call then fails with the same sentence — `sshShell.hosts is invalid (<the field and alias>)` — instead of letting "no host with alias X" hide the real cause. A valid empty array is a different state: `no hosts are configured; add them to the sshShell.hosts array on this row`.

`alias` may be omitted from a call only when **exactly one** host carries `default: true`. With no default the call fails and names the declared aliases; running on the first host instead would be a guess about where a command runs.

On the Plugins page the host registry is a **row-card list**, one card per host. Its header reads the connection target — `user@host:port`, `host:port` when the user is blank, or the alias when the host is blank (the port defaults to 22) — never `alias@host`, because an alias is a name, not a login user. The alias is a code-styled badge; a default host carries a **Default** badge; an invalid row keeps its problem count in the header. Named rows start collapsed. **Edit** opens that card's editor in place and is not shown while it is open; only one editor is open at a time. A blank row, including one just added by **Add host**, starts open without an Edit button. The editor is a two-column grid and becomes one column at 560 px or less. **Cancel** sits in a footer at the end, after Advanced settings, beside the note that it discards edits made since that editor was opened; it restores the snapshot taken when that editor was opened and closes it. Choosing **Edit** on another row switches editors without losing the edits already staged. There is no Done button: Save in the SettingsForm footer writes the staged table.

The editor opens with the fields needed to reach a host — alias, host, port, user and key file — followed by the host's Default radio. The passphrase environment variable, startup command, shell template, connect timeout, approval timeout, **Session authorization** select (`session` / `trusted`), `acceptNewHostKeys` checkbox and description sit below them in the same card's **Advanced settings** section: a hairline introduces a quiet text toggle with a chevron and a one-line scope note (optional connection, timeout and trust settings), with its fields collapsed by default; a second hairline separates that section from the Cancel footer. An advanced section opens automatically when one of its fields has an error. The checkbox and the exclusive **Default host** radio are full-width rows; the radio's accessible name names its alias, and at most one host may be the default (zero is allowed; a stored or hand-edited array with two is reported and blocks the save). Hints wrap in full and also carry their sentence in `title`; text controls use the platform's 32 px field height, 14 px text and focus ring, and switch to 16 px text under a coarse pointer.

**Add host** is a full-width dashed button with a plus icon and a 44 px target below the list. It appends a blank row and is refused while any existing row is invalid (a broken row cannot be buried under new blanks). **Remove host** opens a confirmation dialog (the platform `Modal`, or an inline `alertdialog` when that primitive is absent); only its confirm removes the row, still staged until Save. Required-field, alias-format/duplicate, host-format, port-range, timeout-range and duplicate-default problems appear inline on the row, and a list-level alert says it cannot be saved while any row is invalid — the write plan refuses an invalid table. Editor row ids only keep React identity stable and are never saved. The value a save writes is the array of host objects — blanks cleared, numbers as numbers — and there is no JSON text control on the page. A legacy JSON-string draft from the pre-table form is still shown as rows, so an in-flight draft is not lost. The array is never returned with secrets: it carries paths and an environment-variable name, never key material or a passphrase. The model sees only the alias list in the `alias` parameter's description. `startupCommand`, `shellTemplate` and `description` keep spaces and newlines exactly as typed (whitespace-only still clears the field), and the two shell snippets render as monospace textareas that grow with their lines.

The list has **no Save of its own**: the official SettingsForm footer is the single save entry and refuses an invalid host. **Restore default hosts** (shown only when the value is overridden) first explains the effect; **Confirm restore** then resets the field to its inherited default, staged until Save like any other edit. **Cancel** is local to the open editor: it returns that row to the snapshot taken when the editor was opened and closes it, leaving every other staged change to the form untouched (including edits already staged in that row before the editor was reopened). It is not a page-wide discard. Each row also has a **Test connection** action that dials that row's current (unsaved) values, verifies the host key against `known_hosts` (a changed or `@revoked` key still fails), authenticates with the named key, and executes no command; it is disabled while the row has errors. The inline result carries the presented fingerprint (plus any one-time host-key warning) on success, or the failed phase and message on failure: `config` is an invalid row, an unreadable/non-regular/oversized key file (at most 1 MiB is read), a credential ssh2 cannot parse, or a `connectTimeoutMs` above the 300 s test ceiling; `connect` is the socket or the total deadline (also capped at 300 s); `host-key` is an unknown, unverified or changed key (a missing `known_hosts` file is reported here too, because there is nothing to verify against); `auth` is the server rejecting the credential. The Shell template box shows a placeholder saying that blank runs directly (and that `bash -c 'eval "$(base64 -d)"'` is an explicit wrapper), not a hidden default. The action is served by the **ssh row's** `/win-mb-ssh` route; disabling that row makes the test report that the endpoint is not registered (the terminal row's `/win-mb` route carries sessions only). The test is a human action on the Configure page — it does not consume an agent approval grant — and it never writes `known_hosts`. Save stays explicit: a row can be tested before it is written.

## Host keys and `known_hosts`

The host key is verified during the handshake, before authentication completes and before any channel opens. ssh2 accepts whatever a server presents when no verifier is set, so the plugin parses `known_hosts` itself and fails closed. It reads `known_hosts` **and** `known_hosts2` together (`%USERPROFILE%\.ssh\` on Windows, `$HOME/.ssh/` elsewhere): an entry in either file counts, one missing file is not an error, and neither existing is the unknown-key case. Plain entries, `[host]:port` entries, several key types for one host, comments, hashed names (`|1|salt|hash`, HMAC-SHA1), OpenSSH host patterns (`*`, `?`, comma lists, `!` negation) and `@revoked` markers are honoured; the presented key's type and base64 blob must equal an entry's for the target and port.

- **No entry** — refused with `host key not found in known_hosts`, the file(s) read, and the presented key's fingerprint.
- **A different key for a known host** — refused with both SHA256 fingerprints.
- **`@revoked`** — refused even when a plain entry would accept the key, and `acceptNewHostKeys` never overrides a revocation.
- **`acceptNewHostKeys: true`** — an unknown key is accepted for that connection with one warning that prints the line to add. It never writes the file: 0.8.0 performs no trust-on-first-use.

Two stated limits fall on the strict side — the call is refused, never accepted on an unverified key. `@cert-authority` lines are parsed but not honoured (certificate-signed host keys are a later release, so such a host needs a plain entry as well). And a host pattern that negates a bracketed host with a port can over-refuse at the default port — `*,![example.com]:22` excludes the bare host too.

Add each entry deliberately before the first call — connect once with the OpenSSH client, or run `ssh-keyscan` — because the switch only covers a host with **no** entry, never a changed or revoked one.

Authentication is key-only and the passphrase stays out of the file: an encrypted key needs `passphraseEnv` to name an environment variable that holds its passphrase, and a missing or wrong passphrase fails the call with a message naming that variable. No passphrase or key material is written to config, logs or a tool result.

## Host authorization

`ssh_shell` and `ssh_scp` do not use a host the human has not authorized **for this session**. The host's `approval` field decides how that happens:

- **`trusted`** — the host is pre-authorized and never asks. This is the deployment's headless escape hatch; neither the model nor a call argument can set it.
- **`session`** (the default) — the first use in a session asks through the platform's approval service, once per session and host, and remembers the answer in memory only.

Grants live in a `WeakMap` keyed by the Session object and a host fingerprint: never written to disk, never shared between sessions, and lost when the plugin reloads — a new session is asked again. The fingerprint is `alias + host + port + user + keyPath + passphraseEnv`; editing **any** of those fields invalidates the grant and the next use asks again. Only the passphrase environment variable's *name* is part of it, never the passphrase.

The gate runs **before any connection or channel**: a broken registry or unknown alias fails first, then the grant is checked, then the pool dials — a refusal therefore never dials. Concurrent first uses of the same host in one session share one in-flight request instead of prompting twice.

Outcomes are fail-closed: `rejected` and `cancelled` refuse without connecting; `unavailable` fails closed with a sentence naming the missing answerer and the `trusted` escape hatch; a session approval policy of `never` rejects deterministically without asking, and a request that cannot be answered fails closed rather than granting.

A refusal is reported with phase `approval`: `ssh_shell` throws the named error and `ssh_scp` returns it as its structured `{ ok: false, error: { phase: "approval", alias, message } }` value — the same sentence either way. The prompt uses this bundle's dedicated card (see [Conversation rows](conversation-rows.md#host-authorization-card)). The `terminal` row is local-only since 0.8.0 and has no remote session to gate here; its own `allowUnconfined` setting is separate.

## Startup command and shell templates

Each call's script is the channel command line by default: the remote host's own login shell runs it, with no extra shell hop. That is precise passthrough, and it is what a blank `shellTemplate` means. Nothing is base64-encoded and nothing is written to stdin in this mode. The row probes the login shell once per host/connection with `echo __DSH_SHELL__%COMSPEC%__`: a drive-letter path in the answer classifies cmd, anything else (and any probe failure/timeout) stays posix. Posix keeps the `cd -- <quoted workdir>` line and LF layout; cmd gets one `&&`-joined line prefixed by `chcp 65001>nul`, with `cd /d "<path>"`, so multi-line commands run and a failing startup/cd stops the command. `chcp` sets the channel to CP 65001: external programs and PowerShell output UTF-8, but **cmd builtins (`dir`, `type`) may still emit the OEM code page** even at 65001. For non-ASCII output or command text, prefer PowerShell or a wrapper template; `dir /b` of a Chinese-named file has been measured to return GBK bytes. A non-empty `shellTemplate` is an explicit opt-in wrapper: it becomes the command line and the base64 script travels on stdin, exactly as before. On a Windows host whose login shell is `cmd.exe`, leaving the template blank runs the text as a cmd command line; when you need a POSIX shell, pin a wrapper that starts Git Bash, for example:

```text
"C:\Program Files\Git\bin\bash.exe" -c "eval \"$(base64 -d)\""
```

The wrapper is static per host and no user text is interpolated into it, which is what makes command quoting safe on any host whose template can launch a POSIX shell; a host without a working `base64` reports that shell's error verbatim. A host whose registry entry already carries the old default keeps it as an explicit wrapper — only a blank value changed meaning, and it is never migrated silently. The remote script is laid out as:

```text
{ <startupCommand>
} || exit $?                     # omitted when the snippet is empty or only comments
cd -- '<workdir>' || exit $?     # only when the call passes workdir
<command>
```

The group closes on its **own line** on purpose: a one-line `{ …; }` cannot hold a snippet ending in a comment, a here-document, or an empty body — measured with bash, each of those either swallows the closing brace or fails outright. A snippet that is empty or only comments has nothing to run, so its guard line is omitted instead of producing an invalid `{ }`.

`startupCommand` is a **per-call** snippet, not session state: it runs INSIDE the host's login shell, before the command, guarded so a failure aborts the call with its own exit status, and exported variables or a `cd` it performs apply to that one command and vanish when the shell exits. On a Windows host whose sshd already starts bash, leave it empty; a `bash.exe` path belongs in the optional `shellTemplate` wrapper with forward slashes and quotes (blank there means passthrough into the login shell, which on `cmd.exe` is not a POSIX shell and receives `&&`-joined commands with `cd /d`). If the remote login shell is cmd, multi-line passthrough commands work through the joined form. `chcp 65001` makes external programs and PowerShell output UTF-8, while cmd builtins (`dir`, `type`) may still emit the OEM code page; non-ASCII payloads are better served by PowerShell or a wrapper template. When the startup group or the channel template is the thing that failed, the call's stderr starts with a line naming the field and the alias (`ssh: host "<alias>" started, but its 启动命令 (startupCommand) failed: …` or `ssh: host "<alias>" could not start its shell template (<first word>): …`); the raw stderr follows and the exit status is unchanged. `workdir` is an absolute path **on the remote host** — POSIX `/...` or a Windows drive path `X:\...` / `X:/...` — and the shell family chooses `cd --` or `cd /d`. A UNC `\\server\share...` is accepted for `ssh_scp`'s `remotePath`, but as a `workdir` it is refused on a cmd host (cmd cannot `cd /d` into a UNC path; use `pushd` in the command). A POSIX host given a Windows path is not refused locally (the remote shell reports its own error). A relative path is refused before dialling with `workdir must be an absolute path on the remote host (POSIX /... or Windows X:\...)`. The value is never trimmed (a directory whose name ends in a space is legal; a whitespace-only path must attempt the `cd` and fail honestly), and the result's `cwd` is that remote path or the empty string. There is no cross-call state and no stdin or TTY: `ssh_shell` cannot run a remote interactive command or TUI, and the local-only `terminal` tool cannot host one.

## Host inventory (`ssh_hosts`)

`ssh_hosts` lists the row's configured hosts without opening a connection and without an approval gate. Optional filters: `query` (case-insensitive substring over alias, host, user and description), `approval` (`session` or `trusted`) and `defaultOnly`. The result is `{ hosts, total, matched }` in configured order; each host carries `alias`, `user`, `host`, `port`, `approval`, `default`, `description`, `hasStartupCommand` and `hasShellTemplate`. It never returns `keyPath`, `passphraseEnv` or any credential material. `total` is the configured count and `matched` the filtered count. An empty registry is a successful empty list with a note to add a host on the Configure page; an invalid `approval` value is rejected.

## File transfer (`ssh_scp`)

`ssh_scp` is the transfer tool on the same ssh row (one of its two extra tools). It reads the same `sshShell.hosts` registry, verifies the same `known_hosts`, and reuses the row's pooled connection, so a command and a transfer cost one TCP connection per host. It is **foreground only** — no `run_in_background`, no promotion, no job — and its own deadline bounds one operation (default `300000` ms, five minutes).

| Parameter | Required | Meaning |
| --- | --- | --- |
| `action` | yes | `upload` sends `localPath` to `remotePath`; `download` brings `remotePath` to `localPath`. |
| `alias` | per the registry | The host, by the same rule as `ssh_shell`: named, or omitted only when exactly one host is `default`. |
| `localPath` | yes | The path on **this** machine. A relative path resolves against the session's working directory and the resolved path must stay inside the workspace root. The check is **lexical** — no `realpath`, no TOCTOU protection — so a symlink or junction inside the workspace that points outside it is followed by the file stream even though its path looked contained; treat the rule as a path check, not an OS confinement. `danger-full-access` is the only mode that allows an outside path, and the result then carries `outsideWorkspace: true`. A denied path is refused with the family's standard sandbox sentence — never silently clamped to the root. |
| `remotePath` | yes | An absolute path on the remote host: POSIX `/...`, a Windows drive path (`C:\...` or `C:/...`, normalized to `/C:/...` with the drive letter upper-cased), or UNC `\\server\share` (passed through unchanged). A relative path is refused before anything is dialled. |
| `recursive` | no | `false` by default. `true` walks a directory tree, preserves empty directories and creates the missing parents on the receiving side; a directory without it is a named error instead of an empty result. |
| `timeoutMs` | no | Per-operation deadline in milliseconds; default `300000`. Expiry destroys the transfer streams, closes the SFTP session and reports a timeout — it never hangs. |

Every call returns `{ ok, bytes, files?, error?, sandbox, outsideWorkspace? }`. `bytes` is what actually crossed the wire; `files` is the file count of a successful transfer; `sandbox: { mode, remote: true }` is on **every** result, because the transfer's other side is a remote effect. A failure is a **value**, not a thrown error: `ok: false`, the bytes already transferred, and an `error` naming the `phase` (`config` for the alias/registry, a malformed `remotePath` or a missing `localPath`, `approval` for the host-authorization gate, `sandbox` for a local-path refusal, `connect` before any SFTP session existed, `sftp` once it did), the `alias`, and the ssh2 message. The one exception is the caller cancelling the tool call: that surfaces as the platform's abort, the same shape `ssh_shell` reports (a timeout is still a structured error, not an abort).

**Capacity refusals are retried; nothing else is.** When the server refuses a new channel for capacity — `MaxSessions`, `administratively prohibited`, `channel open failure`, `open failed`, `resource shortage` — `ssh_shell` retries the OPEN (never the command) at 100/200/400 ms, capped at 1 s: a foreground call until its deadline, a background or job-owned call for at most four attempts. `ssh_scp` retries a refused SFTP subsystem under the same four-attempt budget. Authentication, host-key, handshake, socket and passphrase failures — and every SFTP operation error — are never retried. When retrying stops the error is the server's **last refusal verbatim** plus a note saying why: the call deadline expired for a foreground call, while the bounded budget (including a refused SFTP subsystem) says `gave up after N attempts`. It is never a synthetic timeout; an abort is the platform abort, and the alias is in `error.alias`.

`ssh_scp` shares the row's `approval` field with `ssh_shell`, and [Host authorization](#host-authorization) applies to both: a gate refusal is the structured `approval` phase and never reaches a dial.

## Text and numeric fields

A text field (a path, a distribution name) is saved trimmed and the trimmed value is shown back, so what you see is what is stored; blanking a field clears it. A value that fails the *syntax* check the page can make — a path that is not absolute, a distribution name containing spaces or quotes, a number that is not finite — shows a warning and is **still saved exactly as you typed it**: the plugin never rewrites or deletes your configuration.

Whether a value actually works is decided **at runtime**: the executor warns once, falls back to its default (auto-discovery for a shell path; the first distribution listed by `wsl -l -q` for `wslDistro`, not necessarily the default one), and leaves the stored value untouched until you save again. A **numeric** field is stored as the number its text names, so a spelling that names different text (`0x10`, `1e3`, `007`) is reported too — the mismatch is never silent.

## Self-heal switch

`guardSandboxTemp` (default on) is declared once on the core row, never per tool row: one deployment-wide value governs the guard, the seam hook every confined spawn goes through (`ctx.sandbox.confine()` — `run_code`, the platform's `bash` / `pwsh`, and this plugin's own rows), each row's inline pre-spawn check, and the watch timer alike. `enableRunInBackground` stays on the tool layer, so that one **is** on each row.

Two honest limits: `wsl_bash` uses bwrap and never materializes a `--temp` directory, so the knob is inert there; and the hook refreshes the directory the seam hands a spawn, so a deletion landing between that seam result and the runner's own check can still fail one call (repaired for the next). See [Sandbox behavior](sandbox.md) for the mechanism and its boundaries.

## Unwrapped-run notice

When a command is not wrapped by a sandbox, the **foreground** result carries `sandbox.unconfined: true` (a promotion says it in its text; a background acknowledgement carries no `sandbox` field — the base bundle's own shape).

When the reason is a failed `sandbox: auto` probe — the plugin degraded on your behalf — the row's **first** such run carries the full explanation:

> `[sandbox: not applied — the confinement probe found no usable sandbox, so this command ran unconfined under <mode> mode; repair the sandbox or set sandbox: none on this tool row to accept unconfined runs]`

After that, `sandboxNotice` decides:

- `once` (default) — stay silent; the structured fact still rides on every result, so nothing is hidden and the same sentence stops pushing real output out of the context window;
- `always` — keep the short marker `[sandbox: not applied — ran unconfined under <mode> mode; reason and fix stated once per plugin load]` on every degraded run.

An explicit `sandbox: none` carries the fact without any note; `danger-full-access` carries neither — its `mode` already says what it is.

On a Windows host the degraded path is the normal path, not an edge case: the provider's ACL enforcement is itself only `partial` by design (NTFS hard links alias one object across paths, and reads stay unconfined), and on a host whose windows-acl runner cannot start MSYS bash the probe fails outright, so every `git_bash` call reports `sandbox.unconfined: true`. The knob is for exactly that: one explanation per row load, then a clean context with the structured fact retained.

## Denial dialect

The row's capability probe no longer learns the denial dialect. The first **confined** command makes one deliberately-denied, harmless write outside the workspace root and keeps that refusal text as an extra signature (a union with the backend's own list), so a localized refusal the backend never enumerates is still classified — and the command that triggers the learning is classified by it, because learning completes before that command starts. The probe target must not exist afterwards; if it somehow does, the row deletes it and discards the discovery. Failure to learn is silent and never blocks the row. Measured cost: about +321 ms, once per row lifecycle, on the WSL/bwrap path; a row that never runs a confined command never pays it.

## Background advertising

Background advertising is config-driven here, not registry-driven: `run_in_background` — and the family section's background sentence that follows it — appears whenever `enableRunInBackground` is on. A call in a composition with no job registry fails loudly (`background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs`). dsh's own tool instead re-registers itself and drops the parameter while no registry is composed; this factory does not re-register, because a parameter that silently disappears depending on boot order is worse than one that refuses with a reason.

## Staged saves

The page stages drafts and writes only on **Save**, fenced by the revision it read; a save the Host refuses keeps the drafts. Emptying a path or a distro stages a clear, so the override drops and the built-in probe resolves again. A save already crossing the wire is not re-entered.

## Migration from `ssh_bash` (0.8.0)

0.8.0 renames the remote dialect and turns its configuration into a host registry. The old names are **not** honoured at runtime:

| Surface | 0.7.x | 0.8.0 |
| --- | --- | --- |
| Tool | `ssh_bash` | `ssh_shell` |
| Config partition | `sshBash` | `sshShell` |
| Patch row | `.../tool-ssh-bash` | `.../tool-ssh-shell` |
| Export subpath | `./tool-ssh-bash` | `./tool-ssh-shell` |
| Terminal SSH session | `shell: "ssh_bash"` plus six pins under `sshBash` | **removed** — `terminal` serves local shells only (`git_bash`, `wsl_bash`, `msys2_bash`); old `sshShell` pins on that row are ignored with one warning |
| Executor | `SshBashExecutor` | `SshShellExecutor` |

A profile that still lists `sshBash:` under the ssh row keeps that key **unread**: nothing reads it any more (the terminal row no longer opens SSH sessions at all). The stale key is preserved silently — no throw and no loader warning; naming it in the loader is Plan 4 work. The row therefore comes up with no hosts, and the diagnostic is the call error — `no hosts are configured; add them to the sshShell.hosts array on this row` — rather than a silent fallback to one host.

Replace the command row's single-target pins (`sshPath`, `sshHost`, `sshUser`, `sshPort`, `acceptNewHostKeys`, `connectTimeoutMs`) with a hosts array, in the profile's YAML or with the row's host table. The terminal row's old SSH pins are not migrated — that backend is gone: delete them rather than copying them:

```yaml
- id: win-mb-tool-ssh
  name: 'dsh-win-multi-bash/tool-ssh-shell'
  config:
    sshShell:
      hosts:
        - alias: prod
          host: 203.0.113.10
          port: 22
          user: deploy
          keyPath: '~/.ssh/id_ed25519'
          startupCommand: 'export APP_ENV=production'
        - alias: win-build
          host: build.example.com
          user: builder
          keyPath: 'C:\Users\me\.ssh\id_ed25519'
          shellTemplate: '"C:\Program Files\Git\bin\bash.exe" -c "eval \"$(base64 -d)\""'
          default: true
```

Then update the calls — `ssh_shell` with `alias: "prod"` and its `command`, or with no alias when exactly one host carries `default: true`. Terminal sessions are **local only** in 0.8.0: the old `shell: "ssh_shell"` value and the six single-host pins on the terminal row (`sshPath`, `sshHost`, `sshUser`, `sshPort`, `acceptNewHostKeys`, `connectTimeoutMs`) are still parsed so an existing profile loads, but they are ignored — the row logs one warning naming the stale pins — and no remote PTY is opened. Remote commands and transfers go through the approval-gated `ssh_shell` / `ssh_scp`. The tool row has no `sshPath` any more: its client is ssh2 (`~1.17.0`), not `ssh.exe`.

Authentication is key-only: a password prompt or a live ssh-agent is not available to `ssh_shell`, and an encrypted key needs `passphraseEnv`. Host keys are strict — add each host to `known_hosts` first, or set `acceptNewHostKeys: true` on that host to accept an unknown key once with a warning. `acceptNewHostKeys` accepts an UNKNOWN key (no covering entry) once with a warning; it never bypasses a changed key, and a missing `known_hosts` file is reported as a host-key failure because there is nothing to verify against. `@cert-authority` entries are not honoured in 0.8.0.

The row also serves two extra tools beyond `ssh_shell`: `ssh_scp` (see [File transfer](#file-transfer-ssh_scp)) and the read-only `ssh_hosts` inventory (see [Host inventory](#host-inventory-ssh_hosts)). It is not a rename: there is no old name to migrate, it reads the same `sshShell.hosts` and reuses the same connection, its local side is sandboxed as described there, its remote paths accept POSIX, a Windows drive form (normalized to `/C:/...`) or UNC, and its `approval` semantics are `ssh_shell`'s (session-memory grants, see [Host authorization](#host-authorization)).

## Known limitations (0.8.0)

- **The local transfer path is checked, not confined.** `ssh_scp`'s `localPath` rule is lexical (no `realpath`/TOCTOU), so a symlink or junction inside the workspace that points outside it is followed by the file stream. Treat it as a path check, not an OS confinement.
- **Channel-open retries are bounded.** Capacity refusals are retried at 100/200/400 ms (capped at 1 s): a foreground call until its deadline, a background or job-owned call for at most four attempts, and a refused SFTP subsystem for four attempts. There is no unbounded or queued retry beyond that budget, and no retry at all for authentication, host-key, handshake, socket, passphrase or SFTP-operation errors.
- **`ssh_hosts` is the read-only inventory; `ssh_list` is deferred.** 0.8.0's model-facing host list is `ssh_hosts` (`query` / `approval` / `defaultOnly`, no credential, no dial, not approval-gated); the platform-style `ssh_list` registry tooling is still deferred, and key paths and passphrases are never exposed.
- **`terminal` is local only.** 0.8.0 has no persistent remote PTY: a terminal session opens `git_bash`, `wsl_bash` or `msys2_bash` on this host. Remote commands go through the approval-gated `ssh_shell` / `ssh_scp` (one channel per call, no interactive TTY), so an interactive `ssh.exe` session — and the first-connect prompt it could answer — is not available; host keys and key authentication must be configured before the first call. The old six `sshShell` pins on a terminal row are accepted and ignored with one migration warning.

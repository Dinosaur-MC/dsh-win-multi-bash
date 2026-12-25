# Conversation rows

A call of ours renders through the platform's own row primitives rather than as the generic `Tool call · <name>` row. The shell rows use the glyph the platform draws for `bash`/`pwsh`, the tool's **own name as the title** (`Git Bash`, `WSL Bash`, `MSYS2 Bash`, `SSH Shell` — the same string in every language — and `Terminal` / 「终端」), the command (or its `description`) as the collapsed summary, and the platform's terminal card as the body. `ssh_shell` adds the host alias at the start of its summary; `ssh_scp` has its own `SSH SCP` row with the same alias-first summary and an INPUT/OUTPUT body.

## Dispatch

The platform dispatches every atomic call through its keyed `tool.call.toolview` slot **by wire name**, and a registered row replaces the generic one. That is the documented extension point for the package that owns a tool, and where the platform's own first-party rows live (`@deepseek-ai/dsh-client-ui-tool`: "an owning business package registers its wire Tool name").

One row is registered per **shell dialect** this bundle mounts — `git_bash`, `wsl_bash`, `msys2_bash`, `ssh_shell` — plus `terminal` for the local session tool and `ssh_scp` for the transfer tool on the SSH row. The audit pins that list against the host registry's tool instances, so a dialect added there cannot keep the generic row unnoticed.

The ssh row's transfer tool, `ssh_scp`, has its own bundle row (title `SSH SCP`, summary `<alias> · <action>`); without an explicit alias there is no prefix. It is not a terminal card: its expanded body stays the generic INPUT/OUTPUT block. Its result text is unchanged: a **success** renders `transferred <bytes> byte(s) in <files> file(s)` with the local/remote notes and no phase or abort text; a **structured failure** renders `transfer failed (<phase>, host "<alias>")` with the ssh2 message and the local/remote notes, and carries no bytes/files sentence; a **caller abort** never renders a transfer sentence at all — the tool throws the platform's `TOOL_ABORTED` and the platform draws its own error.

## Host authorization card

A pending approval for `ssh_shell` or `ssh_scp` does not use the platform's shared card: `lib/client.js` registers this bundle's own card as a `conversation.composer` **chain** entry at **priority 0**, and the platform's shared approval composer runs after it at priority 1. The matcher is deliberately strict — a pending interaction must be `kind: "approval"`, still answerable (`answerable !== false`), and its `toolName` must be one of the two gated tools; anything else returns null and falls through, so every other tool's approvals keep the standard card. The rendered flow is keyed by the pending request's own `key` (falling back to `callId`), so a replacement request mounts with fresh state; updates to the same request — including `answerable: false` after an answer — do not remount it.

The card shows the title "Authorize this SSH host for the session", the request's own reason (the alias plus `user@host:port`), and the session-scope sentence ("This grant lasts until this session ends: it lives in memory, and editing any connection field asks again."). It has two buttons and one checkbox, matching the platform approval card's shape:

- **Reject** answers `rejected` and marks no scope; the call fails closed without dialing.
- **Allow** is the single primary action. Its label and scope follow the **Remember for this session** checkbox: unchecked (the default) it says **Allow once** and records scope `once`, so the gate grants this call without caching and the next call asks again; checked it says **Allow for this session** and records `session`, so the gate caches the grant for this session and the call proceeds. The button always names the scope it will apply.
- **Remember for this session** is off by default and can be changed before answering. The card is a keyboard surface too: Enter applies the current Allow (so the checkbox decides between once and session), and Escape rejects; Enter on a focused button is left to that button, and IME composition or keys typed into a field do not trigger the shortcut.

It answers through the pending interaction's own `answer()` — no new RPC, and the approval audit events are unchanged. No page navigation; the card copies the platform approval card's markup and styles, and its labels are plain strings in this plugin's dictionary. The **Allow** action first POSTs the pending call id and its chosen scope to `/win-mb/hosts.approvalScope` (`once` or `session`), and only after that mark succeeds does it send `allowed-once`: the gate caches a `session` answer, while a `once` answer — and, fail closed, an UNMARKED answer — is granted for this call only, so the next call asks again. A request without a call id cannot be marked, so the Allow button is disabled and its title says why; the checkbox remains a preference but cannot be applied while Allow is disabled, and Reject stays available. A failed mark leaves the approval pending and shows the failure; a failed ANSWER also clears the scope it just wrote (the pending approval itself is untouched), so the next answer starts clean; a retry marks the scope currently selected. The scope route is served by the ssh row's `/win-mb-ssh` route: disabling that row makes Allow fail without answering (Reject still works, and the platform card remains the fallback). An answer made on the platform's standard card instead (for example after this route failed) writes no scope mark, so the gate treats it as one-shot by design — it cannot grant a session. A request that settles elsewhere is no longer claimed by this matcher (`answerable` turns false, so it returns null) and falls through to the platform's standard or empty card; the local "This request is no longer pending." notice only follows an answer made in **this** card. An answer that could not be delivered says so and points at the standard approval card, which remains a working fallback. Known limitation: the scope route is authenticated but not bound to the pending approval; a caller that can POST and knows a call id can mark it once/session or clear it, which can under-grant or force a re-prompt but cannot grant beyond the human's answer.

## All or nothing

The row is built from four client primitives (`DisclosureRow`, `TextShimmer`, `IconApiOutlineRegular`, `IconInspectOutlineRegular`). A deployment missing any of them registers **no row at all** and keeps the platform's generic card: plainer, never broken. Three more are optional rather than required: `TerminalBlock` (without it every body falls back to the platform's INPUT/OUTPUT card), `Tag` (without it the exit capsule is this plugin's own span with the same class and the Tag-neutral geometry), and `InspectButton` (without it the expanded body draws this plugin's equivalent button, under the same class and touch/hover rules).

## State: the seat owns it

The row calls the `useDisclosure` hook the slot hands over, so its open/collapsed state resets with the enclosing Turn exactly like the platform's own rows; it keeps no private `useState`. A unit invocation without the hook uses a local fallback of the same shape.

## The body

- **Running shell-tool calls** render the same card with no output/status; a background call renders it with `background: true` and, when expanded, the **same `TerminalBlock` banner** — the primitive itself hides status/output/copy for a background model, exactly as `bash`/`pwsh` draw their background acknowledgements. No job-id chip is drawn (the platform hides it too); the handle stays in the tool result and the job tools.
- **A settled foreground call** renders through `TerminalBlock` when its result is a single text block, is not an error, and carries none of this plugin's *not-settled* marker **lines** (a promotion still running or a job read that dropped output — matched as whole lines, so a command that merely prints those strings still renders as a terminal card), and is not a **spill preview** (the whole trailing parenthesized notice whose locator is ` Full formatted result stored at: `, detected the way the platform's `hasSpillNotice` does; a spilled result keeps the generic body). The body carries the command line, the output, and the exit code or signal, parsed from the same trailing `[exit code: N]` / `[killed by signal: X]` markers the host renderer writes, including a negative code and the literal `null`; `null` is an unknown, **failed** code, not success. A marker-less result is a success because the renderer writes the exit marker only when the code is non-zero. An **empty text result** is still a text result: it renders the terminal card with the primitive's "No output" placeholder, not the generic INPUT/OUTPUT body; only a result with no text content at all is generic.
- **The collapsed row** also carries the platform's small exit capsule (`Tag tone="neutral"`, or the identical span fallback) for a non-zero or `null` exit code, or a signal, so a failure is visible without expanding.
- **Every other call** in this card family keeps the generic INPUT/OUTPUT card — the single `terminal` tool included (its call names an action rather than a command line, exactly like the platform's own `terminal_open`/`terminal_read` rows), and the `ssh_scp` transfer card (its row exists for the alias-first summary; a transfer has no command line). A promoted (still-running) result deliberately stays generic: a result block has `running: false` and no exit/signal, so `TerminalBlock` would draw a green "done" dot for a command that is still running.

## Labels

`TerminalBlock` reads a full label surface (14 members) from its owner. The plugin mirrors the platform's `terminalBlockLabels` exactly, including `commandLine` (`Command line {n}` / `命令第 {n} 行`), which the primitive reads in its **header on every render**. A missing member throws `TypeError: ... is not a function` inside `TerminalBlock`; the slot's error boundary then replaces the entire entry with an empty `data-slot-error` node — measured as a zero-size card. The audit pins the whole list, not a hand-picked subset.

## Cwd and home

For the local shells the prompt cwd follows the platform's `resolveTerminalCwd`:

- an absolute `workdir` is used as-is; a relative one joins under the session workspace;
- `.` and `..` are collapsed, and a `..` at a root is dropped (a UNC share's server/share are root, not poppable segments);
- the authored separator style is preserved;
- a settled result's recorded absolute `meta.cwd` wins over the requested workdir;
- `home` is passed so `TerminalBlock` displays the home directory as `~`.

For `ssh_shell` the directory belongs to the remote host: a settled result's recorded absolute `meta.cwd` wins, and an explicit remote `workdir` is shown as authored. With no workdir the host returns `cwd: ""` (the login directory — after `pwd -P` it equals the remote `$HOME` and the command can succeed with exit code 0), so the prompt omits the directory instead of falling back to the local session cwd. The local `home` is not passed for ssh_shell, so a remote path is never abbreviated against the local home.

## Activity summary

One thing stays the platform's: the turn's one-line activity summary is decided in `dsh-client-ui-chat` by a hard-coded name list — `bash`, `pwsh`, `exec_command`, `write_stdin`, and any name starting with `terminal_` — with no slot to extend, so a third-party wire name is counted as "calling tools" there however its own row looks.

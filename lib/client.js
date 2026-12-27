/**
 * dsh-win-multi-bash — browser half.
 *
 * The tool rows carry their own configuration (the tool-layer switch
 * `enableRunInBackground` and the backend partition: paths, sandbox stance,
 * probe timeout, sandbox hardening, and the executor's command limits); the
 * core row's form carries the deployment-wide self-heal switch
 * (`guardSandboxTemp` / `tempWatchMs`). This module gives each row a
 * **Configure** page on the Web sidebar's Plugins page, through the
 * `plugins.row.config` slot keyed by `<package name>#<row id>`, so the options
 * are edited in the panel instead of by hand in `cordis.patch.yml`. The same
 * row forms are also hosted by a Settings page (`settings.section`, id
 * `win-mb-bash`): a segmented tab bar carries the core row and every tool row,
 * with one active form below and each tab's staged drafts kept by its own form.
 *
 * It also labels the bundle itself: the plugin has a **core row** (the package
 * row, `win-mb-plugin`) that carries this browser half and owns the shared shell
 * prompt section, and the panel cannot mark a third-party row read-only — dsh's
 * plugin manager locks only its own protected modules, its own row, and rows the
 * profile patch cannot address. So the core row is named where a user reads it
 * instead: a note under the row list, through `plugins.detail.section`.
 *
 * Persistence is the platform's own: every knob is declared `.volatile()` in the
 * host half, which is exactly what makes it addressable by the settings service
 * (`ctx.configForms` here, `settings` on the host) and writable through the
 * profile's Cordis patch. This half owns no storage and no HTTP route.
 *
 * The form is staged, not live: a control writes nothing until **Save**; a save
 * is fenced by the revision its drafts were **read at** rather than the latest
 * one, so a write by someone else in the meantime is refused instead of
 * overwritten; it writes only the fields a draft actually changes; a save
 * already crossing the wire is not re-entered; and a save the Host refuses keeps
 * its drafts. See `dsh-settings` for the projection and the mutation contract,
 * and `dsh-client-ui-plugin-manager` for the slots.
 *
 * @module dsh-win-multi-bash/client
 */
window.__ModuleLoader__.load({
	id: "dsh-win-multi-bash",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		/** The package this browser half belongs to; also the module's plugin name. */
		const PACKAGE_NAME = "dsh-win-multi-bash";

		//#region imports
		/**
		 * The platform's renderer is OPTIONAL here. This module is imported while the web
		 * shell boots, and a throw at import time is fatal for the whole boot:
		 * `web boot: N entries did not activate` and the desktop shell shows its crash
		 * dialog. Measured on this host (crash-2026-10-16T18-42-37-046Z-web-boot.log and
		 * ...T19-06-23-150Z-web-boot.log, both naming this module): a bare `require` in
		 * this position took the shell down. So both imports are attempted, and a
		 * deployment that answers neither contributes nothing instead of crashing.
		 */
		let React;
		let primitives;
		try {
			React = require("react");
		} catch (error) {
			React = undefined;
		}
		try {
			primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		} catch (error) {
			primitives = undefined;
		}
		// The menu portals to the document so the header's own overflow and stacking
		// cannot clip it (the first-party job list does the same). A deployment that
		// serves no `react-dom` falls back to rendering it in place.
		let createPortal;
		try {
			createPortal = require("react-dom").createPortal;
		} catch (error) {
			createPortal = undefined;
		}
		if (React === undefined || React === null || typeof React.createElement !== "function") {
			// No renderer: contribute a no-op plugin under the real name instead of an
			// anonymous empty module, so the entry still carries the platform triple.
			module.exports = { name: PACKAGE_NAME, inject: [], apply() {} };
			return module.exports;
		}
		const h = React.createElement;
		if (primitives === undefined || primitives === null) {
			/**
			 * Plain-DOM stand-ins with the surface the cards use, so a deployment without the
			 * primitives degrades to honest HTML instead of throwing inside a render.
			 */
			primitives = {
				SettingsForm: (props) => h("div", { className: "dshwmb-row" }, props?.children),
				Checkbox: (props) => h("input", { type: "checkbox", checked: props?.checked === true, disabled: props?.disabled, onChange: (event) => props?.onChange?.(event.target.checked) }),
				Button: (props) => h("button", { type: props?.type ?? "button", disabled: props?.disabled, onClick: props?.onClick }, props?.children),
				SegmentedControl: (props) => h("div", { className: "dshwmb-row" }, (props?.options ?? []).map((option) => h("button", { key: option.value ?? option.label, type: "button", disabled: props?.disabled, onClick: () => props?.onChange?.(option.value) }, option.label ?? String(option.value)))),
				SettingsValueField: (props) => h("input", { type: "text", value: props?.value ?? "", disabled: props?.disabled, onChange: (event) => props?.onChange?.(event.target.value) }),
			};
		}

		//#region locales
		/** Dictionary namespace owned by this plugin. */
		const NS = "settings.win-mb-bash";
		/** The core row's id, as `cordis.patch.yml` declares it. */
		const CORE_ROW_ID = "win-mb-plugin";
		/** English copy. */
		const en = {
			summary: "Configure the shell tool rows (git_bash, wsl_bash, msys2_bash, ssh_shell) and the interactive terminal row: paths, sandbox stance, command limits, and session shape.",
			coreNote: "This plugin inserts one row per shell tool (git_bash, wsl_bash, and the opt-in msys2_bash and ssh_shell), one row for the interactive terminal tool, and its core row. Configure each tool on its own row. Keep the core row enabled — it serves this page and owns the shared shell prompt section; with it off the tools still run and carry that guidance in their own descriptions, but the Configure controls on this page disappear.",
			unavailable: "This row is not loaded, so it cannot be configured right now.",
			readOnly: "This deployment stores settings read-only.",
			saveFailed: "The deployment did not accept these values; they were left for you to correct.",
			save: "Save",
			saving: "Saving…",
			overridden: "Overridden",
			reset: "Reset to default",
			invalidNumber: "Enter a number, or leave blank to use the default (got \"{value}\").",
			invalidNumberFormat: "This is a number, and it is saved as the number it names — not as the text you typed (got \"{value}\").",
			invalidPath: "Enter an absolute path, or leave blank to use the default (got \"{value}\").",
			invalidHosts: "Enter a JSON array of host objects, or leave blank (got \"{value}\").",
			invalidDistro: "A distribution name cannot contain spaces or quotes (got \"{value}\").",
			"option.auto": "auto",
			"option.none": "none",
			"option.bwrap": "bwrap",
			"option.once": "First unwrapped run only",
			// One title per wire name, the SAME string in both languages, so a reader can tell
			// the four shells apart at a glance. `tool.title.other` is the fallback for a name
			// this dictionary has no title for (a dialect added to the registry).
			"tool.title.git_bash": "Git Bash",
			"tool.title.wsl_bash": "WSL Bash",
			"tool.title.msys2_bash": "MSYS2 Bash",
			"tool.title.ssh_shell": "SSH Shell",
			"tool.title.ssh_scp": "SSH SCP",
			"tool.title.terminal": "Terminal",
			"tool.title.other": "Run command",
			// The dedicated SSH authorization card (a conversation.composer chain entry):
			// the reason text itself comes from the request, these are the fixed parts.
			"sshApproval.title": "Authorize this SSH host for the session",
			"sshApproval.waiting": "Waiting for approval",
			"sshApproval.detailAria": "Approval details",
			"sshApproval.scope": "This grant lasts until this session ends: it lives in memory, and editing any connection field asks again.",
			"sshApproval.allow": "Allow for this session",
			"sshApproval.allowOnce": "Allow once",
			"sshApproval.allowSession": "Allow for this session",
			"sshApproval.oneShotNeedsCall": "This request has no usable call id, so the allow action cannot record its scope; use Reject or the standard approval card.",
			"sshApproval.remember": "Remember for this session",
			"sshApproval.reject": "Reject",
			"sshApproval.settled": "This request is no longer pending.",
			"sshApproval.failed": "The answer could not be delivered. The request is still pending — try again, or answer it from the standard approval card.",
			// The terminal card's own copy, mirrored from the platform's `terminalBlockLabels`
			// (`dsh-client-ui-conversation`) and the locale base copy (`copy`/`copied`/`collapse`).
			"terminal.commandLine": "Command line {n}",
			"terminal.signal": "signal {signal}",
			"terminal.exitCode": "exit code {code}",
			"terminal.noExitCode": "no exit code",
			"terminal.running": "Running",
			"terminal.failed": "Failed",
			"terminal.done": "Done",
			"terminal.panel.label": "Terminal sessions",
			"terminal.panel.statusRunning": "running",
			"terminal.panel.statusExited": "exited",
			"terminal.panel.statusStopped": "stopped",
			"terminal.panel.statusIdle": "idle timeout",
			"terminal.panel.statusTransport": "transport failed",
			"terminal.panel.statusClosed": "closed",
			"terminal.panel.statusCancelled": "cancelled",
			"terminal.panel.statusStartup": "died at startup",
			"terminal.panel.statusExitCode": "exit {code}",
			"terminal.noOutput": "No output",
			"terminal.collapseAria": "Collapse output",
			"terminal.expandAria": "Expand the remaining {n} output lines",
			"terminal.expandRest": "… {n} more lines",
			"copy": "Copy",
			"copied": "Copied",
			"collapse": "Collapse",
			"row.input": "Input",
			"row.output": "Output",
			"row.inspect": "Inspect",
			"row.preparing": "Preparing tool call",
			"row.running": "Running",
			"row.failed": "Failed",
			"row.stopped": "Stopped",
			"option.always": "Every unwrapped run",
			"enableRunInBackground.label": "Background jobs",
			"enableRunInBackground.hint": "When on, this tool accepts run_in_background. The change takes effect after this row reloads.",
			"promoteOnTimeout.label": "Promote on timeout",
			"promoteOnTimeout.hint": "Keep a foreground command that reaches its timeout running as a background job instead of killing it. Needs Background jobs; with them off the deadline kills the command as before.",
			"guardSandboxTemp.label": "Self-heal the sandbox temp directory",
			"guardSandboxTemp.hint": "Repairs the sandbox temp directory before a confined spawn, and watches it while the command runs. Applies to every confined spawn in this deployment.",
			"tempWatchMs.label": "Self-heal check interval (ms)",
			"tempWatchMs.hint": "How often the temp directory is checked while a command runs.",
			"settings.nav": "Win multi bash",
			"settings.tabs": "Configuration sections",
			"settings.tab.core": "Core",
			"settings.tabsEmpty": "No rows are available to configure right now.",
			"advancedOptions": "Advanced options",
			"advancedOptionsMeta": "Less often changed settings",
			"pwshPolicy.label": "pwsh policy",
			"pwshPolicy.hint": "Leave pwsh unchanged by default. Prefer other shells adds a prompt preference when another shell is available. Hide pwsh removes the tool and rejects calls while another shell is available; with no other shell, pwsh stays unchanged.",
			"option.off": "Keep (default)",
			"option.prefer": "Prefer other shells",
			"option.hide": "Hide pwsh",
			"option.git_bash": "Git Bash",
			"option.wsl_bash": "WSL Bash",
			"option.msys2_bash": "MSYS2 Bash",
			"option.ssh_shell": "SSH remote shell",
			"defaultShell.label": "Default shell for new sessions",
			"defaultShell.hint": "Which dialect an open starts when the call names no shell. Only the dialects that declare an interactive session are offered.",
			"maxSessions.label": "Maximum open sessions per session",
			"maxSessions.hint": "How many live sessions one session may hold. Opening one more is refused by name. Sessions are process-local, reclaimed when idle, and ended with action close.",
			"maxSessionsTotal.label": "Maximum open sessions on this host",
			"maxSessionsTotal.hint": "Deployment-wide ceiling across all sessions. Reaching it refuses new sessions with a message that names this limit instead of the per-session one.",
			"quietNoticeMs.label": "State sample interval (ms)",
			"quietNoticeMs.hint": "Sampling interval for session activity, in ms. The state is sampled at this interval and only a change between active and quiet is announced; 0 disables those change notices.",
			"notices.label": "Allow automatic notices",
			"notices.hint": "Whether automatic notices are allowed at all: a change between printing and going quiet, and a session ending. Off is silent in both senses, and is the default. It is a permission, so an open cannot opt a session back in; notify: false can only mute one session further while this allows notices.",
			"idleMs.label": "Idle timeout (ms)",
			"idleMs.hint": "A session with no send/read/signal for this long is terminated and removed. A stale id then says it was reclaimed instead of looking unknown. Set 0 to never reclaim on idleness.",
			"rows.label": "Terminal rows",
			"rows.hint": "Initial terminal height (also the default for a resize passed to send).",
			"cols.label": "Terminal columns",
			"cols.hint": "Initial terminal width. Ordinary output wraps at this width, so a wider value keeps lines readable.",
			"maxBufferBytes.label": "Retained output per session (bytes)",
			"maxBufferBytes.hint": "Retention cap for one session's scrollback. Older output is dropped and the next read reports it (truncated); seq 1 200000 measured 1.42 MiB.",
			"waitMs.label": "Default wait for output to settle (ms)",
			"waitMs.hint": "How long send/signal hold before returning partial output. Silence ends the wait early — and it means the output went quiet, NOT that the command finished.",
			"quietMs.label": "Silence threshold (ms)",
			"quietMs.hint": "How long output must be silent to count as settled. The measured worst-case gap between chunks is 216 ms, so 500 leaves headroom.",
			"maxWaitMs.label": "Maximum wait a call may request (ms)",
			"maxWaitMs.hint": "A waitMs above this is clamped to it, so one call can never hold a session longer than this.",
			"allowUnconfined.label": "Allow unconfined sessions without asking",
			"allowUnconfined.hint": "A PTY session cannot be file-sandboxed, so it runs unconfined. On: open starts it directly. Off: opening a session first asks for DSH approval; a rejection, cancellation, approval-request failure, or missing or unavailable approval service starts no session. Once started, later commands in that session do not ask again; each new session asks again. Other terminal actions are unaffected.",
			"cwd.label": "Default working directory",
			"cwd.hint": "Used when a call passes no workdir; empty means the session workspace.",
			"timeoutMs.label": "Default command timeout (ms)",
			"timeoutMs.hint": "How long one command may run before it is terminated. A background job ignores it: it runs until it finishes or is cancelled.",
			"maxTimeoutMs.label": "Maximum timeout a call may request (ms)",
			"maxTimeoutMs.hint": "A call asking for more is clamped to this. It never applies to a background job.",
			"maxOutputBytes.label": "Output cap per stream (bytes)",
			"maxOutputBytes.hint": "Inline output cap; beyond it output spills to a file and the first bytes stay inline.",
			"maxSpillBytes.label": "Spill file cap (bytes)",
			"maxSpillBytes.hint": "Cap for the spilled-output file; reaching it truncates the spill (the inline part is unaffected).",
			"graceMs.label": "Grace before a forced kill (ms)",
			"graceMs.hint": "How long the command may keep flushing after a stop before it is killed outright.",
			"bashPath.label": "Git Bash executable",
			"bashPath.hint": "Pin an explicit bash.exe. Empty probes Git for Windows instead (PATH, well-known installs, then the registry).",
			"wslPath.label": "WSL launcher (wsl.exe)",
			"wslPath.hint": "Blank uses wsl.exe from the standard Windows location, then PATH. Pick the distribution with the next field.",
			"wslDistro.label": "Distribution",
			"wslDistro.hint": "Pin a distribution by name. Empty uses the FIRST distribution WSL lists, which is not necessarily the default one — name it here to be sure.",
			"hosts.label": "Hosts",
			"hosts.hint": "Each host is one remote machine that ssh_shell and ssh_scp can use. Alias, host, user and key file are required. At most one host can be the default, which lets a call omit the alias.",
			// The hosts TABLE (lib/client.js HostsEditor): controls, inline warnings, and the
			// approval select's two values. The knob's own hosts.hint above stays the
			// one-paragraph description of the registry.
			"hosts.add": "Add host",
			"hosts.remove": "Remove host",
			"hosts.edit": "Edit",
			"hosts.defaultAria": "Use {value} as the default host",
			"hosts.deleteTitle": "Remove host {value}?",
			"hosts.deleteBody": "This removes the host from this table. Save the page to apply the change.",
			"hosts.deleteConfirm": "Remove host",
			"hosts.test": "Test connection",
			"hosts.testing": "Testing…",
			"hosts.expand": "Expand",
			"hosts.collapse": "Collapse",
			"hosts.untitled": "(untitled host)",
			"hosts.errorCount": "{value} problems",
			"hosts.addBlocked": "Fix the highlighted fields in the host table before adding another host.",
			"hosts.testOk": "Connection OK (fingerprint {value}).",
			"hosts.testOkPlain": "Connection OK.",
			"hosts.testFailed": "Connection test failed: {value}",
			"hosts.testNeedsFix": "Fix this host's highlighted fields before testing it.",
			"hosts.testWarning": "Host key note: {value}",
			"hosts.invalidField": "This field is invalid.",
			"hosts.row": "Host {value}",
			"hosts.empty": "No hosts yet. Add a host so ssh_shell and ssh_scp can connect.",
			"hosts.invalidSummary": "Some hosts still need attention. Fix the highlighted fields before saving; one invalid host blocks the whole table.",
			"hosts.invalidLegacy": "This saved draft is not a host table any more. Re-enter the hosts below (or reset the field) so the table can be saved.",
			"hosts.required": "{value} is required.",
			"hosts.aliasInvalid": "An alias starts with a letter or digit and may contain only letters, digits, dots, underscores and dashes.",
			"hosts.aliasDuplicate": "This alias is already used by another host.",
			"hosts.hostInvalid": "A host is a hostname or IP address with no spaces.",
			"hosts.portInvalid": "A port is a whole number from 1 to 65535, or blank for 22.",
			"hosts.defaultDuplicate": "Only one host may be the default.",
			"hosts.timeoutInvalid": "The connect timeout is a positive whole number of milliseconds, or blank for 30000.",
			"hosts.approvalTimeoutInvalid": "The approval timeout is 0 (wait forever) or a whole number from 1000 to 3600000 milliseconds; blank uses 120000.",
			"hosts.field.alias": "Alias",
			"hosts.field.host": "Host",
			"hosts.field.port": "Port",
			"hosts.field.user": "User",
			"hosts.field.keyPath": "Key file",
			"hosts.field.passphraseEnv": "Passphrase env var",
			"hosts.field.startupCommand": "Startup command",
			"hosts.field.shellTemplate": "Shell template",
			"hosts.field.connectTimeoutMs": "Connect timeout (ms)",
			"hosts.field.approvalTimeoutMs": "Approval timeout (ms)",
			"hosts.field.approval": "Session authorization",
			"hosts.field.acceptNewHostKeys": "Accept new host keys",
			"hosts.field.default": "Default host",
			"hosts.field.description": "Description",
  "hosts.flow": "Changes stay in this form until you choose Save. Test connection uses the values shown here, including unsaved edits: it checks the host key and key authentication without running a command. The passphrase field takes the name of an environment variable, never the passphrase itself.",
  "hosts.clear": "Restore default hosts",
  "hosts.clearConfirm": "Confirm restore",
  "hosts.defaultBadge": "Default",
  "hosts.advancedShow": "Advanced settings",
  "hosts.advancedHide": "Hide advanced",
  "hosts.advancedMeta": "Optional connection, timeout and trust settings.",
  "hosts.cancelHint": "Cancel discards edits made since this editor was opened.",
  "hosts.cancelEditAria": "Discard changes to host {value}",
  "hosts.clearHint": "This discards your custom host list and restores the inherited default hosts. Save the page to apply the change.",
  "cancel": "Cancel",
  "defaultHint": "Blank = {value}.",
  "group.session": "Session",
  "group.output": "Output and waiting",
  "requireSandboxRemote.label": "Require the danger-full-access policy",
  "requireSandboxRemote.hint": "Remote commands cannot be sandboxed. With this on, every run is refused unless the current sandbox policy is danger-full-access; turn it off to allow remote runs in other modes.",
  "sandboxBwrap.hint": "auto probes and degrades honestly; none never confines; bwrap (WSL only) refuses to run unconfined.",
  "sandboxNoBwrap.hint": "auto probes and degrades honestly; none never confines.",
  "hosts.field.alias.hint": "Used by a call to select this host; starts with a letter or digit, may contain . _ -",
  "hosts.field.host.hint": "Hostname or IP address of the remote machine.",
  "hosts.field.port.hint": "TCP port; blank = 22.",
  "hosts.field.user.hint": "Login user on the remote host.",
  "hosts.field.keyPath.hint": "Path to the private key; supports ~. Read only on this machine; never uploaded.",
  "hosts.field.passphraseEnv.hint": "Environment variable NAME holding the passphrase, not the secret itself. Read locally; never stored.",
  "hosts.field.startupCommand.hint": "Runs in the host's login shell before each call; spaces/newlines kept verbatim. On Windows, leave empty when sshd already runs bash; put a bash.exe path in Shell template, forward-slashed and quoted.",
  "hosts.field.shellTemplate.hint": "Blank runs the command directly in the login shell (cmd: &&, cd /d, multiline). A value wraps it (base64 stdin). For non-ASCII prefer PowerShell; cmd builtins may emit OEM.",
  "hosts.shellTemplatePlaceholder": "Blank = run directly · bash -c 'eval \"$(base64 -d)\"' is an explicit wrapper",
  "hosts.field.connectTimeoutMs.hint": "Handshake + authentication ceiling; blank = 30000 ms.",
  "hosts.field.approvalTimeoutMs.hint": "How long a pending approval may stay open; blank = 120000 ms; 0 = wait forever.",
  "hosts.field.approval.hint": "session: ask once per session on first use. trusted: never ask; for unattended work.",
  "hosts.field.acceptNewHostKeys.hint": "Accept a key missing from known_hosts once; never writes that file. Does not bypass a changed or revoked key.",
  "hosts.field.default.hint": "At most one host may be the default; only then may a call omit the alias.",
  "hosts.field.description.hint": "Shown only; does not affect behavior.",
  "gitBash.bashPath.label": "Git Bash executable",
  "gitBash.bashPath.hint": "Empty probes, in order: Git roots inferred from PATH entries shaped like cmd/bin with a real git.exe; Program Files then Program Files (x86) layouts; every fixed drive's Program Files; then every PATH entry. Only real files are used, never the WSL launcher.",
  "wslBash.wslPath.label": "WSL launcher (wsl.exe)",
  "wslBash.wslPath.hint": "Blank uses wsl.exe from the standard Windows location, then PATH. Pick the distribution with the next field.",
  "wslBash.wslDistro.label": "WSL distribution",
  "wslBash.wslDistro.hint": "Distribution name; blank uses the FIRST distribution WSL lists (not necessarily the default one), so name it here to be sure.",
  "msys2Bash.bashPath.label": "MSYS2 bash executable",
  "msys2Bash.bashPath.hint": "Empty probes MSYS2 UCRT64 (then PATH).",
			"hosts.approval.session": "session (ask once per session)",
			"hosts.approval.trusted": "trusted (never ask)",
			"sandbox.label": "Sandbox stance",
			"sandbox.hint": "auto probes and degrades honestly; none never confines; bwrap (WSL only) refuses to run unconfined.",
			"probeTimeoutMs.label": "Sandbox probe timeout (ms)",
			"probeTimeoutMs.hint": "How long the confinement probe may take before it is treated as a failure.",
			"requireSandbox.label": "Refuse runs when no sandbox can be applied",
			"requireSandbox.hint": "Local: a failed confinement probe refuses read-only and workspace-write calls instead of degrading. danger-full-access still runs.",
			"sandboxNotice.label": "Unwrapped-run notice",
			"sandboxNotice.hint": "How often a run that the sandbox did not wrap says so. once (default): this row explains itself on its first such run and stays quiet afterwards — the structured sandbox.unconfined fact still rides on every result. always: every such run keeps the short note.",
		};
		/** Simplified Chinese copy. */
		const zh = {
			summary: "配置各 shell 工具行（git_bash、wsl_bash、msys2_bash、ssh_shell）与交互式终端行（terminal）：路径、沙箱立场、命令限制与会话形态。",
			coreNote: "本插件为每个 shell 工具插入一行（git_bash、wsl_bash，以及按需开启的 msys2_bash、ssh_shell），再加一行交互式终端（terminal），以及核心行。工具各自在自己的行上配置。请保持核心行开启——本页由它提供，共有的那段 shell 提示词也归它所有；关掉后工具照旧可用（共有指导回落到各自的描述里），但本页的配置入口会消失。",
			unavailable: "该行当前未加载，暂时无法配置。",
			readOnly: "本部署的设置为只读。",
			saveFailed: "本部署没有接受这些值，已保留供你修改。",
			save: "保存",
			saving: "保存中…",
			overridden: "已覆盖",
			reset: "恢复默认",
			invalidNumber: "请填数字；留空表示使用默认值（当前为「{value}」）。",
			invalidNumberFormat: "这是数字，会按它命名的数值保存，而不是你输入的那串文本（当前为「{value}」）。",
			invalidPath: "请填绝对路径；留空表示使用默认值（当前为「{value}」）。",
			invalidHosts: "请填主机对象的 JSON 数组；留空表示不配置（当前为「{value}」）。",
			invalidDistro: "发行版名称不能包含空格或引号（当前为「{value}」）。",
			"option.auto": "自动",
			"option.none": "不限制",
			"option.bwrap": "bwrap",
			"option.once": "仅首条未包裹运行",
			// 每个线名一个标题，两种语言用同一个字符串，便于一眼分辨四个 shell。
			// `tool.title.other` 是字典里没有该名字时的回落（例如注册表新增了方言）。
			"tool.title.git_bash": "Git Bash",
			"tool.title.wsl_bash": "WSL Bash",
			"tool.title.msys2_bash": "MSYS2 Bash",
			"tool.title.ssh_shell": "SSH Shell",
			"tool.title.ssh_scp": "SSH SCP",
			"tool.title.terminal": "终端",
			"tool.title.other": "运行命令",
			// 专用 SSH 授权卡（conversation.composer 链式条目）：理由文本来自请求本身，
			// 这里只是固定部分。
			"sshApproval.title": "授权本次会话使用该 SSH 主机",
			"sshApproval.waiting": "等待审批",
			"sshApproval.detailAria": "审批详情",
			"sshApproval.scope": "此授权仅在本次会话内有效：保存在内存中，直到会话结束；修改任一连接字段会重新询问。",
			"sshApproval.allow": "本次会话允许",
			"sshApproval.allowOnce": "允许一次",
			"sshApproval.allowSession": "本次会话允许",
			"sshApproval.oneShotNeedsCall": "该请求没有可用的 call id，“允许”无法登记授权范围；请用“拒绝”或标准审批卡。",
			"sshApproval.remember": "记住本次会话的选择",
			"sshApproval.reject": "拒绝",
			"sshApproval.settled": "该请求已不再等待答复。",
			"sshApproval.failed": "答复未能送达。该请求仍在等待——请重试，或改用标准审批卡答复。",
			// 终端卡片自身文案，对应平台的 `terminalBlockLabels`（dsh-client-ui-conversation）
			// 与 locale 基础词典（copy/copied/collapse）。
			"terminal.commandLine": "命令第 {n} 行",
			"terminal.signal": "信号 {signal}",
			"terminal.exitCode": "退出码 {code}",
			"terminal.noExitCode": "未正常退出",
			"terminal.running": "运行中",
			"terminal.failed": "失败",
			"terminal.done": "已完成",
			"terminal.panel.label": "终端会话",
			"terminal.panel.statusRunning": "运行中",
			"terminal.panel.statusExited": "已退出",
			"terminal.panel.statusStopped": "已手动停止",
			"terminal.panel.statusIdle": "空闲回收",
			"terminal.panel.statusTransport": "连接中断",
			"terminal.panel.statusClosed": "已关闭",
			"terminal.panel.statusCancelled": "已取消",
			"terminal.panel.statusStartup": "启动即退出",
			"terminal.panel.statusExitCode": "退出码 {code}",
			"terminal.noOutput": "无输出",
			"terminal.collapseAria": "收起输出",
			"terminal.expandAria": "展开其余 {n} 行输出",
			"terminal.expandRest": "… 其余 {n} 行",
			"copy": "复制",
			"copied": "复制成功",
			"collapse": "收起",
			"row.input": "输入",
			"row.output": "输出",
			"row.inspect": "查看",
			"row.preparing": "正在准备调用",
			"row.running": "运行中",
			"row.failed": "失败",
			"row.stopped": "已停止",
			"option.always": "每条未包裹运行",
			"enableRunInBackground.label": "后台任务",
			"enableRunInBackground.hint": "开启后该工具才接受 run_in_background；改动在该行下次加载后生效。",
			"promoteOnTimeout.label": "超时转后台",
			"promoteOnTimeout.hint": "前台命令到达超时时不终止，改为转入后台任务继续运行；需要开启「后台任务」，否则仍按原样终止。",
			"guardSandboxTemp.label": "沙箱临时目录自愈",
			"guardSandboxTemp.hint": "在受限进程启动前修复沙箱临时目录，并在命令运行期间持续观察。作用于本部署所有受限启动。",
			"tempWatchMs.label": "自愈检查间隔（毫秒）",
			"tempWatchMs.hint": "命令运行期间检查临时目录的间隔。",
			"settings.nav": "Win multi bash",
			"settings.tabs": "配置分区",
			"settings.tab.core": "核心",
			"settings.tabsEmpty": "当前没有可配置的行。",
			"advancedOptions": "高级选项",
			"advancedOptionsMeta": "不常调整的设置",
			"pwshPolicy.label": "pwsh 策略",
			"pwshPolicy.hint": "默认保持 pwsh 原样。选择「优先其他 Shell」后，只要有其他 shell 可用，就注入尽量不用 pwsh 的提示；选择「隐藏 pwsh」后，只要有其他 shell 可用，就隐藏该工具并拒绝调用；没有其他 shell 可用时，pwsh 不受影响。",
			"option.off": "保持原样（默认）",
			"option.prefer": "优先其他 Shell",
			"option.hide": "隐藏 pwsh",
			"option.git_bash": "Git Bash",
			"option.wsl_bash": "WSL Bash",
			"option.msys2_bash": "MSYS2 Bash",
			"option.ssh_shell": "SSH 远端 Shell",
			"defaultShell.label": "新会话默认 shell",
			"defaultShell.hint": "调用未传 shell 时，open 启动哪个方言；只列出声明了交互会话能力的方言。",
			"maxSessions.label": "每会话可开终端数",
			"maxSessions.hint": "单个对话最多同时持有多少个活动会话；超出时再开会被具名拒绝。会话是进程内的，空闲会被回收；用 close 主动结束。",
			"maxSessionsTotal.label": "本机终端总数上限",
			"maxSessionsTotal.hint": "所有对话合计的活动会话上限，达到后新开会被拒绝，且提示会点名这条上限而不是「每会话」那条。",
			"quietNoticeMs.label": "状态采样间隔（毫秒）",
			"quietNoticeMs.hint": "会话活跃状态的采样间隔（毫秒）：按此间隔采样，只在活跃与安静之间发生变化时提示；0 关闭这类变化提示。",
			"notices.label": "允许自动提醒",
			"notices.hint": "是否允许发送终端自动提醒：覆盖「打印中/安静」的状态变化与会话结束。关闭即两者都静默，也是默认值。它是一项许可，单次 open 无法为某个会话单独打开；此开关允许时，notify: false 只能把该会话再静音。",
			"idleMs.label": "空闲回收（毫秒）",
			"idleMs.hint": "这段时间内没有 send/read/signal 的会话会被终止并移除；之后用旧 id 会被告知「已被空闲回收」，而不是含糊的 unknown。设为 0 表示不按空闲回收。",
			"rows.label": "终端行数",
			"rows.hint": "初始终端高度（也是 send 时 resize 的默认值）。",
			"cols.label": "终端列数",
			"cols.hint": "初始终端宽度。普通输出会按此宽度折行，宽一些更可读。",
			"maxBufferBytes.label": "单会话输出保留（字节）",
			"maxBufferBytes.hint": "单个会话回滚缓冲的上限；更早的输出会被丢弃，并在下次读取时如实上报（truncated）。实测 seq 1 200000 为 1.42 MiB。",
			"waitMs.label": "默认等待输出静止（毫秒）",
			"waitMs.hint": "send/signal 最多持有多久才返回部分输出。静默会提前结束等待——它表示输出安静了，不是命令结束了。",
			"quietMs.label": "静默阈值（毫秒）",
			"quietMs.hint": "输出持续安静多久才算静止。实测块间最大间隔 216 ms，故取 500 留出余量。",
			"maxWaitMs.label": "单次调用可请求的最大等待（毫秒）",
			"maxWaitMs.hint": "超过该值的 waitMs 会被压到该上限，因此单次调用不会把会话占住更久。",
			"allowUnconfined.label": "允许未包裹会话而不询问",
			"allowUnconfined.hint": "PTY 会话无法被文件沙箱包裹，只能在沙箱外运行。开启时 open 会直接启动；关闭时，打开会话会先请求 DSH 审批；被拒绝、被取消、审批失败或没有可用审批服务，都不会启动会话。会话启动后，其中的后续命令不再询问；每个新会话仍会重新询问。其余 terminal 操作不受影响。",
			"cwd.label": "默认工作目录",
			"cwd.hint": "调用未传 workdir 时使用；留空表示会话工作区。",
			"timeoutMs.label": "默认命令超时（毫秒）",
			"timeoutMs.hint": "单条命令允许运行多久，超时即终止。后台任务不受此限制：它一直跑到结束或被取消。",
			"maxTimeoutMs.label": "单次调用可请求的最大超时（毫秒）",
			"maxTimeoutMs.hint": "调用请求更大值时会被压到该上限；该上限对后台任务不生效。",
			"maxOutputBytes.label": "单流输出上限（字节）",
			"maxOutputBytes.hint": "内联输出上限；超出后输出转存到文件，前面的字节仍以内联保留。",
			"maxSpillBytes.label": "转存文件上限（字节）",
			"maxSpillBytes.hint": "转存输出文件的上限；达到上限后转存内容被截断（不影响内联部分）。",
			"graceMs.label": "强制终止前的宽限（毫秒）",
			"graceMs.hint": "停止后允许命令继续冲刷输出的时长；超过后直接强杀。",
			"bashPath.label": "Git Bash 可执行文件",
			"bashPath.hint": "钉定显式 bash.exe；留空则自动探测 Git for Windows（PATH、常见安装位置、注册表）。",
			"wslPath.label": "WSL 启动器（wsl.exe）",
			"wslPath.hint": "留空时使用 Windows 标准位置的 wsl.exe（随后查 PATH）。要选发行版请用下一项。",
			"wslDistro.label": "发行版",
			"wslDistro.hint": "按名钉定发行版；留空使用 WSL 列出的第一个（不一定是默认发行版）——要确保选对就写在这里。",
			"hosts.label": "主机表",
			"hosts.hint": "每台主机是一台可供 ssh_shell 和 ssh_scp 使用的远端机器。别名、主机、用户和密钥文件为必填；全表最多一台默认主机，设为默认后调用时才可以省略别名。",
			// 主机表（lib/client.js HostsEditor）的控件、行内提示与 approval 下拉的两个值。
			// 上方 hosts.hint 仍是主机注册表的一段式说明。
			"hosts.add": "添加主机",
			"hosts.remove": "移除主机",
			"hosts.edit": "编辑",
			"hosts.defaultAria": "将 {value} 设为默认主机",
			"hosts.deleteTitle": "移除主机 {value}？",
			"hosts.deleteBody": "这会从主机表中移除此主机。保存本页后生效。",
			"hosts.deleteConfirm": "移除主机",
			"hosts.test": "测试连接",
			"hosts.testing": "测试中…",
			"hosts.expand": "展开",
			"hosts.collapse": "收起",
			"hosts.untitled": "（未命名主机）",
			"hosts.errorCount": "{value} 个问题",
			"hosts.addBlocked": "请先修正主机表内高亮的字段，再添加另一台主机。",
			"hosts.testOk": "连接成功（指纹 {value}）。",
			"hosts.testOkPlain": "连接成功。",
			"hosts.testFailed": "连接测试失败：{value}",
			"hosts.testNeedsFix": "请先修正该主机的高亮字段再测试。",
			"hosts.testWarning": "主机密钥提示：{value}",
			"hosts.invalidField": "该字段无效。",
			"hosts.row": "主机 {value}",
			"hosts.invalidLegacy": "已保存的草稿不再是主机表。请在下方重新填写主机（或重置该字段）后再保存。",
			"hosts.invalidSummary": "仍有主机需要修正。保存前请处理高亮字段；只要有一台主机无效，整张主机表就无法保存。",
			"hosts.empty": "还没有主机。添加一台主机后，ssh_shell 和 ssh_scp 才能连接。",
			"hosts.required": "{value}为必填。",
			"hosts.aliasInvalid": "别名以字母或数字开头，只能包含字母、数字、点、下划线和短横线。",
			"hosts.aliasDuplicate": "该别名已被另一台主机使用。",
			"hosts.hostInvalid": "主机名或 IP 地址不能含空格。",
			"hosts.portInvalid": "端口是 1 到 65535 的整数；留空表示 22。",
			"hosts.defaultDuplicate": "只能有一台默认主机。",
			"hosts.timeoutInvalid": "连接超时是正的整数毫秒；留空表示 30000。",
			"hosts.approvalTimeoutInvalid": "审批超时为 0（一直等待）或 1000–3600000 的整数毫秒；留空表示 120000。",
			"hosts.field.alias": "别名",
			"hosts.field.host": "主机",
			"hosts.field.port": "端口",
			"hosts.field.user": "用户",
			"hosts.field.keyPath": "密钥文件",
			"hosts.field.passphraseEnv": "口令环境变量",
			"hosts.field.startupCommand": "启动命令",
			"hosts.field.shellTemplate": "Shell 模板",
			"hosts.field.connectTimeoutMs": "连接超时（毫秒）",
			"hosts.field.approvalTimeoutMs": "审批超时（毫秒）",
			"hosts.field.approval": "会话授权",
			"hosts.field.acceptNewHostKeys": "接受新主机密钥",
			"hosts.field.default": "默认主机",
			"hosts.field.description": "描述",
  "hosts.flow": "改动先留在本表单中，选择保存后才写入。测试连接使用此处显示的设置（包括尚未保存的修改）：校验主机密钥和密钥认证，不执行任何命令。口令环境变量填的是环境变量名，不是口令本身。",
  "hosts.clear": "恢复默认主机配置",
  "hosts.clearConfirm": "确认恢复",
  "hosts.defaultBadge": "默认",
  "hosts.advancedShow": "高级设置",
  "hosts.advancedHide": "收起高级设置",
  "hosts.advancedMeta": "可选的连接、超时与信任设置。",
  "hosts.cancelHint": "取消会丢弃打开此编辑器后所做的修改。",
  "hosts.cancelEditAria": "放弃对主机 {value} 的修改",
  "hosts.clearHint": "这会丢弃你自定义的主机列表，恢复为继承的默认主机配置；保存本页后生效。",
  "cancel": "取消",
  "defaultHint": "留空 = {value}。",
  "group.session": "会话",
  "group.output": "输出与等待",
  "requireSandboxRemote.label": "要求沙箱策略为 danger-full-access",
  "requireSandboxRemote.hint": "远端命令无法沙箱化；开启后除非当前沙箱策略是 danger-full-access，否则一律拒绝。关闭后其他模式也可运行远端命令。",
  "sandboxBwrap.hint": "auto 探测并如实降级；none 从不限制；bwrap（仅 WSL）拒绝无沙箱运行。",
  "sandboxNoBwrap.hint": "auto 探测并如实降级；none 从不限制。",
  "hosts.field.alias.hint": "调用时用它选主机；字母或数字开头，可含 . _ -",
  "hosts.field.host.hint": "远端机器的主机名或 IP。",
  "hosts.field.port.hint": "TCP 端口；留空 = 22。",
  "hosts.field.user.hint": "远端主机的登录用户。",
  "hosts.field.keyPath.hint": "私钥路径，支持 ~；只在本机读取，不会上传。",
  "hosts.field.passphraseEnv.hint": "保存口令的环境变量名，不是口令本身；只在本机读取，不保存。",
  "hosts.field.startupCommand.hint": "在每次调用前、于主机的登录 shell 内执行；空格与换行原样保留。Windows 主机的 sshd 已启动 bash 时请留空——bash.exe 路径应放进 Shell 模板，用正斜杠并加引号。",
  "hosts.field.shellTemplate.hint": "留空 = 直接把命令交给登录 shell（cmd 用 &&、cd /d，多行可用）；填写则用该模板包装（base64 从 stdin 传入）。非 ASCII 建议用 PowerShell，cmd 内建命令可能仍输出 OEM 编码。",
  "hosts.shellTemplatePlaceholder": "留空 = 直接执行 · bash -c 'eval \"$(base64 -d)\"' 用于显式包装",
  "hosts.field.connectTimeoutMs.hint": "连接与认证上限；留空 = 30000 毫秒。",
  "hosts.field.approvalTimeoutMs.hint": "审批等待上限；留空 = 120000 毫秒；0 = 一直等待。",
  "hosts.field.approval.hint": "session：每个会话第一次使用时问一次。trusted：从不询问，用于无人值守。",
  "hosts.field.acceptNewHostKeys.hint": "只接受 known_hosts 里没有的密钥一次，且从不写入该文件；不能绕过已变更或被吊销的密钥。",
  "hosts.field.default.hint": "全表最多一台；设了才能在调用里省略别名。",
  "hosts.field.description.hint": "仅显示，不影响行为。",
  "gitBash.bashPath.label": "Git Bash 可执行文件",
  "gitBash.bashPath.hint": "留空时依次探测：PATH 中形如 cmd/bin 且带真实 git.exe 的 Git 根；Program Files 与 Program Files (x86) 布局；各固定盘的 Program Files；最后是每个 PATH 项。只使用真实文件，绝不使用 WSL 启动器。",
  "wslBash.wslPath.label": "WSL 启动器（wsl.exe）",
  "wslBash.wslPath.hint": "留空时使用 Windows 标准位置的 wsl.exe（随后查 PATH）。要选发行版请用下一项。",
  "wslBash.wslDistro.label": "WSL 发行版",
  "wslBash.wslDistro.hint": "发行版名称；留空使用 WSL 列出的第一个（不一定是默认发行版）——要确保选对就写在这里。",
  "msys2Bash.bashPath.label": "MSYS2 bash 可执行文件",
  "msys2Bash.bashPath.hint": "留空时探测 MSYS2 UCRT64（随后查 PATH）。",
			"hosts.approval.session": "session（每个会话询问一次）",
			"hosts.approval.trusted": "trusted（从不询问）",
			"sandbox.label": "沙箱立场",
			"sandbox.hint": "auto 探测并如实降级；none 从不限制；bwrap（仅 WSL）拒绝无沙箱运行。",
			"probeTimeoutMs.label": "沙箱探测超时（毫秒）",
			"probeTimeoutMs.hint": "探测限制能力最多耗时多久，超时按失败处理。",
			"requireSandbox.label": "无法应用沙箱时拒绝运行",
			"requireSandbox.hint": "本地：限制探测失败时 read-only / workspace-write 直接拒绝而非降级。danger-full-access 仍放行。",
			"sandboxNotice.label": "未包裹运行提示",
			"sandboxNotice.hint": "沙箱没包裹住的运行要提示几次。once（默认）：该行只在第一条这类运行上说明一次，之后保持安静——结构化的 sandbox.unconfined 事实仍在每条结果里。always：每条这类运行都保留那句短提示。",
		};
		//#endregion

		//#region fields
		/**
		 * One editable knob. `path` addresses it inside the row's config, `kind`
		 * picks the control, and `key` names its copy in the dictionary
		 * (`<key>.label` / `<key>.hint`). Every path here is `.volatile()` in the
		 * host half — the settings service refuses anything else, and the host
		 * audit pins that list.
		 */
		const field = (path, kind, options, extra) => ({ key: path.join("."), path, kind, options, ...extra });
		//#region registry-derived (generated)
		/**
		 * Syntax rule per text knob leaf, from the dialect registry. The browser
		 * has no filesystem: this decides the visible warning only, and the
		 * executor answers the existence question at use time.
		 */
		const LEAF_RULES = { "cwd": "path", "bashPath": "path", "wslPath": "path", "wslDistro": "distro" };
		/** The tool rows this bundle configures, in composition order. */
		const ROWS = [
			{
				rowId: "win-mb-tool-git",
				label: { en: "Git Bash", zh: "Git Bash" },
				fields: [
					field(["enableRunInBackground"], "boolean"),
					field(["promoteOnTimeout"], "boolean"),
					field(["gitBash", "cwd"], "text"),
					field(["gitBash", "timeoutMs"], "number", undefined, {"defaultValue":120000}),
					field(["gitBash", "maxTimeoutMs"], "number", undefined, {"defaultValue":600000}),
					field(["gitBash", "maxOutputBytes"], "number", undefined, {"defaultValue":64000}),
					field(["gitBash", "maxSpillBytes"], "number", undefined, {"defaultValue":67108864}),
					field(["gitBash", "graceMs"], "number", undefined, {"defaultValue":3000}),
					field(["gitBash", "bashPath"], "text"),
					field(["gitBash", "sandbox"], "enum", ["auto", "none"], {"hintKey":"sandboxNoBwrap"}),
					field(["gitBash", "probeTimeoutMs"], "number", undefined, {"defaultValue":4000}),
					field(["gitBash", "requireSandbox"], "boolean"),
					field(["gitBash", "sandboxNotice"], "enum", ["once", "always"]),
				],
			},
			{
				rowId: "win-mb-tool-wsl",
				label: { en: "WSL Bash", zh: "WSL Bash" },
				fields: [
					field(["enableRunInBackground"], "boolean"),
					field(["promoteOnTimeout"], "boolean"),
					field(["wslBash", "cwd"], "text"),
					field(["wslBash", "timeoutMs"], "number", undefined, {"defaultValue":120000}),
					field(["wslBash", "maxTimeoutMs"], "number", undefined, {"defaultValue":600000}),
					field(["wslBash", "maxOutputBytes"], "number", undefined, {"defaultValue":64000}),
					field(["wslBash", "maxSpillBytes"], "number", undefined, {"defaultValue":67108864}),
					field(["wslBash", "graceMs"], "number", undefined, {"defaultValue":3000}),
					field(["wslBash", "wslPath"], "text"),
					field(["wslBash", "wslDistro"], "text"),
					field(["wslBash", "sandbox"], "enum", ["auto", "none", "bwrap"], {"hintKey":"sandboxBwrap"}),
					field(["wslBash", "probeTimeoutMs"], "number", undefined, {"defaultValue":8000}),
					field(["wslBash", "requireSandbox"], "boolean"),
					field(["wslBash", "sandboxNotice"], "enum", ["once", "always"]),
				],
			},
			{
				rowId: "win-mb-tool-msys2",
				label: { en: "MSYS2 Bash", zh: "MSYS2 Bash" },
				fields: [
					field(["enableRunInBackground"], "boolean"),
					field(["promoteOnTimeout"], "boolean"),
					field(["msys2Bash", "cwd"], "text"),
					field(["msys2Bash", "timeoutMs"], "number", undefined, {"defaultValue":120000}),
					field(["msys2Bash", "maxTimeoutMs"], "number", undefined, {"defaultValue":600000}),
					field(["msys2Bash", "maxOutputBytes"], "number", undefined, {"defaultValue":64000}),
					field(["msys2Bash", "maxSpillBytes"], "number", undefined, {"defaultValue":67108864}),
					field(["msys2Bash", "graceMs"], "number", undefined, {"defaultValue":3000}),
					field(["msys2Bash", "bashPath"], "text"),
					field(["msys2Bash", "sandbox"], "enum", ["auto", "none"], {"hintKey":"sandboxNoBwrap"}),
					field(["msys2Bash", "probeTimeoutMs"], "number", undefined, {"defaultValue":4000}),
					field(["msys2Bash", "requireSandbox"], "boolean"),
					field(["msys2Bash", "sandboxNotice"], "enum", ["once", "always"]),
				],
			},
			{
				rowId: "win-mb-tool-ssh",
				label: { en: "SSH remote shell", zh: "SSH 远端 Shell" },
				fields: [
					field(["sshShell", "hosts"], "hosts"),
					field(["sshShell", "requireSandbox"], "boolean", undefined, {"copyKey":"requireSandboxRemote"}),
					field(["enableRunInBackground"], "boolean"),
					field(["promoteOnTimeout"], "boolean"),
					field(["sshShell", "cwd"], "text"),
					field(["sshShell", "timeoutMs"], "number", undefined, {"defaultValue":120000}),
					field(["sshShell", "maxTimeoutMs"], "number", undefined, {"defaultValue":600000}),
					field(["sshShell", "maxOutputBytes"], "number", undefined, {"defaultValue":64000}),
					field(["sshShell", "maxSpillBytes"], "number", undefined, {"defaultValue":67108864}),
					field(["sshShell", "graceMs"], "number", undefined, {"defaultValue":3000}),
				],
			},
			{
				rowId: "win-mb-tool-terminal",
				label: { en: "Interactive terminal", zh: "交互式终端" },
				fields: [
					field(["terminal", "defaultShell"], "enum", ["git_bash", "wsl_bash", "msys2_bash"], {"group":"session"}),
					field(["terminal", "maxSessions"], "number", undefined, {"group":"session","defaultValue":8}),
					field(["terminal", "maxSessionsTotal"], "number", undefined, {"group":"session","defaultValue":32}),
					field(["terminal", "idleMs"], "number", undefined, {"group":"session","defaultValue":600000}),
					field(["terminal", "quietNoticeMs"], "number", undefined, {"group":"session","defaultValue":60000}),
					field(["terminal", "notices"], "boolean", undefined, {"group":"session"}),
					field(["terminal", "allowUnconfined"], "boolean", undefined, {"group":"session"}),
					field(["terminal", "rows"], "number", undefined, {"group":"output","defaultValue":30}),
					field(["terminal", "cols"], "number", undefined, {"group":"output","defaultValue":110}),
					field(["terminal", "maxBufferBytes"], "number", undefined, {"group":"output","defaultValue":1048576}),
					field(["terminal", "waitMs"], "number", undefined, {"group":"output","defaultValue":10000}),
					field(["terminal", "quietMs"], "number", undefined, {"group":"output","defaultValue":500}),
					field(["terminal", "maxWaitMs"], "number", undefined, {"group":"output","defaultValue":120000}),
				],
			},
		];
		/** The tool cards this bundle renders itself: every dialect tool in the shared
		 * family, INDEPENDENT of which dialects can host a terminal. A command-only
		 * dialect (ssh_shell) still needs its own card. */
		const SHELL_TOOL_NAMES = ["git_bash", "wsl_bash", "msys2_bash", "ssh_shell"];
		/**
		 * The interactive session tool's three literals, from the registry: the wire
		 * name its keyed row is registered under, the row that carries its config, and
		 * the config partition the shell list is read from. Hand-keeping them here was
		 * the last place a rename could drift without a red.
		 */
		const TERMINAL_ROW_ID = "win-mb-tool-terminal";
		const TERMINAL_TOOL_NAME = "terminal";
		const TERMINAL_CONFIG_KEY = "terminal";
		/**
		 * The tools whose host authorization uses this bundle's own approval card
		 * (the remote dialect's tool plus the extra tools its row serves), from the
		 * registry. A rename reddens here instead of silently falling back to the
		 * platform card.
		 */
		const APPROVAL_GATED_TOOL_NAMES = ["ssh_shell", "ssh_scp"];
		//#endregion
		/** The extra tool on the SSH row: its transfer card leads with the same host alias. */
		const SSH_SCP_TOOL_NAME = "ssh_scp";
		/** The slot key of one row's page: `<package name>#<row id>` (the platform's `rowConfigKey`). */
		const rowKey = (rowId) => `${PACKAGE_NAME}#${rowId}`;
		//#region conversation rows (the tool cards)
		/** The shell-tool cards are generated from the registry above, independent of
		 * which of those dialects can also host a terminal. */
		// The interactive tool's name is not a dialect, so it is not in the list above: it is
		// its own generated constant (`TERMINAL_TOOL_NAME`, next to the rows).
		/**
		 * The primitives a row shaped like the platform's own shell card is built from. When
		 * one is missing the rows are NOT registered at all: the platform's generic card is a
		 * plainer fallback, but it is one this module cannot break.
		 */
		const CARD_PRIMITIVES = ["DisclosureRow", "TextShimmer", "IconApiOutlineRegular", "IconInspectOutlineRegular"];
		/** The icon the platform's own bash/pwsh rows use (`VARIANT_ICONS.bash`). */
		const cardIcon = () => h(primitives.IconApiOutlineRegular, { size: 14 });
		/** Parse one call's argument JSON; `undefined` for anything that is not an object. */
		function parseCardArgs(argsRaw) {
			try {
				const parsed = JSON.parse(argsRaw);
				return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : undefined;
			} catch (error) {
				return undefined;
			}
		}
		/** The first physical line of a display string. */
		function firstLine(text) {
			const newline = text.indexOf("\n");
			return newline === -1 ? text : text.slice(0, newline);
		}
		/**
		 * A call's collapsed summary, by the platform's own rule for its shell rows:
		 * `description` first, then `command` (the terminal row reads its own `action`), then
		 * the first non-empty string argument, then the raw text. Never empty: a call with no
		 * readable argument shows its own id.
		 */
		function cardSummary(view, argsRaw, callId) {
			if (typeof argsRaw !== "string" || argsRaw === "") return callId ?? "";
			const preferred = view === TERMINAL_TOOL_NAME ? ["action", "name", "sessionId"] : view === "scp" ? ["action", "localPath", "remotePath"] : ["description", "command"];
			const args = parseCardArgs(argsRaw);
			if (args === undefined) return firstLine(argsRaw);
			for (const key of preferred) {
				const value = args[key];
				if (typeof value === "string" && value !== "") return firstLine(value);
			}
			for (const value of Object.values(args)) if (typeof value === "string" && value !== "") return firstLine(value);
			return firstLine(argsRaw);
		}
		/**
		 * Put the host alias first in an SSH row summary (the description/command or
		 * transfer action still follows it). Only the argument names an alias: when the
		 * call relies on the default host there is no alias to show and the summary is
		 * left exactly as the other rows compute it.
		 */
		function withAliasPrefix(toolName, argsRaw, summary) {
			if (toolName !== "ssh_shell" && toolName !== SSH_SCP_TOOL_NAME) return summary;
			const args = parseCardArgs(argsRaw);
			const alias = typeof args?.alias === "string" ? args.alias.trim() : "";
			if (alias === "" || summary === "" || summary.startsWith(alias + " · ")) return summary;
			return alias + " · " + summary;
		}
		/** Whether a block is a settled result (`kind` is the platform's own settled marker). */
		function isSettledBlock(block) {
			return typeof block === "object" && block !== null && "kind" in block;
		}
		/**
		 * One call's row state, from the platform's stage contract: `preparing`, `running`,
		 * then the settled verdict — `stopped` for an interrupted call, `error` for a failed
		 * one, `ok` otherwise.
		 */
		function cardState(phase, block) {
			if (!isSettledBlock(block)) return phase === "preparing" ? "preparing" : "running";
			if (block.error?.code === "interrupted") return "stopped";
			// The platform's tool-call-model treats a non-null meta object carrying
			// stopped: true as a failure too, not only block.isError.
			const meta = block.meta;
			const stopped = meta !== null && typeof meta === "object" && !Array.isArray(meta) && meta.stopped === true;
			return block.isError || stopped ? "error" : "ok";
		}
		/** A settled call's result text: text blocks verbatim, any other block as JSON. */
		function cardOutput(block) {
			if (!isSettledBlock(block)) return null;
			const content = Array.isArray(block.content) ? block.content : [];
			const parts = [];
			for (const item of content) parts.push(item?.type === "text" ? String(item.text ?? "") : JSON.stringify(item, null, 2));
			if (parts.length === 0 && block.error !== undefined) parts.push(String(block.error.name) + ": " + String(block.error.code));
			// An empty text block is an OUTPUT (the platform's singleResultText returns
			// ""), not a missing result. Keep the empty string so the terminal card can
			// draw its No output placeholder; only a result with no content at all is null.
			return parts.length === 0 ? null : parts.join("\n");
		}
		/** The INPUT half of the expanded body: the call's arguments, pretty-printed. */
		function cardInput(argsRaw) {
			if (typeof argsRaw !== "string" || argsRaw === "") return null;
			const args = parseCardArgs(argsRaw);
			return args === undefined ? argsRaw : JSON.stringify(args, null, 2);
		}
		/**
		 * The platform's INPUT/OUTPUT card for one expanded call: the arguments it was called
		 * with, then its result. `null` when there is neither. Pure, so the audit renders it
		 * without a renderer.
		 */
		function toolCardIo(props, state, inputText, outputText) {
			const t = textOf(props);
			const children = [];
			if (inputText !== null || outputText !== null) {
				const sections = [];
				if (inputText !== null)
					sections.push(
						h("div", { key: "input", className: "dshwmb-tool-iosection" },
							h("span", { key: "label", className: "dshwmb-tool-iolabel" }, t("row.input")),
							h("span", { key: "text", className: "dshwmb-tool-iotext" }, inputText)),
					);
				if (inputText !== null && outputText !== null)
					sections.push(h("span", { key: "divider", className: "dshwmb-tool-iodivider", "aria-hidden": true }));
				if (outputText !== null)
					sections.push(
						h("div", { key: "output", className: "dshwmb-tool-iosection" },
							h("span", { key: "label", className: "dshwmb-tool-iolabel" }, t("row.output")),
							h("span", { key: "text", className: "dshwmb-tool-iotext", "data-error": state === "error" ? "" : undefined }, outputText)),
					);
				children.push(h("div", { key: "io", className: "dshwmb-tool-io" }, ...sections));
			}
			return children.length === 0 ? null : children[0];
		}
		/**
		 * The seat's inspect control: the platform's own InspectButton when this deployment
		 * exposes it, otherwise the equivalent button drawn here. The fallback keeps the same
		 * class so the stylesheet's touch/hover rules apply to both.
		 */
		function inspectButton(props, t) {
			if (typeof props?.inspect !== "function") return null;
			const label = t("row.inspect");
			if (primitives.InspectButton !== undefined && primitives.InspectButton !== null)
				return h(primitives.InspectButton, { key: "inspect", label, onClick: props.inspect, className: "dshwmb-tool-inspect" });
			return h("button", { key: "inspect", type: "button", className: "dshwmb-tool-inspect", onClick: props.inspect },
				h(primitives.IconInspectOutlineRegular, { key: "icon" }), label);
		}
		/**
		 * One expanded body: the card for this call — the platform's terminal card for a shell
		 * command, its INPUT/OUTPUT card otherwise — followed by the seat's inspect button,
		 * which is where the platform puts both.
		 */
		function toolCardBody(props, content) {
			const t = textOf(props);
			const children = [];
			if (content !== null && content !== undefined) children.push(content);
			const inspect = inspectButton(props, t);
			if (inspect !== null) children.push(inspect);
			return children.length === 0 ? null : h("div", { className: "dshwmb-tool-body" }, ...children);
		}

		/** Whether a path is absolute in either spelling the Host accepts (POSIX or Windows drive/UNC). */
		function isAbsoluteWorkspacePath(path) {
			return path.startsWith("/") || /^[A-Za-z]:[/\\]/.test(path) || path.startsWith("\\\\");
		}
		/** Resolve a Workspace-relative path into the Host-facing spelling, like the platform. */
		function resolveWorkspacePath(cwd, path) {
			if (isAbsoluteWorkspacePath(path)) return path;
			if (cwd === undefined || cwd === "") return path;
			const windows = /^[A-Za-z]:[/\\]/.test(cwd) || cwd.startsWith("\\\\");
			const separator = windows && cwd.includes("\\") ? "\\" : "/";
			return `${cwd.replace(/[/\\]+$/, "")}${separator}${path.replace(/^[/\\]+/, "")}`;
		}
		/** Collapse the `.`/`..` segments of a path body against a known root state. */
		function collapseSegments(body, rooted, separator = "/") {
			const kept = [];
			for (const segment of body.split(/[/\\]/)) {
				if (segment === "" || segment === ".") continue;
				if (segment === "..") {
					if (kept.length > 0 && kept[kept.length - 1] !== "..") kept.pop();
					else if (!rooted) kept.push(segment);
					continue;
				}
				kept.push(segment);
			}
			return kept.join(separator);
		}
		/**
		 * Collapse `.`/`..` segments so the prompt label names the directory the command
		 * actually ran in, mirroring the platform's `normalizeSegments`: separators are
		 * preserved as authored, a `..` at a root is dropped, and a UNC share's server
		 * and share are root, not poppable segments.
		 * @param path - a joined or absolute path, possibly carrying `.`/`..` segments.
		 * @returns the same path with those segments resolved.
		 */
		function normalizeSegments(path) {
			if (!/(?:^|[/\\])\.\.?(?:[/\\]|$)/.test(path)) return path;
			const unc = /^[/\\]{2}([^/\\]+)[/\\]+([^/\\]+)/.exec(path);
			if (unc !== null) {
				const [matched, server, share] = unc;
				const root = `\\\\${String(server)}\\${String(share)}`;
				const rest = collapseSegments(path.slice(matched.length), true);
				return rest === "" ? root : `${root}\\${rest}`;
			}
			const separator = path.includes("\\") && !path.includes("/") ? "\\" : "/";
			const rooted = /^[/\\]/.test(path);
			const drive = /^[A-Za-z]:/.exec(path)?.[0] ?? "";
			const body = collapseSegments(path.slice(drive.length), rooted || drive !== "", separator);
			const leading = rooted ? separator : "";
			return drive === "" ? `${leading}${body}` : `${drive}${rooted ? leading : separator}${body}`;
		}
		/** The prompt cwd the platform's `resolveTerminalCwd` would show for one call. */
		function displayCwd(workdir, sessionCwd) {
			if (workdir === undefined || workdir === "") return sessionCwd;
			if (sessionCwd === undefined || sessionCwd === "") return normalizeSegments(workdir);
			return normalizeSegments(resolveWorkspacePath(sessionCwd, workdir));
		}
		/** A settled result's recorded absolute cwd, when the Host recorded one. */
		function recordedAbsoluteCwd(block) {
			const meta = block?.meta;
			if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return undefined;
			const value = meta.cwd;
			return typeof value === "string" && isAbsoluteWorkspacePath(value) ? value : undefined;
		}
		/**
		 * The result notices that mean a shell result is NOT one settled foreground command:
		 * a promotion that is still running, a spill preview whose exit marker may be
		 * displaced, and a job read's dropped-bytes notice. The platform's own card skips the
		 * same shapes (its spill and persistent-call guards); these are this plugin's own
		 * renderer's literals (`lib/tool-bash/types/render.js`).
		 *
		 * Anchored to a whole LINE on purpose: the source that defines these markers, and any
		 * command that merely prints them inline, used to turn every such result into the
		 * generic body under the old `includes` probe — a false positive, not a notice.
		 */
		const UNSETTLED_NOTICE = /^\[(?:still running after |output truncated;|some output was dropped from memory;)[^\n]*\]\r?$/m;
		/**
		 * One settled shell result's status, by the marker contract both renderers share: a
		 * trailing `[killed by signal: X]` or `[exit code: N]` is extracted, and the absence of
		 * either means success — this plugin's renderer, like dsh's own, writes the exit marker
		 * only when the code is non-zero (`lib/tool-bash/types/render.js` `renderResult`).
		 */
		function shellStatus(text) {
			const signal = /\n\[killed by signal: ([^\]\n]+)\]$/.exec(text);
			if (signal !== null) return { output: text.slice(0, signal.index), signal: signal[1] };
			// The platform's parser accepts a negative code and the literal "null"
			// (terminal-card-model parseExitStatus); null is NOT success.
			const exit = /\n\[exit code: (-?\d+|null)\]$/.exec(text);
			if (exit !== null) return { output: text.slice(0, exit.index), exitCode: exit[1] === "null" ? null : Number(exit[1]) };
			return { output: text, exitCode: 0 };
		}
		/**
		 * The platform's spill notice: a whole parenthesized block at the END of the result,
		 * opening with the standardized omission clause and carrying the
		 * " Full formatted result stored at: " locator plus guidance. This mirrors the
		 * spill policy's hasSpillNotice without taking a runtime dependency on it.
		 * @param text - a settled result's text.
		 * @returns whether the result is a spill preview rather than the command's output.
		 */
		const SPILL_LOCATION = " Full formatted result stored at: ";
		const SPILL_GUIDANCE = ". ";
		const OMITTED_PREFIX = "Omitted ";
		const OMITTED_SUFFIX = " bytes.";
		function isSpillOmission(text) {
			const images = / Omitted ([1-9][0-9]*) images\.$/.exec(text);
			if (images !== null) {
				if (!Number.isSafeInteger(Number(images[1]))) return false;
				text = text.slice(0, images.index);
			}
			if (text === "" || text === "More bytes were omitted.") return true;
			const count = Number(text.slice(OMITTED_PREFIX.length, text.length - OMITTED_SUFFIX.length));
			return Number.isSafeInteger(count) && count >= 0 && text === OMITTED_PREFIX + count + OMITTED_SUFFIX;
		}
		function hasSpillNotice(text) {
			if (typeof text !== "string" || !text.endsWith(")")) return false;
			let start = 0;
			for (;;) {
				const next = text.indexOf("\n\n(", start);
				const candidate = text.slice(start, next < 0 ? -1 : next);
				const location = candidate.indexOf(SPILL_LOCATION, 1);
				if (candidate.startsWith("(") && location >= 0 && isSpillOmission(candidate.slice(1, location)))
					return text.indexOf(SPILL_GUIDANCE, start + location + SPILL_LOCATION.length) >= 0;
				if (next < 0) return false;
				start = next + 2;
			}
		}
		/**
		 * The terminal card for one call, or `null` for the generic INPUT/OUTPUT body: what
		 * the platform draws for its own `bash`/`pwsh`. A running call shows the card with no
		 * status; a settled one must be a single text block, not an error, and carry none of the
		 * unsettled notices above. The single `terminal` tool is deliberately NOT one of these:
		 * its call names an action rather than a command line, exactly like the platform's own
		 * `terminal_open`/`terminal_read` rows, which stay generic.
		 */
		function shellCard(props, argsRaw, output) {
			if (primitives.TerminalBlock === undefined || primitives.TerminalBlock === null) return null; // same test as the gate above
			if (!SHELL_TOOL_NAMES.includes(props?.toolName)) return null;
			const args = parseCardArgs(argsRaw);
			if (args === undefined) return null;
			const command = args.command;
			if (typeof command !== "string" || command.trim() === "") return null;
			const background = args.run_in_background === true;
			const workdir = typeof args.workdir === "string" && args.workdir !== "" ? args.workdir : undefined;
			const remote = props?.toolName === "ssh_shell";
			// The platform's `TerminalBlock` shortens the prompt label to `~` for the home
			// directory, but only when the owner passes `home`; carry it like the platform
			// does for local shells. A remote path is not the local home, so ssh_shell
			// gets no `home` and never collapses an unrelated remote path to `~`.
			const home = !remote && typeof props.home === "string" && props.home !== "" ? { home: props.home } : {};
			// The prompt cwd is the platform's `resolveTerminalCwd`: an absolute request is
			// used as-is, a relative one joins under the session workspace, and `.`/`..` are
			// collapsed. A settled result that recorded its actual cwd wins over the request.
			const settledCwd = isSettledBlock(props?.block) ? recordedAbsoluteCwd(props.block) : undefined;
			// A remote command has no local workspace cwd. Its result meta.cwd is the
			// remote workdir when one was named and empty otherwise; with no workdir the
			// prompt omits the directory rather than claiming the local session path.
			const cwd = settledCwd ?? (remote ? displayCwd(workdir, undefined) : displayCwd(workdir, props.cwd));
			if (!isSettledBlock(props?.block))
				return { command, cwd, ...home, output: undefined, exitCode: undefined, signal: undefined, running: true, ...(background ? { background: true } : {}) };
			if (props.block.isError === true) return null;
			// The platform's own shell card renders a background call with `background: true`
			// (header only, no status/output): a job id is not a command with a verdict.
			if (background) return { command, cwd, ...home, running: false, background: true };
			if (typeof output !== "string") return null;
			if (UNSETTLED_NOTICE.test(output)) return null;
			// A spilled tool result is a preview plus a locator, not this command's output:
			// the platform draws its generic body for it (isSpilledShellCall).
			if (hasSpillNotice(output)) return null;
			const status = shellStatus(output);
			return { command, cwd, ...home, output: status.output, exitCode: status.exitCode, signal: status.signal, running: false };
		}
		/**
		 * The collapsed row's failure capsule, by the platform's own rule
		 * (`terminalExitLabel`): only a settled FOREGROUND call with a non-zero exit or a
		 * signal carries one. Running and background calls carry none, and a call with no
		 * terminal card (generic body) has nothing to label.
		 * @param card - the shell card, or null for the generic body.
		 * @param t - the row's localizer.
		 * @returns the localized capsule label, or null.
		 */
		function shellExitLabel(card, t) {
			if (card === null || card.background === true || !shellFailed(card)) return null;
			if (card.signal !== undefined) return fill(t("terminal.signal"), { signal: card.signal });
			if (card.exitCode === null || card.exitCode === undefined) return t("terminal.noExitCode");
			return fill(t("terminal.exitCode"), { code: card.exitCode });
		}
		/**
		 * The platform's terminalFailed rule: a settled call is failed when it carries a
		 * signal, or an exit code that is not success. null is a failed, unknown code.
		 */
		function shellFailed(card) {
			return card !== null && card.running !== true && ((card.exitCode !== undefined && card.exitCode !== 0) || card.signal !== undefined);
		}
		/**
		 * The collapsed row's exit capsule. The platform renders it with its neutral Tag;
		 * when that primitive is absent this draws the same capsule under the same class
		 * (the stylesheet gives that class the exact Tag-neutral geometry).
		 * @param label - the localized capsule label.
		 * @returns the capsule node.
		 */
		function exitBadge(label) {
			const children = [
				h("span", { key: "dot", className: "dshwmb-tool-exit-dot", "aria-hidden": true }),
				label,
			];
			if (primitives.Tag !== undefined && primitives.Tag !== null)
				return h(primitives.Tag, { key: "exit", tone: "neutral", className: "dshwmb-tool-exit" }, ...children);
			return h("span", { key: "exit", className: "dshwmb-tool-exit" }, ...children);
		}
		/** Fill a `{token}` template, so this plugin's labels need no interpolation support from `t`. */
		function fill(template, values) {
			let out = template;
			for (const [key, value] of Object.entries(values)) out = out.split(`{${key}}`).join(String(value));
			return out;
		}
		/**
		 * The labels `TerminalBlock` requires, mirrored from the platform's own
		 * `terminalBlockLabels` (the wording of which lives in `dsh-client-ui-conversation`). The
		 * three base strings are ALSO carried here rather than relied on: the locale service does
		 * fall back to its `common` namespace, and this plugin shadows that with the same words.
		 */
		function terminalLabels(t) {
			return {
				commandLine: (line) => fill(t("terminal.commandLine"), { n: line }),
				signal: (signal) => fill(t("terminal.signal"), { signal }),
				exitCode: (code) => fill(t("terminal.exitCode"), { code }),
				noExitCode: t("terminal.noExitCode"),
				running: t("terminal.running"),
				failed: t("terminal.failed"),
				done: t("terminal.done"),
				copy: t("copy"),
				copied: t("copied"),
				noOutput: t("terminal.noOutput"),
				collapseAria: t("terminal.collapseAria"),
				collapse: t("collapse"),
				expandAria: (hidden) => fill(t("terminal.expandAria"), { n: hidden }),
			// The folded control reads `copy.expand(hidden)` (and `copy.expandAria` for its
			// aria-label) — reachable only when the card caps its lines, which ours does not
			// (`maxLines: Infinity`), so this is the difference between a landmine and a
			// contract. The platform's own copy for it lives in the CONVERSATION namespace,
			// which this plugin's entry→common lookup chain cannot reach: it must be ours.
			expand: (hidden) => fill(t("terminal.expandRest"), { n: hidden }),
			};
		}
		/** The terminal card itself, with this plugin's labels (the primitive carries its styles). */
		function terminalBody(card, t) {
			return h(primitives.TerminalBlock, { ...card, maxLines: Infinity, labels: terminalLabels(t), className: "dshwmb-tool-terminal" });
		}
		/**
		 * The disclosure shape the slot's owner supplies, for a direct render without one.
		 * The slot contract always hands `useDisclosure` over; this keeps a unit call (and
		 * an older deployment) renderable without a second state model.
		 */
		function useFallbackDisclosure() {
			const [expanded, setExpanded] = React.useState(false);
			return { expanded, setExpanded, toggle: () => setExpanded((value) => !value) };
		}
		/**
		 * One call's row title: the tool's OWN name, the same string in every language, so the
		 * four shells are told apart at a glance. A name this dictionary has no title for falls
		 * back to the shared "run command" copy instead of showing a raw locale key.
		 */
		function cardTitle(props, t) {
			const name = props?.toolName;
			if (typeof name !== "string" || name === "") return t("tool.title.other");
			const title = t(`tool.title.${name}`);
			return title === `tool.title.${name}` ? t("tool.title.other") : title;
		}

		/**
		 * One tool call's conversation row: the platform's own shell look — its disclosure
		 * chrome, the API glyph, the tool's own name as the title, the command as the summary,
		 * and the platform's terminal card as the body — for the wire names this bundle
		 * registers. The platform dispatches every call through the keyed `tool.call.toolview`
		 * seat by wire name, so a registered row REPLACES the generic one; the call, its
		 * arguments, its result and the chat anchors stay the platform's.
		 */
		function ToolCard(props) {
			const t = textOf(props);
			const view = props?.toolName === TERMINAL_TOOL_NAME ? TERMINAL_TOOL_NAME : props?.toolName === SSH_SCP_TOOL_NAME ? "scp" : "shell";
			// The seat's own disclosure hook: the open state then resets with the enclosing
			// Turn, like every platform-owned tool row, instead of living in a second state
			// model that survives the Turn it belongs to. A direct unit invocation (no slot
			// owner) falls back to the same shape.
			const useDisclosure = typeof props?.useDisclosure === "function" ? props.useDisclosure : useFallbackDisclosure;
			const { expanded, toggle: toggleExpanded } = useDisclosure();
			const settled = isSettledBlock(props?.block);
			const argsRaw = settled ? props.block.call?.argsRaw ?? "" : props?.phase === "start" ? props.block?.argsRaw ?? "" : null;
			const output = settled ? cardOutput(props.block) : null;
			const summary = argsRaw === null ? "" : withAliasPrefix(props?.toolName, argsRaw, cardSummary(view, argsRaw, props?.callId));
			// The platform's terminal card when this call is one settled foreground shell
			// command; the generic INPUT/OUTPUT card otherwise.
			const card = argsRaw === null ? null : shellCard(props, argsRaw, output);
			// The platform upgrades its own shell row to the error state when the terminal
			// model reports a failure even though the tool call itself succeeded: a signal,
			// or an exit code that is not success (null included).
			let state = cardState(props?.phase, props?.block);
			if (state === "ok" && card !== null && shellFailed(card)) state = "error";
			// The platform's collapsed-row failure capsule (terminalExitLabel): a settled
			// foreground call with a non-zero exit or a signal carries one. When a capsule
			// exists the settlement line is suppressed, so the summary stays the command.
			const exitLabel = shellExitLabel(card, t);
			const settlement = exitLabel !== null ? null : state === "error" ? (output === null ? null : firstLine(output)) : state === "stopped" ? t("row.stopped") : null;
			const expandable = state !== "preparing" && argsRaw !== null;
			const open = expanded && expandable;
			const line = settlement ?? summary;
			// The status text covers every state a screen reader cannot see from the row.
			const statusKey = state === "preparing" ? "row.preparing" : state === "running" ? "row.running" : state === "error" ? "row.failed" : state === "stopped" ? "row.stopped" : null;
			const shellRow = view === "shell";
			return h(
				"div",
				{
					className: "dshwmb-tool",
					"data-tool": props?.toolName,
					"data-state": state,
					"data-inspect-scope": true,
					...(shellRow ? { "data-sample": "bash", "data-variant": "bash" } : {}),
				},
				statusKey === null ? null : h("span", { key: "status", className: "dshwmb-tool-visuallyhidden" }, t(statusKey)),
				h(primitives.DisclosureRow, {
					key: "row",
					leadingClassName: "dshwmb-tool-leading",
					titleClassName: "dshwmb-tool-title",
					icon: cardIcon(),
					title: cardTitle(props, t),
					running: state === "running" || state === "preparing",
					open,
					expandable,
					expandOnRowClick: true,
					keepContentWhenOpen: true,
					onToggle: toggleExpanded,
					collapsedContent:
						line === ""
							? null
							: [
								h("span", { key: "sep", className: "dshwmb-tool-sep", "data-shimmer-decoration": true, "aria-hidden": true }),
								h(
									primitives.TextShimmer,
									{ key: "summary" },
									h(
										"span",
										{
											className: "dshwmb-tool-summary",
											"data-error": state === "error" ? "" : undefined,
											"data-stopped": state === "stopped" ? "" : undefined,
										},
										line,
									),
								),
								exitLabel === null ? null : exitBadge(exitLabel),
							],
					// A background call expands to the same terminal banner: TerminalBlock
					// hides its status/output/copy for a background model itself.
					children: open
						? toolCardBody(props, card === null ? toolCardIo(props, state, cardInput(argsRaw), output) : terminalBody(card, t))
						: null,
				}),
			);
		}
		//#endregion
		//#endregion

		//#region form model
		/** Read a nested path out of a settings layer, `undefined` when absent. */
		function at(layer, path) {
			let node = layer;
			for (const key of path) {
				if (node === null || typeof node !== "object") return undefined;
				node = node[key];
			}
			return node;
		}
		/** Whether a settings layer carries this path at all (what marks a field overridden). */
		function has(layer, path) {
			let node = layer;
			for (const key of path) {
				if (node === null || typeof node !== "object" || !Object.hasOwn(node, key)) return false;
				node = node[key];
			}
			return true;
		}
		/**
		 * Turn one staged draft into the value a write carries.
		 *
		 * A text draft is TRIMMED here, so what the field stores is what the user
		 * meant by it (`'  C:\Git\bash.exe  '` saves as `'C:\Git\bash.exe'`) and the
		 * form echoes the trimmed value back after the write. Trimming applies to
		 * drafts only: a value that is already stored is never rewritten to its
		 * trimmed form (see `invalidReason`'s note on stored values).
		 * @returns the value, or `undefined` for a draft no control accepts.
		 */
		function coerce(kind, draft) {
			// The host registry is an ARRAY of objects. The table stages the array
			// itself; a JSON string is still accepted for a deployment that saved a
			// draft before the table existed (and for the form's own clear path). A
			// draft that is neither an array nor parseable JSON plans no write: saving
			// it would store a string in a field the Host validates as an array.
			if (kind === "hosts") {
				// Editor rows carry a row id for stable React identity; it is NOT part of
				// the registry, so the write value drops it here (one place, so the plan,
				// the comparison and the save all see the same clean objects).
				if (Array.isArray(draft))
					return draft.map((entry) => {
						if (entry === null || typeof entry !== "object") return entry;
						const { __rowId, ...host } = entry;
						return host;
					});
				const raw = typeof draft === "string" ? draft : "";
				try {
					const value = JSON.parse(raw);
					return Array.isArray(value) ? value : undefined;
				} catch {
					return undefined;
				}
			}
			if (kind === "number") {
				if (typeof draft === "number") return Number.isFinite(draft) ? draft : undefined;
				const text = String(draft).trim();
				if (text.length === 0) return undefined;
				const value = Number(text);
				return Number.isFinite(value) ? value : undefined;
			}
			if (kind === "boolean") return draft === true;
			return String(draft).trim();
		}
		/** Absolute in either dialect these fields accept: `C:\…`, `\\server\…`, `/c/…`, `/…`. */
		function isAbsolutePath(text) {
			return /^[A-Za-z]:[\\/]/.test(text) || text.startsWith("\\\\") || text.startsWith("/");
		}
		/**
		 * Why a shown text cannot be written by this backend's own rules — or
		 * `undefined` when it can.
		 *
		 * The boundary, stated so no one mistakes it for more than it is: this is a
		 * SYNTAX check. The browser has no filesystem, so "does this bash.exe exist?"
		 * is deliberately NOT answered here — the executor answers it at use time,
		 * warns once, and falls back there (see the executors' `warnAboutMissing*`).
		 *
		 * The reason is used for one thing only: the visible warning. It never
		 * suppresses, rewrites or repairs a write — the user's input wins (A3), and a
		 * value already in the config layer stays byte-for-byte as it is until the
		 * user saves over it.
		 * @param knob - the field being typed into.
		 * @param text - the shown text (draft or stored value).
		 * @returns `'number' | 'path' | 'distro'`, or `undefined` when acceptable.
		 */
		function invalidReason(knob, text) {
			const trimmed = String(text).trim();
			// An empty control is a clear (it inherits again), never an error.
			if (trimmed.length === 0) return undefined;
			if (knob.kind === "number") {
				if (!Number.isFinite(Number(trimmed))) return "number";
				// The save writes the NUMBER, so a spelling that names a different string
				// (`0x10`, `1e3`, `007`, `+5`) is reported instead of silently becoming
				// 16/1000/7 — a visible warning, never a rewrite: the box keeps what was typed
				// until the user changes it, and the value written is the number it named.
				return String(Number(trimmed)) === trimmed ? undefined : "numberFormat";
			}
			// A registry shown as the TABLE carries per-row warnings inline (see
			// hostRowErrors); only a legacy JSON-string draft is checked here, and that
			// warning is display-only - the save refuses to plan that write.
			if (knob.kind === "hosts") {
				try {
					return Array.isArray(JSON.parse(trimmed)) ? undefined : "hosts";
				} catch {
					return "hosts";
				}
			}
			if (knob.kind !== "text") return undefined;
			const leaf = knob.key.split(".").pop();
			const rule = LEAF_RULES[leaf];
			if (rule === "distro") return /[\s"']/.test(trimmed) ? "distro" : undefined;
			if (rule === "path") return isAbsolutePath(trimmed) ? undefined : "path";
			return undefined;
		}
		/** Fill a dictionary entry's `{value}` with the offending text. */
		function withValue(template, value) {
			return template.split("{value}").join(value);
		}
		/**
		 * Whether a write would leave the field exactly as the section already
		 * resolves it. `current` is the schema-resolved read — the same value the
		 * control renders — so an inherited field compares against what it
		 * inherits, not against its own layer.
		 */
		function sameValue(kind, current, next) {
			// A structured value is compared structurally: two saves of the same array
			// are one edit, even though the objects differ by identity.
			if (kind === "hosts") return JSON.stringify(current ?? []) === JSON.stringify(next ?? []);
			if (kind === "number") {
				const left = typeof current === "number" ? current : Number(current);
				const right = Number(next);
				return Number.isFinite(left) && Number.isFinite(right) ? left === right : Object.is(current, next);
			}
			// What a checkbox shows is `value === true`, so two writes it cannot tell
			// apart are the same edit.
			if (kind === "boolean") return (current === true) === (next === true);
			return current === next;
		}
		/**
		 * The one write a staged draft produces, or `undefined` when it would change
		 * nothing: an emptied control the user layer never carried, a value the
		 * section already resolves to, and a draft no control accepts (the form
		 * blocks that save) each plan no write. The plan, the dirty flag and the
		 * overridden badge all read this single decision, so the card previews
		 * exactly what a save would do.
		 * @param knob - the knob the draft belongs to.
		 * @param entry - its staged draft, if any.
		 * @param snapshot - the settings snapshot the draft is compared against.
		 * @returns the path op `mutate` takes, or `undefined` for no write.
		 */
		function plannedOp(knob, entry, snapshot) {
			if (entry === undefined) return undefined;
			if (entry.op === "unset") return has(snapshot.user, knob.path) ? { op: "unset", path: knob.path } : undefined;
			const value = coerce(knob.kind, entry.draft);
			if (value === undefined) return undefined;
			// The hosts table is the one field whose warnings BLOCK a write: a host with
			// a missing alias, a bad port or a duplicate alias is a row the Host refuses
			// to use, so saving it would persist a table that cannot work. The check reads
			// the coerced VALUE, so a legacy JSON draft obeys the same rule.
			if (knob.kind === "hosts") {
				if (hostsValueProblem(value) !== undefined) return undefined;
				if (hostRowErrors(hostRowsFrom(value)).some((errors) => Object.keys(errors).length > 0)) return undefined;
			}
			if (sameValue(knob.kind, at(snapshot.value, knob.path), value)) return undefined;
			return { op: "set", path: knob.path, value };
		}
		/**
		 * The ordered writes one save sends, in the row's own (schema) order.
		 * @param fields - the row's knobs.
		 * @param staged - field key → `{ op: 'set', draft }` or `{ op: 'unset' }`.
		 * @param snapshot - the settings snapshot the drafts are compared against.
		 * @returns the path ops `mutate` takes.
		 */
		function planOps(fields, staged, snapshot) {
			const ops = [];
			for (const knob of fields) {
				const op = plannedOp(knob, staged.get(knob.key), snapshot);
				if (op !== undefined) ops.push(op);
			}
			return ops;
		}
		/** A minimal snapshot store: one cached snapshot, replaced on publish. */
		function storeOf(compute) {
			let snapshot = compute();
			const listeners = new Set();
			return {
				getSnapshot: () => snapshot,
				subscribe: (listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				publish: () => {
					snapshot = compute();
					for (const listener of [...listeners]) listener();
				},
			};
		}
		/**
		 * One row's staged form over its settings namespace. Drafts live here, not
		 * in React state, so the card's component stays a pure function of the
		 * injected store (the shape every shipped settings page uses).
		 */
		/**
		 * The package row itself, whose switches belong at the TOP of the plugin rather
		 * than inside a shell row. Its namespace is the row id the Host serves (exactly
		 * like the tool rows), but the seat it lands in is the official page bundle seat,
		 * keyed by the package name and rendered on the plugin's own page.
		 */
		const CORE_ROW = {
			rowId: CORE_ROW_ID,
			label: { en: "Win multi bash", zh: "Win multi bash" },
			fields: [
				field(["guardSandboxTemp"], "boolean"),
				field(["tempWatchMs"], "number", undefined, { defaultValue: 10000 }),
				field(["pwshPolicy"], "enum", ["off", "prefer", "hide"]),
			],
		};
		class RowConfigForm {
			/** @param scope - the settings form the host serves for this row id. */
			constructor(scope, row) {
				this.scope = scope;
				this.row = row;
				this.staged = new Map();
				/**
				 * The read the batch's first draft was staged against. Save fences
				 * its mutation with this revision, not the latest mirrored one, so a
				 * concurrent write is refused instead of silently overwritten; it is
				 * dropped when the drafts are (acceptance, discard), exactly like the
				 * platform's own settings-form model.
				 */
				this.baseline = undefined;
				this.saving = false;
				this.failed = false;
				this.store = storeOf(() => this.project());
				this.unsubscribe = scope.subscribe(() => this.store.publish());
			}
			/** Everything the card renders, recomputed as a whole on every change. */
			project() {
				const snapshot = this.scope.getSnapshot();
				const fields = this.row.fields.map((knob) => {
					const staged = this.staged.get(knob.key);
					const stored = at(snapshot.value, knob.path);
					const inherited = at(snapshot.base, knob.path);
					const shown = staged === undefined ? stored : staged.op === "unset" ? inherited : staged.draft;
					// A DRAFT is already the text the user typed: re-encoding it would show a
					// quoted JSON string and escape every keystroke on the next render (the
					// control is controlled). Only a STORED array is rendered as JSON.
					const text = shown === undefined || shown === null
						? ""
						: knob.kind === "hosts" && typeof shown !== "string"
							? JSON.stringify(shown, null, 2)
							: String(shown);
					// The host registry renders as a TABLE of rows; the text above stays the
					// JSON form only for the legacy draft path and the plan comparison.
					const rows = knob.kind === "hosts" ? hostRowsFrom(shown) : undefined;
					// The hosts table is invalid when ANY row is: a warning here is not only
					// cosmetic, it blocks the write (plannedOp refuses the same rows). A
					// legacy JSON-string draft that does not parse keeps its old warning.
					const hostsInvalid = rows !== undefined && hostRowErrors(rows).some((errors) => Object.keys(errors).length > 0);
					let fieldReason;
					if (knob.kind === "hosts") {
						const legacy = typeof shown === "string" ? invalidReason(knob, text) : undefined;
						// The value may also be structurally unusable (a null/primitive entry in a
						// legacy or hand-edited array): the table then has no row to highlight, so
						// the field warning must carry it.
						let list = shown;
						if (typeof list === "string") {
							try {
								list = JSON.parse(list);
							}
							catch {
								list = undefined;
							}
						}
						// An UNSET field is a valid empty inventory (the row is simply absent); a
						// present value must be a host array.
						fieldReason = legacy ?? (shown === undefined
							? undefined
							: hostsValueProblem(Array.isArray(list) ? list : undefined) !== undefined || hostsInvalid ? "hosts" : undefined);
					}
					else fieldReason = invalidReason(knob, text);
					// The badge answers for the write, not for the draft: a draft that
					// changes nothing leaves the user layer exactly as it already is.
					const op = plannedOp(knob, staged, snapshot);
					return {
						key: knob.key,
						kind: knob.kind,
						path: knob.path,
						options: knob.options,
						group: knob.group,
						defaultValue: knob.defaultValue,
						text,
						rows,
						rowErrors: rows === undefined ? undefined : hostRowErrors(rows),
						value: shown,
						checked: shown === true,
						overridden: op === undefined ? has(snapshot.user, knob.path) : op.op === "set",
						// Display only (A3): the warning shown for a value this backend's
						// own rules cannot use. It never gates the write — see `project`'s
						// `invalid` below.
						invalid: fieldReason !== undefined,
						invalidReason: fieldReason,
					};
				});
				const plan = planOps(this.row.fields, this.staged, snapshot);
				// A hosts row that cannot be written (missing alias, bad port, duplicate
				// alias, or a structurally broken registry) blocks the WHOLE form: the
				// platform turns this into a disabled Save and the table says why. Other
				// fields keep A3 — a warning never blocks their save.
				const hostsBlocked = fields.some((entry) => entry.kind === "hosts" && entry.invalid === true);
				return {
					rowId: this.row.rowId,
					available: snapshot.status === "ready",
					writable: snapshot.writable === true,
					// Dirty means "Save has something to do". A non-finite number is the
					// one edit with nothing to send (`coerce` refuses it), so it keeps
					// the form dirty for the user to fix; every other invalid value is
					// still written exactly as typed, so its warning does not.
					dirty: plan.length > 0 || fields.some((entry) => entry.invalid && (entry.kind === "number" || entry.kind === "hosts")),
					// A3 holds for every row EXCEPT hosts: a host table with a row the
					// Host would refuse must not be partially saved (the valid siblings used
					// to slip through while the hosts draft was silently skipped).
					invalid: hostsBlocked,
					saving: this.saving,
					failed: this.failed,
					fields,
				};
			}
			/** This row's knob with that key, or `undefined` for a key no control renders. */
			knobOf(key) {
				return this.row.fields.find((entry) => entry.key === key);
			}
			/**
			 * Stage one draft for a known knob, remembering the read the whole batch
			 * is fenced against. Every action that writes a draft goes through here,
			 * so an unknown key can never leave a draft in the map that no control
			 * renders and no write carries. (The platform model throws for an unknown
			 * field; these actions arrive through the slot, where a no-op beats
			 * taking the page down — the answer `edit` has always given.)
			 */
			stage(key, entry) {
				this.baseline ??= this.scope.getSnapshot();
				this.staged.set(key, entry);
				this.failed = false;
				this.store.publish();
			}
			/** Stage one control's draft; an emptied (or blank) text control stages a clear. */
			edit(key, draft) {
				const knob = this.knobOf(key);
				if (knob === undefined) return;
				// The hosts table stages the ARRAY of host objects; an empty table is an
				// explicit empty inventory, not a clear (clearing the field is resetField,
				// or the legacy blank-string draft below).
				if (knob.kind === "hosts" && Array.isArray(draft)) {
					this.stage(key, { op: "set", draft });
					return;
				}
				// Trim decides emptiness too: whitespace-only is a clear, exactly like
				// an empty box, and never an error (A3).
				const empty = (knob.kind === "text" || knob.kind === "number" || knob.kind === "hosts") && String(draft).trim().length === 0;
				this.stage(key, empty ? { op: "unset" } : { op: "set", draft });
			}
			/** Stage a clear, so saving lets the field re-inherit the composition layer. */
			resetField(key) {
				if (this.knobOf(key) === undefined) return;
				this.stage(key, { op: "unset" });
			}
			/** Drop every staged draft. */
			discard() {
				this.staged.clear();
				this.baseline = undefined;
				this.failed = false;
				this.store.publish();
			}
			/** Write every staged draft in one revision-fenced mutation. */
			async save() {
				const snapshot = this.scope.getSnapshot();
				// One gate for every caller: an invalid hosts table blocks the whole write,
				// so a direct save() call can never send the valid siblings alone.
				if (this.project().invalid === true) return;
				const ops = planOps(this.row.fields, this.staged, snapshot);
				// A save already crossing the wire is not re-entered (platform:
				// `form-model.ts:302` `if (this.saving) return`). A second write would
				// carry the baseline the first one already spent, the Host would refuse
				// that stale fence, and the refusal would raise a failure banner over
				// drafts the first save had just cleared — nothing left to correct.
				if (snapshot.writable !== true || this.saving || ops.length === 0) return;
				this.saving = true;
				this.failed = false;
				this.store.publish();
				let accepted = false;
				try {
					accepted = await this.scope.mutate(ops, this.baseline?.revision);
				} catch {
					accepted = false;
				}
				this.saving = false;
				if (accepted) {
					this.staged.clear();
					this.baseline = undefined;
				}
				this.failed = !accepted;
				this.store.publish();
			}
			/** The face the slot registration injects: the store and the edit actions. */
			inject() {
				return {
					hooks: { rowForm: this.store },
					edit: (key, draft) => this.edit(key, draft),
					resetField: (key) => this.resetField(key),
					discard: () => this.discard(),
					save: () => this.save(),
				};
			}
			dispose() {
				this.unsubscribe();
			}
		}
		/** Localized tab label keys for the Settings page (core row first, then each tool row). */
		const ROW_TAB_LABEL_KEYS = {
			[CORE_ROW_ID]: "settings.tab.core",
			"win-mb-tool-git": "tool.title.git_bash",
			"win-mb-tool-wsl": "tool.title.wsl_bash",
			"win-mb-tool-msys2": "tool.title.msys2_bash",
			"win-mb-tool-ssh": "tool.title.ssh_shell",
			"win-mb-tool-terminal": "tool.title.terminal",
		};
		/**
		 * Presentation order for a row's config form: the options most people touch
		 * first, and the rarely changed limits / sandbox hardening under a collapsed
		 * "Advanced options" disclosure. Keys omitted from a layout stay in the primary
		 * list, so no Host-served field can vanish from the form.
		 */
		const ROW_FIELD_LAYOUT = {
			[CORE_ROW_ID]: {
				primary: ["guardSandboxTemp", "tempWatchMs", "pwshPolicy"],
				advanced: [],
			},
			"win-mb-tool-git": {
				primary: ["enableRunInBackground", "promoteOnTimeout", "gitBash.cwd", "gitBash.timeoutMs", "gitBash.sandbox"],
				advanced: ["gitBash.bashPath", "gitBash.requireSandbox", "gitBash.sandboxNotice", "gitBash.probeTimeoutMs", "gitBash.maxTimeoutMs", "gitBash.maxOutputBytes", "gitBash.maxSpillBytes", "gitBash.graceMs"],
			},
			"win-mb-tool-wsl": {
				primary: ["enableRunInBackground", "promoteOnTimeout", "wslBash.wslDistro", "wslBash.cwd", "wslBash.timeoutMs", "wslBash.sandbox"],
				advanced: ["wslBash.wslPath", "wslBash.requireSandbox", "wslBash.sandboxNotice", "wslBash.probeTimeoutMs", "wslBash.maxTimeoutMs", "wslBash.maxOutputBytes", "wslBash.maxSpillBytes", "wslBash.graceMs"],
			},
			"win-mb-tool-msys2": {
				primary: ["enableRunInBackground", "promoteOnTimeout", "msys2Bash.cwd", "msys2Bash.timeoutMs", "msys2Bash.sandbox"],
				advanced: ["msys2Bash.bashPath", "msys2Bash.requireSandbox", "msys2Bash.sandboxNotice", "msys2Bash.probeTimeoutMs", "msys2Bash.maxTimeoutMs", "msys2Bash.maxOutputBytes", "msys2Bash.maxSpillBytes", "msys2Bash.graceMs"],
			},
			"win-mb-tool-ssh": {
				primary: ["sshShell.hosts", "sshShell.requireSandbox", "enableRunInBackground", "promoteOnTimeout", "sshShell.cwd", "sshShell.timeoutMs"],
				advanced: ["sshShell.maxTimeoutMs", "sshShell.maxOutputBytes", "sshShell.maxSpillBytes", "sshShell.graceMs"],
			},
			"win-mb-tool-terminal": {
				primary: ["terminal.defaultShell", "terminal.maxSessions", "terminal.maxSessionsTotal", "terminal.idleMs", "terminal.allowUnconfined", "terminal.notices", "terminal.quietNoticeMs"],
				advanced: ["terminal.rows", "terminal.cols", "terminal.maxBufferBytes", "terminal.waitMs", "terminal.quietMs", "terminal.maxWaitMs"],
			},
		};
		/** Split one row's projected fields into the always-visible and collapsed parts. */
		function rowFieldLayout(rowId, fields) {
			const layout = ROW_FIELD_LAYOUT[rowId];
			if (layout === undefined) return { primary: fields, advanced: [] };
			const byKey = new Map(fields.map((knob) => [knob.key, knob]));
			const primary = layout.primary.map((key) => byKey.get(key)).filter((knob) => knob !== undefined);
			const advanced = layout.advanced.map((key) => byKey.get(key)).filter((knob) => knob !== undefined);
			const placed = new Set([...primary, ...advanced].map((knob) => knob.key));
			for (const knob of fields) if (!placed.has(knob.key)) primary.push(knob);
			return { primary, advanced };
		}
		/**
		 * One staged form per tab, projected as the active tab's state. The Settings
		 * page and the Plugins-page cards share these RowConfigForm instances, so a
		 * draft in one surface stays the same form and survives switching tabs; the
		 * store is the single snapshot the injected `useRowForm` hook reads. Only rows
		 * the Host currently serves get a tab; an unloaded row disappears from the bar.
		 */
		class RowTabsModel {
			/** @param entries - `{ id, labelKey, form }` in tab order. */
			constructor(entries) {
				this.entries = entries;
				this.selectedId = entries[0]?.id;
				this.activeId = this.selectedId;
				this.userSelected = false;
				this.store = storeOf(() => this.project());
				this.unsubscribers = entries.map((entry) => entry.form.store.subscribe(() => this.store.publish()));
			}
			/** Entries whose Host form is ready (status ready). */
			availableEntries() {
				return this.entries.filter((entry) => entry.form.project().available === true);
			}
			/** The first entry is the core row; prefer it until the user picks another tab. */
			resolveActive(available) {
				const first = this.entries[0];
				if (!this.userSelected && first !== undefined && available.includes(first)) return first;
				// The user's choice survives a transient disappearance: fall back for now,
				// but remember selectedId so the row takes its tab back when it returns.
				return available.find((entry) => entry.id === this.selectedId) ?? available[0];
			}
			active() {
				return this.resolveActive(this.availableEntries());
			}
			/** The visible tabs plus the active row's form state, in one snapshot. */
			project() {
				const available = this.availableEntries();
				const active = this.resolveActive(available);
				if (active !== undefined) this.activeId = active.id;
				return {
					...(active === undefined ? {} : active.form.project()),
					activeId: active?.id,
					tabs: available.map((entry) => ({ id: entry.id, labelKey: entry.labelKey })),
				};
			}
			selectTab(id) {
				if (!this.availableEntries().some((entry) => entry.id === id)) return;
				this.userSelected = true;
				this.selectedId = id;
				if (id === this.activeId) return;
				this.activeId = id;
				this.store.publish();
			}
			edit(key, draft) { this.active()?.form.edit(key, draft); }
			resetField(key) { this.active()?.form.resetField(key); }
			/** Unmount cleanup (SettingsForm.onDiscard): drop drafts on every tab, not just the visible one. */
			discard() { for (const entry of this.entries) entry.form.discard(); }
			save() { return this.active()?.form.save(); }
			inject() {
				return {
					hooks: { rowForm: this.store },
					selectTab: (id) => this.selectTab(id),
					edit: (key, draft) => this.edit(key, draft),
					resetField: (key) => this.resetField(key),
					discard: () => this.discard(),
					save: () => this.save(),
				};
			}
			dispose() {
				for (const unsubscribe of this.unsubscribers.splice(0)) {
					try { unsubscribe(); } catch { /* already disposed */ }
				}
			}
		}
		//#endregion

		//#region host registry editor (the sshShell.hosts table)
		/**
		 * The fields one host card edits, in the order ssh-shell/hosts.js declares them.
		 * `kind` decides the control; `leaf` is both the object key and the dictionary
		 * suffix (`hosts.field.<leaf>`).
		 */
		const HOST_FIELDS = [
			// The five fields needed to reach a host stay visible; the rest sit behind
			// 高级设置 so the card is not a fourteen-input wall.
			{ leaf: "alias" },
			{ leaf: "host" },
			{ leaf: "port", numeric: true },
			{ leaf: "user" },
			{ leaf: "keyPath" },
			{ leaf: "passphraseEnv", advanced: true },
			{ leaf: "startupCommand", advanced: true, textarea: true, code: true },
			{ leaf: "shellTemplate", advanced: true, textarea: true, code: true },
			{ leaf: "connectTimeoutMs", numeric: true, advanced: true },
			{ leaf: "approvalTimeoutMs", numeric: true, advanced: true },
			{ leaf: "approval", kind: "select", advanced: true },
			{ leaf: "acceptNewHostKeys", kind: "checkbox", advanced: true },
			{ leaf: "default", kind: "radio" },
			{ leaf: "description", textarea: true, advanced: true },
		];
		/** The alias grammar the Host validates with, mirrored so the card can warn before a save. */
		const HOST_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
		/** Monotonic id source for editor rows; never saved (coerce drops `__rowId`). */
		let nextHostRowId = 0;
		/** One editable row: text controls hold strings, flags booleans, approval a select value. */
		function blankHostRow() {
			const row = { __rowId: `host-${++nextHostRowId}` };
			for (const field of HOST_FIELDS) row[field.leaf] = field.kind === "checkbox" || field.kind === "radio" ? false : field.kind === "select" ? "session" : "";
			return row;
		}
		/**
		 * The value a sshShell.hosts field shows, as editor rows.
		 *
		 * A stored value is an array of host objects; a legacy JSON TEXT draft (from the
		 * pre-table form) parses the same way, so an in-flight draft is not lost. The
		 * editor only ever emits objects, which is what the Host validates.
		 * @param value - the field's shown value (array, JSON string, or undefined).
		 * @returns one row per host, in registry order.
		 */
		function hostRowsFrom(value) {
			let list = value;
			if (typeof list === "string") {
				try {
					list = JSON.parse(list);
				}
				catch {
					list = [];
				}
			}
			if (!Array.isArray(list)) return [];
			const text = (entry, leaf) => (typeof entry[leaf] === "string" ? entry[leaf] : "");
			// A row keeps the id it was staged with; a STORED host (which never carries one)
			// gets an index-based id, stable while the stored order is.
			return list.filter((entry) => entry !== null && typeof entry === "object").map((entry, index) => ({
				__rowId: typeof entry.__rowId === "string" && entry.__rowId !== "" ? entry.__rowId : `stored-${index}`,
				alias: text(entry, "alias"),
				host: text(entry, "host"),
				port: entry.port === undefined || entry.port === null ? "" : String(entry.port),
				user: text(entry, "user"),
				keyPath: text(entry, "keyPath"),
				passphraseEnv: text(entry, "passphraseEnv"),
				startupCommand: text(entry, "startupCommand"),
				shellTemplate: text(entry, "shellTemplate"),
				connectTimeoutMs: entry.connectTimeoutMs === undefined || entry.connectTimeoutMs === null ? "" : String(entry.connectTimeoutMs),
				approvalTimeoutMs: entry.approvalTimeoutMs === undefined || entry.approvalTimeoutMs === null ? "" : String(entry.approvalTimeoutMs),
				approval: entry.approval === "trusted" ? "trusted" : "session",
				acceptNewHostKeys: entry.acceptNewHostKeys === true,
				default: entry.default === true,
				description: text(entry, "description"),
			}));
		}
		/**
		 * One row as the host object a save writes.
		 *
		 * Blank strings are DROPPED (the field is cleared, not stored as ""), numbers
		 * become numbers, and a numeric spelling that is not a number is kept as typed
		 * so the inline warning is about what the user actually wrote — the Host then
		 * reports the invalid entry by alias, never silently "repairs" it.
		 * @param row - one editor row.
		 * @returns the host object.
		 */
		// These leaves carry user-authored text (shell snippets, the description): a
		// space or newline is content, not padding. Trimming them on every keystroke
		// ate the space that was just typed, because the editor rebuilds its rows from
		// the staged object on the next render.
		const VERBATIM_HOST_LEAVES = new Set(["startupCommand", "shellTemplate", "description"]);
		function hostObjectFromRow(row) {
			const object = {};
			for (const field of HOST_FIELDS) {
				if (field.kind === "checkbox" || field.kind === "radio") continue;
				if (field.kind === "select") {
					object[field.leaf] = row[field.leaf] === "trusted" ? "trusted" : "session";
					continue;
				}
				const raw = typeof row[field.leaf] === "string" ? row[field.leaf] : "";
				// Verbatim leaves keep their leading/trailing whitespace; only an empty
				// (whitespace-only) value drops the field.
				const text = VERBATIM_HOST_LEAVES.has(field.leaf) ? raw : raw.trim();
				if (text.trim() === "") continue;
				object[field.leaf] = field.numeric && /^\d+$/.test(text.trim()) ? Number(text.trim()) : text;
			}
			if (row.acceptNewHostKeys === true) object.acceptNewHostKeys = true;
			if (row.default === true) object.default = true;
			return object;
		}
		/** The array a save carries: one object per row, blanks cleared, flags only when set. */
		function hostObjectsFrom(rows) {
			return (Array.isArray(rows) ? rows : []).map(hostObjectFromRow);
		}
		/**
		 * The array the TABLE stages: clean host objects plus the editor row id.
		 *
		 * The id keeps React identity stable across add/remove/edit (a key derived from
		 * the index would move focus and IME state to a different row when a row above
		 * it disappears). `coerce` strips it, so it is never saved.
		 * @param rows - editor rows.
		 * @returns the staged draft.
		 */
		function hostDraftFrom(rows) {
			return (Array.isArray(rows) ? rows : []).map((row) => ({
				...hostObjectFromRow(row),
				__rowId: typeof row.__rowId === "string" && row.__rowId !== "" ? row.__rowId : `host-${++nextHostRowId}`,
			}));
		}
		/**
		 * The inline warnings per row, keyed by field.
		 *
		 * These mirror ssh-shell/hosts.js: an alias is required, unique and
		 * grammar-shaped; host/user/keyPath are required; the port is 1..65535; the
		 * connect timeout is a positive whole number. Every row defaults to one
		 * DEFAULT-eligible radio, so exclusivity is decided by setDefault, not here.
		 * @param rows - the editor rows.
		 * @returns one error map per row (`{}` when the row is complete).
		 */
		function hostRowErrors(rows) {
			const list = Array.isArray(rows) ? rows : [];
			const counts = new Map();
			const defaults = list.filter((row) => row.default === true).length;
			const aliasOf = (row) => (typeof row.alias === "string" ? row.alias.trim() : "");
			for (const row of list) {
				const alias = aliasOf(row);
				if (alias !== "") counts.set(alias, (counts.get(alias) ?? 0) + 1);
			}
			return list.map((row) => {
				const errors = {};
				const text = (leaf) => (typeof row[leaf] === "string" ? row[leaf].trim() : "");
				const alias = aliasOf(row);
				if (alias === "") errors.alias = "required";
				else if (!HOST_ALIAS_PATTERN.test(alias)) errors.alias = "aliasFormat";
				else if ((counts.get(alias) ?? 0) > 1) errors.alias = "aliasDuplicate";
				const host = text("host");
				if (host === "") errors.host = "required";
				else if (/\s/.test(host)) errors.host = "hostFormat";
				if (text("user") === "") errors.user = "required";
				if (text("keyPath") === "") errors.keyPath = "required";
				const port = text("port");
				if (port !== "" && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) errors.port = "portRange";
				const timeout = text("connectTimeoutMs");
				if (timeout !== "" && (!/^\d+$/.test(timeout) || Number(timeout) <= 0)) errors.connectTimeoutMs = "timeoutRange";
				const approvalTimeout = text("approvalTimeoutMs");
				if (approvalTimeout !== "") {
					const value = Number(approvalTimeout);
					if (!/^\d+$/.test(approvalTimeout) || (value !== 0 && (value < 1000 || value > 3600000))) errors.approvalTimeoutMs = "approvalTimeoutRange";
				}
				// At most one host may be the default (spec §6). The radio enforces this while
				// editing, but a stored or hand-edited array can carry two, so the table reports
				// it like any other invalid row and the save is blocked.
				if (defaults > 1) errors.default = "defaultDuplicate";
				return errors;
			});
		}
		/**
		 * Whether a hosts VALUE is structurally usable: an array whose entries are
		 * plain objects. A null or a primitive entry would render an empty/partial
		 * row and then be saved, so it is refused before the write (and reported as
		 * the field's own warning).
		 * @param value - the coerced hosts value.
		 * @returns 'hosts' when unusable, undefined when every entry is an object.
		 */
		function hostsValueProblem(value) {
			if (!Array.isArray(value)) return "hosts";
			if (value.some((entry) => entry === null || typeof entry !== "object" || Array.isArray(entry))) return "hosts";
			return undefined;
		}
		/** The localized sentence for one row warning. */
		function hostErrorText(t, code, leaf) {
			if (code === "required") return withValue(t("hosts.required"), t(`hosts.field.${leaf}`));
			if (code === "aliasFormat") return t("hosts.aliasInvalid");
			if (code === "aliasDuplicate") return t("hosts.aliasDuplicate");
			if (code === "hostFormat") return t("hosts.hostInvalid");
			if (code === "portRange") return t("hosts.portInvalid");
			if (code === "timeoutRange") return t("hosts.timeoutInvalid");
			if (code === "approvalTimeoutRange") return t("hosts.approvalTimeoutInvalid");
			if (code === "defaultDuplicate") return t("hosts.defaultDuplicate");
			// Never return a bare template: a future code without a sentence must not
			// render `{value}` literally (the bug this table already had once).
			return t("hosts.invalidField");
		}
		/**
		 * One host test over the plugin's `/win-mb-ssh/hosts.test` endpoint.
		 *
		 * Plain fetch, no legacy RPC: the endpoint only exists on a host that also
		 * serves the rest of this route. The result is a VALUE so the button can show
		 * either answer, and a non-2xx envelope still contributes its message.
		 * @param row - the editor row, staged as the saved host object.
		 * @param fetchImpl - the deployment's fetch (injected so a test never dials).
		 * @returns `{ ok: true, fingerprint? }` or `{ ok: false, message }`.
		 */
		async function testHostConnection(row, fetchImpl = fetch) {
			const response = await fetchImpl("/win-mb-ssh/hosts.test", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ host: hostObjectFromRow(row) }),
			});
			let body;
			let unparsed = false;
			try {
				body = await response.json();
			}
			catch {
				body = undefined;
				unparsed = true;
			}
			if (!response.ok) {
				const message = typeof body?.error?.message === "string" && body.error.message !== "" ? body.error.message : response.status === 404 ? "the hosts test endpoint is not registered on this host (is the ssh row enabled? The hosts endpoint is served by the SSH row, not the terminal row.)" : `HTTP ${response.status}`;
				return { ok: false, message };
			}
			// A 200 that is not our JSON is an SPA fallback for a route this host never
			// registered — the same cause as a 404, so it gets the same sentence.
			if (unparsed === true)
				return { ok: false, message: "the hosts test endpoint is not registered on this host (is the ssh row enabled? The hosts endpoint is served by the SSH row, not the terminal row.)" };
			if (body?.ok === true)
				return {
					ok: true,
					fingerprint: typeof body.value?.fingerprint === "string" ? body.value.fingerprint : undefined,
					warning: typeof body.value?.warning === "string" && body.value.warning !== "" ? body.value.warning : undefined,
				};
			const message = typeof body?.error?.message === "string" && body.error.message !== "" ? body.error.message : "the host test failed without a message";
			return { ok: false, message };
		}
		/**
		 * Record the approval scope (`once` | `session`) for one tool call before the
		 * card answers. The gate consumes it: `session` may be cached, everything else
		 * (including an unmarked call) is granted for this call only.
		 *
		 * A failure here throws and the caller must NOT answer the approval — otherwise
		 * the gate would treat an explicitly chosen session grant as a one-shot (or cache
		 * an explicitly one-shot grant, under the old bug).
		 * @param callId - the platform tool-call id (`pending.callId`).
		 * @param scope - 'once' or 'session'.
		 * @param fetchImpl - the deployment's fetch (injected so tests never post).
		 * @returns the mark acknowledgement.
		 */
		async function markHostApprovalScope(callId, scope, fetchImpl = fetch) {
			const response = await fetchImpl("/win-mb-ssh/hosts.approvalScope", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ callId, scope }),
			});
			let body;
			try {
				body = await response.json();
			}
			catch {
				body = undefined;
			}
			if (response.ok === true && body?.ok === true) return;
			const message = typeof body?.error?.message === "string" && body.error.message !== "" ? body.error.message : `the one-shot mark failed with HTTP ${response.status}`;
			throw new Error(message);
		}
		/**
		 * Best-effort removal of a scope mark whose answer failed, so a stale once/session
		 * mark cannot be consumed by a later, different answer. Failures are ignored: the
		 * card has already shown the primary failure and must not double-report.
		 * @param callId - the platform tool-call id.
		 * @param fetchImpl - the deployment's fetch (injected so tests never post).
		 */
		async function clearHostApprovalScope(callId, fetchImpl = fetch) {
			const response = await fetchImpl("/win-mb-ssh/hosts.approvalScope", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ callId, scope: "clear" }),
			});
			if (response.ok !== true) throw new Error(`the scope clear failed with HTTP ${response.status}`);
			// The route's own envelope, not the SPA fallback: a 200 HTML page must not read
			// as a successful clear.
			let body;
			try {
				body = await response.json();
			}
			catch {
				throw new Error("the scope clear returned a non-JSON body");
			}
			if (body?.ok !== true) throw new Error("the scope clear was refused");
		}
		/**
		 * The hosts row card list: one card per host. The row head carries only the
		 * identity (alias, Default tag, target summary, error count) and compact
		 * Edit / Test / Remove actions; only ONE row is edited at a time, in place.
		 * Deleting asks first through the platform Modal (or an inline confirm when
		 * the primitive is absent). There is no in-table Save: the official
		 * SettingsForm footer is the single save entry.
		 * @param props - slot props plus this card's \`knob\` and edit actions.
		 */
		function HostsEditor(props) {
			const { knob, disabled, t, edit, resetField } = props;
			// The probe call is injectable so a delayed answer can be exercised without a network.
			const probeRow = typeof props.testHost === "function" ? props.testHost : testHostConnection;
			// One counter per EDITOR, not per module: a late probe from this instance must not
			// leak into another table, and Reset counts as an edit.
			const generation = React.useRef(0);
			const rows = Array.isArray(knob.rows) ? knob.rows : [];
			const errors = Array.isArray(knob.rowErrors) ? knob.rowErrors : [];
			// Per-row test state, keyed by the stable row id: a test result belongs to one
			// host, not to a position that add/remove can shift.
			const [tests, setTests] = React.useState({});
			// Advanced fields are collapsed per row by default and remembered by stable
			// row id for as long as the page is open.
			const [advancedRows, setAdvancedRows] = React.useState(props.advancedRows !== null && typeof props.advancedRows === "object" ? { ...props.advancedRows } : {});
			// ONE row is edited at a time. A caller may pass an initial \`editingRow\` id
			// (tests use it) or an \`expandedRows\` map; otherwise a blank row (a fresh
			// add) opens itself and a named row stays closed until its Edit button.
			// A plain value, not a lazy initializer: the audit React stub returns the
			// initializer itself as the state instead of calling it.
			const initialEditing = (() => {
				const wanted = typeof props.editingRow === "string" ? props.editingRow : undefined;
				if (wanted !== undefined && rows.some((row) => row.__rowId === wanted)) return wanted;
				const seeded = props.expandedRows !== null && typeof props.expandedRows === "object" ? props.expandedRows : undefined;
				if (seeded !== undefined) {
					const hit = rows.find((row) => seeded[row.__rowId] === true);
					if (hit !== undefined) return hit.__rowId;
				}
				const blank = rows.find((row) => (typeof row.alias === "string" ? row.alias.trim() : "") === "");
				return blank === undefined ? null : blank.__rowId;
})();
			const [editingId, setEditingId] = React.useState(initialEditing);
			// The rows as they stood when the open editor began. Cancel restores this
			// snapshot; edits staged by earlier editors are untouched. A plain value,
			// not a lazy state initializer: the audit React stub returns functions as-is.
			const editBaseline = React.useRef(null);
			if (editBaseline.current === null && initialEditing !== null)
				editBaseline.current = { id: initialEditing, rows: hostDraftFrom(rows), value: knob.value, hasValue: Object.prototype.hasOwnProperty.call(knob, "value") };
			// Deleting is destructive and staged: the row id waiting for confirmation.
			const [pendingRemove, setPendingRemove] = React.useState(null);
			// "Restore default hosts" is also two-step: the first press only explains.
			const [confirmClear, setConfirmClear] = React.useState(false);
			// The form stores the ARRAY OF HOST OBJECTS, so every keystroke stages the
			// object form: blanks are dropped, numbers become numbers, flags only when
			// set. The editor rows are rebuilt from that value on the next render, so
			// what the user sees and what a save carries cannot drift apart.
			const change = (next) => {
				if (disabled === true) return;
				// Any edit can change what a previous test measured, so no stale result stays
				// and an answer still in flight can never be applied.
				generation.current += 1;
				setTests({});
				edit(knob.key, hostDraftFrom(next));
			};
			const reset = () => {
				if (disabled === true) return;
				// A reset is an edit for test purposes: a probe started before it is stale.
				generation.current += 1;
				setTests({});
				setEditingId(null);
				setPendingRemove(null);
				resetField(knob.key);
			};
			const editing = editingId !== null && rows.some((row) => row.__rowId === editingId) ? editingId : null;
			/** Open one card in place, remembering the values Cancel should restore. */
			const openEditor = (row) => {
				if (disabled === true) return;
				editBaseline.current = { id: row.__rowId, rows: hostDraftFrom(rows), value: knob.value, hasValue: Object.prototype.hasOwnProperty.call(knob, "value") };
				setEditingId(row.__rowId);
			};
			/** Close the open editor and discard only what was changed inside it. */
			const cancelEdit = (row) => {
				if (disabled === true || editing !== row.__rowId) return;
				const baseline = editBaseline.current;
				const restored = baseline !== null && baseline.id === row.__rowId ? baseline.rows : rows;
				generation.current += 1;
				setTests({});
				setAdvancedRows((current) => ({ ...current, [row.__rowId]: false }));
				setEditingId(null);
				// Restore the exact value that was shown when the editor opened: an array
				// draft (including a previous staged draft) goes back as-is, and an
				// unset field goes back to unset instead of gaining an empty array.
				if (baseline !== null && baseline.id === row.__rowId && baseline.hasValue === true) {
					if (baseline.value === undefined) resetField(knob.key);
					else edit(knob.key, baseline.value);
				}
				else edit(knob.key, hostDraftFrom(restored));
			};
			const replace = (index, patch) => {
				change(rows.map((row, at) => (at === index ? { ...row, ...patch } : row)));
			};
			// The Host allows at most ONE default; marking a row clears every other row.
			const setDefault = (index) => change(rows.map((row, at) => ({ ...row, default: at === index })));
			/**
			 * Run one row's connection test and remember the answer against that row.
			 * @param index - the row's current position.
			 */
			const testOne = async (index) => {
				if (disabled === true) return;
				const row = rows[index];
				const key = row.__rowId;
				const started = generation.current;
				setTests((previous) => ({ ...previous, [key]: { status: "testing" } }));
				let result;
				try {
					result = await probeRow(row);
				}
				catch (error) {
					result = { ok: false, message: String(error?.message ?? error) };
				}
				// A probe that resolves after the row changed (or was removed) is stale.
				if (started !== generation.current) return;
				setTests((previous) => ({
					...previous,
					[key]: result.ok === true
						? { status: "ok", fingerprint: result.fingerprint, warning: result.warning }
						: { status: "failed", message: result.message },
				}));
			};
			const base = "win-mb-" + knob.key.replace(/\./g, "-");
			const rowId = (index) => base + "-" + index;
			/**
			 * A header token (the alias, or the Default badge). The platform's Tag is
			 * optional on this seat, so it is drawn with that primitive when the
			 * deployment exposes it and with an equivalent span otherwise.
			 */
			const badge = (key, role, text, tone, fallbackClass, tagClass) => {
				if (primitives.Tag !== undefined && primitives.Tag !== null)
					return h(primitives.Tag, { key, tone, className: tagClass }, text);
				return h("span", { key, className: fallbackClass, "data-role": role }, text);
			};
			// The official icon set is optional on this seat. Without it the controls
			// still carry a plain, aria-hidden glyph instead of a missing component.
			const plusGlyph = () => primitives.IconPlusOutlineRegular !== undefined && primitives.IconPlusOutlineRegular !== null
				? h(primitives.IconPlusOutlineRegular, { size: 14, "aria-hidden": true })
				: h("span", { "aria-hidden": true }, "+");
			const chevronGlyph = (down) => {
				const icon = down ? primitives.IconChevronDownOutlineRegular : primitives.IconChevronRightOutlineRegular;
				return icon !== undefined && icon !== null ? h(icon, { size: 14, "aria-hidden": true }) : h("span", { "aria-hidden": true }, down ? "▾" : "▸");
			};
			const warning = (index, leaf) => {
				const code = errors[index]?.[leaf];
				if (code === undefined) return null;
				// The table-level alert (and the row's problem count) announce the invalid
				// table; a per-field warning is the field's description, not a live region
				// that fires on every keystroke.
				return h("span", { key: "error", id: rowId(index) + "-" + leaf + "-error", className: "dshwmb-host-error" }, hostErrorText(t, code, leaf));
			};
			const control = (index, row, field) => {
				const id = rowId(index) + "-" + field.leaf;
				const label = t("hosts.field." + field.leaf);
				const hintKey = "hosts.field." + field.leaf + ".hint";
				const hintText = t(hintKey);
				const hint = hintText === hintKey ? null : h("p", { id: id + "-hint", className: "dshwmb-host-hint", title: hintText }, hintText);
				const code = errors[index]?.[field.leaf];
				// Point the control at whatever explains it: the hint and/or the inline
				// error, both of which are rendered under the same id.
				const describedBy = [
					hint === null ? undefined : id + "-hint",
					code === undefined ? undefined : id + "-error",
				].filter((part) => part !== undefined).join(" ");
				const aria = {
					"aria-invalid": code === undefined ? undefined : true,
					"aria-describedby": describedBy === "" ? undefined : describedBy,
				};
				if (field.kind === "checkbox" || field.kind === "radio") {
					const isDefault = field.kind === "radio";
					// The platform rule: the radio's accessible name says WHICH host it makes
					// the default (a bare "Default host" is meaningless when several exist).
					const aliasToken = typeof row.alias === "string" && row.alias.trim() !== "" ? row.alias.trim() : t("hosts.untitled");
					return h("div", { key: field.leaf, className: "dshwmb-host-flag" },
						h("input", {
							id,
							type: isDefault ? "radio" : "checkbox",
							name: isDefault ? base + "-default" : undefined,
							checked: isDefault ? row.default === true : row.acceptNewHostKeys === true,
							disabled,
							"aria-label": isDefault ? withValue(t("hosts.defaultAria"), aliasToken) : undefined,
							...aria,
							"data-row": index,
							"data-field": field.leaf,
							onChange: (event) => (isDefault ? setDefault(index) : replace(index, { [field.leaf]: event?.target?.checked === true })),
						}),
						h("label", { htmlFor: id }, label),
						hint,
						warning(index, field.leaf));
				}
				if (field.kind === "select")
					return h("div", { key: field.leaf, className: "dshwmb-host-field" },
						h("label", { htmlFor: id }, label),
						h("select", {
							id,
							value: row.approval === "trusted" ? "trusted" : "session",
							disabled,
							...aria,
							"data-row": index,
							"data-field": field.leaf,
							onChange: (event) => replace(index, { approval: event?.target?.value === "trusted" ? "trusted" : "session" }),
						},
							h("option", { key: "session", value: "session" }, t("hosts.approval.session")),
							h("option", { key: "trusted", value: "trusted" }, t("hosts.approval.trusted"))),
						hint,
						warning(index, field.leaf));
				const value = typeof row[field.leaf] === "string" ? row[field.leaf] : "";
				return h("div", { key: field.leaf, className: field.textarea === true ? "dshwmb-host-field dshwmb-host-field-wide" : "dshwmb-host-field" },
					h("label", { htmlFor: id }, label),
					field.textarea === true
						? h("textarea", {
							id,
							value,
							disabled,
							// Snippets may legitimately span multiple lines; grow with the
							// content up to a readable ceiling instead of hiding it.
							rows: field.code === true ? Math.min(6, Math.max(2, value.split("\n").length)) : 2,
							className: field.code === true ? "dshwmb-host-code" : undefined,
							placeholder: field.leaf === "shellTemplate" ? t("hosts.shellTemplatePlaceholder") : undefined,
							spellCheck: field.code === true ? false : undefined,
							...aria,
							"data-row": index,
							"data-field": field.leaf,
							onChange: (event) => replace(index, { [field.leaf]: event?.target?.value ?? "" }),
						})
						: h("input", {
							id,
							type: "text",
							inputMode: field.numeric === true ? "numeric" : undefined,
							value,
							disabled,
							...aria,
							"data-row": index,
							"data-field": field.leaf,
							onChange: (event) => replace(index, { [field.leaf]: event?.target?.value ?? "" }),
						}),
					hint,
					warning(index, field.leaf));
			};
			const tableInvalid = rows.some((_row, at) => Object.keys(errors[at] ?? {}).length > 0);
			const removeIndex = pendingRemove === null ? -1 : rows.findIndex((row) => row.__rowId === pendingRemove);
			const removeRow = removeIndex >= 0 ? rows[removeIndex] : undefined;
			const removeAlias = removeRow === undefined ? "" : typeof removeRow.alias === "string" && removeRow.alias.trim() !== "" ? removeRow.alias.trim() : t("hosts.untitled");
			const confirmRemove = () => {
				if (removeIndex < 0 || disabled === true) {
					setPendingRemove(null);
					return;
				}
				const target = rows[removeIndex].__rowId;
				change(rows.filter((_row, at) => at !== removeIndex));
				setPendingRemove(null);
				if (editing === target) setEditingId(null);
			};
			const removeDialog = removeRow === undefined ? null : (() => {
				const title = withValue(t("hosts.deleteTitle"), removeAlias);
				const body = h("p", { className: "dshwmb-host-delete-body" }, t("hosts.deleteBody"));
				const footer = h(React.Fragment, null,
					h(primitives.Button, { key: "cancel", variant: "ghost", size: "sm", type: "button", onClick: () => setPendingRemove(null) }, t("cancel")),
					h(primitives.Button, { key: "confirm", variant: "primary", size: "sm", type: "button", "data-action": "confirm-remove", onClick: confirmRemove }, t("hosts.deleteConfirm")));
				// The platform Modal owns the dialog semantics (focus trap, Escape, portal).
				// A seat without the primitive still confirms: the inline alertdialog.
				if (primitives.Modal !== undefined && primitives.Modal !== null)
					return h(primitives.Modal, {
						key: "remove-dialog",
						open: true,
						onClose: () => setPendingRemove(null),
						title,
						closeLabel: t("cancel"),
						tone: "warning",
						footer,
						className: "dshwmb-host-delete",
					}, body);
				return h("div", { key: "remove-dialog", className: "dshwmb-host-delete", role: "alertdialog", "aria-label": title },
					h("p", { className: "dshwmb-host-delete-title" }, title),
					body,
					h("div", { className: "dshwmb-host-delete-actions" }, footer));
			})();
			return h("div", { className: "dshwmb-row dshwmb-hosts", "data-field": knob.key },
				h("div", { className: "dshwmb-host-head" },
					h("p", { className: "dshwmb-label" }, t("hosts.label")),
					knob.overridden === true
						? confirmClear === true
							? h("span", { className: "dshwmb-host-clear" },
								h("span", { className: "dshwmb-host-clear-hint" }, t("hosts.clearHint")),
								h(primitives.Button, { key: "confirm", variant: "outline", size: "sm", type: "button", disabled, onClick: () => { setConfirmClear(false); reset(); } }, t("hosts.clearConfirm")),
								h(primitives.Button, { key: "cancel", variant: "ghost", size: "sm", type: "button", disabled, onClick: () => setConfirmClear(false) }, t("cancel")))
							: h(primitives.Button, { key: "clear", variant: "ghost", size: "sm", type: "button", disabled, onClick: () => setConfirmClear(true) }, t("hosts.clear"))
						: null),
				h("p", { className: "dshwmb-host-intro" }, t("hosts.hint")),
				h("p", { className: "dshwmb-host-intro dshwmb-host-flow" }, t("hosts.flow")),
				// A legacy draft that no longer parses has no row to highlight, so the
				// table-level warning says what to do with it instead.
				knob.invalid === true
					? h("p", { className: "dshwmb-host-error dshwmb-host-alert", role: "alert" }, typeof knob.value === "string" && rows.length === 0 ? t("hosts.invalidLegacy") : t("hosts.invalidSummary"))
					: null,
				rows.length === 0 ? h("p", { className: "dshwmb-host-empty" }, t("hosts.empty")) : null,
				h("ul", { className: "dshwmb-host-list" }, rows.map((row, index) => {
					const tested = tests[row.__rowId];
					const testing = tested?.status === "testing";
					const isEditing = editing === row.__rowId;
					// A test would only repeat the row error, so the button refuses until the
					// row is complete (and says why through its title).
					const rowErrorCount = Object.keys(errors[index] ?? {}).length;
					const invalidRow = rowErrorCount > 0;
					const alias = typeof row.alias === "string" ? row.alias.trim() : "";
					const host = typeof row.host === "string" ? row.host.trim() : "";
					const user = typeof row.user === "string" ? row.user.trim() : "";
					const portText = typeof row.port === "string" ? row.port.trim() : "";
					const port = /^\d+$/.test(portText) ? portText : "22";
					// The summary is the connection TARGET, never alias@host: an alias is a name,
					// not a login user. Port is the effective one (row value or 22).
					const target = host === "" ? "" : user === "" ? host + ":" + port : user + "@" + host + ":" + port;
					const summary = target !== "" ? target : alias !== "" ? alias : t("hosts.untitled");
					const aliasToken = alias !== "" ? alias : t("hosts.untitled");
					// A field with an error can never be hidden behind the disclosure: the
					// row auto-expands its advanced section until the error is fixed.
					const advancedHasError = HOST_FIELDS.some((field) => field.advanced === true && errors[index]?.[field.leaf] !== undefined);
					const advancedShown = advancedRows[row.__rowId] === true || advancedHasError;
					// Main fields stay in the two-column grid. Advanced settings are the
					// LAST section of the editor behind a chevron disclosure, matching the
					// official provider editor; they are no longer a bar above the fields.
					const mainCells = isEditing ? HOST_FIELDS.filter((field) => field.advanced !== true).map((field) => control(index, row, field)) : [];
					const advancedCells = isEditing ? HOST_FIELDS.filter((field) => field.advanced === true).map((field) => control(index, row, field)) : [];
					const editorId = rowId(index) + "-editor";
					const advancedId = rowId(index) + "-advanced";
					return h("li", { key: row.__rowId, className: isEditing ? "dshwmb-host-card dshwmb-host-card-editing" : "dshwmb-host-card", "data-row": index, "data-row-id": row.__rowId, "data-editing": isEditing ? "true" : undefined },
						h("div", { className: "dshwmb-host-rowhead" },
							h("span", { className: "dshwmb-host-heading" },
								badge("alias", "alias", aliasToken, "neutral", "dshwmb-host-alias", "dshwmb-host-badge dshwmb-host-alias-font"),
								row.default === true ? badge("default", "default", t("hosts.defaultBadge"), "solid", "dshwmb-host-default", "dshwmb-host-badge") : null,
								invalidRow ? h("span", { className: "dshwmb-host-summary-error", role: "status" }, withValue(t("hosts.errorCount"), String(rowErrorCount))) : null),
							h("span", { className: "dshwmb-host-summary", "data-role": "target", title: summary }, summary),
							h("span", { className: "dshwmb-host-legend-actions" },
								isEditing ? null : h(primitives.Button, {
									variant: "outline",
									size: "sm",
									type: "button",
									"data-action": "toggle",
									"data-row": index,
									"aria-expanded": false,
									"aria-controls": editorId,
									title: t("hosts.edit"),
									disabled,
									onClick: () => openEditor(row),
								}, t("hosts.edit")),
								h(primitives.Button, {
									variant: "ghost",
									size: "sm",
									type: "button",
									disabled: disabled === true || testing || invalidRow,
									title: invalidRow ? t("hosts.testNeedsFix") : undefined,
									"data-action": "test",
									"data-row": index,
									onClick: () => { void testOne(index); },
								}, testing ? t("hosts.testing") : t("hosts.test")),
								h(primitives.Button, {
									variant: "ghost",
									size: "sm",
									type: "button",
									disabled,
									"data-action": "remove",
									"data-row": index,
									onClick: () => setPendingRemove(row.__rowId),
								}, t("hosts.remove")))),
						isEditing
							? h("div", { id: editorId, className: "dshwmb-host-editor" },
								h("div", { className: "dshwmb-host-grid" }, mainCells),
								h("section", { className: "dshwmb-host-fold" },
									h("div", { className: "dshwmb-host-fold-head" },
										h("button", {
											type: "button",
											className: "dshwmb-host-fold-toggle",
											"data-action": "advanced",
											"data-row": index,
											"aria-expanded": advancedShown,
											"aria-controls": advancedId,
											disabled,
											onClick: () => setAdvancedRows((current) => ({ ...current, [row.__rowId]: !advancedShown })),
										},
											h("span", { className: "dshwmb-host-fold-chevron", "aria-hidden": true }, chevronGlyph(advancedShown)),
											t("hosts.advancedShow")),
										h("span", { className: "dshwmb-host-fold-meta" }, t("hosts.advancedMeta"))),
									h("div", { id: advancedId, className: "dshwmb-host-fold-body", hidden: !advancedShown },
										h("div", { className: "dshwmb-host-grid" }, advancedCells))),
								h("div", { className: "dshwmb-host-editor-actions" },
									h("span", { className: "dshwmb-host-cancel-note" }, t("hosts.cancelHint")),
									h(primitives.Button, {
										variant: "outline",
										size: "sm",
										type: "button",
										disabled,
										title: withValue(t("hosts.cancelEditAria"), aliasToken),
										"data-action": "cancel-edit",
										"data-row": index,
										onClick: () => cancelEdit(row),
									}, t("cancel"))))
							: null,
						tested?.status === "ok"
							? h("div", { className: "dshwmb-host-test dshwmb-host-test-ok" },
								h("p", { role: "status" }, tested.fingerprint === undefined ? t("hosts.testOkPlain") : withValue(t("hosts.testOk"), tested.fingerprint)),
								tested.warning === undefined ? null : h("p", { className: "dshwmb-host-test-warning" }, withValue(t("hosts.testWarning"), tested.warning)))
							: tested?.status === "failed"
								? h("p", { className: "dshwmb-host-test dshwmb-host-test-failed", role: "alert" }, withValue(t("hosts.testFailed"), tested.message))
								: null);
				})),
				removeDialog,
				// The ONLY save is the official SettingsForm footer; this list has one
				// Add entry at its end (a new blank row opens for editing in place).
				h("div", { className: "dshwmb-host-actions" },
					h(primitives.Button, {
						type: "button",
						variant: "outline",
						size: "md",
						className: "dshwmb-host-add",
						icon: plusGlyph(),
						disabled: disabled === true || tableInvalid,
						title: tableInvalid ? t("hosts.addBlocked") : undefined,
						"data-action": "add",
						onClick: () => {
							if (disabled === true || tableInvalid) return;
							const added = blankHostRow();
							// Cancel restores what existed before the add, because the
							// editor it opens owns that blank row from this point on.
							editBaseline.current = { id: added.__rowId, rows: hostDraftFrom(rows), value: knob.value, hasValue: Object.prototype.hasOwnProperty.call(knob, "value") };
							change([...rows, added]);
							setEditingId(added.__rowId);
						},
					}, t("hosts.add"))));
		}
		//#endregion
		//#region card
		/** One knob's control: a staged value field, a checkbox, or a segmented choice. */
		function fieldControl(knob, disabled, props, t) {
			// The ssh host registry is the TABLE: one card per host, with its own inline
			// warnings and an exclusive default radio. Nothing here is a text box over
			// JSON, and the value it stages is the array of host objects.
			if (knob.kind === "hosts")
				return h(HostsEditor, { key: knob.key, knob, disabled, t, edit: props.edit, resetField: props.resetField });
			// The warning names the value it is about (A3: visible, localized, and
			// specific) — composed here rather than in the dictionary so a `$` in the
			// value can never be read as a replacement pattern.
			const invalidLabel = knob.invalid
				? withValue(t(knob.invalidReason === "path" ? "invalidPath" : knob.invalidReason === "distro" ? "invalidDistro" : knob.invalidReason === "numberFormat" ? "invalidNumberFormat" : knob.invalidReason === "hosts" ? "invalidHosts" : "invalidNumber"), String(knob.text).trim())
				: t("invalidNumber");
			// Copy is keyed by FULL partition+leaf first, then by leaf. A leaf-only key
			// made gitBash.bashPath and msys2Bash.bashPath share one label, and the
			// terminal row inherited command-row wording.
			const copyPath = typeof knob.copyKey === "string" ? knob.copyKey : knob.key;
			const copyLeaf = copyPath.split(".").pop();
			const copyText = (suffix) => {
				const fullKey = `${copyPath}.${suffix}`;
				const full = t(fullKey);
				return full !== fullKey ? full : t(`${copyLeaf}.${suffix}`);
			};
			const overrideHint = typeof knob.hintKey === "string" ? t(`${knob.hintKey}.hint`) : undefined;
			const baseHint = overrideHint !== undefined && overrideHint !== `${knob.hintKey}.hint` ? overrideHint : copyText("hint");
			// A checkbox cannot be left blank, so blank-means-default text would be nonsense on a flag.
			const shownHint = knob.kind === "boolean" || knob.defaultValue === undefined ? baseHint : `${baseHint} ${withValue(t("defaultHint"), String(knob.defaultValue))}`;
			const shared = {
				id: `win-mb-${knob.key.replace(/\./g, "-")}`,
				label: copyText("label"),
				hint: shownHint,
				overridden: knob.overridden,
				overriddenLabel: t("overridden"),
				resetLabel: t("reset"),
				invalidLabel,
				disabled,
			};
			if (knob.kind === "text" || knob.kind === "number")
				return h(primitives.SettingsValueField, {
					...shared,
					key: knob.key,
					text: knob.text,
					invalid: knob.invalid,
					numeric: knob.kind === "number",
					onEdit: (text) => props.edit(knob.key, text),
					onReset: () => props.resetField(knob.key),
				});
			if (knob.kind === "boolean")
				return h(
					"div",
					{ key: knob.key, className: "dshwmb-row" },
					h(primitives.Checkbox, {
						label: shared.label,
						checked: knob.checked,
						disabled,
						onChange: (next) => props.edit(knob.key, next),
					}),
					h("p", { className: "dshwmb-hint" }, shared.hint),
					knob.overridden
						? h(primitives.Button, { variant: "ghost", size: "sm", type: "button", disabled, onClick: () => props.resetField(knob.key) }, shared.resetLabel)
						: null,
				);
			return h(
				"div",
				{ key: knob.key, className: "dshwmb-row" },
				h("p", { className: "dshwmb-label" }, shared.label),
				h(primitives.SegmentedControl, {
					id: shared.id,
					value: String(knob.value ?? ""),
					label: shared.label,
					disabled,
					options: knob.options.map((option) => ({ value: option, label: t(`option.${option}`) })),
					onChange: (next) => props.edit(knob.key, next),
				}),
				h("p", { className: "dshwmb-hint" }, shared.hint),
				knob.overridden
					? h(primitives.Button, { variant: "ghost", size: "sm", type: "button", disabled, onClick: () => props.resetField(knob.key) }, shared.resetLabel)
					: null,
			);
		}
		/**
		 * One row's configuration page as the Plugins page renders it. No React
		 * state: the store and the actions arrive through the slot's inject, and
		 * the page drops every draft when it unmounts.
		 */
		/** The SettingsForm frame shared by a row's Plugins-page card and the Settings tabs. */
		/** One heading-and-controls run for a row form, in the given layout order. */
		function renderRowFieldGroup(fields, disabled, props, t, keyPrefix) {
			return fields.flatMap((knob, index) => {
				const previous = index === 0 ? undefined : fields[index - 1].group;
				const heading = knob.group !== undefined && knob.group !== previous
					? [h("h4", { key: `${keyPrefix}-group-${knob.group}`, className: "dshwmb-group", role: "heading", "aria-level": 4 }, t(`group.${knob.group}`))]
					: [];
				return [...heading, fieldControl(knob, disabled, props, t)];
			});
		}
		function renderRowConfigForm(state, props, t) {
			// Saving is a write in flight: nothing may be edited or saved again until it
			// settles, and the staged draft stays exactly as the user typed it.
			const disabled = state.writable !== true || state.saving === true;
			const fields = Array.isArray(state.fields) ? state.fields : [];
			const { primary, advanced } = rowFieldLayout(state?.rowId, fields);
			const primaryControls = renderRowFieldGroup(primary, disabled, props, t, "primary");
			// Native <details> keeps the fold accessible and state-free: closed by default,
			// opened by click / Enter / Space, with every low-frequency control still in the DOM.
			const advancedControls = advanced.length === 0 ? [] : [
				h(
					"details",
					{ key: `dshwmb-advanced-${state.rowId ?? "row"}`, className: "dshwmb-advanced" },
					h(
						"summary",
						{ className: "dshwmb-advanced-summary" },
						h("span", { className: "dshwmb-advanced-chevron", "aria-hidden": true }, "▸"),
						h("span", { className: "dshwmb-advanced-label" }, t("advancedOptions")),
						h("span", { className: "dshwmb-advanced-meta" }, t("advancedOptionsMeta")),
					),
					h(
						"div",
						{ className: "dshwmb-advanced-body" },
						...renderRowFieldGroup(advanced, disabled, props, t, "advanced"),
					),
				),
			];
			return h(
				primitives.SettingsForm,
				{
					labels: {
						unavailable: t("unavailable"),
						readOnly: t("readOnly"),
						saveFailed: t("saveFailed"),
						save: t("save"),
						saving: t("saving"),
					},
					state,
					onSave: props.save,
					onDiscard: props.discard,
				},
				...primaryControls,
				...advancedControls,
			);
		}
		function RowConfigCard(props) {
			const t = textOf(props);
			// A seat that does not hand over the form hook cannot render the form. Rather
			// than throwing (which leaves the page with an empty strip and no clue), say so
			// in one line: that line appearing IS the proof this contribution was reached.
			if (typeof props?.useRowForm !== "function") return h("p", { className: "dshwmb-hint" }, t("summary"));
			// The hook runs before the view branch: a summary render must keep the
			// same hook order as a page render, so one instance can render either
			// face (the shipped settings cards read their form the same way).
			const state = props.useRowForm((snapshot) => snapshot);
			if (props.view === "summary") return t("summary");
			return renderRowConfigForm(state, props, t);
		}
		/**
		 * The Settings panel page: a segmented tab bar (the shape shipped Settings
		 * pages use) with one tab per loaded row — the core row plus every served tool
		 * row — and the active row's form below. Unloaded rows get no tab. Tabs keep
		 * their own RowConfigForm, so a draft survives switching tabs, and the
		 * arrow/Home/End keys move the selection.
		 */
		function RowSettingsTabs(props) {
			// Unique DOM ids per mounted tab container (Settings and a Plugins-side
			// section can coexist); React 19's useId keeps them stable across renders.
			const rawInstanceId = typeof React.useId === "function" ? String(React.useId()) : "";
			const safeInstanceId = rawInstanceId.replace(/[^A-Za-z0-9_-]/g, "");
			const idPrefix = safeInstanceId === "" ? "dshwmb" : `dshwmb-${safeInstanceId}`;
			const t = textOf(props);
			if (typeof props?.useRowForm !== "function") return h("p", { className: "dshwmb-hint" }, t("summary"));
			const state = props.useRowForm((snapshot) => snapshot);
			const tabs = Array.isArray(state?.tabs) ? state.tabs : [];
			const activeId = state?.activeId ?? tabs[0]?.id;
			if (tabs.length === 0) return h("div", { className: "dshwmb-settings-tabs" }, h("p", { className: "dshwmb-hint", role: "status" }, t("settings.tabsEmpty")));
			const onKeyDown = (event) => {
				if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
				const current = tabs.findIndex((tab) => tab.id === activeId);
				if (current < 0 || tabs.length === 0) return;
				event.preventDefault();
				const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (current + (["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : -1) + tabs.length) % tabs.length;
				const next = tabs[nextIndex];
				if (next === undefined) return;
				props.selectTab?.(next.id);
				if (typeof document !== "undefined") {
					const button = document.getElementById(`${idPrefix}-tab-${next.id}`);
					if (button !== null && typeof button.focus === "function") button.focus();
				}
			};
			return h(
				"div",
				{ className: "dshwmb-settings-tabs" },
				h(
					"div",
					{ className: "dshwmb-segments", role: "tablist", "aria-label": t("settings.tabs"), onKeyDown },
					...tabs.map((tab) =>
						h(
							"button",
							{
								key: tab.id,
								type: "button",
								role: "tab",
								id: `${idPrefix}-tab-${tab.id}`,
								"aria-controls": tab.id === activeId ? `${idPrefix}-tabpanel-${tab.id}` : undefined,
								"aria-selected": tab.id === activeId,
								"data-active": tab.id === activeId ? "" : undefined,
								tabIndex: tab.id === activeId ? 0 : -1,
								className: "dshwmb-segment",
								onClick: () => props.selectTab?.(tab.id),
							},
							t(tab.labelKey),
						),
					),
				),
				h(
					"div",
					{
						className: "dshwmb-tabpanel",
						role: "tabpanel",
						id: `${idPrefix}-tabpanel-${activeId ?? "none"}`,
						"aria-labelledby": activeId === undefined ? undefined : `${idPrefix}-tab-${activeId}`,
					},
					renderRowConfigForm(state, props, t),
				),
			);
		}
		//#endregion

		//#region detail page
		/** The page's localizer, or the English copy when the slot hands none over. */
		function textOf(props) {
			return typeof props?.t === "function" ? props.t : (key) => en[key] ?? key;
		}

		/**
		 * The detail pages this bundle owns: the bundle's own page, and the core
		 * row's page. Every other subject (another package, or one of the tool
		 * rows) renders nothing, which is what the slots expect of a contribution
		 * that has nothing to say about the subject.
		 * @param subject - the page subject the slot renders with.
		 * @returns the owned page's kind, or `undefined` for a foreign subject.
		 */
		function ownedPage(subject) {
			if (subject === null || typeof subject !== "object") return undefined;
			if (subject.kind === "bundle" && subject.pkg?.name === PACKAGE_NAME) return "bundle";
			if (subject.kind === "row" && subject.pkg?.name === PACKAGE_NAME && subject.row?.rowId === CORE_ROW_ID) return "core-row";
			return undefined;
		}

		/** Says which row is which, and what switching the core one off costs. */
		function CoreNote(props) {
			const t = textOf(props);
			if (ownedPage(props?.subject) === undefined) return null;
			return h("section", { className: "dshwmb-note" }, h("p", { className: "dshwmb-hint" }, t("coreNote")));
		}
		//#endregion

		//#region plugin
		/** Required services (cordis fiber inject). */
		const inject = ["slots", "locale", "configForms"];
		/** This plugin's own layout, injected once per document. */
		const CSS = [
			".dshwmb-row{padding:12px 0}",
			".dshwmb-row + .dshwmb-row{border-top:.5px solid var(--dsw-alias-border-l2)}",
			".dshwmb-row:first-child{padding-top:0}",
			".dshwmb-label{margin:0 0 6px;font-size:13px;font-weight:500}",
			".dshwmb-hint{margin:6px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
			".dshwmb-group{margin:16px 0 0;font-size:13px;font-weight:600;line-height:1.5;color:var(--dsw-alias-label-primary)}",
			// Rarely changed row options sit behind a native <details> disclosure, closed by default:
			// the summary reads as a quiet text row, and the chevron turns when the section opens.
			".dshwmb-advanced{margin-top:16px;border-top:.5px solid var(--dsw-alias-border-l2);padding-top:4px}",
			".dshwmb-advanced-summary{display:flex;align-items:center;gap:6px;min-height:32px;padding:6px 0;list-style:none;cursor:pointer;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:20px}",
			".dshwmb-advanced-summary::-webkit-details-marker{display:none}",
			".dshwmb-advanced-summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,var(--dsw-alias-state-business-primary));outline-offset:2px;border-radius:var(--dsw-radius-sm)}",
			".dshwmb-advanced-chevron{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:none;color:var(--dsw-alias-label-tertiary);font-size:12px;transition:transform .12s}",
			".dshwmb-advanced[open] .dshwmb-advanced-chevron{transform:rotate(90deg)}",
			".dshwmb-advanced-meta{font-size:12px;line-height:18px;font-weight:400;color:var(--dsw-alias-label-tertiary)}",
			".dshwmb-advanced-body{display:flex;flex-direction:column;padding-top:2px}",
			".dshwmb-note{margin:14px 0 0}",
			// The Settings page tab bar follows the shipped segmented-tabs look (web-ui-settings / SegmentGroup):
			// a rounded track with a raised active pill, uppercase-free 13px labels, and keyboard focus ring.
			".dshwmb-settings-tabs{display:flex;flex-direction:column;gap:16px;min-width:0}",
			".dshwmb-segments{box-sizing:border-box;corner-shape:round;background:var(--dsw-alias-interactive-bg-hover,color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent));border-radius:10px;flex-wrap:nowrap;align-items:center;gap:2px;max-width:100%;padding:3px;display:inline-flex;position:relative;align-self:flex-start;overflow-x:auto;scrollbar-width:thin}",
			".dshwmb-segment{box-sizing:border-box;appearance:none;corner-shape:round;color:var(--dsw-alias-label-secondary);font:inherit;white-space:nowrap;cursor:pointer;background:0 0;border:0;border-radius:7px;justify-content:center;align-items:center;margin:0;padding:3px 12px;font-size:13px;font-weight:500;line-height:20px;transition:color .12s,background-color .12s;display:inline-flex;flex:0 0 auto}",
			".dshwmb-segment:hover:not([data-active]){color:var(--dsw-alias-label-primary)}",
			".dshwmb-segment[data-active]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:var(--dsw-elevation-soft,0 0 0 .5px #00000024,0 2px 6px #00000014)}",
				"body[data-ds-dark-theme] .dshwmb-segment[data-active]{background:color-mix(in srgb,var(--dsw-alias-label-primary) 20%,var(--dsw-alias-bg-layer-2,#2b2b2b));box-shadow:0 0 0 .5px color-mix(in srgb,var(--dsw-alias-label-primary) 22%,transparent)}",
			".dshwmb-segment:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,var(--dsw-alias-state-business-primary));outline-offset:1px}",
			".dshwmb-tabpanel{min-width:0}",
			".dshwmb-tool{flex-direction:column;display:flex}",
			".dshwmb-tool-leading{flex-shrink:0}",
			".dshwmb-tool-title{font-weight:400}",
			".dshwmb-tool-sep{background:var(--dsw-alias-label-caption);border-radius:1px;flex:none;width:2px;height:2px;margin:0 8px}",
			".dshwmb-tool-summary{text-overflow:ellipsis;white-space:nowrap;min-width:0;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px));flex:auto;overflow:hidden}",
			".dshwmb-tool-summary[data-error]{color:var(--dsw-alias-state-error-primary)}",
			".dshwmb-tool-summary[data-stopped]{color:var(--dsw-alias-state-warn-label)}",
			".dshwmb-tool-exit{white-space:nowrap;flex:none;align-items:center;gap:5px;margin-left:8px;padding:1px 8px;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:17px;font-weight:500;display:inline-flex;align-self:center}",
			".dshwmb-tool-exit-dot{background:var(--dsw-alias-state-error-primary);border-radius:50%;flex:none;width:4px;height:4px;corner-shape:round}",
			".dshwmb-tool-body{flex-direction:column;display:flex}",
			".dshwmb-tool-io{display:grid;grid-template-columns:max-content minmax(0,1fr);column-gap:14px;margin:4px 0 4px 4px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-markdown-code-block);font:var(--dsw-font-markdown-code-block-small)}",
			".dshwmb-tool-terminal{--dsl-terminal-font:var(--dsw-font-markdown-code-block-small);--dsl-terminal-line-height:18px;--dsl-terminal-output-max-height:224px;--dsl-terminal-command-whitespace:pre-wrap;margin:4px 0 4px 4px;border:.5px solid var(--dsw-alias-border-l1)}",
			".dshwmb-tool-iosection{display:grid;grid-column:1/-1;grid-template-columns:subgrid;align-items:baseline;padding:12px 16px;max-height:150px;overflow-y:auto}",
			".dshwmb-tool-iosection::-webkit-scrollbar-thumb{border:2px solid transparent;background-clip:padding-box;border-radius:var(--dsw-radius-sm)}",
			".dshwmb-tool-iosection::-webkit-scrollbar-track{margin:6px 0}",
			".dshwmb-tool-iolabel{color:var(--dsw-alias-label-caption);align-self:start;position:sticky;top:0}",
			".dshwmb-tool-iodivider{grid-column:1/-1;height:.5px;background:var(--dsw-alias-border-l2)}",
			".dshwmb-tool-iotext{min-width:0;overflow-wrap:anywhere;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-secondary)}",
			".dshwmb-tool-iotext[data-error]{color:var(--dsw-alias-state-error-primary)}",
			".dshwmb-tool-inspect{display:inline-flex;align-self:flex-start;align-items:center;gap:4px;margin:4px 0 2px 4px;padding:2px 8px;border:.5px solid var(--dsw-alias-border-l3);border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;cursor:pointer;opacity:0;transition:opacity 100ms ease}",
			".dshwmb-tool-inspect:focus-visible{opacity:1;outline:none;box-shadow:0 0 0 var(--dsw-focus-ring-width,2px) var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}",
			"@media (hover:hover){[data-inspect-scope]:hover .dshwmb-tool-inspect{opacity:1}.dshwmb-tool-inspect:hover{background:var(--dsw-alias-interactive-bg-hover-solid);color:var(--dsw-alias-label-primary)}}",
			"@media (hover:none){.dshwmb-tool-inspect{opacity:1}}",
			".dshwmb-tool-visuallyhidden{clip:rect(0 0 0 0);white-space:nowrap;width:1px;height:1px;position:absolute;overflow:hidden}",
			".dshwmb-term-panel{margin:0 6px 6px;--dsl-terminal-command-whitespace:pre-wrap;--dsl-terminal-line-whitespace:pre-wrap;--dsl-terminal-output-max-height:288px}",
			".dshwmb-term-panel .dshwmb-term-panel-block{--dsl-terminal-gutter:12px;--dsl-terminal-font:var(--dsw-font-markdown-code-block-small);--dsl-terminal-line-height:18px;margin:0;border:.5px solid var(--dsw-alias-border-l1)}",
			".dshwmb-term-panel-error{margin:0 8px 6px;color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere}",
			"@media (prefers-reduced-motion:reduce){.dshwmb-tool-inspect{transition:none}}",
			// A faithful copy of the platform approval card (padding/border/background/strip/body/actions).
			".dshwmb-ap-root{display:flex;flex-direction:column;align-items:center;padding:8px calc(var(--dsh-composer-side-clearance) + 16px) 12px}",
			".dshwmb-ap-card{overflow:hidden;width:100%;max-width:var(--dsh-chat-content-width);border:1px solid var(--dsw-alias-state-warn-secondary);border-radius:var(--dsw-radius-xl);background:var(--dsw-specific-input-major);box-shadow:var(--dsw-shadow-lv2);--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}",
			".dshwmb-ap-strip{display:flex;align-items:center;gap:8px;padding:10px 16px;background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-primary);font-size:13px;line-height:18px}",
			".dshwmb-ap-body{display:flex;flex-direction:column;gap:6px;box-sizing:border-box;max-height:var(--dsh-composer-text-max-height);overflow-y:auto;padding:12px 16px 0}",
			".dshwmb-ap-heading{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px}",
			".dshwmb-ap-headline{color:var(--dsw-alias-label-primary);font-size:15px;font-weight:500;line-height:24px}",
			".dshwmb-ap-description{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}",
			".dshwmb-ap-command{color:var(--dsw-alias-label-tertiary);font-family:var(--ds-font-family-code);font-size:13px;line-height:20px;word-break:break-all}",
			".dshwmb-ap-settled{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}",
			".dshwmb-ap-action-row{display:flex;align-items:center;justify-content:space-between;gap:10px 16px;flex-wrap:wrap;padding:14px 16px}",
			".dshwmb-ap-remember{flex:1 1 200px;min-width:0;align-items:flex-start;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}",
			".dshwmb-ap-remember > :first-child{margin-top:2px}",
			".dshwmb-ap-remember > :last-child{min-width:0;overflow-wrap:anywhere}",
			".dshwmb-ap-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;flex-shrink:0;margin-left:auto}",
			"@media (hover:hover){.dshwmb-ap-reject:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary);--dsh-button-outline-color:transparent}}",
			".dshwmb-ap-error{color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px;padding:0 16px 12px}",
			".dshwmb-hosts{display:flex;flex-direction:column;gap:10px}",
			".dshwmb-host-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}",
			".dshwmb-host-head .dshwmb-label{margin:0}",
			".dshwmb-host-empty{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}",
			".dshwmb-host-clear{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap;font-size:12px;line-height:18px}",
			".dshwmb-host-clear-hint{color:var(--dsw-alias-label-tertiary);max-width:46ch}",
			".dshwmb-host-intro{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}",
			".dshwmb-host-flow{margin-top:-6px}",
			".dshwmb-host-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}",
			".dshwmb-host-card{margin:0;padding:12px 14px;display:flex;flex-direction:column;gap:16px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill);overflow:hidden}",
			".dshwmb-host-card-editing{padding:14px 16px;border-color:transparent;background:var(--dsw-alias-bg-module-platform)}",
			".dshwmb-host-rowhead{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;padding:0;min-height:28px}",
			".dshwmb-host-heading{display:flex;gap:6px;align-items:center;min-width:0;flex-wrap:wrap}",
			".dshwmb-host-summary{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:1 1 120px}",
			".dshwmb-host-badge{white-space:nowrap;max-width:160px;overflow:hidden;text-overflow:ellipsis}",
			".dshwmb-host-alias-font{font-family:var(--ds-font-family-code,monospace)}",
			".dshwmb-host-alias{font-family:var(--ds-font-family-code,monospace);font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover);border-radius:var(--dsw-radius-xs);padding:0 4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:160px}",
			".dshwmb-host-default{font-size:11px;font-weight:600;color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l4);border-radius:999px;padding:0 6px;white-space:nowrap}",
			".dshwmb-host-summary-error{color:var(--dsw-alias-state-error-primary);font-size:11px;white-space:nowrap}",
			".dshwmb-host-legend-actions{display:flex;gap:4px;align-items:center;margin-left:auto;flex:none}",
			".dshwmb-host-legend-actions [data-action='remove']:not(:disabled){color:var(--dsw-alias-state-error-primary)}",
			"@media (hover:hover){.dshwmb-host-legend-actions [data-action='remove']:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}}",
			".dshwmb-host-editor{display:flex;flex-direction:column;gap:14px;padding:0;border-top:none}",
			// The optional settings are a bottom disclosure, like the platform's
			// provider editor: a hairline, chevron heading, then the hidden body.
			".dshwmb-host-fold{display:flex;flex-direction:column;gap:12px;padding-top:12px;border-top:.5px solid var(--dsw-alias-border-l2)}",
			".dshwmb-host-fold-head{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-height:28px}",
			".dshwmb-host-fold-toggle{display:inline-flex;align-items:center;gap:2px;margin-left:-4px;padding:2px 4px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;font-weight:500;cursor:pointer}",
			".dshwmb-host-fold-toggle:focus-visible{outline:none;box-shadow:0 0 0 var(--dsw-focus-ring-width,2px) var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}",
			"@media (hover:hover){.dshwmb-host-fold-toggle:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}",
			".dshwmb-host-fold-meta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
			".dshwmb-host-fold-chevron{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:none}",
			".dshwmb-host-fold-body{display:flex;flex-direction:column;gap:12px}",
			".dshwmb-host-fold-body[hidden]{display:none}",
			".dshwmb-host-editor-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px 12px;padding-top:12px;border-top:.5px solid var(--dsw-alias-border-l2)}",
			".dshwmb-host-cancel-note{flex:1 1 200px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}",
			".dshwmb-host-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:start;gap:12px 16px;margin-top:0}",
			".dshwmb-host-field{display:flex;flex-direction:column;gap:4px;min-width:0}",
			".dshwmb-host-field-wide{grid-column:1/-1}",
			".dshwmb-host-field label,.dshwmb-host-flag label{color:var(--dsw-alias-label-secondary);font-size:13px;font-weight:500;line-height:18px;white-space:nowrap}",
			".dshwmb-host-hint{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;overflow-wrap:anywhere}",
			".dshwmb-host-field input,.dshwmb-host-field select,.dshwmb-host-field textarea{box-sizing:border-box;width:100%;min-height:32px;padding:0 8px;border:1px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-size:14px;line-height:20px}",
			".dshwmb-host-field textarea{min-height:56px;padding:6px 8px;resize:vertical}",
			".dshwmb-host-code{font-family:var(--ds-font-family-code,monospace)}",
			".dshwmb-host-field input:focus-visible,.dshwmb-host-field select:focus-visible,.dshwmb-host-field textarea:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 var(--dsw-focus-ring-width,2px) var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}",
			".dshwmb-host-field input[aria-invalid='true'],.dshwmb-host-field select[aria-invalid='true'],.dshwmb-host-field textarea[aria-invalid='true']{border-color:var(--dsw-alias-state-error-primary)}",
			".dshwmb-host-field input:disabled,.dshwmb-host-field select:disabled,.dshwmb-host-field textarea:disabled{opacity:.5}",
			".dshwmb-host-flag{grid-column:1/-1;display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
			".dshwmb-host-flag input{width:16px;height:16px;margin:0;flex:none;accent-color:var(--dsw-alias-state-business-primary)}",
			".dshwmb-host-flag input:focus-visible{outline:none;box-shadow:0 0 0 var(--dsw-focus-ring-width,2px) var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}",
			".dshwmb-host-flag .dshwmb-host-hint{flex:1 1 100%;margin-top:-2px}",
			".dshwmb-host-error{color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px}",
			".dshwmb-host-actions{display:flex;flex-direction:column;gap:12px;align-items:stretch}",
			".dshwmb-host-actions .dshwmb-host-add{box-sizing:border-box;flex:1 1 0;width:100%;min-width:180px;height:44px;min-height:44px;gap:6px;justify-content:center;padding:0 14px;border:1px dashed var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xl);background:transparent;color:var(--dsw-alias-label-primary);font-size:14px;line-height:22px}",
			"@media (hover:hover){.dshwmb-host-actions .dshwmb-host-add:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}",
			".dshwmb-host-test{margin:0;font-size:11px;line-height:16px}",
			".dshwmb-host-test-ok{color:var(--dsw-alias-label-secondary)}",
			".dshwmb-host-test-failed{color:var(--dsw-alias-state-error-primary)}",
			".dshwmb-host-test-warning{color:var(--dsw-alias-state-warn-primary)}",
			".dshwmb-host-delete-body{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}",
			".dshwmb-host-delete{display:flex;flex-direction:column;gap:10px;padding:12px 16px}",
			".dshwmb-host-delete-title{margin:0;font-size:14px;font-weight:500;line-height:20px}",
			".dshwmb-host-delete-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:4px}",
			"@media (max-width:560px){.dshwmb-host-grid{grid-template-columns:minmax(0,1fr)}}",
			"@media (pointer:coarse){.dshwmb-host-field input,.dshwmb-host-field select,.dshwmb-host-field textarea{font-size:16px}}",
		].join("");
		//#region session authorization card (conversation.composer chain entry)
		/**
		 * Whether a pending interaction is an SSH host authorization this card owns.
		 *
		 * The composer is a CHAIN: returning null lets the next entry (the platform's
		 * shared approval composer at priority 1) claim the request, so this matcher
		 * must be strict — a settled request, another tool's approval, or a non-approval
		 * interaction all fall through.
		 * @param pending - the composer chain's `pendingInteraction`.
		 * @returns the pending approval when this card owns it, else null.
		 */
		function sshApprovalMatch(pending) {
			if (typeof pending !== "object" || pending === null) return null;
			if (pending.kind !== "approval") return null;
			if (typeof pending.answer !== "function") return null;
			if (!APPROVAL_GATED_TOOL_NAMES.includes(pending.toolName)) return null;
			if (pending.answerable === false) return null;
			return pending;
		}
		/**
		 * The human sentence a pending approval carries, in the reader's language when
		 * the host can resolve it. `displayReason` is a localized record (`{en, zh, …}`),
		 * with a plain sentence tolerated; `reason` is the asker's fallback copy.
		 * Pure, so the audit renders it without a renderer.
		 * @param pending - the pending approval.
		 * @param resolver - optional locale resolver from the slot's inject.
		 * @returns the sentence to show, or "".
		 */
		function sshApprovalReason(pending, resolver) {
			const display = pending?.displayReason;
			if (display !== undefined && typeof resolver === "function") {
				try {
					const text = resolver(display);
					if (typeof text === "string" && text !== "") return text;
				}
				catch {
					// A resolver from an older host must not cost the card its sentence.
				}
			}
			if (typeof display === "string" && display !== "") return display;
			if (typeof display === "object" && display !== null) {
				if (typeof display.en === "string" && display.en !== "") return display.en;
				for (const value of Object.values(display)) if (typeof value === "string" && value !== "") return value;
			}
			return typeof pending?.reason === "string" ? pending.reason : "";
		}
		/**
		 * The SSH authorization flow: the platform approval card's root/card/strip/body
		 * structure, with Reject, one primary Allow whose label follows the Remember
		 * checkbox, and no navigation or new RPC: the buttons answer the pending
		 * interaction. `Remember for this session` records the scope (once or session)
		 * before sending `allowed-once`; a synchronous throw from `answer` still
		 * reaches the failure path (buttons come back + alert). Keep this component
		 * mounted for the lifetime of ONE pending request; KeyedSshApprovalCard supplies
		 * that identity below.
		 * @param props - the slot props: `matched` is the pending approval.
		 */
		function SshApprovalCard(props) {
			const pending = props?.matched;
			const t = textOf(props);
			const [submitting, setSubmitting] = React.useState(false);
			const [settled, setSettled] = React.useState(false);
			const [failed, setFailed] = React.useState(false);
			// The platform approval card's remember toggle: off means the allow answers once only.
			const [remembered, setRemembered] = React.useState(false);
			// The platform card's waiting latch: a rapid second click never answers twice.
			const waiting = React.useRef(false);
			// The platform card's IME guards: a composing keystroke is not a decision.
			const composing = React.useRef(false);
			const compositionEnded = React.useRef(false);
			// Settled means the request itself is over (answered here, or the platform
			// withdrew it). A failed submit is NOT settled: the call is still pending and
			// the buttons must come back so the human can try again.
			const settledNow = settled === true || pending?.answerable === false;
			const canAnswer = typeof pending === "object" && pending !== null && typeof pending.answer === "function" && settledNow === false;
			const reason = sshApprovalReason(pending, props?.resolver);
			const title = reason === "" ? t("sshApproval.title") : reason;
			const approvalCallId = typeof pending?.callId === "string" ? pending.callId : "";
			// Mirror the route bound: a call id is usable only as a 1..256-char string.
			const callIdMissing = approvalCallId === "" || approvalCallId.length > 256;
			const markedCallId = React.useRef(undefined);
			const disabled = submitting === true || canAnswer === false;
			// The allow action needs the call id: the scope it declares is what the gate
			// reads. Without it the card disables it rather than silently grant something
			// narrower/different than the label says.
			const allowDisabled = disabled || callIdMissing;
			const markScope = typeof props.markApprovalScope === "function" ? props.markApprovalScope : markHostApprovalScope;
			const clearScope = typeof props.clearApprovalScope === "function" ? props.clearApprovalScope : clearHostApprovalScope;
			/**
			 * Failure path shared by every action: buttons come back, the alert shows, and a
			 * scope mark written for THIS attempt is cleared so it cannot leak into a later
			 * answer. The pending approval itself is untouched.
			 */
			const failNow = () => {
				waiting.current = false;
				const marked = markedCallId.current;
				markedCallId.current = undefined;
				if (marked !== undefined) {
					try {
						void Promise.resolve(clearScope(marked)).catch(() => {});
					}
					catch { /* best effort: the primary failure is already shown */ }
				}
				setFailed(true);
				setSubmitting(false);
			};
			/** Send one outcome; the caller has already taken the waiting latch. */
			const deliver = (outcome) => {
				// The call is made synchronously (the caller may rely on that), but a
				// SYNCHRONOUS throw must still land in the failure path: otherwise
				// `setSubmitting(true)` is never undone and the card deadlocks.
				let result;
				try {
					result = pending.answer(outcome);
				}
				catch {
					failNow();
					return;
				}
				Promise.resolve(result).then(
					() => setSettled(true),
					failNow,
				);
			};
			/** Reject needs no scope mark: the gate refuses without caching anything. */
			const answer = (outcome) => {
				if (canAnswer === false || submitting === true || waiting.current === true) return;
				waiting.current = true;
				setSubmitting(true);
				setFailed(false);
				deliver(outcome);
			};
			/**
			 * Mark the chosen scope FIRST, then answer only after the mark succeeded. An
			 * `allowed-once` answer is cached by the gate only when the mark says `session`;
			 * a failed mark must leave the approval pending (never answer it).
			 */
			const answerWithScope = async (scope, outcome) => {
				if (canAnswer === false || submitting === true || waiting.current === true) return;
				if (callIdMissing === true) {
					waiting.current = true;
					setSubmitting(true);
					failNow();
					return;
				}
				waiting.current = true;
				setSubmitting(true);
				setFailed(false);
				try {
					await markScope(approvalCallId, scope);
					markedCallId.current = approvalCallId;
				}
				catch {
					failNow();
					return;
				}
				if (typeof pending?.answer !== "function" || pending?.answerable === false) {
					failNow();
					return;
				}
				deliver(outcome);
			};
			const allowOnce = () => answerWithScope("once", "allowed-once");
			const allowSession = () => answerWithScope("session", "allowed-once");
			// One primary Allow action; the remember checkbox decides its scope.
			const currentAllow = remembered === true ? allowSession : allowOnce;
			/** The platform card's keyboard contract: Enter applies the current Allow scope, Escape rejects. */
			const onKeyDown = (event) => {
				if (event?.defaultPrevented === true) return;
				if (typeof document !== "undefined" && event?.currentTarget !== undefined && event.currentTarget?.contains?.(document.activeElement) !== true) return;
				const target = event?.target;
				if (typeof target?.closest === "function" && target.closest("input, textarea, select, [contenteditable=\"true\"], [contenteditable=\"\"]") !== null) return;
				if (event?.key !== "Enter" && event?.key !== "Escape") return;
				if (event.key === "Enter" && typeof target?.closest === "function" && target.closest("button, a[href], [role=\"button\"]") !== null) return;
				if (event?.ctrlKey === true || event?.metaKey === true || event?.altKey === true || event?.shiftKey === true) return;
				event?.preventDefault?.();
				event?.stopPropagation?.();
				if (event?.repeat === true || composing.current === true || compositionEnded.current === true || event?.nativeEvent?.isComposing === true || event?.keyCode === 229) return;
				if (event.key === "Enter") {
					void currentAllow();
					return;
				}
				answer("rejected");
			};
			const Button = primitives.Button;
			const StateDot = primitives.StateDot;
			const Checkbox = primitives.Checkbox;
			return h("div", {
				className: "dshwmb-ap-root",
				"data-approval-key": typeof pending?.key === "string" ? pending.key : undefined,
				"aria-busy": submitting === true,
				onKeyDown,
				onKeyUpCapture: () => { compositionEnded.current = false; },
				onCompositionStartCapture: () => { composing.current = true; },
				onCompositionEndCapture: () => { composing.current = false; compositionEnded.current = true; },
			},
				h("div", { className: "dshwmb-ap-card" },
					h("div", { className: "dshwmb-ap-strip" },
						StateDot === undefined ? null : h(StateDot, { state: submitting === true ? "ongoing" : "warning" }),
						t("sshApproval.waiting")),
					h("div", { className: "dshwmb-ap-body", tabIndex: 0, role: "group", "aria-label": t("sshApproval.detailAria"), "data-approval-scroll": "" },
						h("div", { className: "dshwmb-ap-heading" }, h("div", { className: "dshwmb-ap-headline" }, title)),
						h("p", { className: "dshwmb-ap-description" }, t("sshApproval.scope")),
						settledNow ? h("p", { className: "dshwmb-ap-settled" }, t("sshApproval.settled")) : null),
					h("div", { className: "dshwmb-ap-action-row" },
						h(Checkbox, {
							key: "remember",
							className: "dshwmb-ap-remember",
							checked: remembered === true,
							disabled,
							label: t("sshApproval.remember"),
							onChange: (value) => setRemembered(value === true),
						}),
						h("div", { className: "dshwmb-ap-actions" },
							h(Button, { key: "reject", variant: "outline", className: "dshwmb-ap-reject", disabled, onClick: () => answer("rejected") }, t("sshApproval.reject")),
							h(Button, { key: "allow", variant: "primary", disabled: allowDisabled, title: callIdMissing ? t("sshApproval.oneShotNeedsCall") : undefined, onClick: () => { void currentAllow(); } }, remembered === true ? t("sshApproval.allowSession") : t("sshApproval.allowOnce"))))),
								settledNow === false && failed === true ? h("div", { className: "dshwmb-ap-error", role: "alert" }, t("sshApproval.failed")) : null);
		}
		/**
		 * Mount the approval flow for ONE pending request. React keeps component state
		 * across renders of the same element type; the platform can replace a session's
		 * visible pending interaction without unmounting this composer slot. A shifted
		 * request must not inherit the previous one's submitting/settled/remembered
		 * state. Keying by the request's own key (the platform's value, falling back to
		 * its call id) makes React remount the flow when the request changes while it
		 * stays mounted for ordinary updates to the same request (e.g. answerable:false).
		 */
		function KeyedSshApprovalCard(props) {
			const pending = props?.matched;
			const requestKey = typeof pending?.key === "string" && pending.key !== ""
				? pending.key
				: typeof pending?.callId === "string" && pending.callId !== ""
					? "call:" + pending.callId
					: "ssh-approval";
			return h(SshApprovalCard, { ...props, key: requestKey });
		}
		//#endregion
		/** The style tag's platform name (client-only edit), `<owner id>/<file>` as the presets tag theirs. */
		const STYLE_ID = `${PACKAGE_NAME}/client.js`;
		/**
		 * Install the stylesheet once per document, tagged so the module system can
		 * reclaim it (`data-plugin`) and named the way the platform's own injectors
		 * name theirs (`data-plugin-css`).
		 * @returns the disposer removing the tag **this** call installed, if it did;
		 * the caller registers it so unloading the plugin takes its style with it.
		 * A host that serves no document — or no `head` to append to — gets no
		 * stylesheet and no exception: this runs inside an effect, so a throw here
		 * would take both Configure pages and the core-row label down with it.
		 */
		function installStyles() {
			if (typeof document === "undefined" || document.head === undefined || document.head === null) return () => {};
			// A tag left by an earlier load is HMR's normal state. Replace it rather than
			// adopting it: the new module's CSS must win, and the old disposer (which still
			// points at the detached tag) must not be able to remove the new sheet.
			const existing = document.querySelector(`style[data-plugin='${PACKAGE_NAME}']`);
			if (existing !== null) existing.remove();
			const tag = document.createElement("style");
			tag.dataset.plugin = PACKAGE_NAME;
			tag.dataset.pluginCss = STYLE_ID;
			tag.textContent = CSS;
			document.head.appendChild(tag);
			return () => {
				tag.remove();
			};
		}
		/**
		 * One session endpoint over the Host's `/win-mb` prefix route, with the legacy
		 * Connection-RPC channel as the fallback.
		 *
		 * The fallback is deliberately narrow: it applies only when the route is ABSENT
		 * (404/405) or the request never reached the Host (fetch threw). Every other HTTP
		 * failure surfaces with its status — retrying a 400 over RPC would hide the reason
		 * in a channel that cannot report it. A 2xx without a JSON body is an error too.
		 * @param fetchImpl - the deployment's fetch (injected so the decision is testable).
		 * @param connection - the injected connection, for the legacy channel.
		 * @param endpoint - `sessions.list`, `sessions.tail`, `sessions.clear` or `sessions.stop`.
		 * @param payload - the JSON body.
		 * @returns the parsed result envelope.
		 */
		async function callSessionEndpoint(fetchImpl, connection, endpoint, payload) {
			let response;
			try {
				response = await fetchImpl(`/win-mb/${endpoint}`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(payload ?? {}),
				});
			} catch {
				return connection.rpc.call('/win-mb', endpoint, payload);
			}
			if (response.status === 404 || response.status === 405)
				return connection.rpc.call('/win-mb', endpoint, payload);
			const contentType = response.headers.get('content-type') ?? '';
			if (!response.ok) {
				let detail = `the session request failed with HTTP ${response.status}`;
				if (contentType.includes('application/json')) {
					try {
						const body = await response.json();
						if (typeof body?.error?.message === 'string' && body.error.message !== '') detail = body.error.message;
					} catch { /* keep the status sentence */ }
				}
				throw new Error(detail);
			}
			if (contentType.includes('application/json')) return await response.json();
			throw new Error(`the session request returned HTTP ${response.status} without a JSON answer`);
		}
		/** The Session panel activity id this plugin owns. */
		const TERMINAL_ACTIVITY_ID = PACKAGE_NAME + ":terminal-sessions";
		/** A closed panel polls this rarely enough to stay quiet, often enough to notice a new session. */
		const TERMINAL_ACTIVITY_POLL_MS = 2000;
		/** An expanded running session reads its retained tail at the same cadence the old popover used. */
		const TERMINAL_TAIL_POLL_MS = 1500;
		/** A synthetic row that keeps a list/stop failure visible in the session panel. */
		const TERMINAL_ACTIVITY_ERROR_ID = "__terminal_activity_error__";

		/** The structured reason a retained session ended, with the neutral fallback the host uses. */
		function terminalEndReason(session) {
			return typeof session?.endedReason === "string" ? session.endedReason : "ended";
		}

		/** The row's one-line title: its optional name, else its cwd, else its shell. */
		function terminalSessionText(session) {
			if (typeof session?.name === "string" && session.name !== "") return session.name;
			if (typeof session?.cwd === "string" && session.cwd !== "") return session.cwd;
			if (typeof session?.shell === "string" && session.shell !== "") return session.shell;
			return String(session?.sessionId ?? "");
		}

		/** Activity status: a running session is live, a non-zero exit or transport loss failed, a stopped/idle end was canceled, and a closed one is inactive. */
		function terminalActivityStatus(session) {
			if (session?.status === "running") return "running";
			const reason = terminalEndReason(session);
			// Windows ends a terminated PTY with exit code 1. The host's ending
			// reason is the truth about why it ended: an intentional stop, close or
			// cancellation is not a failed command merely because that code is 1.
			if (reason === "transport" || reason === "startup") return "failed";
			if (reason === "stopped" || reason === "idle" || reason === "cancelled") return "canceled";
			if (reason === "closed" || reason === "disposed") return "inactive";
			if (typeof session?.exitCode === "number" && session.exitCode !== 0) return "failed";
			return "done";
		}

		/** The status word: the ending, not just exited-or-not. */
		function terminalActivityStatusText(session, t) {
			if (session?.status === "running") return t("terminal.panel.statusRunning");
			const reason = terminalEndReason(session);
			if (reason === "stopped") return t("terminal.panel.statusStopped");
			if (reason === "idle") return t("terminal.panel.statusIdle");
			if (reason === "cancelled") return t("terminal.panel.statusCancelled");
			if (reason === "transport") return t("terminal.panel.statusTransport");
			if (reason === "closed" || reason === "disposed") return t("terminal.panel.statusClosed");
			if (reason === "startup") return t("terminal.panel.statusStartup");
			if (typeof session?.exitCode === "number" && session.exitCode !== 0) {
				return fill(t("terminal.panel.statusExitCode"), { code: String(session.exitCode) });
			}
			return t("terminal.panel.statusExited");
		}

		/**
		 * Map the host's session rows onto Session panel activity items.
		 * @param sessions - the sessions.list value for this conversation.
		 * @param t - the namespace-bound translator.
		 * @param stopFor - optional, stable per-session callback factory (the panel does the two-press confirm itself).
		 */
		function terminalActivityItems(sessions, t, stopFor) {
			const rows = Array.isArray(sessions) ? sessions : [];
			return rows.filter((session) => session !== null && typeof session === "object" && session.sessionId !== undefined).map((session) => {
				const running = session.status === "running";
				const id = String(session.sessionId);
				const text = terminalSessionText(session);
				const description = [];
				if (typeof session.shell === "string" && session.shell !== "" && session.shell !== text) description.push(session.shell);
				if (typeof session.cwd === "string" && session.cwd !== "" && session.cwd !== text) description.push(session.cwd);
				const when = running ? session.startedAt : session.lastActiveAt;
				return {
					id,
					status: terminalActivityStatus(session),
					text,
					time: typeof when === "number" && Number.isFinite(when) ? when : undefined,
					weight: running ? undefined : 0,
					action: { kind: "expand" },
					onStop: running && typeof stopFor === "function" ? stopFor(id) : undefined,
					details: { title: text, statusText: terminalActivityStatusText(session, t), description },
					// Extra display facts for the expanded body; the activity row ignores them.
					cwd: session.cwd,
					shell: session.shell,
					name: session.name,
				};
			});
		}

		/** Compare the activity arrays we publish so a quiet 2 s poll does not notify the panel. */
		function sameTerminalActivityItems(left, right) {
			if (left === right) return true;
			if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
			for (let index = 0; index < left.length; index += 1) {
				const a = left[index];
				const b = right[index];
				if (a.id !== b.id || a.status !== b.status || a.text !== b.text || a.time !== b.time || a.weight !== b.weight) return false;
				if (a.onStop !== b.onStop) return false;
				if ((a.action?.kind ?? "") !== (b.action?.kind ?? "")) return false;
				const ad = a.details;
				const bd = b.details;
				if ((ad?.title ?? "") !== (bd?.title ?? "") || (ad?.statusText ?? "") !== (bd?.statusText ?? "")) return false;
				const al = ad?.description ?? [];
				const bl = bd?.description ?? [];
				if (al.length !== bl.length || al.some((line, at) => line !== bl[at])) return false;
			}
			return true;
		}

		/**
		 * The per-session observable behind our session-panel activity. It starts polling
		 * on the first subscriber (the platform's activity hub) and stops on the last
		 * unsubscribe. Snapshots keep their identity between equal polls; stop callbacks
		 * are cached per session because the hub treats a new function as a changed item.
		 */
		function createTerminalActivityFeed(connection, t) {
			const entries = new Map();

			function ensure(sessionId) {
				const key = String(sessionId ?? "");
				let entry = entries.get(key);
				if (entry !== undefined) return entry;
				entry = { key, sessions: [], error: "", snapshot: [], listeners: new Set(), stopHandlers: new Map(), timer: undefined, loading: false, loadingPromise: undefined };
				entries.set(key, entry);
				return entry;
			}

			function publish(entry) {
				let next = terminalActivityItems(entry.sessions, t, (id) => stopHandler(entry, id));
				if (entry.error !== "") next = [{ id: TERMINAL_ACTIVITY_ERROR_ID, status: "failed", text: entry.error }, ...next];
				if (sameTerminalActivityItems(entry.snapshot, next)) return;
				entry.snapshot = next;
				for (const listener of Array.from(entry.listeners)) {
					try { listener(); } catch { /* one observer must not break the poll */ }
				}
			}

			async function fetchSessions(sessionId) {
				const ownerKey = typeof sessionId === "string" && sessionId !== "" ? sessionId : undefined;
				const result = await callSessionEndpoint(fetch, connection, "sessions.list", ownerKey === undefined ? {} : { ownerKey });
				if (result?.ok === false) throw new Error(String(result?.error?.message ?? "the session list failed"));
				return Array.isArray(result?.value?.sessions) ? result.value.sessions : [];
			}

			async function refresh(entry, force = false) {
				// A successful stop that coincides with an in-flight list read must not
				// return the stale snapshot: wait for that read, then take one fresh
				// snapshot. Ordinary timer ticks still coalesce and never queue up.
				if (entry.loading) {
					if (!force) return;
					await entry.loadingPromise;
					return refresh(entry, true);
				}
				entry.loading = true;
				entry.loadingPromise = (async () => {
					try {
						entry.sessions = await fetchSessions(entry.key);
						entry.error = "";
					} catch (failure) {
						entry.error = String(failure?.message ?? failure);
					}
				})();
				try {
					await entry.loadingPromise;
				} finally {
					entry.loading = false;
					entry.loadingPromise = undefined;
					publish(entry);
				}
			}

			function stopHandler(entry, sessionId) {
				let handler = entry.stopHandlers.get(sessionId);
				if (handler !== undefined) return handler;
				handler = async () => {
					try {
						const result = await callSessionEndpoint(fetch, connection, "sessions.stop", { sessionId });
						if (result?.ok === false) throw new Error(String(result?.error?.message ?? "the session did not stop"));
						entry.error = "";
						await refresh(entry, true);
						return true;
					} catch (failure) {
						entry.error = String(failure?.message ?? failure);
						publish(entry);
						return false;
					}
				};
				entry.stopHandlers.set(sessionId, handler);
				return handler;
			}

			function startPolling(entry) {
				if (entry.timer !== undefined) return;
				void refresh(entry);
				entry.timer = setInterval(() => { void refresh(entry); }, TERMINAL_ACTIVITY_POLL_MS);
			}

			function stopPolling(entry) {
				if (entry.timer === undefined) return;
				clearInterval(entry.timer);
				entry.timer = undefined;
			}

			function subscribe(sessionId, listener) {
				const entry = ensure(sessionId);
				if (typeof listener !== "function") return () => {};
				entry.listeners.add(listener);
				if (entry.listeners.size === 1) startPolling(entry);
				return () => {
					if (!entry.listeners.delete(listener)) return;
					if (entry.listeners.size === 0) stopPolling(entry);
				};
			}

			return {
				observe: (sessionId) => ({
					getSnapshot: () => ensure(sessionId).snapshot,
					subscribe: (listener) => subscribe(sessionId, listener),
				}),
				getSnapshot: (sessionId) => ensure(sessionId).snapshot,
				subscribe,
				dispose: () => {
					for (const entry of entries.values()) {
						stopPolling(entry);
						entry.listeners.clear();
					}
					entries.clear();
				},
			};
		}

		/** The terminal activity's 16px section glyph; the platform icon when present, a >_ prompt mark otherwise. */
		function TerminalActivityIcon() {
			const Icon = primitives.IconTerminalOutlineRegular ?? primitives.IconTerminalOutlineMedium;
			if (Icon !== undefined && Icon !== null) return h(Icon, { size: 16 });
			return h("svg", {
				width: 16,
				height: 16,
				viewBox: "0 0 16 16",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.2,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": "true",
			},
				h("path", { d: "M3.5 4.5 7 8l-3.5 3.5" }),
				h("path", { d: "M8.5 11.5h4" }));
		}

		/**
		 * The expanded body of one terminal session activity: the retained tail in the
		 * platform's own TerminalBlock. A running session re-reads its tail every 1.5 s;
		 * a settled one is read once, including the final read caused by the status flip.
		 */
		function TerminalActivityContent({ t, connection, sessionId, itemId, feed }) {
			const initialSnapshot = feed !== undefined && feed !== null && typeof feed.getSnapshot === "function" ? feed.getSnapshot(sessionId) : [];
			const [snapshot, setSnapshot] = React.useState(initialSnapshot);
			const [tail, setTail] = React.useState("");
			const [error, setError] = React.useState("");
			React.useEffect(() => {
				if (feed === undefined || feed === null || typeof feed.subscribe !== "function") return undefined;
				const update = () => setSnapshot(feed.getSnapshot(sessionId));
				update();
				return feed.subscribe(sessionId, update);
			}, [feed, sessionId]);
			const item = Array.isArray(snapshot) ? snapshot.find((entry) => entry.id === itemId) : undefined;
			const running = item?.status === "running";
			React.useEffect(() => {
				if (connection === undefined || connection === null) return undefined;
				let cancelled = false;
				let timer;
				let busy = false;
				const read = () => {
					if (busy) return;
					busy = true;
					void (async () => {
						try {
							const result = await callSessionEndpoint(fetch, connection, "sessions.tail", { sessionId: itemId });
							if (cancelled) return;
							if (result?.ok === false) throw new Error(String(result?.error?.message ?? "the session output could not be read"));
							const text = String(result?.value?.tail?.output ?? "");
							setTail(text);
							setError("");
						} catch (failure) {
							if (!cancelled) setError(String(failure?.message ?? failure));
						} finally {
							busy = false;
						}
					})();
				};
				read();
				if (running) timer = setInterval(read, TERMINAL_TAIL_POLL_MS);
				return () => {
					cancelled = true;
					if (timer !== undefined) clearInterval(timer);
				};
			}, [connection, itemId, running]);
			if (item === undefined) return null;
			const command = typeof item.name === "string" && item.name !== ""
				? item.name
				: (typeof item.shell === "string" && item.shell !== "" ? item.shell : (item.text || t("terminal.panel.label")));
			return h("div", { className: "dshwmb-term-panel", "data-terminal-session": itemId },
				h(primitives.TerminalBlock, {
					command,
					cwd: typeof item.cwd === "string" && item.cwd !== "" ? item.cwd : undefined,
					output: tail,
					running,
					maxLines: Infinity,
					copyText: command,
					runStateDot: false,
					className: "dshwmb-term-panel-block",
					labels: terminalLabels(t),
				}),
				error !== "" ? h("p", { className: "dshwmb-term-panel-error", role: "alert" }, error) : null);
		}

		/**
		 * Give each tool row its Configure page on the Plugins page, while the host
		 * serves that row's settings namespace.
		 * @param ctx - the browser plugin context.
		 */
		function apply(ctx) {
			/**
			 * Run one contribution and keep the rest. Activation happens during web boot, where a
			 * throw that escapes is reported as `web boot: N entries did not activate` and the shell
			 * shows its crash dialog — and inside `apply` it would silently drop every contribution
			 * registered after the throwing one (the row pages come first, the bundle card and the
			 * labels last). So each contribution is isolated; the outer guard stays as the last
			 * resort for a failure in this helper itself.
			 */
			const safely = (what, run) => {
				try {
					run();
				} catch (error) {
					ctx?.logger?.warn?.(`dsh-win-multi-bash: ${what} failed: ${error?.message ?? error}`);
				}
			};
			safely("dictionaries", () => ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-win-multi-bash: dictionaries"));
			safely("stylesheet", () => ctx.effect(() => installStyles(), "dsh-win-multi-bash: stylesheet"));
			safely("terminal session panel", () => {
				let connection;
				try {
					connection = ctx.get?.("connection");
				} catch {
					connection = undefined;
				}
				if (typeof connection?.rpc?.call !== "function") return;
				if (typeof ctx.slots?.inject !== "function" || typeof ctx.slots?.register !== "function") return;
				let t = (key) => key;
				try {
					if (typeof ctx.locale?.bind === "function") t = ctx.locale.bind(NS);
				} catch {
					// Keep the plain-key fallback: the panel stays readable without a translator.
				}
				const feed = createTerminalActivityFeed(connection, t);
				ctx.effect(() => () => feed.dispose(), "dsh-win-multi-bash: terminal activity feed");
				ctx.slots.inject("conversation.session.panel.activity.icon", () =>
					ctx.slots.register(
						{ name: "conversation.session.panel.activity.icon", key: TERMINAL_ACTIVITY_ID },
						TerminalActivityIcon,
					));
				ctx.slots.inject("conversation.session.panel.activity.item.content", () =>
					ctx.slots.register(
						{
							name: "conversation.session.panel.activity.item.content",
							key: TERMINAL_ACTIVITY_ID,
							locale: NS,
							inject: () => ({ connection, feed }),
						},
						TerminalActivityContent,
					));
				// The activity service is optional: a shell without the session panel
				// simply never calls this callback, while the slots above stay dormant
				// (no activity items means their components never mount).
				if (typeof ctx.inject === "function") {
					ctx.inject(["sessionPanelActivities"], (scope) => {
						scope.effect(
							() => scope.sessionPanelActivities.register({
								id: TERMINAL_ACTIVITY_ID,
								// After background jobs (300) and before computer use (400).
								order: 350,
								title: () => t("terminal.panel.label"),
								observe: (sessionId) => feed.observe(sessionId),
							}),
							"dsh-win-multi-bash: terminal activity",
						);
					});
				}
			});
			// THE SSH AUTHORIZATION CARD. A conversation.composer CHAIN entry at priority 0:
			// it claims only this bundle's own pending host authorizations and returns null
			// for everything else, so the platform's shared approval composer (priority 1)
			// keeps the standard card. Answering goes through the pending request's own
			// answer(), i.e. the host's existing session-grant path: no new RPC.
			safely("ssh approval card", () => {
				if (typeof ctx.slots?.inject !== "function" || typeof ctx.slots?.register !== "function") return;
				ctx.effect(
					() => ctx.slots.inject("conversation.composer", () => ctx.slots.register(
						{
							name: "conversation.composer",
							priority: 0,
							select: (props) => sshApprovalMatch(props?.pendingInteraction),
							locale: NS,
							inject: () => ({
								resolver: (text) => (typeof ctx.locale?.resolveText === "function" ? ctx.locale.resolveText(text) : undefined),
							}),
						},
						KeyedSshApprovalCard,
					)),
					"dsh-win-multi-bash: ssh approval card",
				);
			});
			const rowForms = new Map();
			for (const row of ROWS)
				safely(`${row.rowId} page`, () => {
					const form = new RowConfigForm(ctx.configForms.get(row.rowId), row);
					rowForms.set(row.rowId, form);
					ctx.effect(() => () => form.dispose(), `dsh-win-multi-bash: ${row.rowId} form`);
					ctx.effect(
						() =>
							ctx.configForms.whileServed([row.rowId], () =>
								ctx.slots.inject("plugins.row.config", () =>
									ctx.slots.register(
										{
											name: "plugins.row.config",
											key: rowKey(row.rowId),
											locale: NS,
											inject: () => form.inject(),
										},
										RowConfigCard,
									),
								),
							),
						`dsh-win-multi-bash: ${row.rowId} page`,
					);
				});
			// THE CONVERSATION ROWS. A call of ours should read like the platform's own shell
			// card rather than the generic `Tool call · <name>` row. The platform dispatches every
			// atomic call through the keyed `tool.call.toolview` seat BY WIRE NAME and a registered
			// row REPLACES the generic one — that seat is the documented extension point for the
			// package that owns the tool, and it is where the platform's own first-party rows live.
			// All or nothing: without the primitives the card is built from, the platform's own
			// generic row (today's behaviour) stays instead of a half-drawn one.
			safely("conversation rows", () => {
				// `undefined` OR `null`: a deployment that exposes a null member would pass an
			// undefined-only test and then render `h(null, …)`, which is exactly the "half-drawn
			// card" the all-or-nothing rule exists to prevent.
			const missing = CARD_PRIMITIVES.filter((name) => primitives[name] === undefined || primitives[name] === null);
				if (missing.length > 0) {
					ctx?.logger?.warn?.("dsh-win-multi-bash: tool rows not registered; missing primitives: " + missing.join(", "));
					return;
				}
				for (const toolName of [...SHELL_TOOL_NAMES, TERMINAL_TOOL_NAME, SSH_SCP_TOOL_NAME])
					ctx.effect(
						() =>
							ctx.slots.inject("tool.call.toolview", () =>
								ctx.slots.register({ name: "tool.call.toolview", key: toolName, locale: NS }, ToolCard),
							),
						`dsh-win-multi-bash: ${toolName} conversation row`,
					);

			});
			// THE CORE-ROW FORM. It is offered in two places, both labelled and backed by the
			// same RowConfigForm: the bundle's own page on the Plugins page (`plugins.bundle.config`
			// under both keys a deployment may ask that seat with — the package name and the core
			// row id), and its own Settings panel page (`settings.section`) so the deployment
			// switches are reachable from Settings too. `settings.section` requires an explicit
			// localized `label`; omitting it is what once rendered an unlabelled nav entry.
			safely("the core-row card", () => {
				const coreForm = new RowConfigForm(ctx.configForms.get(CORE_ROW_ID), CORE_ROW);
				ctx.effect(() => () => coreForm.dispose(), "dsh-win-multi-bash: " + CORE_ROW_ID + " form");
				// REGISTERED UNCONDITIONALLY, like the badge and the note — those two are the only
				// contributions measured to render here. The `whileServed` gate these cards used to
				// carry was the difference: this deployment never serves the core row's settings
				// namespace, so a gated registration simply never happened and the page kept showing
				// its empty strip. An unresolvable scope degrades inside the card instead.
				for (const seat of [
					["plugins.bundle.config", CORE_ROW_ID],
					["plugins.bundle.config", PACKAGE_NAME],
				]) {
					ctx.effect(
						() =>
							ctx.slots.inject(seat[0], () =>
								ctx.slots.register(
									{ name: seat[0], key: seat[1], locale: NS, inject: () => coreForm.inject() },
									RowConfigCard,
								),
							),
						`dsh-win-multi-bash: ${seat[0]} ${seat[1]}`
					);
				}
				// The Settings panel page: a segmented tab bar with the core row and every tool
				// row, each tab rendering that row's own RowConfigForm (the same instances the
				// Plugins-page cards use). The Settings shell renders every `settings.section`
				// entry in its navigation and draws the active one through `settings.section.view`.
				const tabsModel = new RowTabsModel([
					{ id: CORE_ROW_ID, labelKey: ROW_TAB_LABEL_KEYS[CORE_ROW_ID], form: coreForm },
					...ROWS.flatMap((row) => {
						const form = rowForms.get(row.rowId);
						return form === undefined
							? []
							: [{ id: row.rowId, labelKey: ROW_TAB_LABEL_KEYS[row.rowId] ?? row.rowId, form }];
					}),
				]);
				ctx.effect(() => () => tabsModel.dispose(), "dsh-win-multi-bash: settings tabs");
				ctx.effect(
					() =>
						ctx.slots.inject("settings.section", () =>
							ctx.slots.register(
								{
									name: "settings.section",
									id: "win-mb-bash",
									order: 30,
									label: () =>
										typeof ctx.locale?.bind === "function"
											? ctx.locale.bind(NS)("settings.nav")
										: en["settings.nav"],
									locale: NS,
									inject: () => tabsModel.inject(),
								},
								RowSettingsTabs,
							),
						),
					"dsh-win-multi-bash: settings.section",
				);
			});
			// The bundle's own page and the core row's page are the same subject to a
			// reader: say which row has to stay on and what its switch costs.
			for (const [slotName, component] of [
				["plugins.detail.section", CoreNote],
			]) {
				safely(slotName, () =>
					ctx.effect(
						() =>
							ctx.slots.inject(slotName, () =>
								ctx.slots.register({ name: slotName, id: `${PACKAGE_NAME}:core`, order: 100, locale: NS }, component),
							),
						`dsh-win-multi-bash: ${slotName}`,
					),
				);
			}
		}
		//#endregion

		/** The client entry exports the platform plugin triple, and nothing else. */
		exports.name = PACKAGE_NAME;
		/**
		 * The exported `apply` never throws. Activation happens during web boot, where an
		 * exception is reported as `web boot: N entries did not activate` and the shell
		 * shows its crash dialog — a far worse outcome than a card that did not appear.
		 * Every failure is logged; the rest of the UI keeps working.
		 */
		exports.apply = (ctx) => {
			try {
				apply(ctx);
			} catch (error) {
				ctx?.logger?.warn?.("dsh-win-multi-bash: client apply failed: " + (error?.message ?? error));
			}
		};
		exports.inject = inject;
		/** Private helpers the test seam hands over; they are never exported. */
		const __internals = () => ({ NS, APPROVAL_GATED_TOOL_NAMES, sshApprovalMatch, sshApprovalReason, SshApprovalCard, KeyedSshApprovalCard, HOST_FIELDS, blankHostRow, hostRowsFrom, hostObjectFromRow, hostObjectsFrom, hostDraftFrom, hostRowErrors, hostsValueProblem, HostsEditor, testHostConnection, markHostApprovalScope, clearHostApprovalScope, callSessionEndpoint, terminalActivityItems, terminalActivityStatusText, TerminalActivityContent, createTerminalActivityFeed, TERMINAL_ACTIVITY_ID, ROWS, CORE_ROW, CORE_ROW_ID, rowKey, at, has, coerce, sameValue, plannedOp, planOps, ROW_TAB_LABEL_KEYS, ROW_FIELD_LAYOUT, rowFieldLayout, RowTabsModel, RowConfigForm, RowConfigCard, renderRowFieldGroup, renderRowConfigForm, RowSettingsTabs, CoreNote, ownedPage, installStyles, PACKAGE_NAME, STYLE_ID, en, zh, SHELL_TOOL_NAMES, TERMINAL_TOOL_NAME, SSH_SCP_TOOL_NAME, CARD_PRIMITIVES, ToolCard, toolCardBody, toolCardIo, terminalBody, terminalLabels, cardTitle, shellCard, shellExitLabel, shellStatus, displayCwd, normalizeSegments, recordedAbsoluteCwd, fill, UNSETTLED_NOTICE, cardSummary, cardState, cardOutput, cardInput, parseCardArgs, firstLine, CSS });
		/**
		 * Test-only seam, never an export and never built in production: the helpers
		 * are constructed only when the audit installs the hook. The name is
		 * package-private (the platform owns the __DSH_ prefix), and a throwing hook
		 * must not take the page down.
		 */
		if (typeof globalThis.__dshWinMbClientTest__ === "function") {
			try {
				globalThis.__dshWinMbClientTest__(__internals());
			} catch {
				/* a test seam is not worth a failed boot */
			}
		}
		return module.exports;
	},
});

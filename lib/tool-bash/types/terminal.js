/**
 * The model-facing `terminal` tool: one persistent PTY session per call series,
 * with the shell taken from the dialect registry.
 *
 * **Why one row and not one per dialect.** The other tools here are per-dialect
 * because a command is a per-call thing. A session is a host-level resource: one
 * registry, one session cap, one idle reaper, one `list`. Splitting that per
 * shell would either duplicate the registry or make `list` a lie. So the row is
 * single and its backend is still the registry — the `shell` argument enumerates
 * exactly the dialects that declare `terminal`, and each executor supplies its
 * own interactive argv (`terminalArgv()`), so adding a dialect adds a session
 * backend without touching this file.
 *
 * **What the session gives the model.** The shell is a real interactive bash
 * (`bash.exe -i`, or `wsl.exe -- bash -i`), so `cd`, `export`, `alias`, shell
 * functions and background jobs survive between calls — the whole point, and
 * something the one-shot command tools deliberately cannot do.
 *
 * **Honest boundaries, stated here because they are contract, not caveats.**
 *  - A PTY session cannot be wrapped by the file sandbox (the windows-acl runner
 *    cannot start MSYS bash at all on this host, and the terminal primitive is a
 *    different provider call than `spawn`), so a session runs UNCONFINED. Every
 *    `open` reports the two facts FLAT — `sandboxMode`, `unconfined: true` — because a
 *    session result is not one command's sandbox verdict. A deployment can set
 *    the row's `allowUnconfined: false` so an open first asks the host's
 *    approval service before it may start; only a one-shot allow starts the
 *    session and anything else fails closed without spawning. Every shipped
 *    backend is LOCAL; remote work belongs to `ssh_shell`/`ssh_scp`,
 *    whose calls are approval-gated and carry no persistent PTY. A session result
 *    therefore has no remote branch at all.
 *  - `quiet` is output silence, not completion (a tty echoes input within
 *    milliseconds, so silence starts before the command has printed anything).
 *    The wait reason says which fact was observed.
 *  - Sessions are process-local: they do not survive a `dsh` restart. They are
 *    also NOT registered in `ctx.jobs` — `job_kill` cannot reach one; `close` is
 *    the only way to end a session, and the idle reaper is the backstop.
 * @module dsh-win-multi-bash/tool-bash/terminal
 */
import z from '@deepseek-ai/schemastery';
import { randomUUID } from 'node:crypto';
import { isAbsolute, resolve as resolvePath } from 'node:path';
import { defineTool, TOOL_ABORTED } from '@deepseek-ai/dsh-tools';
import { createUserMessage, HarnessError } from '@deepseek-ai/dsh-llm';
import { ownExecutor } from './backend.js';
import { PACKAGE_NAME, dialectById, terminalBackends } from './registry.js';
import { resolveSessionWorkdir, toNativeWorkdir } from './factory.js';
import { createRouteAdmission } from '../../web-route-admission.js';
import {
	createTerminalSessions,
	DEFAULT_COLS,
	DEFAULT_IDLE_MS,
	DEFAULT_QUIET_NOTICE_MS,
	DEFAULT_MAX_BUFFER_BYTES,
	DEFAULT_MAX_SESSIONS,
	DEFAULT_MAX_SESSIONS_TOTAL,
	DEFAULT_MAX_WAIT_MS,
	DEFAULT_QUIET_MS,
	DEFAULT_ROWS,
	DEFAULT_STARTUP_WAIT_MS,
	DEFAULT_WAIT_MS,
	TERMINAL_SIGNALS,
} from '../../terminal-session.js';

/** The dialects that can host a session, in registry order. */
const BACKENDS = terminalBackends();

/**
 * Clip one untrusted fact before it is shown in the standard DSH approval card.
 * Control, format and line-separator characters become spaces, and the
 * recognized ASCII, curly and full-width double-quote marks become apostrophes
 * so a directory or model-provided session name cannot close the quoted field
 * it was put in. Values are clipped by Unicode code point so a long emoji never
 * leaves half a surrogate pair behind. The
 * prompt is a safety explanation, not a log: 240 characters is already far
 * more than the real paths this plugin sees.
 * @param {unknown} value - the reported shell label, directory or session name.
 * @param {number} limit - longest fact text to show, in Unicode code points.
 * @returns {string} one safe line for the approval text.
 */
const APPROVAL_CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const APPROVAL_QUOTE = /["“”„‟«»＂]/g;
function approvalFact(value, limit = 240) {
	const raw = typeof value === "string" ? value : "";
	const flat = Array.from(raw, (ch) => APPROVAL_CONTROL.test(ch) ? " " : ch).join("")
		.replace(APPROVAL_QUOTE, "'")
		.replace(/\s+/gu, " ")
		.trim();
	const points = Array.from(flat);
	return points.length > limit ? points.slice(0, limit - 1).join("") + "…" : flat;
}

/**
 * Wording for the approval request that precedes an unconfined PTY session.
 * Kept free of the DSH client dictionary so the same text works in a headless
 * deployment: the approval service resolves displayReason by locale itself.
 * @param {{shell: string, cwd: string, name?: string}} details - what will open.
 * @returns {{reason: string, displayReason: {en: string, zh: string}}} the request text.
 */
export function terminalApprovalText({ shell, cwd, name }) {
	const backend = BACKENDS.find((entry) => entry.toolName === shell);
	const shellEn = approvalFact(backend?.label?.en ?? shell);
	const shellZh = approvalFact(backend?.label?.zh ?? shell);
	const cwdText = approvalFact(cwd);
	const nameText = approvalFact(name ?? "");
	const namedEn = nameText === "" ? "" : "; session name: “" + nameText + "”";
	const namedZh = nameText === "" ? "" : "；会话名称：“" + nameText + "”";
	const reason = "terminal open asks to run an unconfined " + shellEn + " PTY session in “" + cwdText + "”" + namedEn + ". Approval applies to this open only; the session and its later commands run with the account's permissions outside the DSH file sandbox until it ends.";
	const en = "Allow terminal to open an unconfined PTY session? Shell: " + shellEn + "; directory: “" + cwdText + "”" + namedEn + ". A PTY cannot be file-sandboxed. After you approve, this session and its later commands run with your account's permissions outside the DSH file sandbox until the session ends. This approval covers this open only: later commands in the same session do not ask again; each new open asks again.";
	const zh = "允许 terminal 打开未包裹的 PTY 会话？Shell：" + shellZh + "；目录：“" + cwdText + "”" + namedZh + "。PTY 无法由文件沙箱包裹。批准后，此会话及其后续命令将以当前账号权限在 DSH 文件沙箱之外运行，直到会话结束。本次批准只适用于这一次 open：同一会话中的后续命令不再询问；之后每个新会话仍会重新询问。";
	return { reason, displayReason: { en, zh } };
}

/** The same cancellation shape the terminal row throws for an aborted wait. */
function terminalAbortError() {
	const aborted = new HarnessError("tool call aborted", TOOL_ABORTED);
	aborted.name = "AbortError";
	return aborted;
}

/**
 * Ask the deployment's DSH approval service before this open runs an
 * unconfined PTY session. The service is optional and probed at call time: a
 * deployment without one still loads the terminal row, and an
 * allowUnconfined: false open fails closed before anything is spawned.
 *
 * Only allowed-once authorizes THIS open. There is no plugin-side memory:
 * each later open asks again. Every other answer — rejected, cancelled,
 * unavailable, an exception or an unknown value — refuses and starts nothing.
 * The caller has already validated the shell name and numeric options and
 * resolved the cwd. The session-capacity checks in sessions.open(), and
 * failures while spawning, still happen after approval.
 * @param {object} ctx - the row's context (get reads the optional approval service).
 * @param {object} exec - the tool execution, carrying agent, callId and signal.
 * @param {{shell: string, cwd: string, name?: string}} details - what will open.
 * @returns {Promise<void>} resolves only when this open was approved.
 */
export async function requestTerminalOpenApproval(ctx, exec, details) {
	let approval;
	try { approval = ctx.get?.("approval"); } catch { approval = undefined; }
	if (approval === undefined) {
		try { approval = ctx.approval; } catch { approval = undefined; }
	}
	if (typeof approval?.request !== "function") {
		throw new Error("terminal: refusing to open an unconfined PTY session because terminal.allowUnconfined is false and this deployment has no approval service. No session was started. Set terminal.allowUnconfined to true on this row only with the user's consent, or enable an approval answerer.");
	}
	if (exec.agent === undefined) {
		throw new Error("terminal: cannot request approval to open an unconfined PTY session because this call has no agent for the approval service. No session was started.");
	}
	let outcome;
	try {
		outcome = await approval.request({
			agent: exec.agent,
			toolName: "terminal",
			...(exec.callId === undefined ? {} : { callId: exec.callId }),
			...terminalApprovalText(details),
			signal: exec.signal,
		});
	} catch (error) {
		if (exec.signal?.aborted) throw terminalAbortError();
		const detail = (error instanceof Error ? error.message : String(error)).trim();
		const message = detail.replace(/[.!?…\s]+$/u, "") || "unknown error";
		throw new Error("terminal: the approval request for an unconfined PTY session failed: " + message + ". No session was started.");
	}
	if (exec.signal?.aborted) throw terminalAbortError();
	if (outcome === "allowed-once") return;
	if (outcome === "rejected") {
		throw new Error("terminal: the approval request for opening an unconfined PTY session was rejected. No session was started. Do not retry without the user's consent.");
	}
	if (outcome === "cancelled") {
		throw new Error("terminal: the approval request for opening an unconfined PTY session was cancelled. No session was started.");
	}
	if (outcome === "unavailable") {
		throw new Error("terminal: no approval channel is available to open an unconfined PTY session while terminal.allowUnconfined is false. No session was started.");
	}
	throw new Error("terminal: approval for an unconfined PTY session returned the unexpected outcome " + JSON.stringify(outcome) + ". No session was started.");
}


/**
 * The managed `$DSH_*` facts for one call, or `undefined` when this composition
 * has no `shellEnv` service. Probed rather than injected: the facts are a
 * convenience for the child, never the reason a terminal exists.
 * @param ctx - the row's context.
 * @param exec - the tool-call execution scope the service resolves facts for.
 * @returns the facts, or undefined when the service (or its method) is absent.
 */
function collectDshEnv(ctx, exec) {
	try {
		const service = ctx.get?.('shellEnv');
		return typeof service?.collect === 'function' ? service.collect(exec) : undefined;
	}
	catch {
		return undefined;
	}
}

/**
 * The model-friendly environment overrides dsh's own bash executor applies to
 * every command. Repeated here because this row does not go through
 * `LocalBashExecutor.spawnSpec` (it spawns a PTY through the subprocess seam
 * directly), and a session whose pager blocks on `--More--` would be unusable.
 * `TERM` is deliberately NOT set: the terminal primitive advertises the terminal
 * type it actually allocated, which is more truthful than a hard-coded `dumb`.
 */
const ENV_OVERRIDES = { NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat' };

/** The terminal type this row requests when the provider accepts one. */
const TERMINAL_TYPE = 'xterm-256color';

const backendByName = (toolName) => BACKENDS.find((backend) => backend.toolName === toolName);

/**
 * The session backends as one readable list for the tool description, DERIVED so
 * a dialect that joins the registry joins this sentence too. Every backend is a
 * LOCAL shell; there is no remote-session branch left to name.
 */
const SESSION_SHELLS = BACKENDS.map((backend) => backend.label?.en ?? backend.toolName).join(', ');

/**
 * One pin value out of a shell row's resolved config partition, as a live read.
 * @param partition - the resolved partition (may be undefined before defaults).
 * @param leaf - the declared leaf name.
 * @returns the value when it is a non-empty string, or a declared number/boolean;
 *   `undefined` means "not pinned", so the dialect's own default stands.
 */
function pinValue(partition, leaf) {
	const field = partition?.[leaf];
	const value = typeof field?.get === 'function' ? field.get() : field;
	if (typeof value === 'string') return value.length > 0 ? value : undefined;
	return value;
}

/**
 * The executable settings for a terminal backend, read from the shell's OWN row.
 *
 * That row is the only form that edits these leaves now. We probe the Loader
 * defensively: a unit test or a composition without one falls back to the
 * executor's own discovery/defaults. An active row supplies its live config; a
 * disabled/missing row falls back to whatever its options saved, so a disabled
 * command tool does not make its terminal unusable.
 * @param ctx - this terminal row's context, used only for the Loader probe.
 * @param dialect - the terminal-capable dialect declaration.
 * @returns plain leaf values ready for the dialect executor's own schema.
 */
export function shellRowPins(ctx, dialect) {
	let loader;
	try { loader = ctx?.get?.('loader'); } catch {}
	if (loader === undefined) { try { loader = ctx?.loader; } catch { loader = undefined; } }
	if (loader === undefined || typeof loader.entries !== 'function') return {};
	const rowName = `${PACKAGE_NAME}/${dialect.specifier}`;
	let raw;
	let entries;
	try { entries = [...loader.entries()]; } catch { return {}; }
	for (const entry of entries) {
		if (entry?.options?.name !== rowName) continue;
		const live = entry.fiber?.effectiveConfig?.[dialect.configKey];
		if (live !== undefined) return pinsFromPartition(live, dialect);
		if (raw === undefined) raw = entry.options?.config?.[dialect.configKey];
	}
	return pinsFromPartition(raw, dialect);
}

/**
 * Own one lazily built executor per dialect, serializing first use and pin changes.
 *
 * A bare "read the cache, await the dynamic import, then write the cache" path lets
 * concurrent first opens both miss the cache and build; one fiber is then overwritten
 * and never disposed. Reads and replacements for one dialect therefore run through a
 * single promise queue. The queue clears whether a build succeeds or fails, so a failed
 * import is retried by the next open.
 * @param readPins - reads this dialect's current plain pin values.
 * @param build - builds the executor entry for those pins.
 * @param warn - reports a superseded backend whose disposal failed.
 * @returns get(dialect) and the context disposer for every built backend.
 */
export function createTerminalBackendCache({ readPins, build, warn = () => {} }) {
	const entries = new Map();
	const queues = new Map();
	async function get(dialect) {
		const previous = queues.get(dialect.id) ?? Promise.resolve();
		const task = previous.catch(() => {}).then(async () => {
			const pins = readPins(dialect);
			const pinsKey = JSON.stringify(pins);
			const existing = entries.get(dialect.id);
			if (existing !== undefined && existing.pinsKey === pinsKey) return existing;
			if (existing !== undefined) {
				entries.delete(dialect.id);
				try { await existing.fiber?.dispose?.(); }
				catch (error) { warn(`terminal: disposing the previous ${dialect.id} backend failed: ${String(error?.message ?? error)}`); }
			}
			const built = await build(dialect, pins);
			const entry = { ...built, dialectId: dialect.id, pinsKey };
			entries.set(dialect.id, entry);
			return entry;
		});
		queues.set(dialect.id, task);
		try { return await task; }
		finally { if (queues.get(dialect.id) === task) queues.delete(dialect.id); }
	}
	function disposeAll() {
		for (const entry of entries.values()) {
			try { void entry.fiber?.dispose?.(); }
			catch (error) { warn(`terminal: disposing the ${entry.dialectId} backend failed: ${String(error?.message ?? error)}`); }
		}
		entries.clear();
	}
	return { get, disposeAll };
}

/** Pick only this shell's own form leaves out of its config partition. */
function pinsFromPartition(partition, dialect) {
	const pins = {};
	for (const own of dialect.fields ?? []) {
		const value = pinValue(partition, own.leaf);
		if (value !== undefined) pins[own.leaf] = value;
	}
	return pins;
}

/**
 * The terminal row's schema: ONLY its own knobs. Executable settings (bash
 * location, WSL distro, ...) belong to each shell's own row and are read by
 * `shellRowPins`; declaring them here would create a second source of truth.
 * The volatile projection must stay in lockstep with the browser form field list
 * generated from `terminalRows()`; the audit compares them position by position.
 */
// A terminal row saved by an older UI may still carry local backend pins. The
// six single-host SSH pins from before 0.8.0 may be there too. Both are accepted
// and ignored so existing profiles still load; `apply` warns once with the
// migration. None is volatile, so old copies cannot reappear as editable fields.
const DeprecatedSshPins = z.object({
	sshPath: z.string(),
	sshHost: z.string(),
	sshUser: z.string(),
	sshPort: z.number(),
	acceptNewHostKeys: z.boolean(),
	connectTimeoutMs: z.number(),
}).default({});
const DeprecatedBackendPins = Object.fromEntries(BACKENDS.map((backend) => {
	const declaration = dialectById(backend.dialectId);
	const pins = {};
	for (const own of declaration.fields ?? [])
		pins[own.leaf] = own.kind === 'number' ? z.number() : own.kind === 'boolean' ? z.boolean() : z.string();
	return [backend.configKey, z.object(pins).default({})];
}));

const Config = z.object({
	terminal: z.object({
		defaultShell: z.union(BACKENDS.map((backend) => z.const(backend.toolName))).default(BACKENDS[0].toolName).volatile(),
		maxSessions: z.natural().default(DEFAULT_MAX_SESSIONS).volatile(),
		maxSessionsTotal: z.natural().default(DEFAULT_MAX_SESSIONS_TOTAL).volatile(),
		idleMs: z.natural().default(DEFAULT_IDLE_MS).volatile(),
		quietNoticeMs: z.natural().default(DEFAULT_QUIET_NOTICE_MS).volatile(),
		// Whether automatic notices are allowed at all (state crossings AND endings).
		// Off is the default and is a permission gate: an open can only mute a session
		// further, never opt one back in.
		notices: z.boolean().default(false).volatile(),
		// When true, open runs an unconfined PTY session directly. When false,
		// open requests one-shot approval from the DSH approval service; rejected,
		// cancelled or unavailable approvals fail closed without spawning.
		allowUnconfined: z.boolean().default(true).volatile(),
		rows: z.natural().default(DEFAULT_ROWS).volatile(),
		cols: z.natural().default(DEFAULT_COLS).volatile(),
		maxBufferBytes: z.natural().default(DEFAULT_MAX_BUFFER_BYTES).volatile(),
		waitMs: z.natural().default(DEFAULT_WAIT_MS).volatile(),
		quietMs: z.natural().default(DEFAULT_QUIET_MS).volatile(),
		maxWaitMs: z.natural().default(DEFAULT_MAX_WAIT_MS).volatile(),
	}).default({}),
	...DeprecatedBackendPins,
	sshShell: DeprecatedSshPins,
});

/** Positive-integer knob guard: a stored 0 would divide a wait or a cap into nonsense. */
function positiveKnob(name, value) {
	if (!Number.isFinite(value) || value <= 0 || Math.floor(value) !== value) throw new Error(`terminal: ${name} must be a positive whole number, got ${JSON.stringify(value)}`);
	return value;
}

/**
 * The idle timeout is the one knob where 0 is meaningful: it is how a deployment
 * says "never reclaim on idleness". Everything else keeps the positive guard.
 * @param name - the knob's dotted name, for the refusal.
 * @param value - the stored value.
 * @returns the value, 0 included.
 */
/**
 * A millisecond knob where 0 means "off" (the notice sampling interval).
 * @param name - the knob's dotted name, for the refusal.
 * @param value - the stored value.
 * @param zeroHint - what 0 means, for the refusal.
 * @returns the value, 0 included.
 */
function zeroKnob(name, value, zeroHint) {
	if (!Number.isFinite(value) || value < 0 || Math.floor(value) !== value) throw new Error(`terminal: ${name} must be a whole number of milliseconds or 0 (${zeroHint})`);
	return value;
}

function idleKnob(name, value) {
	if (!Number.isFinite(value) || value < 0 || Math.floor(value) !== value) throw new Error(`terminal: ${name} must be a whole number of milliseconds (0 = never reclaim on idleness), got ${JSON.stringify(value)}`);
	return value;
}

/** Argument validation, by action. Named refusals only — the model reads these. */
function validateArgs(args) {
	const actions = ['open', 'send', 'read', 'signal', 'close', 'list'];
	if (typeof args.action !== 'string' || !actions.includes(args.action)) throw new Error(`terminal: "action" must be one of ${actions.join(', ')}, got ${JSON.stringify(args.action)}`);
	if (args.action !== 'open' && args.action !== 'list') {
		if (typeof args.sessionId !== 'string' || args.sessionId.length === 0) throw new Error(`terminal: "sessionId" is required for action "${args.action}" (it is the id returned by open)`);
	}
	if (args.action === 'send' && (typeof args.text !== 'string' || args.text.length === 0)) throw new Error('terminal: "text" must be a non-empty string for action "send" (append \\n or \\r yourself for Enter)');
	if (args.action === 'signal') {
		if (typeof args.signal !== 'string' || !TERMINAL_SIGNALS.includes(args.signal)) throw new Error(`terminal: "signal" must be one of ${TERMINAL_SIGNALS.join(', ')}, got ${JSON.stringify(args.signal)}`);
	}
	if (args.shell !== undefined && backendByName(args.shell) === undefined) throw new Error(`terminal: unknown shell ${JSON.stringify(args.shell)}; this build offers ${BACKENDS.map((backend) => backend.toolName).join(', ')}`);
	if (args.offset !== undefined && (!Number.isFinite(args.offset) || args.offset < 0)) throw new Error(`terminal: "offset" must be a non-negative byte offset, got ${JSON.stringify(args.offset)}`);
	if (args.shell !== undefined && args.action !== 'open') throw new Error('terminal: "shell" is only meaningful for action "open"');
	if (args.action === 'read') {
		// `waitMs` is the one knob whose meaning differs by action: 0 is legal on read
		// (and is the default) because "do not wait" is a real request, while send and
		// signal require a positive budget. A read wait also accepts no ceiling above
		// the row's maxWaitMs — the row clamps it, so only the sign is checked here.
		// Whole milliseconds, because the wait is a poll budget: 0.5 would be accepted
		// here and then refused by the row's own positive-integer guard with a message
		// about a different knob shape.
		if (args.waitMs !== undefined && (!Number.isInteger(args.waitMs) || args.waitMs < 0)) throw new Error(`terminal: "waitMs" must be a non-negative whole number of milliseconds for action "read" (0 returns immediately), got ${JSON.stringify(args.waitMs)}`);
		if (args.all === true && args.offset !== undefined) throw new Error('terminal: "all" returns the whole retained window, so "offset" has nothing to select; pass one of them');
		if (args.all === true && args.waitMs !== undefined) throw new Error('terminal: "all" reads what is already there, so "waitMs" has nothing to wait for; pass one of them');
	}
	if (args.all !== undefined && args.action !== 'read') throw new Error('terminal: "all" is only meaningful for action "read"');
	if (args.notify !== undefined && typeof args.notify !== 'boolean') throw new Error(`terminal: "notify" must be true or false when given, got ${JSON.stringify(args.notify)}`);
	if (args.notify !== undefined && args.action !== 'open') throw new Error('terminal: "notify" mutes one open session, so it is only meaningful for action "open"');
}

/** The one-line summary each result kind renders to. */
const TRUNCATION_NOTE = '[terminal: the session output buffer overflowed; the oldest output is no longer available]';
const LOSSY_NOTE = '[terminal: this read asked for an offset that had already been dropped, so it returns the whole retained tail]';
const WAIT_NOTES = {
	quiet: '[wait: output went silent — that is NOT proof the command finished; read again or raise waitMs for a long-running command]',
	timeout: '[wait: the wait reached its cap and the session is still running; read again for more]',
	session_exit: '[wait: the session exited; open a new one to continue]',
	idle: '[wait: the provider reported the shell idle]',
	no_output: '[wait: nothing new has arrived since the last read; pass waitMs to block for the next output, or all: true to read the retained window]',
};
/**
 * Render the retained text plus the facts that must not be silently dropped:
 * truncation, a lossy read, and what "the wait ended" actually meant.
 * @param output - the delta text.
 * @param facts - the read outcome.
 * @returns the model-facing text.
 */
function renderOutput(output, facts) {
	const parts = [output];
	if (facts.waitReason !== undefined && WAIT_NOTES[facts.waitReason] !== undefined) parts.push(WAIT_NOTES[facts.waitReason]);
	if (facts.lossy === true) parts.push(LOSSY_NOTE);
	if (facts.truncated === true) parts.push(TRUNCATION_NOTE);
	return parts.join('\n');
}

/** The 64 KiB cap on one session-route request body. */
const SESSION_ROUTE_MAX_BYTES = 65536;

/**
 * The Session header's endpoint dispatcher: `sessions.list`, `sessions.tail`,
 * `sessions.clear` and `sessions.stop` over one small result envelope. The hosts
 * endpoints live on the SSH row (`/win-mb-ssh`), so this module never imports the
 * SSH transport.
 *
 * Errors are VALUES here (`{ ok: false, error }`), never thrown: the HTTP route
 * and the legacy RPC channel both hand this object to their caller unchanged.
 * @param sessions - the terminal session registry.
 * @returns one async endpoint dispatcher.
 */
export function createSessionDispatch(sessions) {
	return async (endpoint, payload) => {
		try {
			if (endpoint === 'sessions.list') {
				const ownerKey = typeof payload?.ownerKey === 'string' && payload.ownerKey !== '' ? payload.ownerKey : undefined;
				return { ok: true, value: { sessions: ownerKey === undefined ? sessions.listAll() : sessions.list(ownerKey) } };
			}
			if (endpoint === 'sessions.tail') {
				const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
				if (sessionId === '') return { ok: false, error: { code: 'terminal/bad-request', message: 'terminal: sessions.tail needs a sessionId', details: {} } };
				return { ok: true, value: { tail: sessions.tail(sessionId) } };
			}
			if (endpoint === 'sessions.clear') {
				const ownerKey = typeof payload?.ownerKey === 'string' && payload.ownerKey !== '' ? payload.ownerKey : undefined;
				return { ok: true, value: { cleared: sessions.clearFinished(ownerKey) } };
			}
			if (endpoint === 'sessions.stop') {
				const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
				if (sessionId === '') return { ok: false, error: { code: 'terminal/bad-request', message: 'terminal: sessions.stop needs a sessionId', details: {} } };
				return { ok: true, value: { stopped: await sessions.stop(sessionId) } };
			}
			return { ok: false, error: { code: 'terminal/unknown-endpoint', message: 'terminal: unknown session endpoint ' + JSON.stringify(endpoint), details: {} } };
		}
		catch (error) {
			return { ok: false, error: { code: 'terminal/failure', message: String(error?.message ?? error), details: {} } };
		}
	};
}

/**
 * The HTTP handler for the plugin's `/win-mb` prefix route.
 *
 * The trust fence is the host's own. The web server admits this required route
 * and hands the admitted peer to the handler, so the fence is already answered;
 * a host that does not admit it is asked through the connection's own admission
 * method, a rejection status is echoed with the same code, and a host with no
 * admission method at all answers 503. Then POST only (405 +
 * `Allow: POST`), a JSON content type (415 otherwise), a 64 KiB body cap and
 * malformed-JSON both 400, and one small endpoint dispatcher. Errors write one
 * JSON result; a handler that already began its response never writes headers
 * again.
 * @param options - the host context (for the admission method), the dispatcher,
 * and an optional byte cap.
 * @returns one async `(req, res, peer?)` handler.
 */
export function createSessionRouteHandler({ hostCtx, dispatch, maxBytes = SESSION_ROUTE_MAX_BYTES }) {
	const badRequest = (res, message) => {
		if (res.headersSent === true) { res.end(); return; }
		res.writeHead(400, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ ok: false, error: { code: 'terminal/bad-request', message: String(message), details: {} } }));
	};
	const admission = createRouteAdmission(hostCtx);
	return async (req, res, peer) => {
		try {
			const rejection = admission(req, peer);
			if (rejection !== undefined) {
				if (res.headersSent !== true) res.writeHead(rejection);
				res.end(rejection === 401 ? 'unauthorized' : rejection === 503 ? 'authentication unavailable' : 'forbidden');
				return;
			}
			if (req.method !== 'POST') {
				if (res.headersSent !== true) res.writeHead(405, { Allow: 'POST' });
				res.end();
				return;
			}
			const contentType = typeof req.headers?.['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : '';
			if (!contentType.includes('application/json')) {
				// 415 is about the body type, not the method: `Allow` belongs to 405 alone.
				if (res.headersSent !== true) res.writeHead(415);
				res.end('unsupported media type');
				return;
			}
			const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
			const prefix = '/win-mb/';
			const endpoint = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : '';
			if (endpoint === '') {
				if (res.headersSent !== true) res.writeHead(404);
				res.end();
				return;
			}
			const chunks = [];
			let size = 0;
			for await (const chunk of req) {
				size += chunk.length;
				if (size > maxBytes) {
					badRequest(res, 'terminal: the session request body exceeds ' + maxBytes + ' bytes');
					return;
				}
				chunks.push(chunk);
			}
			let payload = {};
			if (chunks.length > 0) {
				try {
					payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
				}
				catch (error) {
					badRequest(res, error?.message ?? error);
					return;
				}
			}
			const result = await dispatch(endpoint, payload);
			if (res.headersSent !== true) res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify(result));
		}
		catch (error) {
			badRequest(res, error?.message ?? error);
		}
	};
}

/**
 * Register the `/win-mb` prefix route on one web server.
 *
 * Plain registration: the ONCE-per-apply decision lives in
 * {@link createSessionChannelRegistrar}, because Cordis hands out a NEW proxy on
 * every service access — identity-keyed guards (WeakSet/WeakMap on the proxy)
 * cannot see a repeat, while an apply-local flag can.
 * @param webServer - the injected host web server.
 * @param handler - the route handler.
 * @param warn - the row's warning sink.
 * @returns the disposer, or undefined when the route could not be registered.
 */
export function registerSessionRoute(webServer, handler, warn) {
	if (typeof webServer?.register !== 'function') return undefined;
	let dispose;
	try {
		dispose = webServer.register({ kind: 'prefix', path: '/win-mb', auth: 'required', handler });
	}
	catch (error) {
		warn?.('terminal: registering the session header route failed: ' + String(error?.message ?? error));
		return undefined;
	}
	return () => {
		try {
			if (typeof dispose === 'function') dispose();
		}
		catch (error) {
			warn?.('terminal: disposing the session header route failed: ' + String(error?.message ?? error));
		}
	};
}

/**
 * The channel registration for one apply: a prefix route when the host exposes a
 * web server, the legacy Connection-RPC channel otherwise.
 *
 * The registrar is REPLACE-ON-INJECT. Cordis can hand the callback a different
 * `webServer`/`connection` while the row stays mounted (a provider swap, a
 * reload), and a handler built from an older `hostCtx` would keep answering
 * through the old connection — or the new server would get no route at all.
 * So every inject disposes the live registration first and rebuilds it from the
 * CURRENT hostCtx; a failed rebuild leaves nothing registered, so a later inject
 * can try again. One effect disposer owns the live registration, so unloading
 * the row takes it down (and a repeated inject never leaves two routes live).
 * @param options - the row context (for `effect`/`get`), the dispatcher and the
 * warning sink.
 * @returns one `(hostCtx) => void` registrar.
 */
export function createSessionChannelRegistrar({ ctx, dispatch, warn }) {
	let routeDispose;
	let channelDispose;
	const clearRoute = () => {
		const dispose = routeDispose;
		routeDispose = undefined;
		if (typeof dispose === 'function') dispose();
	};
	const clearChannel = () => {
		const dispose = channelDispose;
		channelDispose = undefined;
		if (typeof dispose === 'function') dispose();
	};
	ctx.effect(() => () => {
		// One teardown for whichever channel is live (a scope swap moves between them).
		clearRoute();
		clearChannel();
	}, 'dsh-win-multi-bash: terminal session channel');
	return (hostCtx) => {
		if (typeof hostCtx?.webServer?.register === 'function') {
			clearRoute();
			clearChannel();
			const dispose = registerSessionRoute(hostCtx.webServer, createSessionRouteHandler({ hostCtx, dispatch }), warn);
			if (typeof dispose === 'function') routeDispose = dispose;
			return;
		}
		let connection;
		try {
			connection = hostCtx?.get?.('connection') ?? hostCtx?.connection ?? ctx.get?.('connection');
		}
		catch {
			connection = undefined;
		}
		if (typeof connection?.rpc?.handle !== 'function') return;
		clearChannel();
		clearRoute();
		const dispose = connection.rpc.handle('/win-mb', (endpoint, payload) => dispatch(endpoint, payload));
		if (typeof dispose === 'function') channelDispose = dispose;
	};
}
const tool = {
	name: 'tool-terminal',
	// `shellEnv` is probed per call, not injected: it only adds the managed
	// `$DSH_*` facts to a session's environment, and a deployment without it
	// must lose the facts rather than the terminal.
	inject: ['tools', 'subprocess', 'sandbox', 'sandboxPolicy'],
	Config,
	async apply(ctx, config = {}) {
		const warn = (message) => ctx.logger?.warn?.(message);
		// One migration warning per row load, and only when an old value is actually
		// present: a fresh install must not see a warning about a backend it never had.
		const legacySsh = config?.sshShell ?? {};
		const legacyPins = ['sshPath', 'sshHost', 'sshUser', 'sshPort', 'acceptNewHostKeys', 'connectTimeoutMs']
			.filter((leaf) => {
				const field = legacySsh?.[leaf];
				const value = typeof field?.get === 'function' ? field.get() : field;
				return value !== undefined && value !== '';
			});
		if (legacyPins.length > 0)
			warn('terminal: this row no longer opens SSH sessions (' + legacyPins.join(', ') + ' on the terminal row is ignored). Configure the host in sshShell.hosts and use ssh_shell; ssh_scp shares the same registry and approval gate.');
		// The old terminal row also kept its own copy of each local shell's executable
		// pins. They are ignored now: the shell's own row is the one place to edit the
		// path/distro, and `shellRowPins` reads that live row for every new session.
		const legacyLocalPins = [];
		for (const backend of BACKENDS) {
			for (const own of dialectById(backend.dialectId).fields ?? []) {
				const field = config?.[backend.configKey]?.[own.leaf];
				const value = typeof field?.get === 'function' ? field.get() : field;
				if (value !== undefined && value !== '') legacyLocalPins.push(`${backend.configKey}.${own.leaf}`);
			}
		}
		if (legacyLocalPins.length > 0)
			warn('terminal: ignoring local shell settings stored on this row (' + legacyLocalPins.join(', ') + '). Set them on that shell\'s own Configure page instead; terminal now reads the same row as the command tool.');
		/**
		 * Deliver one end-of-session notice to the agent that owns the session.
		 *
		 * A PTY can end without a tool call: the shell exits, the idle reaper closes
		 * it, or a human presses Stop in the Session header. The owner learns it
		 * in-session instead of polling. The `agents` service is read from the global
		 * service store (`ctx.get`), because this row does not inject it and Cordis
		 * 4.2 removed the `root` accessor; an agent that is gone, or a lookup that
		 * throws, is not the session's problem.
		 * @param event - { session, view, cause } from the registry.
		 */
		const notifySessionEnded = ({ session, cause, gapMs, bytes }) => {
			let agents;
			try {
				agents = ctx.get?.('agents');
			} catch {
				agents = undefined;
			}
			const owner = agents?.get?.(session.ownerKey);
			if (owner === undefined || owner === null) return;
			const id = JSON.stringify(session.id);
			if (cause === 'quiet' || cause === 'burst') {
				// A state transition, not an ending: these are only worth a turn when the
				// loop is idle. While it runs, the same bytes are already in the next
				// tool result — waking it would spend a turn on what it will read anyway.
				const transition = cause === 'quiet'
					? `terminal: session ${id} (${session.shell}) has printed nothing for ${Math.round(gapMs / 1000)} s and is quiet.`
					: `terminal: session ${id} (${session.shell}) ${bytes > 0 ? `printed ${bytes} bytes after ${Math.round(gapMs / 1000)} s without output` : 'is printing again after a silence'}; read it with action "read".`;
				deliverTransitionNotice(owner, createUserMessage({
					content: [{ type: 'text', text: transition }],
					source: { kind: 'terminal', form: 'notice', summary: `terminal session ${session.shell} changed state` },
				}));
				return;
			}
			const text = cause === 'stopped'
				? `terminal: session ${id} (${session.shell}) was stopped by the user (session header).`
				: cause === 'idle'
					? `terminal: session ${id} (${session.shell}) was closed by the idle reaper after ${session.idleMs} ms without activity.`
					: `terminal: session ${id} (${session.shell}) exited on its own${session.exitCode === undefined ? '' : ` (exit code ${session.exitCode})`}.`;
			const message = createUserMessage({
				content: [{ type: 'text', text }],
				source: { kind: 'terminal', form: 'notice', summary: `terminal session ${session.shell} ended` },
			});
			// A notice never starts a turn: a shell ending while the loop is idle is
			// context the next turn should already carry, not a reason to wake the
			// model and spend a turn on "your terminal exited". `inject` parks the
			// message in the owner's next-turn inbox (and steers it into a running
			// turn), so the conversation learns about the ending when it next runs.
			// A host without `inject` keeps the old wake-up path rather than dropping
			// the notice.
			deliverNotice(owner, message);
		};
		const sessions = createTerminalSessions(ctx, {
			warn: (message) => warn(message),
			notify: notifySessionEnded,
			// The row's master switch, read at announce time so a saved value applies
			// to sessions that are already open.
			noticesEnabled: () => {
				try { return knobs().notices; } catch { return true; }
			},
			samplingMs: () => {
				try { return knobs().quietNoticeMs; } catch { return undefined; }
			},
			isOwnerIdle: (ownerKey) => {
				try {
					const agents = ctx.get?.('agents');
					return agents?.get?.(ownerKey)?.status === 'idle';
				} catch {
					return false;
				}
			},
		});
		// The Session header's data channel. A human surface, not a tool: the panel
		// lists every live session and may stop one, so the reason travels into the
		// tombstone a later model read reports.
		//
		// Current hosts expose a prefix route on the injected web server; older ones
		// get the same endpoints over Connection RPC. The handler itself is a
		// module-level factory so its contract (auth, method, body limit, endpoint
		// dispatch) is tested without booting a web server.
		const dispatch = createSessionDispatch(sessions);
		const registerChannel = createSessionChannelRegistrar({ ctx, dispatch, warn });
		// Timing is the only requirement here: `ctx.inject` waits until both services
		// exist and hands back the scope that exposes `webServer`, which is the scope
		// the route must capture. Probing the row's own ctx instead leaves the route
		// unregistered (that ctx has no webServer property at all).
		try {
			ctx.inject(['webServer', 'connection'], (webCtx) => {
				try {
					registerChannel(webCtx);
				}
				catch (error) {
					warn(`terminal: the session header channel is unavailable: ${String(error?.message ?? error)}`);
				}
			});
		}
		catch (error) {
			warn(`terminal: the session header channel is unavailable: ${String(error?.message ?? error)}`);
		}
		/**
		 * One executor per dialect, built on first use and owned on an isolated `shell` fiber.
		 * Each build is seeded from the values on that shell's OWN Configure page (never a
		 * second copy on this terminal row). The cache re-reads those pins for every open,
		 * serializes first use, and rebuilds once when a path or distro changes. Built through
		 * `ownExecutor` like every other tool row here, so it never contends for the seat.
		 */
		const backends = createTerminalBackendCache({
			readPins: (dialect) => shellRowPins(ctx, dialect),
			build: async (dialect, pins) => {
				const module = await import(new URL(dialect.executor.module, import.meta.url));
				const Executor = module[dialect.executor.export];
				if (typeof Executor !== 'function') throw new Error(`terminal: dialect "${dialect.id}" declares executor ${dialect.executor.module}#${dialect.executor.export}, which is not a constructor`);
				const { executor, fiber } = ownExecutor(ctx, Executor, Executor.Config(pins));
				return { toolName: dialect.toolName, executor, fiber };
			},
			warn,
		});
		ctx.effect(() => () => {
			backends.disposeAll();
			return sessions.dispose();
		});
		/** The current executor for one dialect; a pin change replaces it without a reload. */
		const backendFor = async (toolName) => {
			const declaration = backendByName(toolName);
			if (declaration === undefined) throw new Error(`terminal: shell ${JSON.stringify(toolName)} is not offered by this build`);
			return backends.get(dialectById(declaration.dialectId));
		};
		/**
		 * This row's live knobs, read at use time so a saved value applies at once.
		 * RAW: validation happens where a knob is actually used, because a stored 0
		 * in a geometry knob must not make `list` or `close` fail — an unrelated
		 * action failing is a worse outcome than the one broken knob.
		 */
		const knobs = () => ({
			defaultShell: config.terminal.defaultShell.get(),
			maxSessions: config.terminal.maxSessions.get(),
			maxSessionsTotal: config.terminal.maxSessionsTotal.get(),
			idleMs: config.terminal.idleMs.get(),
			quietNoticeMs: config.terminal.quietNoticeMs.get(),
			notices: config.terminal.notices.get() === true,
			rows: config.terminal.rows.get(),
			cols: config.terminal.cols.get(),
			maxBufferBytes: config.terminal.maxBufferBytes.get(),
			waitMs: config.terminal.waitMs.get(),
			quietMs: config.terminal.quietMs.get(),
			maxWaitMs: config.terminal.maxWaitMs.get(),
			allowUnconfined: config.terminal.allowUnconfined.get() === true,
		});
		/** The wait shape one send/signal needs, validated on use. */
		const waitShape = (limits, requested) => {
			const maxWaitMs = positiveKnob('terminal.maxWaitMs', limits.maxWaitMs);
			const waitMs = requested === undefined ? positiveKnob('terminal.waitMs', limits.waitMs) : Math.min(positiveKnob('waitMs', requested), maxWaitMs);
			return { waitMs, quietMs: positiveKnob('terminal.quietMs', limits.quietMs) };
		};
		/**
		 * Turn the registry's own abort into the cancellation the host expects.
		 *
		 * The session layer is substrate and is tested without `dsh-llm`, so it names the
		 * condition `ABORTED`; this row maps it to the same shape the bash row throws for
		 * an aborted wait, so a cancelled call ends as a cancellation instead of a tool error.
		 * @param work - one registry call that may block on a long wait.
		 * @returns whatever the call returned.
		 */
		const guardAbort = async (work) => {
			try {
				return await work();
			} catch (error) {
				if (error?.code !== 'ABORTED') throw error;
				const aborted = new HarnessError('tool call aborted', TOOL_ABORTED);
				aborted.name = 'AbortError';
				throw aborted;
			}
		};
		/** The calling agent's fence: sessions are reachable only by their opener. */
		const ownerKeyOf = (exec) => exec.agent?.id ?? '';
		ctx.tools.register(defineTool({
			name: 'terminal',
			description: 'Run an interactive PTY session in any shell this plugin registers as a session backend (' + SESSION_SHELLS + ' in this composition). The shell stays alive between calls, so the current directory, exported variables, aliases, functions and background jobs all persist for the session — use this for REPLs, debuggers, interactive prompts or any work that depends on shell state across calls. Actions: open (start a session, returns its id), send (write input, then read the reply), read (read new output without writing; pass waitMs to block for the next output, or all: true to read the retained scrollback), signal (deliver one of ' + TERMINAL_SIGNALS.join('/') + ' to the foreground process; on this platform only SIGINT reaches the shell — SIGTERM and SIGKILL are refused by name instead of silently reaching nothing), close (terminate the session), list (the sessions you own). A wait reason of quiet means the output went SILENT, not that the command finished: read again for a long command. Sessions are process-local (they do not survive a dsh restart), bounded by a session cap, reclaimed after an idle period, and are NOT jobs — end one with action close. A PTY session cannot be file-sandboxed, so it runs unconfined (each open says so); when the row sets allowUnconfined: false, open first requests approval and refuses if it is not granted for this one open.',
			parameters: {
				action: {
					type: 'string',
					enum: ['open', 'send', 'read', 'signal', 'close', 'list'],
					required: true,
					description: 'open: create a session and return its id. send: write input and read the reply. read: read new output without writing (waitMs blocks for the next output; all reads the retained window). signal: signal the foreground process group. close: terminate the session. list: list the sessions you own.',
				},
				sessionId: { type: 'string', description: 'Session id returned by open; required for send/read/signal/close.' },
				shell: { type: 'string', enum: BACKENDS.map((backend) => backend.toolName), description: `Which shell to open (open only). Defaults to this row's defaultShell (currently ${BACKENDS[0].toolName}).` },
				name: { type: 'string', description: 'Optional owner-local label for the session (open only), e.g. "gdb" or "repl".' },
				cwd: { type: 'string', description: 'Working directory for the session (open only). Defaults to the session workspace; a relative path resolves against it.' },
				text: { type: 'string', description: 'With action send: the input to write. No newline is added unless submit is true.' },
				submit: { type: 'boolean', description: 'With action send: append Enter (a carriage return) to the input. Defaults to true.' },
				signal: { type: 'string', enum: TERMINAL_SIGNALS, description: 'With action signal: the signal for the foreground process group (SIGINT is Ctrl+C).' },
				offset: { type: 'number', description: 'With action read: a whole-stream byte offset to read from (the previous result\'s nextOffset). Omit to read output produced since the last read.' },
				waitMs: { type: 'number', description: 'How long to wait for output to settle before returning (send/signal). With action read: how long to wait for NEW output before returning; 0 (the default) returns immediately. The row clamps it to its maxWaitMs.' },
				all: { type: 'boolean', description: 'With action read: return the WHOLE retained output window (the session scrollback) instead of only what arrived since the last read. It does not move the read cursor, and it cannot be combined with offset or waitMs.' },
				idleMs: { type: 'number', description: 'Idle timeout for this session in ms (open only): it is terminated after this long without a send/read/signal. Defaults to the row\'s idleMs, where the row can be set to 0 (never reclaim on idleness).' },
				rows: { type: 'number', description: 'Terminal rows (open, or a resize before a send).' },
				cols: { type: 'number', description: 'Terminal columns (open, or a resize before a send).' },
				notify: { type: 'boolean', description: 'With action open: whether this session sends its automatic notices (a quiet / printing-again state change, and its ending). Omit for no preference. The terminal row\'s "Allow automatic notices" switch is a permission gate, so false mutes this one session while notices are allowed, and true only says it wants them — it cannot turn them on while that switch is off.' },
			},
			output: {
				schema: {
					oneOf: [
						{
							type: 'object',
							additionalProperties: false,
							properties: {
								kind: { type: 'string', required: true, const: 'open' },
								sessionId: { type: 'string', required: true },
								shell: { type: 'string', required: true },
								pid: { type: 'integer', required: true },
								cwd: { type: 'string', required: true },
								sandboxMode: { type: 'string', required: true },
								unconfined: { type: 'boolean', required: true },
								notices: { type: 'boolean', required: true, description: 'Whether this session will actually send automatic notices, after the row switch and this session\'s own answer.' },
								output: { type: 'string', required: true },
								truncated: { type: 'boolean', required: true },
								lossy: { type: 'boolean', required: true },
								nextOffset: { type: 'integer', required: true },
								waitReason: { type: 'string' },
							},
						},
						{
							type: 'object',
							additionalProperties: false,
							properties: {
								kind: { type: 'string', required: true, const: 'session' },
								// Which local shell this session belongs to.
								shell: { type: 'string', required: true },
								output: { type: 'string', required: true },
								truncated: { type: 'boolean', required: true },
								lossy: { type: 'boolean', required: true },
								nextOffset: { type: 'integer', required: true },
								waitReason: { type: 'string' },
								delivered: { type: 'integer' },
							},
						},
						{
							type: 'object',
							additionalProperties: false,
							properties: {
								kind: { type: 'string', required: true, const: 'closed' },
								sessionId: { type: 'string', required: true },
								shell: { type: 'string', required: true },
								exitCode: { required: true, oneOf: [{ type: 'integer' }, { type: 'null' }] },
								signal: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
								output: { type: 'string', required: true },
								truncated: { type: 'boolean', required: true },
							},
						},
						{
							type: 'object',
							additionalProperties: false,
							properties: {
								kind: { type: 'string', required: true, const: 'list' },
								sessions: {
									type: 'array',
									items: {
										type: 'object',
										additionalProperties: false,
										properties: {
											sessionId: { type: 'string', required: true },
											shell: { type: 'string', required: true },
											status: { type: 'string', required: true },
											pid: { type: 'integer', required: true },
											cwd: { type: 'string', required: true },
											idleMs: { type: 'number', required: true },
											// The effective answer for this session (row permission + its own mute).
											notices: { type: 'boolean', required: true },
											retainedBytes: { type: 'integer', required: true },
											truncated: { type: 'boolean', required: true },
											// Why a finished session ended, for the resuming model: absent while it runs.
											endedReason: { type: 'string' },
											exitCode: { type: 'integer' },
										},
									},
								},
							},
						},
					],
				},
				render: (_args, value) => [{
					type: 'text',
					text: value.kind === 'open'
						? `terminal session ${value.sessionId} (${value.shell}, pid ${value.pid}, cwd ${value.cwd}) — unconfined: the file sandbox does not wrap a PTY session\n${renderOutput(value.output, value)}`
						: value.kind === 'closed'
							? `terminal session ${value.sessionId} closed (exit code ${String(value.exitCode)}${value.signal === null ? '' : `, signal ${value.signal}`})${value.output.length > 0 ? `\n${value.output}` : ''}${value.truncated ? `\n${TRUNCATION_NOTE}` : ''}`
							: value.kind === 'list'
								? value.sessions.length === 0
									? 'no terminal sessions are open'
									: value.sessions.map((session) => `${session.sessionId} ${session.shell} ${session.status}${session.endedReason === undefined ? '' : ` ended ${session.endedReason}`}${session.exitCode === undefined ? '' : ` (exit ${session.exitCode})`} pid ${session.pid} cwd ${session.cwd} retained ${session.retainedBytes}B${session.truncated ? ' (truncated)' : ''}`).join('\n')
								: renderOutput(value.output, value),
				}],
			},
			async execute(args, exec) {
				validateArgs(args);
				if (exec.signal.aborted) {
					const error = new HarnessError('tool call aborted', TOOL_ABORTED);
					error.name = 'AbortError';
					throw error;
				}
				const ownerKey = ownerKeyOf(exec);
				const limits = knobs();
				if (args.action === 'list') {
					// Projected to exactly the declared fields on purpose: the output
					// schema is `additionalProperties: false`, so an extra key here does
					// not leak — it makes the runtime DROP the whole value and the model
					// sees a result with no structured body at all. The audit's state test
					// reads `value.kind`, which is what caught that.
					return {
						kind: 'list',
						sessions: sessions.list(ownerKey).map((session) => ({
							sessionId: session.sessionId,
							shell: session.shell,
							status: session.status,
							pid: session.pid,
							cwd: session.cwd,
							idleMs: session.idleMs,
							notices: session.notices === true,
							retainedBytes: session.retainedBytes,
							truncated: session.truncated,
							...(typeof session.endedReason === 'string' ? { endedReason: session.endedReason } : {}),
							...(typeof session.exitCode === 'number' ? { exitCode: session.exitCode } : {}),
						})),
					};
				}
				if (args.action === 'read') {
					// A positive waitMs blocks until NEW output arrives or the budget ends, so
					// a poll during a long command is one call instead of an instant empty
					// snapshot. `all` is the unconditional form and never waits.
					const waitMs = args.all === true || args.waitMs === undefined
						? 0
						: (args.waitMs === 0 ? 0 : Math.min(positiveKnob('waitMs', args.waitMs), positiveKnob('terminal.maxWaitMs', limits.maxWaitMs)));
					const result = await guardAbort(() => sessions.read({ ownerKey, sessionId: args.sessionId, offset: args.offset, all: args.all === true, waitMs, abortSignal: exec.signal }));
					return {
						kind: 'session',
						shell: result.shell,
						output: result.text,
						truncated: result.truncated,
						lossy: result.lossy,
						nextOffset: result.nextOffset,
						...(result.waitReason === undefined ? {} : { waitReason: result.waitReason }),
					};
				}
				if (args.action === 'send') {
					const { waitMs, quietMs } = waitShape(limits, args.waitMs);
					const result = await guardAbort(() => sessions.send({ ownerKey, sessionId: args.sessionId, text: args.text, submit: args.submit, rows: args.rows, cols: args.cols, waitMs, quietMs, abortSignal: exec.signal }));
					return { kind: 'session', shell: result.shell, output: result.text, truncated: result.truncated, lossy: result.lossy, nextOffset: result.nextOffset, waitReason: result.waitReason };
				}
				if (args.action === 'signal') {
					const { waitMs, quietMs } = waitShape(limits, args.waitMs);
					const result = await guardAbort(() => sessions.signal({ ownerKey, sessionId: args.sessionId, signal: args.signal, waitMs, quietMs, abortSignal: exec.signal }));
					return { kind: 'session', shell: result.shell, output: result.text, truncated: result.truncated, lossy: result.lossy, nextOffset: result.nextOffset, waitReason: result.waitReason, delivered: result.delivered };
				}
				if (args.action === 'close') {
					const result = await sessions.close({ ownerKey, sessionId: args.sessionId });
					return { kind: 'closed', sessionId: result.sessionId, shell: result.shell, exitCode: result.exitCode ?? null, signal: result.signal ?? null, output: result.output, truncated: result.truncated };
				}
				// open
				const shell = args.shell ?? limits.defaultShell;
				const standingPolicy = ctx.sandboxPolicy.resolve(exec.agent === undefined ? {} : { session: exec.agent.session });
				const { executor, dialectId } = await backendFor(shell);
				const sessionCwd = await resolveSessionWorkdir(ctx, exec, standingPolicy?.workspaceRoot);
				const cwd = args.cwd === undefined
					? (sessionCwd ?? process.cwd())
					: (sessionCwd !== undefined && !isAbsolute(args.cwd) ? resolvePath(sessionCwd, args.cwd) : toNativeWorkdir(args.cwd));
				const argv = executor.terminalArgv({ workdir: cwd });
				const dshEnv = collectDshEnv(ctx, exec);
				const resolved = executor.resolve({ command: '', env: { ...ENV_OVERRIDES, ...dshEnv } });
				const env = { ...(resolved.env ?? ENV_OVERRIDES) };
				// WSL only: WSLENV is how a Windows-side variable actually crosses into
				// the distro; without it the $DSH_* facts the harness advertises would
				// silently not exist inside the session.
				if (dialectById(dialectId)?.argvStyle === 'wsl') {
					const names = Object.keys(dshEnv ?? {});
					if (names.length > 0) env.WSLENV = [env.WSLENV, ...names].filter((value) => typeof value === 'string' && value.length > 0).join(':');
				}
				const { waitMs, quietMs } = waitShape(limits, args.waitMs);
				// Validate every numeric option before asking for approval: a bad geometry,
				// idle value or clock must fail as an argument error, never as an approval
				// prompt the user then has to answer.
				const openRows = args.rows === undefined ? positiveKnob('terminal.rows', limits.rows) : positiveKnob('rows', args.rows);
				const openCols = args.cols === undefined ? positiveKnob('terminal.cols', limits.cols) : positiveKnob('cols', args.cols);
				const openIdleMs = args.idleMs === undefined ? idleKnob('terminal.idleMs', limits.idleMs) : positiveKnob('idleMs', args.idleMs);
				const openQuietNoticeMs = zeroKnob('terminal.quietNoticeMs', limits.quietNoticeMs, '0 turns these state notices off');
				const openMaxSessions = positiveKnob('terminal.maxSessions', limits.maxSessions);
				const openMaxSessionsTotal = positiveKnob('terminal.maxSessionsTotal', limits.maxSessionsTotal);
				const openMaxBufferBytes = positiveKnob('terminal.maxBufferBytes', limits.maxBufferBytes);
				// Capacity is a precondition, not an approval question: a request the
				// current caps already refuse must fail before it asks the user.
				sessions.checkCapacity({ ownerKey, maxSessions: openMaxSessions, maxSessionsTotal: openMaxSessionsTotal });
				// An unconfined PTY has exactly one permission gate. With the row switch
				// on (the default) open runs directly as before. With it off, ask the
				// host's approval service for this open only, before anything is spawned;
				// requestTerminalOpenApproval fails closed unless its answer is allowed-once.
				if (!limits.allowUnconfined) {
					await requestTerminalOpenApproval(ctx, exec, { shell, cwd, name: args.name });
				}
				const opened = await sessions.open({
					id: randomUUID(),
					ownerKey,
					shell,
					name: args.name,
					argv,
					cwd,
					env,
					rows: openRows,
					cols: openCols,
					terminalType: TERMINAL_TYPE,
					graceMs: 3000,
					idleMs: openIdleMs,
					quietNoticeMs: openQuietNoticeMs,
					// Undefined follows the row's switch; true/false is this session's own answer.
					notify: args.notify,
					maxSessions: openMaxSessions,
					maxSessionsTotal: openMaxSessionsTotal,
					maxBufferBytes: openMaxBufferBytes,
					waitMs,
					quietMs,
					startupWaitMs: DEFAULT_STARTUP_WAIT_MS,
					signal: exec.signal,
				});
				const first = await sessions.read({ ownerKey, sessionId: opened.session.id });
				return {
					kind: 'open',
					// Reported, never hidden: a start that hit the budget is an empty
					// reply plus this reason, so an empty session is never mistaken for
					// a broken one — the prompt simply had not arrived yet.
					waitReason: opened.startupWaitReason,
					sessionId: opened.session.id,
					shell,
					pid: opened.view.pid,
					cwd: opened.view.cwd,
					sandboxMode: standingPolicy?.mode ?? 'unknown',
					unconfined: true,
					// The effective answer: the row's permission, with this session's own
					// opt-out applied. A `notify: true` under a closed row switch reads false.
					notices: opened.view.notices === true,
					output: first.text,
					truncated: first.truncated,
					lossy: first.lossy,
					nextOffset: first.nextOffset,
				};
			},
			presentCall: (args) => ({
				card: 'terminal',
				title: `terminal ${args.action}${args.sessionId === undefined ? '' : ` ${args.sessionId}`}`,
				...args.text === undefined ? {} : { description: args.text },
				...args.cwd === undefined ? {} : { cwd: args.cwd },
			}),
		}));
	},
};
/**
 * Hand one end-of-session notice to its owner without ever opening a turn.
 *
 * `inject` parks the message in the owner's next-turn inbox (and steers it into
 * a turn that is already running); `followup` would wake an idle loop with a
 * turn whose whole content is "your terminal exited". So `inject` wins whenever
 * the host offers it, and only a host that lacks it keeps the old wake-up path.
 * @param owner - the agents-service entry, or undefined when it is gone.
 * @param message - the user message carrying the notice.
 * @returns how it was delivered: 'inject' | 'followup' | 'none'.
 */
/**
 * Deliver one state-transition notice (quiet / speaking again).
 *
 * These ONLY fire while the loop is idle, and they are allowed to open a turn:
 * a session that falls silent or wakes up with output is news the model cannot
 * discover by itself, and nothing else is running to carry it. A busy loop gets
 * nothing — the same bytes land in its next tool result anyway.
 * @param owner - the agents-service entry, or undefined when it is gone.
 * @param message - the user message carrying the notice.
 * @returns how it was delivered: 'followup' | 'inject' | 'none'.
 */
export function deliverTransitionNotice(owner, message) {
	if (owner === undefined || owner === null) return 'none';
	if (owner.status !== 'idle') return 'none';
	if (typeof owner.followup === 'function') {
		owner.followup(message);
		return 'followup';
	}
	if (typeof owner.inject === 'function') {
		owner.inject(message);
		return 'inject';
	}
	return 'none';
}

export function deliverNotice(owner, message) {
	if (owner === undefined || owner === null) return 'none';
	try {
		if (typeof owner.inject === 'function') {
			owner.inject(message);
			return 'inject';
		}
	} catch (error) {
		if (typeof owner.followup !== 'function') throw error;
	}
	if (typeof owner.followup === 'function') {
		owner.followup(message);
		return 'followup';
	}
	return 'none';
}
export const name = tool.name;
export const inject = tool.inject;
export { Config };
export const apply = tool.apply;

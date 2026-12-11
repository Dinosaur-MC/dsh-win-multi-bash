import z from "@deepseek-ai/schemastery";
import { LocalBashExecutor } from "@deepseek-ai/dsh-bash-local";
import { ShellExecutorBase, deriveConfig, sharedStanceConfig } from "../shell-executor.js";
import { SANDBOX_NOTICE_LEVELS, dialectById } from "../shell-dialects.js";
import { classifyRunnerFailure, denialFacts, learnedDenialSignature } from "../vendor/helpers.js";
import { workspaceWritableRoots } from "@deepseek-ai/dsh-sandbox";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
// Optional peer: a deployment without it still loads this row; `auto` degrades
// to unconfined, while an explicit bwrap stance fails with the install hint.
let bwrapUtil;
try {
	bwrapUtil = await import("@deepseek-ai/dsh-util-bwrap");
} catch {
	bwrapUtil = undefined;
}
const BWRAP_DENIAL_SIGNATURES = bwrapUtil?.BWRAP_DENIAL_SIGNATURES ?? [];
/**
 * The upstream runner-failure rules are deliberately unanchored. This dialect
 * keeps its own anchored copy: bwrap's own diagnostics always begin the line
 * with `bwrap: `, so a wrapped command echoing that text mid-line must not be
 * misread as a runner failure.
 */
const BWRAP_RUNNER_FAILURE_RULES = (bwrapUtil?.BWRAP_RUNNER_FAILURE_RULES ?? []).map((rule) => ({
	...rule,
	anchored: true
}));
/**
 * The utility is an optional peer: the row loads without it, but a bwrap
 * confinement cannot be built, so fail with the install hint instead of a
 * bare module-resolution error from deep inside the probe.
 * @returns the loaded utility module.
 * @throws Error when the optional peer is not installed.
 */
function requireBwrapUtil() {
	if (bwrapUtil === undefined) throw new Error("bash-wsl: bwrap support requires @deepseek-ai/dsh-util-bwrap; install it beside the DSH runtime or set sandbox: none");
	return bwrapUtil;
}
/**
 * The enforcement this executor reports for a **bwrap-wrapped** run.
 *
 * It is NOT something this plugin's probe measures. It is the classification
 * upstream publishes for the bwrap backend:
 * `STATIC_ENFORCEMENT = { bwrap: "full", landlock: "full", seatbelt: "full",
 * "windows-acl": "partial" }`
 * (`@deepseek-ai/dsh-sandbox-local/lib/index.js:187-192` — the shipped bundle of
 * `sandbox-local/src/index.ts:178-182`), where `SandboxEnforcement =
 * 'full' | 'partial'` means "how completely this backend enforces the policy's
 * **file effects**" (`packages/sandbox/sandbox/src/index.ts:60`). Reporting it
 * here is therefore an upstream-sourced claim, not a probe result — and it is
 * reported only when the command is actually wrapped, which a functional probe
 * (the same profile builder, run with `/bin/true`) gates. The profile this
 * executor wraps with is built by the same upstream package
 * (`@deepseek-ai/dsh-util-bwrap`) that describes this enforcement, so the
 * claim stays backed by the profile it describes.
 */
const BWRAP_ENFORCEMENT = "full";
/**
 * Derive a config schema from a base object schema WITHOUT mutating it.
 * schemastery's Schema#set() mutates the shared `dict` in place, so chaining
 * .set() on LocalBashExecutor.Config lets whichever subclass module loads
 * last overwrite the earlier one's fields — git-bash's probeTimeoutMs default
 * silently became wsl-bash's (30000 at the time; 8000 since 0.2.1-alpha.2
 * alignment) and its sandbox union gained the invalid
 * 'bwrap' value. Spreading the base dict into a fresh z.object makes every
 * derivation independent of both the base and other subclasses.
 */
//#region lib/types/resolve.js
/**
* WSL executable and distro resolution for the bash-wsl executor, dependency-free
* and parameterized (env/platform) so resolution is a pure function of its
* inputs on every platform — the twin of dsh-bash-git's resolveBashPath and
* dsh-pwsh-local's resolvePwshPath.
* @module @deepseek-ai/dsh-bash-wsl/resolve
*/
/**
* Well-known WSL executable locations: System32 (the shipped wsl.exe) plus
* PATH entries.
* @param env - the environment to probe; defaults to the process environment.
* @returns candidate `wsl.exe` paths in resolution order.
*/
function candidateWslPaths(env = process.env) {
	const candidates = [join(env.SystemRoot ?? "C:\\Windows", "System32", "wsl.exe")];
	for (const entry of (env.PATH ?? "").split(";")) {
		const trimmed = entry.trim().replace(/^"|"$/g, "");
		if (trimmed.length === 0) continue;
		candidates.push(join(trimmed, "wsl.exe"));
	}
	return candidates;
}
function candidateExists(candidate) {
	try {
		const stat = lstatSync(candidate);
		return stat.isFile() || stat.isSymbolicLink();
	} catch {
		return false;
	}
}
/**
* Resolve the wsl.exe executable this executor spawns. Returns undefined on
* win32 when no candidate exists (the executor turns that into a loud
* route-time error naming the probes); non-win32 hosts resolve a bare
* `wsl` for PATH resolution, mirroring resolvePwshPath.
* @param configured - an explicit `wslPath` config value, trusted as-is.
* @param env - the environment to probe on Windows; defaults to the process environment.
* @param platform - the platform to resolve for; defaults to the process platform.
* @returns the first existing well-known location on win32, else `wsl`, else undefined.
*/
function resolveWslPath(configured, env = process.env, platform = process.platform) {
	if (configured !== void 0 && configured.length > 0) return configured;
	if (platform === "win32") {
		for (const candidate of candidateWslPaths(env)) if (candidateExists(candidate)) return candidate;
		return;
	}
	return "wsl";
}
/**
* Parse `wsl -l -q` output into distro names. wsl.exe writes UTF-16LE with
* null-byte interleaving when stdout is redirected, so NUL bytes are stripped
* before splitting; surrounding quotes and blank lines are dropped.
* @param output - raw `-l -q` stdout.
* @returns distro names in output order.
*/
function parseWslDistroList(output) {
	const distros = [];
	for (const raw of output.replace(/\0/g, "").split(/\r?\n/)) {
		const line = raw.trim().replace(/^"|"$/g, "");
		if (line.length === 0) continue;
		distros.push(line);
	}
	return distros;
}
/**
* Convert a Windows drive-letter path to the WSL /mnt/<drive>/... form used
* as the bwrap workspace root inside the distro. Anything without a
* drive-letter form fails loud: wsl.exe's own `--cd` translation covers
* workdirs, but the bwrap profile needs an explicit Linux-side root.
* @param winPath - the Windows path to convert.
* @returns the Linux-side path.
* @throws Error when the path has no drive-letter form.
*/
function toWslPath(winPath) {
	const match = /^([A-Za-z]):[\\/](.+)$/.exec(winPath);
	if (match === null) throw new Error(`unsupported Windows path: ${winPath}`);
	const drive = match[1];
	const rest = match[2];
	/* v8 ignore next -- the regex guarantees both captures whenever it matches */
	if (drive === void 0 || rest === void 0) throw new Error(`unsupported Windows path: ${winPath}`);
	return `/mnt/${drive.toLowerCase()}/${rest.replaceAll("\\", "/")}`;
}
/**
 * Build the bwrap profile for one file-effect policy. The workspace root is
 * translated to the distro's /mnt form first; upstream's builder validates
 * additional roots as HOST paths, so those are validated on the Windows side
 * and their translated binds appended to the upstream profile.
 * @param policy - the file-effect policy the host resolved for this run.
 * @returns the profile arguments before the trailing `--` separator.
 */
function wslBwrapProfileArgs(policy) {
	const args = requireBwrapUtil().bwrapProfileArgs({
		mode: policy.mode,
		workspaceRoot: toWslPath(policy.workspaceRoot)
	});
	if (policy.mode === "workspace-write" && (policy.additionalWritableRoots ?? []).length > 0) {
		// The first entry is the workspace root, already in the profile above.
		const [, ...extraRoots] = workspaceWritableRoots(policy);
		for (const root of extraRoots) {
			const linuxRoot = toWslPath(root);
			args.push("--bind", linuxRoot, linuxRoot);
		}
	}
	return args;
}
//#endregion
//#region lib/types/index.js
/**
* WSL Service Provider for the bash capability seam: a LocalBashExecutor
* whose argv is `[wslPath, --cd workdir?, -d distro?, --, bash, -c, payload]`.
* The command rides as a base64 payload through `echo <b64> | base64 -d | bash`
* so wsl.exe's Windows→Linux argument serialization can never damage quotes.
* Sandbox: `auto` probes bubblewrap inside the distro (once, lazily, at the
* first sandboxMode read or the first command) and runs unconfined without
* sandbox facts when absent; `bwrap` fails loud at first use when the probe
* fails; `none` never probes or confines.
* @module @deepseek-ai/dsh-bash-wsl
*/
/**
* WSL executor over the local bash mechanics: argv is the resolved wsl.exe
* followed by `--cd`/`-d`/`--` `bash -c` with the base64 payload, and the
* sandbox stance (`auto`/`bwrap`/`none`) is applied lazily per the module
* doc's probe contract.
*/
var WslBashExecutor = class extends ShellExecutorBase {
	/** The dialect prefix every warning from this row carries. */
	static logName = "bash-wsl";
	static Config = deriveConfig(LocalBashExecutor.Config, {
		wslPath: z.string().volatile(),
		wslDistro: z.string().volatile(),
		// The stance vocabulary is the dialect declaration's (`lib/shell-dialects.js`)
		// — `['auto', 'none', 'bwrap']` for WSL, deliberately not merged with git's.
		...sharedStanceConfig(dialectById("wsl").sandboxStances, 8e3, SANDBOX_NOTICE_LEVELS)
	});
	
	
	/** Memoized bwrap-capability probe (async: the verdict is settled once per row). */
	bwrapProbe;
	bwrapVerdict;
	/** Memoized `wsl -l -q` probe promise; `distroList` is its cache. */
	distroPromise;
	distroProbed = false;
	distroVerdict;
	/** Parsed `wsl -l -q` names, cached with the verdict (one probe per row). */
	distroList;
	/** Memoized denial-dialect promise: learned before the row's first confined run. */
	denialPromise;
	/** The verdict `resolveSandboxMode` settled on, read back by the sync getter. */
	sandboxModeVerdict;
	/** The stance/requireSandbox pair that verdict was settled for. */
	sandboxModeVerdictKey;
	
	
	/**
	 * The capability fact, as `resolveSandboxMode` settled it. The probe is
	 * async (never `spawnSync`: a hanging `wsl.exe` would freeze the host event
	 * loop), so the tool layer awaits {@link resolveSandboxMode} before reading
	 * this; until then the mode is undeclared.
	 */
	get sandboxMode() {
		return this.sandboxModeVerdict;
	}
	/**
	 * Settle this executor's advertised sandbox mode. With `requireSandbox`, the
	 * mode is declared even when the probe fails, so the tool layer advertises
	 * escalation (`sandbox_permissions`) and the executor can refuse unconfined
	 * runs outside danger-full-access.
	 *
	 * Both probes behind this are asynchronous and bounded by `probeTimeoutMs`,
	 * so the row's `apply` waits on timers — it never blocks the event loop the
	 * way the previous `spawnSync` pair did (measured 71 ms + 3.66 s there, with
	 * a 16 s theoretical ceiling on a host where WSL hangs).
	 * @returns the mode to advertise, or `undefined` for an unconfining deployment.
	 */
	async resolveSandboxMode() {
		const verdictKey = `${this.sandboxStance}|${String(this.requireSandbox)}`;
		if (this.sandboxModeVerdictKey === verdictKey) return this.sandboxModeVerdict;
		this.sandboxModeVerdictKey = verdictKey;
		if (this.sandboxStance === "none") return this.sandboxModeVerdict = void 0;
		if (this.requireSandbox) return this.sandboxModeVerdict = this.ctx.sandboxPolicy.defaultMode;
		return this.sandboxModeVerdict = await this.ensureBwrapUsable() ? this.ctx.sandboxPolicy.defaultMode : void 0;
	}
	/**
	 * The bwrap capability verdict, probed once per row. Explicit `bwrap` keeps
	 * failing loud; `auto` degrades (the base then reports `unconfined: true`).
	 * @returns whether a confined run is reachable on this host.
	 */
	async ensureBwrapUsable() {
		if (await this.probeBwrapOnce()) return true;
		if (this.sandboxStance === "bwrap") throw new Error("bash-wsl: bwrap was not found in the WSL distro (explicit sandbox \"bwrap\" is configured); install bubblewrap or set sandbox: auto/none");
		return false;
	}
	/** Memoize the async bwrap probe so every caller shares one verdict. */
	probeBwrapOnce() {
		this.bwrapProbe ??= this.probeBwrap();
		return this.bwrapProbe;
	}
	tryWslPath() {
		const resolve = (configured) => (this.internals.resolveWslPath ?? ((value) => resolveWslPath(value)))(configured);
		const configured = this.config.wslPath.get();
		const path = resolve(configured);
		// A configured wsl.exe that is not there is a runtime fallback, not an edit:
		// the stored value stays exactly as it is (A3 — nothing here writes config),
		// the row discovers the standard location instead, and the user is told once
		// per row which value was ignored.
		if (configured !== void 0 && configured.length > 0 && path === configured && !candidateExists(configured)) {
			this.warnOnce("wslPath", `wslBash.wslPath ${JSON.stringify(configured)} does not exist; falling back to the standard Windows location.`);
			return resolve(undefined);
		}
		return path;
	}
	
	wslPath() {
		const path = this.tryWslPath();
		if (path !== void 0) return path;
		throw new Error(`bash-wsl: WSL was not found (probed ${candidateWslPaths().join(", ")}). Enable Windows Subsystem for Linux or set wslBash.wslPath.`);
	}
	/**
	 * The program a hosted run executes inside the distro. The host-side
	 * executable is `wsl.exe`, whose default shell is this plugin's bash
	 * dialect; returning the bare `bash` would name a program that is not on
	 * this host's PATH. Undefined means the route has not resolved `wsl.exe`.
	 * @returns `{ dialect: "bash", executable }`, or undefined when unresolved.
	 */
	get program() {
		const executable = this.tryWslPath();
		return executable === void 0 ? void 0 : {
			dialect: "bash",
			executable
		};
	}
	/** Memoize the async distro-list probe; the sync readers below serve callers. */
	ensureDistroList() {
		this.distroPromise ??= this.probeDistroListAsync();
		return this.distroPromise;
	}
	async probeDistroListAsync() {
		this.distroProbed = true;
		const probe = this.internals.probeDistro;
		if (probe !== void 0) {
			// The hook predates the list probe: it may answer with the first name
			// (the old contract) or with the whole list, and both stay supported.
			const probed = probe();
			this.distroList = probed === void 0 ? [] : Array.isArray(probed) ? probed : [probed];
			this.distroVerdict = this.distroList[0];
			return this.distroList;
		}
		const wsl = this.tryWslPath();
		if (wsl === void 0) {
			this.distroList = [];
			this.distroVerdict = void 0;
			return this.distroList;
		}
		// Async, never spawnSync: `wsl -l -q` may cold-start the LxssManager
		// service, and a synchronous wait would freeze every other row's boot.
		const run = await this.runProbe(wsl, ["-l", "-q"], {
			timeoutMs: this.probeTimeoutMs,
			capture: "stdout"
		});
		this.distroList = run.status === 0 ? parseWslDistroList(run.stdout) : [];
		this.distroVerdict = this.distroList[0];
		return this.distroList;
	}
	/** The cached list: empty until the awaited probe has settled. */
	probeDistroList() {
		return this.distroList ?? [];
	}
	probeDistroOnce() {
		return this.distroVerdict;
	}
	distro() {
		const pinned = this.config.wslDistro.get();
		if (pinned === void 0) return this.probeDistroOnce();
		// A pinned distribution that this host does not have would fail every
		// command with wsl.exe's own error; fall back to the first listed distro at
		// runtime (the stored pin stays untouched) and say so once.
		if (this.probeDistroList().includes(pinned)) return pinned;
		const fallback = this.probeDistroOnce();
		this.warnOnce("wslDistro", `wslBash.wslDistro ${JSON.stringify(pinned)} is not installed; falling back to ${fallback === void 0 ? "WSL's first distribution (none is listed)" : JSON.stringify(fallback)}.`);
		return fallback;
	}
	async probeBwrap() {
		const probe = this.internals.probeBwrap;
		if (probe !== void 0) return this.bwrapVerdict = probe();
		if (bwrapUtil === undefined) {
			// The util is an optional peer. `auto` must degrade like any other
			// unavailable sandbox; an explicit bwrap stance keeps the install hint.
			if (this.sandboxStance === "bwrap") requireBwrapUtil();
			this.warnOnce("bwrapUtil", "bash-wsl: @deepseek-ai/dsh-util-bwrap is not installed; bwrap confinement is unavailable and sandbox auto runs unconfined.");
			return this.bwrapVerdict = false;
		}
		const wsl = this.tryWslPath();
		if (wsl === void 0) return this.bwrapVerdict = false;
		await this.ensureDistroList();
		const distro = this.distro();
		// Functional probe, not an existence check: run the SAME profile builder
		// every real wrap uses, so a host that cannot create the private PID
		// namespace rejects bwrap here instead of accepting a weaker probe and
		// failing at the first command. dsh-sandbox-local does the same (with the
		// same `--` separator, `sandbox-local/src/index.ts:68-75`), which is why
		// the upstream-sourced enforcement constant above can be reported as a
		// fact about the wrapped command rather than a guess.
		const run = await this.runProbe(wsl, [
			...distro !== void 0 ? ["-d", distro] : [],
			"-e",
			"bwrap",
			...requireBwrapUtil().bwrapProfileArgs({ mode: "read-only" }),
			"--",
			"/bin/true"
		], {
			timeoutMs: this.probeTimeoutMs
		});
		return this.bwrapVerdict = run.status === 0;
	}
	/**
	 * Learn this host's denial dialect, once per row: the functional probe just
	 * proved bwrap can confine, so one *doomed* write outside the granted root (a
	 * random name in the workspace root's parent, run under the same read-only
	 * profile with `--cd` at that root) shows what a refusal prints here. The
	 * provider ships a fixed English dialect; the text itself comes from whatever
	 * program the command ran, so a host whose console language is not English can
	 * print something else entirely (`learnedDenialSignature` documents the limits).
	 *
	 * Harmlessness is asserted, not assumed: the target must not exist afterwards;
	 * if it does — the write was NOT refused — the file is removed at once and the
	 * discovery is recorded as invalid instead of becoming a signature. Every other
	 * failure path (no wsl.exe, a timeout, an unusable message) returns undefined
	 * and leaves the row on the provider's signatures: this never fails the row.
	 * @returns the learned signature, or undefined.
	 */
	/** Memoize the denial probe: learned once, before the first confined run. */
	ensureDenialDialect() {
		this.denialPromise ??= this.discoverDenialSignatureAsync();
		return this.denialPromise;
	}
	async discoverDenialSignatureAsync() {
		const wsl = this.tryWslPath();
		if (wsl === void 0) return this.denialDiscovery = undefined;
		const root = this.ctx.sandboxPolicy.resolve().workspaceRoot;
		const name = `.dsh-denial-probe-${randomUUID().slice(0, 8)}`;
		const target = join(dirname(root), name);
		await this.ensureDistroList();
		const distro = this.distro();
		const run = await this.runProbe(wsl, [
			"--cd",
			toWslPath(root),
			...distro !== void 0 ? ["-d", distro] : [],
			"-e",
			"bwrap",
			...requireBwrapUtil().bwrapProfileArgs({ mode: "read-only" }),
			"--",
			"bash",
			"-c",
			`printf x > ../${name}`
		], {
			timeoutMs: this.probeTimeoutMs,
			capture: "stderr"
		});
		if (existsSync(target)) {
			rmSync(target, { force: true });
			this.denialDiscoveryInvalid = true;
			return this.denialDiscovery = undefined;
		}
		return this.denialDiscovery = learnedDenialSignature(run.stderr ?? "", [name, target, root, toWslPath(root)]);
	}
	
	/**
	 * The argv of one persistent interactive WSL session: the resolved
	 * `wsl.exe`, the merged workdir, the pinned-or-first distro, then
	 * `-- bash -i`.
	 *
	 * Measured on this host (2026-10-16, ConPTY, default distro): `wsl -- bash -i`,
	 * `wsl -e bash -i` and `wsl --cd <dir> -- bash -i` all reach a working prompt,
	 * so the `--` form is chosen because it is the separator this dialect's own
	 * one-shot argv already uses (see {@link argv}) — the two paths then agree on
	 * how a WSL command line is shaped, and neither depends on a distro being
	 * pinned.
	 * @param spec - the resolved session facts (workdir feeds `--cd`).
	 * @returns argv for `ctx.subprocess.spawnTerminal`.
	 */
	terminalArgv(spec) {
		const head = [this.wslPath()];
		if (spec?.workdir !== void 0 && spec.workdir.length > 0) head.push("--cd", spec.workdir);
		const distro = this.distro();
		if (distro !== void 0) head.push("-d", distro);
		head.push("--", "bash", "-i");
		return head;
	}
	payload(command) {
		return `echo ${Buffer.from(command, "utf8").toString("base64")} | base64 -d | bash`;
	}
	/**
	* The plain WSL argv for one spec (no sandbox).
	*
	* `--cd` always carries the resolved workdir. That is the auto-cd contract:
	* a command the caller started without an explicit `workdir` still lands in
	* the WSL view of the session directory (`/mnt/<drive>/...`) rather than
	* wherever the distro happens to default to. wsl.exe does translate an
	* inherited Windows cwd on its own, but only for a path it can translate
	* and only under the distro's automount settings — passing the workdir
	* explicitly keeps the start directory a property of the spec instead of a
	* property of the distro. A Linux workdir passes through verbatim.
	*
	* (This used to skip `--cd` when the workdir equaled the configured
	* default. That branch was dead — it compared against the `cwd` volatile
	* *wrapper* rather than its value, so it never matched — and skipping is
	* not worth reviving: the explicit form is what the auto-cd feature is
	* specified as, and it is the behaviour every deployment already runs.)
	*/
	argv(spec) {
		const head = [this.wslPath(), "--cd", spec.workdir];
		const distro = this.distro();
		if (distro !== void 0) head.push("-d", distro);
		head.push("--", "bash", "-c", this.payload(spec.command));
		return head;
	}
	
	/** The bwrap-wrapped argv; the workspace root is translated to its /mnt/<drive> form. */
	bwrapArgv(spec) {
		const policy = this.confinedPolicy(spec);
		const head = [this.wslPath(), "--cd", spec.workdir];
		const distro = this.distro();
		if (distro !== void 0) head.push("-d", distro);
		// Upstream wraps as `bwrap <profile> -- <argv>` (`sandbox-local/src/index.ts:330`;
		// its own functional probe at `:70` uses the same separator). The separator
		// is what keeps a profile argument from being read as the command: our
		// command is always the literal `bash`, so leaving it out has no live
		// effect today, but repeating the upstream shape removes the latent
		// ambiguity and lets the argv be compared to upstream's item for item.
		head.push("--", "bwrap", ...wslBwrapProfileArgs(policy), "--", "bash", "-c", this.payload(spec.command));
		return head;
	}
	/** Per-process confinement facts retained until settlement (bash-sandbox pattern). */
	
		/** The once-per-row gate the base awaits: bwrap capability, then the denial dialect. */
		async confinedUsable() {
			// Resolved by the user's ruling (2026-10-14): the fallback the base then
			// takes reports the structured fact `unconfined: true` (see `unconfinedRun`),
			// and the MODEL reads a sentence about it only when the stance was `auto` —
			// an `auto` degradation is something we did to the user, while an explicit
			// `sandbox: none` is their own choice and stays quiet. The git-bash
			// executor's equivalent fallback reports the same fact shape, so an absent
			// `sandbox` field now means exactly one thing: the executor does not
			// implement sandboxing for this composition at all.
			if (!await this.ensureBwrapUsable()) return false;
			// Learned before the first confined command runs, never on the apply path.
			await this.ensureDenialDialect();
			return true;
		}
		/** The fail-closed sentence for `requireSandbox` on a distro without bubblewrap. */
		sandboxUnavailableMessage(policy) {
			return "bash-wsl: sandbox unavailable — bwrap was not found in the WSL distro; refusing to run unconfined under " + policy.mode + " mode. Install bubblewrap or retry the command with sandbox_permissions: \"danger-full-access\" and a justification.";
		}
		/** WSL's enforcement is the upstream bwrap constant, not a per-run provider fact. */
		enforcementOf() {
			return BWRAP_ENFORCEMENT;
		}
		/** …and so are the denial signatures it classifies against. */
		denialSignaturesOf() {
			return BWRAP_DENIAL_SIGNATURES;
		}
		/** A settled run counts as a runner failure only through the upstream rules. */
		runnerFailed({ stderr, exitCode }) {
			return classifyRunnerFailure(exitCode, stderr, BWRAP_RUNNER_FAILURE_RULES) !== void 0;
		}
		/**
		 * Run this spec through the bwrap argv and settle its facts. Unlike the
		 * windows-acl probe, a distro missing bubblewrap is evidence the deployment
		 * has no confinement at all, and the spec's error contract surfaces it (the
		 * base's `confinedUsable` gate): a classified runner failure in the settled
		 * result is stamped as `runnerFailed` rather than retried.
		 * @param spec - the resolved execution spec from {@link resolve}.
		 * @param policy - the resolved file-effect policy.
		 * @returns the live handle; sandbox facts land on both `proc.sandbox` (at
		 *   settlement) and the decorated `result()`.
		 */
		async confinedRun(spec, policy) {
			const proc = await this.executeArgv(spec, this.bwrapArgv(spec), (started) => {
				this.processFacts.set(started, { mode: policy.mode });
			});
			return this.constructor.decorateResult(proc, (result) => this.runnerFailed({
				stderr: result.stderr.text,
				exitCode: result.exitCode
			}) ? {
				...result,
				sandbox: {
					mode: policy.mode,
					denied: false,
					enforcement: BWRAP_ENFORCEMENT,
					runnerFailed: true
				}
			} : {
				...result,
				sandbox: {
					mode: policy.mode,
					...denialFacts(result.exitCode, result.stderr.text, this.effectiveDenialSignatures(BWRAP_DENIAL_SIGNATURES)),
					enforcement: BWRAP_ENFORCEMENT
				}
			});
		}	resolve(request) {
		return {
			...super.resolve(request),
			sandboxPolicy: request.sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()
		};
	}
};
//#endregion
// `candidateExists` is exported for the same reason git exports its own: the two
// deliberately differ (wsl accepts a symlinked launcher, MSYS bash does not) and
// the audit pins that difference instead of assuming a shared base merged it.
export { WslBashExecutor, WslBashExecutor as default, candidateExists };

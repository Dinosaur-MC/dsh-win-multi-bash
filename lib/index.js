// dsh-win-multi-bash — self-contained Windows multi-bash plugin.
//
// This package carries the whole feature implementation, bundled from the
// DeepSeek Harness project's shell packages (see THIRD_PARTY_NOTICES),
// compiled to plain ESM JS:
//
//   lib/bash-git/       — GitBashExecutor (MSYS / Git for Windows)
//   lib/bash-wsl/       — WslBashExecutor (WSL distros, base64 payloads)
//   lib/tool-bash/      — defineShellTool factory + git_bash / wsl_bash
//                         instances, each owning its own executor
//                         (types/backend.js) instead of sharing the ctx.shell
//                         seat: dsh 0.1.7 removed ShellExecRequest.shell, the
//                         routing field the old shell-select design used.
//                         The shared prompt section's single owner row used to
//                         be a separate file here; it is now this package row
//                         itself, so the section cannot be switched off without
//                         the browser half going with it.
//   lib/vendor/         — helpers.js (bash-sandbox classification, including the
//                         anchored runner-failure rule the base runtime does
//                         not export). The bwrap profile and runner rules come
//                         from the published @deepseek-ai/dsh-util-bwrap.
//   lib/client.js       — the browser half: the Plugins page's configuration
//                         form for the two tool rows.
//
// Only published @deepseek-ai base packages are imported (dsh-shell,
// dsh-sandbox, dsh-bash-local, dsh-tools, dsh-llm, ...), so the plugin runs
// on any standard deployment — no additional runtime packages required.
//
// The composition wiring lives in cordis.patch.yml.
import {
    SHELL_FAMILY_SECTION_NAME,
    markFamilySectionOwner,
    shellFamilySectionOrder,
    shellFamilySectionTextFor,
} from './tool-bash/types/shell-family.js';
// The dialect registry validates itself at import; this row calls it explicitly
// as well, because it is the one row every composition loads (the tool rows can
// all be switched off, and a broken declaration must still refuse the boot).
import z from '@deepseek-ai/schemastery';
import { validateShellDialects } from './shell-dialects.js';
import { PWSH_POLICY_DEFAULT, PWSH_POLICY_VALUES, installPwshPolicy } from './pwsh-policy.js';
import {
    SANDBOX_TEMP_GUARD_DEFAULT,
    SANDBOX_TEMP_WATCH_MS,
    SandboxTempGuard,
    hookSandboxConfine,
    setSandboxTempGuardEnabled,
    setSandboxTempWatchMs,
    startSandboxTempWatch,
} from './sandbox-temp-guard.js';

/** Row name; the Loader also uses it for logging and for the prompt-section owner. */
export const name = 'dsh-win-multi-bash';

/**
 * `systemPrompt` is the registry the family section belongs to; `tools` is read
 * at every assembly so the section can describe exactly the shell tools this
 * composition mounts. Without a tools registry there are no such tools, and the
 * row correctly never applies.
 */
export const inject = ['systemPrompt', 'tools'];

/**
 * The package row — the plugin's core row.
 *
 * It exists because the Web client's module system discovers a browser half by
 * resolving a Loader row's **bare package specifier** to its `package.json` and
 * reading `dsh.client` there (client-modules' `locatePkgJson` →
 * `exactPackageSpecifier`, which answers `undefined` for a subpath). The tool
 * rows this bundle inserts are subpaths, so none of them can carry that
 * declaration; without this row `lib/client.js` is never served and the tool
 * rows show no Configure page.
 *
 * It is also the owner of the one prompt section the bash family shares
 * (`tool:win-mb-bash`), which is why it is not an empty `apply` any more: the
 * section used to live in a row of its own, and merging the two removes a
 * switch that could only ever make the composition worse. The section's text is
 * resolved per assembly, so a composition that switched every tool row off
 * mounts no family tool and this section then contributes no text at all.
 */
/**
 * The package row's own configuration: the deployment-wide switches a reader expects at
 * the TOP of the plugin, not inside a shell row.
 *
 * Declaring it is also what makes the Host SERVE this row settings namespace, which is
 * the precondition for the client half's top-level card: the official plugin page's
 * config entries exist only while a namespace is served.
 */
/**
 * Both knobs are `.volatile()` for the same reason every tool knob is: that marker is
 * what makes the settings service address them as live, writable values. A plain
 * field is served read-only, and the Plugins page then says the row cannot be
 * configured — measured here as the strip reading `unavailable` instead of the form.
 */
export const Config = z.object({
  guardSandboxTemp: z.boolean().default(SANDBOX_TEMP_GUARD_DEFAULT).volatile(),
  tempWatchMs: z.natural().default(SANDBOX_TEMP_WATCH_MS).volatile(),
  pwshPolicy: z.union(PWSH_POLICY_VALUES.map((value) => z.const(value))).default(PWSH_POLICY_DEFAULT).volatile()
});
export function apply(ctx, config = {}) {
    // The package row is the composition's front door: validate the dialect
    // registry here as well, so a broken declaration refuses the boot even in a
    // composition whose tool rows are all disabled (their own apply validates
    // too, and the registry validates at import — this is the row that always
    // loads).
    validateShellDialects();
    // The private-temp guard is driven from THIS row, not from the shell rows: it must
    // not depend on a shell command ever running (a row whose probe fails never
    // confines again), and the root the harness keeps for its own confined tools is a
    // directory no shell row is ever handed. This row is the one the composition
    // always mounts, so the guard is armed for the whole session.
    // `.volatile()` fields arrive as LIVE HANDLES, not as values: `validate({
    // guardSandboxTemp: false })` yields an object whose `.get()` is false, so comparing
    // the handle itself to `false` is always true (the OFF path disappears) and handing
    // a raw handle to `setTimeout` is coerced to 1 ms (a hot loop). Both were measured by
    // review of the previous commit. So the row reads through the handle and publishes
    // ACCESSORS: a change made on the plugin page is then seen where it is used, with no
    // row reload, and nothing here snapshots a handle.
    const live = (value) => (typeof value?.get === 'function' ? value.get() : value);
    setSandboxTempGuardEnabled(() => live(config.guardSandboxTemp) !== false);
    setSandboxTempWatchMs(() => live(config.tempWatchMs));
    // ONE report latch for the whole plugin: the timer, the seam hook and a refused
    // install all report through it, and each key is said once. A context without a
    // working logger must not be able to fail the row.
    const warnOnce = (() => {
        const reported = new Set();
        return (key, message) => {
            if (reported.has(key)) return;
            reported.add(key);
            try {
                ctx.logger?.warn?.('dsh-win-multi-bash: ' + message);
            } catch {
                // Nothing left to report with.
            }
        };
    })();
    // ONE guard instance for both channels: the timer re-checks every private root this
    // process has seen, and the seam hook repairs the root a confined spawn is about to
    // use. Sharing it keeps the report history and the remembered roots in one place.
    const tempGuard = new SandboxTempGuard({ warn: warnOnce });
    // `enabled` and `intervalMs` are deliberately NOT passed: both live in the shared
    // module and are resolved per read / per round, so this row publishes them once.
    startSandboxTempWatch(ctx, { guard: tempGuard, warn: warnOnce });
    // The timer alone cannot close the window: it repairs up to one interval LATE, and
    // the tools that would report the missing directory are the ones failing meanwhile.
    // The seam hook repairs it BEFORE the runner looks, for every consumer of the seam.
    armConfineHook(ctx, tempGuard, warnOnce);
    // Cordis guarantees the injected services, so `systemPrompt` is present —
    // but the *shape* of that service is dsh's business, not ours. Feature-detect
    // the one method this row calls before touching it: this is boot-time code on
    // the row that also carries the browser half, and the section is guidance, not
    // behavior. A registry without `section` means "no prompt registration here",
    // which must cost the section and nothing else — never the row's apply.
    const { systemPrompt } = ctx;
    if (systemPrompt === null || systemPrompt === undefined || typeof systemPrompt.section !== 'function') return;
    systemPrompt.section({
        name: SHELL_FAMILY_SECTION_NAME,
        order: shellFamilySectionOrder(systemPrompt),
        text: ({ scope }) => shellFamilySectionTextFor(ctx, scope),
    });
    // The pwsh policy belongs to the core row too: its enum is read live on
    // each prompt/guard check, and the per-agent restrictions are reconciled
    // through events so a scope gets the current answer before its next step.
    const pwshPolicy = installPwshPolicy(ctx, () => live(config.pwshPolicy), { warn: warnOnce });
    if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => pwshPolicy.dispose());
    }
    // Publish the registered fact the tool rows read (see
    // shell-family.js `familyRowComposed`): their descriptions are slim only
    // while this section is genuinely mounted. Scoped to the row's effect so a
    // row that goes away stops claiming ownership — and skipped entirely for a
    // context with no effect lifecycle, which is what the shape-only `apply`
    // probe hands in, so a bare object can never leave a stale claim behind.
    if (typeof ctx.effect === 'function') {
        ctx.effect(() => {
            markFamilySectionOwner(true);
            return () => markFamilySectionOwner(false);
        });
    }
}
/**
 * Hook the host's sandbox seam so EVERY confined spawn — this plugin's rows and the
 * harness's own tools alike — finds its private temp root already repaired.
 *
 * WHY THE SEAM. `ctx.sandbox.confine()` is the one method every confined spawn on this
 * host asks for its argv. `dsh-sandbox-local` caches ONE private `%TEMP%\dsh-<6>` per
 * (session, workspaceRoot) for its whole lifetime and never revalidates it, while the
 * windows-acl runner refuses an argv whose `--temp` is gone (exit 127) — so a directory
 * deleted out of band breaks the session until it is recreated. This plugin's rows heal
 * their OWN confine calls; the harness's `run_code` / `pwsh` calls were covered only by
 * the timer, which leaves a window of up to one `tempWatchMs` in which the failing tool
 * is the very one that would report the failure. Wrapping the seam closes that window
 * to zero for every caller, at the only moment the cached `--temp` is visible.
 *
 * OPTIONAL, NEVER REQUIRED. `sandbox` arrives through `ctx.inject`, not through the
 * row's `inject`: a composition without a sandbox service then loses the hook and
 * nothing else, where a hard inject would leave this row — which also carries the
 * browser half and the prompt section — permanently pending.
 * @param ctx - the package row's context.
 * @param guard - the shared guard whose `ensureArgvUsable` repairs a root.
 * @param warn - the row's once-per-key report sink.
 * @returns nothing; every failure is reported, never thrown.
 */
function armConfineHook(ctx, guard, warn) {
    if (guard === undefined || guard === null) return;
    if (typeof ctx?.inject !== 'function') {
        warn('sandbox-temp-confine-hook', 'this context cannot mount an optional service, so the sandbox confine hook is not installed; a deleted private temp root is then repaired only by a confined run of this plugin\'s own rows or by the timer.');
        return;
    }
    try {
        ctx.inject(['sandbox'], (scoped) => {
            // The service object belongs to another package: read it defensively.
            let sandbox;
            try {
                sandbox = scoped.sandbox;
            } catch {
                sandbox = undefined;
            }
            const hook = hookSandboxConfine(sandbox, guard, { warn });
            // A seam another row already wrapped is SHARED, not re-wrapped: the call still
            // succeeds (hook.adopted), the wrapper re-points at THIS row's guard and report
            // sink, and the release registered below drops only this row's custody. So two
            // rows in one process can never disarm each other's hook.
            if (!hook.installed) {
                warn('sandbox-temp-confine-hook', 'the sandbox confine hook was not installed (' + hook.reason + (hook.detail === undefined ? '' : ': ' + hook.detail) + '); a deleted private temp root is then repaired only by a confined run of this plugin\'s own rows or by the timer.');
                return;
            }
            // Disposal restores the seam exactly as it was found, so a row reload cannot
            // leave a wrapper behind on a class that outlives this row.
            if (typeof scoped.effect === 'function') scoped.effect(() => hook.restore);
        });
    } catch (error) {
        warn('sandbox-temp-confine-hook', 'could not mount the sandbox confine hook (' + String(error?.message ?? error) + '); the private temp root is then repaired only by a confined run of this plugin\'s own rows or by the timer.');
    }
}

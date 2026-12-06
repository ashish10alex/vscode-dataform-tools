import fs from 'fs';
import os from 'os';
import path from 'path';
import { shellJoin } from '../backend/shellQuote';
import type { BackendName } from '../project/detection';

/*
 * Pure helpers for building `xf cost` / `xf impact` command lines, reading xf config keys,
 * and generating OS-specific install commands. Kept free of `vscode` so they can be unit tested directly.
 */

export type XfCheck = 'cost' | 'impact';

export const XF_DOCS_URL = 'https://xf.dataformtools.com';

export interface XfInstallOption {
    label: string;
    description: string;
    command: string;
}

/** Install methods for `xf`, ordered with the recommended one for `platform` first */
export function xfInstallOptions(platform: NodeJS.Platform = process.platform): XfInstallOption[] {
    if (platform === 'darwin') {
        return [
            { label: 'Homebrew (recommended)', description: 'macOS', command: 'brew install --cask ashish10alex/tap/xf' },
            { label: 'Install script', description: 'curl', command: 'curl -fsSL https://xf.dataformtools.com/install.sh | sh' },
            { label: 'Go install', description: 'Requires Go', command: 'go install github.com/ashish10alex/xf/cmd/xf@latest' },
        ];
    }
    if (platform === 'win32') {
        return [
            { label: 'winget (recommended)', description: 'Windows', command: 'winget install AshishAlex.xf' },
            { label: 'Scoop', description: 'Windows', command: 'scoop bucket add ashish10alex https://github.com/ashish10alex/scoop-bucket && scoop install xf' },
            { label: 'Install script', description: 'PowerShell', command: 'powershell -c "irm https://raw.githubusercontent.com/ashish10alex/xf/main/scripts/install.ps1 | iex"' },
            { label: 'Go install', description: 'Requires Go', command: 'go install github.com/ashish10alex/xf/cmd/xf@latest' },
        ];
    }
    return [
        { label: 'Install script (recommended)', description: 'curl', command: 'curl -fsSL https://xf.dataformtools.com/install.sh | sh' },
        { label: 'Go install', description: 'Requires Go', command: 'go install github.com/ashish10alex/xf/cmd/xf@latest' },
    ];
}

/**
 * Top-level keys with meaningful values in an xf JSON config file, or an empty set when absent or unreadable.
 * `null` and empty strings are treated as unset, except `prodCompilerOptions: ""` which explicitly tells xf
 * that the project's default targets are prod.
 */
export function readXfConfigKeysFromFile(filePath: string): Set<string> {
    try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const keys = new Set<string>();
            for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
                if (value === null || value === undefined) {
                    continue;
                }
                if (typeof value === 'string' && value.trim() === '' && key !== 'prodCompilerOptions') {
                    continue;
                }
                keys.add(key);
            }
            return keys;
        }
    } catch {
        // Missing or unreadable config: xf will report any syntax problem itself
    }
    return new Set();
}

/** Top-level keys set in `<projectRoot>/.xf/config.json`. */
export function readXfConfigKeys(projectRoot: string): Set<string> {
    return readXfConfigKeysFromFile(path.join(projectRoot, '.xf', 'config.json'));
}

/** Top-level keys set in the user's xf config (`$XDG_CONFIG_HOME/xf/config.json` or `~/.config/xf/config.json`). */
export function readUserXfConfigKeys(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): Set<string> {
    const configBase = env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, '.config');
    return readXfConfigKeysFromFile(path.join(configBase, 'xf', 'config.json'));
}

export interface ScopedSetting<T> {
    value: T;
    /** `workspace`: workspace folder, nested project `.vscode/settings.json`, or workspace setting; `global`: VS Code user setting */
    scope: 'workspace' | 'global';
}

/**
 * Resolves whether a VS Code setting should be forwarded to xf as a CLI flag, preserving xf's precedence:
 * `defaults < ~/.config/xf/config.json < .xf/config.json < flags`.
 * - Never overrides a key already set in `.xf/config.json`.
 * - Never lets a VS Code global (user) setting override a key already set in `~/.config/xf/config.json`.
 * - Workspace / nested-project settings still forward when only `~/.config/xf/config.json` has the key.
 */
export function resolveForwardedSetting<T>(
    xfKey: string,
    setting: ScopedSetting<T> | undefined,
    projectConfigKeys: ReadonlySet<string>,
    userConfigKeys: ReadonlySet<string>,
): T | undefined {
    if (!setting) {
        return undefined;
    }
    if (projectConfigKeys.has(xfKey)) {
        return undefined;
    }
    if (setting.scope === 'global' && userConfigKeys.has(xfKey)) {
        return undefined;
    }
    return setting.value;
}

export interface XfCommandOptions {
    executable: string;
    check: XfCheck;
    backend?: BackendName;
    /** True when the project directory holds both Dataform and dbt settings files */
    ambiguousBackend?: boolean;
    /** Explicitly configured default branch (not VS Code's built-in default) */
    defaultBranch?: string;
    /** Resolved Dataform CLI path when not on PATH (e.g. local `node_modules/.bin/dataform` or setting) */
    dataformBin?: string;
    /** Explicitly configured Dataform prodCompilerOptions; `""` means default targets are prod */
    prodCompilerOptions?: string;
    /** Explicitly configured Dataform compilerOptions (forwarded only to `xf impact`) */
    devCompilerOptions?: string;
    /** Resolved dbt binary path when not on PATH (e.g. `.venv`, Python extension, or setting) */
    dbtBin?: string;
    /** Active dbt target (panel workspace override or explicit setting) */
    dbtTarget?: string;
    /** True when `dbtTarget` comes from the panel's workspace override, which takes priority over `.xf/config.json` */
    dbtTargetOverridden?: boolean;
    /** Explicitly configured dbtProdTarget */
    dbtProdTarget?: string;
    /** Explicitly enabled dbtCompileWithHooks */
    dbtCompileWithHooks?: boolean;
    /** Keys already defined in `.xf/config.json`, which CLI flags must not override */
    xfConfigKeys?: ReadonlySet<string>;
    platform?: NodeJS.Platform;
}

/**
 * Builds the `xf cost` or `xf impact` shell command to run from the project root.
 * Only forwards settings that are explicitly configured and not already set in `.xf/config.json`
 * (except an active panel dbt target override, which intentionally overrides project defaults).
 */
export function buildXfCheckCommand(options: XfCommandOptions): string {
    const configKeys = options.xfConfigKeys ?? new Set<string>();
    const args: string[] = [options.executable, options.check];

    if (options.ambiguousBackend && options.backend) {
        args.push(`--backend=${options.backend}`);
    }

    const defaultBranch = options.defaultBranch?.trim();
    if (defaultBranch && !configKeys.has('defaultBranch')) {
        args.push(`--default-branch=${defaultBranch}`);
    }

    if (options.backend === 'dataform') {
        const dataformBin = options.dataformBin?.trim();
        if (dataformBin && !configKeys.has('dataformBin')) {
            args.push(`--dataform-bin=${dataformBin}`);
        }
        if (options.prodCompilerOptions !== undefined && !configKeys.has('prodCompilerOptions')) {
            args.push(`--prod-compiler-options=${options.prodCompilerOptions.trim()}`);
        }
        const devOptions = options.devCompilerOptions?.trim();
        // `xf cost` has no --dev-compiler-options flag; only `xf impact` folds dev runs into prod targets
        if (options.check === 'impact' && devOptions && !configKeys.has('devCompilerOptions')) {
            args.push(`--dev-compiler-options=${devOptions}`);
        }
    } else if (options.backend === 'dbt') {
        const dbtBin = options.dbtBin?.trim();
        if (dbtBin && !configKeys.has('dbtBin')) {
            args.push(`--dbt-bin=${dbtBin}`);
        }
        const dbtTarget = options.dbtTarget?.trim();
        if (dbtTarget && (options.dbtTargetOverridden || !configKeys.has('dbtTarget'))) {
            args.push(`--dbt-target=${dbtTarget}`);
        }
        const dbtProdTarget = options.dbtProdTarget?.trim();
        if (dbtProdTarget && !configKeys.has('dbtProdTarget')) {
            args.push(`--dbt-prod-target=${dbtProdTarget}`);
        }
        if (options.dbtCompileWithHooks && !configKeys.has('dbtCompileWithHooks')) {
            args.push('--dbt-compile-with-hooks');
        }
    }

    return shellJoin(args, options.platform);
}

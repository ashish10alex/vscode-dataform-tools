import path from 'path';
import * as vscode from 'vscode';
import { logger } from '../logger';
import { projectLabel, projects } from '../project';
import type { BackendName } from '../project/detection';
import { dbtSettings } from '../project/dbtCompile';
import { dbtTool } from '../project/dbtTool';
import { extensionConfiguration } from '../project/settings';
import { lookForExecutableAgain, prefetchExecutablePath, resolveExecutable } from '../utils/executableResolver';
import { createTerminalWhenReady, sendTextWhenReady } from '../utils/terminalReady';
import {
    ScopedSetting,
    XF_DOCS_URL,
    XfCheck,
    buildXfCheckCommand,
    readUserXfConfigKeys,
    readXfConfigKeys,
    resolveForwardedSetting,
    xfInstallOptions,
} from './command';

/*
 * Launches `xf cost` / `xf impact` in a dedicated VS Code terminal for the active Dataform or dbt Project,
 * or guides the user through installing `xf` when it is not yet available.
 */

export type { XfCheck } from './command';

interface TerminalEntry {
    terminal: vscode.Terminal;
    profilesDir?: string;
}

/** Reused per Project root while idle and its env matches; closed or busy terminals are replaced */
const terminals = new Map<string, TerminalEntry>();
/** Terminals with a shell-integration execution currently running */
const busyTerminals = new Set<vscode.Terminal>();

export function initXf(context: vscode.ExtensionContext) {
    context.subscriptions.push(
        vscode.window.onDidCloseTerminal((closed) => {
            busyTerminals.delete(closed);
            for (const [root, entry] of terminals) {
                if (entry.terminal === closed) {
                    terminals.delete(root);
                }
            }
        }),
    );
    if (vscode.window.onDidStartTerminalShellExecution) {
        context.subscriptions.push(
            vscode.window.onDidStartTerminalShellExecution(({ terminal }) => {
                busyTerminals.add(terminal);
            }),
        );
    }
    if (vscode.window.onDidEndTerminalShellExecution) {
        context.subscriptions.push(
            vscode.window.onDidEndTerminalShellExecution(({ terminal }) => {
                busyTerminals.delete(terminal);
            }),
        );
    }
}

function terminalFor(root: string, profilesDir?: string): vscode.Terminal {
    const existing = terminals.get(root);
    const reusable = existing
        && existing.terminal.exitStatus === undefined
        && vscode.window.terminals.includes(existing.terminal)
        && existing.profilesDir === profilesDir
        && !busyTerminals.has(existing.terminal);
    if (reusable) {
        return existing.terminal;
    }
    const label = projectLabel(root) ?? path.basename(root);
    const terminal = createTerminalWhenReady({
        name: label ? `xf · ${label}` : 'xf',
        cwd: root,
        ...(profilesDir ? { env: { DBT_PROFILES_DIR: profilesDir } } : {}),
    });
    terminals.set(root, { terminal, profilesDir });
    return terminal;
}

/** Value explicitly configured by the user or workspace (including nested `.vscode/settings.json`), ignoring the built-in default */
export function explicitSetting<T>(config: vscode.WorkspaceConfiguration, key: string): ScopedSetting<T> | undefined {
    const inspected = config.inspect<T>(key);
    if (!inspected) {
        return undefined;
    }
    if (inspected.workspaceFolderValue !== undefined) {
        return { value: inspected.workspaceFolderValue, scope: 'workspace' };
    }
    if (inspected.workspaceValue !== undefined) {
        return { value: inspected.workspaceValue, scope: 'workspace' };
    }
    if (inspected.globalValue !== undefined) {
        return { value: inspected.globalValue, scope: 'global' };
    }
    return undefined;
}

export interface XfTarget {
    root?: string;
    backend?: BackendName;
}

export interface ResolvedXfTarget {
    root: string;
    backend?: BackendName;
    ambiguousBackend: boolean;
}

export interface ProjectLike {
    root: string;
    backend: BackendName;
}

/**
 * Resolves a target root + backend against the window's known Projects without ever applying an explicit
 * `target.backend` to an unrelated root. Returns `'pick'` when multiple Projects exist and none is active.
 */
export function matchXfTarget(
    target: XfTarget | undefined,
    allProjects: readonly ProjectLike[],
    active: ProjectLike | undefined,
): ResolvedXfTarget | 'pick' | 'none' {
    if (target?.root) {
        const atRoot = allProjects.filter((project) => project.root === target.root);
        const matchingBackend = target.backend && atRoot.some((project) => project.backend === target.backend)
            ? target.backend
            : atRoot.length === 1
                ? atRoot[0].backend
                : atRoot.length === 0
                    ? target.backend
                    : undefined;
        return { root: target.root, backend: matchingBackend, ambiguousBackend: atRoot.length > 1 };
    }
    const chosen = active ?? (allProjects.length === 1 ? allProjects[0] : undefined);
    if (chosen) {
        const atRoot = allProjects.filter((project) => project.root === chosen.root);
        // Only honour target.backend if that backend actually exists at `chosen.root`
        const backend = target?.backend && atRoot.some((project) => project.backend === target.backend)
            ? target.backend
            : chosen.backend;
        return { root: chosen.root, backend, ambiguousBackend: atRoot.length > 1 };
    }
    return allProjects.length > 1 ? 'pick' : 'none';
}

async function resolveTarget(target?: XfTarget): Promise<ResolvedXfTarget | 'cancelled' | 'none'> {
    const matched = matchXfTarget(target, projects.projects, projects.active);
    if (matched !== 'pick') {
        return matched;
    }
    const items = projects.projects.map((project) => ({
        label: projectLabel(project.root) ?? path.basename(project.root),
        description: project.backend,
        detail: project.root,
        project,
    }));
    const picked = await vscode.window.showQuickPick(items, {
        title: 'Choose a Dataform or dbt project for xf',
        placeHolder: 'Select the project to check',
    });
    if (!picked) {
        return 'cancelled';
    }
    const atRoot = projects.projects.filter((project) => project.root === picked.project.root);
    return {
        root: picked.project.root,
        backend: picked.project.backend,
        ambiguousBackend: atRoot.length > 1,
    };
}

async function resolveXfExecutable(root: string): Promise<string | null> {
    const cached = await prefetchExecutablePath('xf', root);
    if (cached) {
        return cached;
    }
    // Re-check once on miss so a user who just installed xf in a terminal doesn't hit a stale cache entry
    const foundNow = await lookForExecutableAgain('xf', root);
    return foundNow ? await prefetchExecutablePath('xf', root) : null;
}

interface InstallPickItem extends vscode.QuickPickItem {
    action: 'install' | 'copy' | 'docs' | 'recheck';
    command?: string;
}

async function promptInstallXf(check: XfCheck, target: ResolvedXfTarget): Promise<void> {
    const options = xfInstallOptions();
    const recommended = options[0];
    const items: InstallPickItem[] = [
        ...options.map((option): InstallPickItem => ({
            label: `$(terminal) Install with ${option.label}`,
            description: option.description,
            detail: option.command,
            action: 'install',
            command: option.command,
        })),
        {
            label: '$(copy) Copy install command',
            description: recommended.label,
            detail: recommended.command,
            action: 'copy',
            command: recommended.command,
        },
        {
            label: '$(link-external) Open xf documentation',
            detail: XF_DOCS_URL,
            action: 'docs',
        },
        {
            label: '$(refresh) Check for xf again',
            detail: 'Re-scan PATH and common install locations',
            action: 'recheck',
        },
    ];

    const picked = await vscode.window.showQuickPick(items, {
        title: `Install xf to check branch ${check}`,
        placeHolder: 'xf was not found on PATH. Choose how to install it, or open the docs.',
        ignoreFocusOut: true,
    });
    if (!picked) {
        return;
    }

    switch (picked.action) {
        case 'install': {
            if (!picked.command) {
                return;
            }
            const terminal = createTerminalWhenReady({ name: 'Install xf' });
            terminal.show();
            await sendTextWhenReady(terminal, picked.command);
            const runAgain = `Run xf ${check}`;
            void vscode.window
                .showInformationMessage(`Installing xf in the terminal. Once it finishes, run xf ${check}.`, runAgain)
                .then((choice) => {
                    if (choice === runAgain) {
                        void runXfCheck(check, { root: target.root, backend: target.backend });
                    }
                });
            return;
        }
        case 'copy': {
            if (!picked.command) {
                return;
            }
            await vscode.env.clipboard.writeText(picked.command);
            const openDocs = 'Open xf docs';
            void vscode.window.showInformationMessage(`Copied: ${picked.command}`, openDocs).then((choice) => {
                if (choice === openDocs) {
                    void vscode.env.openExternal(vscode.Uri.parse(XF_DOCS_URL));
                }
            });
            return;
        }
        case 'docs':
            await vscode.env.openExternal(vscode.Uri.parse(XF_DOCS_URL));
            return;
        case 'recheck': {
            const executable = await resolveXfExecutable(target.root);
            if (executable) {
                await launchXfInTerminal(executable, check, target);
            } else {
                const retry = 'Install options…';
                void vscode.window
                    .showWarningMessage('xf was still not found on PATH or in common install locations.', retry)
                    .then((choice) => {
                        if (choice === retry) {
                            void promptInstallXf(check, target);
                        }
                    });
            }
            return;
        }
    }
}

function resolveDataformBinForXf(
    root: string,
    config: vscode.WorkspaceConfiguration,
    projectConfigKeys: ReadonlySet<string>,
    userConfigKeys: ReadonlySet<string>,
): string | undefined {
    if (projectConfigKeys.has('dataformBin')) {
        return undefined;
    }
    const resolved = resolveExecutable('dataform', root);
    if (!resolved.path || resolved.foundBy === 'path') {
        return undefined;
    }
    if (resolved.foundBy === 'projectLocal') {
        return resolved.path;
    }
    if (resolved.foundBy === 'setting') {
        const setting = explicitSetting<string>(config, 'dataformExecutablePath');
        return resolveForwardedSetting('dataformBin', setting ? { value: resolved.path, scope: setting.scope } : undefined, projectConfigKeys, userConfigKeys);
    }
    // Common install location outside PATH: only pass if user config didn't explicitly pick a binary
    return userConfigKeys.has('dataformBin') ? undefined : resolved.path;
}

async function resolveDbtBinForXf(
    root: string,
    config: vscode.WorkspaceConfiguration,
    projectConfigKeys: ReadonlySet<string>,
    userConfigKeys: ReadonlySet<string>,
): Promise<string | undefined> {
    if (projectConfigKeys.has('dbtBin')) {
        return undefined;
    }
    const tool = await dbtTool(root);
    if (tool.status !== 'found' || tool.foundBy === 'PATH') {
        return undefined;
    }
    if (tool.foundBy.includes('dbtExecutablePath')) {
        const setting = explicitSetting<string>(config, 'dbtExecutablePath');
        return resolveForwardedSetting('dbtBin', setting ? { value: tool.path, scope: setting.scope } : undefined, projectConfigKeys, userConfigKeys);
    }
    // Project-local venv / Python extension environment beats global user config; generic common dirs do not
    const isProjectSpecific = tool.foundBy.includes('.venv') || tool.foundBy.includes('venv') || tool.foundBy.includes('Python');
    if (isProjectSpecific) {
        return tool.path;
    }
    return userConfigKeys.has('dbtBin') ? undefined : tool.path;
}

async function launchXfInTerminal(executable: string, check: XfCheck, target: ResolvedXfTarget): Promise<void> {
    const config = extensionConfiguration(vscode.Uri.file(target.root));
    const projectConfigKeys = readXfConfigKeys(target.root);
    const userConfigKeys = readUserXfConfigKeys();

    const forward = <T>(xfKey: string, settingKey: string): T | undefined =>
        resolveForwardedSetting(xfKey, explicitSetting<T>(config, settingKey), projectConfigKeys, userConfigKeys);

    let dataformBin: string | undefined;
    let dbtBin: string | undefined;
    let dbtTarget: string | undefined;
    let dbtTargetOverridden = false;
    let dbtProdTarget: string | undefined;
    let dbtCompileWithHooks: boolean | undefined;
    let profilesDir: string | undefined;

    if (target.backend === 'dataform') {
        dataformBin = resolveDataformBinForXf(target.root, config, projectConfigKeys, userConfigKeys);
    } else if (target.backend === 'dbt') {
        const dbt = dbtSettings(target.root);
        dbtBin = await resolveDbtBinForXf(target.root, config, projectConfigKeys, userConfigKeys);
        if (dbt.overridden && dbt.target) {
            dbtTarget = dbt.target;
            dbtTargetOverridden = true;
        } else {
            dbtTarget = forward<string>('dbtTarget', 'dbtTarget');
        }
        dbtProdTarget = forward<string>('dbtProdTarget', 'dbtProdTarget');
        dbtCompileWithHooks = forward<boolean>('dbtCompileWithHooks', 'dbtCompileWithHooks');
        if (dbt.profilesDir) {
            profilesDir = path.resolve(target.root, dbt.profilesDir);
        }
    }

    const command = buildXfCheckCommand({
        executable,
        check,
        backend: target.backend,
        ambiguousBackend: target.ambiguousBackend,
        defaultBranch: forward<string>('defaultBranch', 'defaultBranch'),
        dataformBin,
        prodCompilerOptions: target.backend === 'dataform' ? forward<string>('prodCompilerOptions', 'prodCompilerOptions') : undefined,
        devCompilerOptions: target.backend === 'dataform' ? forward<string>('devCompilerOptions', 'compilerOptions') : undefined,
        dbtBin,
        dbtTarget,
        dbtTargetOverridden,
        dbtProdTarget,
        dbtCompileWithHooks,
        xfConfigKeys: projectConfigKeys,
    });

    const terminal = terminalFor(target.root, profilesDir);
    terminal.show();
    await sendTextWhenReady(terminal, command);
    logger.info(`xf: sent to the terminal, from ${target.root}: ${command}`);
}

/**
 * Runs `xf cost` or `xf impact` for the resolved Dataform or dbt Project in a dedicated terminal.
 * If `xf` is not installed, opens an OS-aware install picker instead.
 */
export async function runXfCheck(check: XfCheck, explicitTarget?: XfTarget): Promise<void> {
    const target = await resolveTarget(explicitTarget);
    if (target === 'cancelled') {
        return;
    }
    if (target === 'none') {
        vscode.window.showInformationMessage('Open a Dataform or dbt project to run xf.');
        return;
    }

    const executable = await resolveXfExecutable(target.root);
    if (!executable) {
        await promptInstallXf(check, target);
        return;
    }

    await launchXfInTerminal(executable, check, target);
}

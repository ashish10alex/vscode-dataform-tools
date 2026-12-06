import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type * as vscode from 'vscode';
import { suite, test } from 'mocha';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
    buildXfCheckCommand,
    readUserXfConfigKeys,
    readXfConfigKeys,
    resolveForwardedSetting,
    xfInstallOptions,
} from '../../xf/command';
import { explicitSetting, matchXfTarget } from '../../xf';
import { getCommonExecutablePaths } from '../../utils/executableResolver';
import { CostEstimatorTab } from '../../../webviews/preview_compiled/components/CostEstimatorTab';
import { ImpactSummary } from '../../../webviews/column_lineage/ImpactSummary';
import type { Bridge } from '../../../webviews/column_lineage/bridge';
import type { PanelState } from '../../../webviews/preview_compiled/types';
import { EMPTY_DATAFORM_BLOCK } from '../../shared/panelState';

suite('xf handoff', () => {
    suite('xfInstallOptions', () => {
        test('puts Homebrew first on macOS', () => {
            const options = xfInstallOptions('darwin');
            assert.strictEqual(options[0].command, 'brew install --cask ashish10alex/tap/xf');
            assert.ok(options.some((option) => option.command.includes('install.sh')));
            assert.ok(options.some((option) => option.command.includes('go install')));
        });

        test('puts winget first on Windows and includes Scoop, PowerShell script and Go', () => {
            const options = xfInstallOptions('win32');
            assert.strictEqual(options[0].command, 'winget install AshishAlex.xf');
            assert.ok(options.some((option) => option.command.includes('scoop install xf')));
            assert.ok(options.some((option) => option.command.includes('install.ps1')));
            assert.ok(options.some((option) => option.command.includes('go install')));
        });

        test('puts install script first on Linux', () => {
            const options = xfInstallOptions('linux');
            assert.strictEqual(options[0].command, 'curl -fsSL https://xf.dataformtools.com/install.sh | sh');
            assert.ok(options.some((option) => option.command.includes('go install')));
        });
    });

    suite('xf config file reading & precedence', () => {
        test('readXfConfigKeys ignores null and empty strings except prodCompilerOptions: ""', () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xf-config-'));
            try {
                assert.deepStrictEqual([...readXfConfigKeys(dir)], []);

                fs.mkdirSync(path.join(dir, '.xf'), { recursive: true });
                fs.writeFileSync(path.join(dir, '.xf', 'config.json'), JSON.stringify({
                    defaultBranch: 'develop',
                    prodCompilerOptions: '',
                    devCompilerOptions: '   ',
                    dbtTarget: null,
                    dbtCompileWithHooks: false,
                }));
                assert.deepStrictEqual([...readXfConfigKeys(dir)].sort(), ['dbtCompileWithHooks', 'defaultBranch', 'prodCompilerOptions']);

                fs.writeFileSync(path.join(dir, '.xf', 'config.json'), '{not valid json');
                assert.deepStrictEqual([...readXfConfigKeys(dir)], []);

                fs.writeFileSync(path.join(dir, '.xf', 'config.json'), '["not", "an", "object"]');
                assert.deepStrictEqual([...readXfConfigKeys(dir)], []);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test('readUserXfConfigKeys reads $XDG_CONFIG_HOME/xf/config.json and falls back to ~/.config/xf/config.json', () => {
            const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xf-user-config-'));
            try {
                const xdg = path.join(root, 'xdg');
                const home = path.join(root, 'home');
                fs.mkdirSync(path.join(xdg, 'xf'), { recursive: true });
                fs.mkdirSync(path.join(home, '.config', 'xf'), { recursive: true });
                fs.writeFileSync(path.join(xdg, 'xf', 'config.json'), JSON.stringify({ prodCompilerOptions: '--vars=env=prod' }));
                fs.writeFileSync(path.join(home, '.config', 'xf', 'config.json'), JSON.stringify({ defaultBranch: 'main' }));

                assert.deepStrictEqual([...readUserXfConfigKeys({ XDG_CONFIG_HOME: xdg }, home)], ['prodCompilerOptions']);
                assert.deepStrictEqual([...readUserXfConfigKeys({}, home)], ['defaultBranch']);
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        });

        test('resolveForwardedSetting preserves defaults < user config < project config < flags', () => {
            const projectKeys = new Set(['defaultBranch']);
            const userKeys = new Set(['prodCompilerOptions']);

            // Project config always wins over both workspace and global VS Code settings
            assert.strictEqual(resolveForwardedSetting('defaultBranch', { value: 'main', scope: 'workspace' }, projectKeys, userKeys), undefined);
            assert.strictEqual(resolveForwardedSetting('defaultBranch', { value: 'main', scope: 'global' }, projectKeys, userKeys), undefined);

            // User ~/.config/xf/config.json wins over VS Code global setting, but workspace/nested setting still forwards
            assert.strictEqual(resolveForwardedSetting('prodCompilerOptions', { value: '', scope: 'global' }, projectKeys, userKeys), undefined);
            assert.strictEqual(resolveForwardedSetting('prodCompilerOptions', { value: '--default-database=prod', scope: 'workspace' }, projectKeys, userKeys), '--default-database=prod');

            // Unconfigured keys in xf config forward from either scope
            assert.strictEqual(resolveForwardedSetting('dbtProdTarget', { value: 'prod', scope: 'global' }, projectKeys, userKeys), 'prod');
        });

        test('explicitSetting ignores built-in defaultValue and distinguishes workspace vs global scope', () => {
            const mockConfig = (inspected: Record<string, unknown> | undefined) => ({
                inspect: () => inspected,
            }) as unknown as vscode.WorkspaceConfiguration;

            assert.strictEqual(explicitSetting(mockConfig({ key: 'defaultBranch', defaultValue: 'main' }), 'defaultBranch'), undefined);
            assert.deepStrictEqual(
                explicitSetting(mockConfig({ key: 'defaultBranch', defaultValue: 'main', globalValue: 'develop' }), 'defaultBranch'),
                { value: 'develop', scope: 'global' },
            );
            assert.deepStrictEqual(
                explicitSetting(mockConfig({ key: 'defaultBranch', defaultValue: 'main', globalValue: 'develop', workspaceValue: 'staging' }), 'defaultBranch'),
                { value: 'staging', scope: 'workspace' },
            );
            assert.deepStrictEqual(
                explicitSetting(mockConfig({ key: 'defaultBranch', globalValue: 'develop', workspaceValue: 'staging', workspaceFolderValue: 'nested' }), 'defaultBranch'),
                { value: 'nested', scope: 'workspace' },
            );
        });
    });

    suite('matchXfTarget', () => {
        const df = { root: '/repo/df', backend: 'dataform' as const };
        const dbt = { root: '/repo/dbt', backend: 'dbt' as const };
        const bothDf = { root: '/repo/both', backend: 'dataform' as const };
        const bothDbt = { root: '/repo/both', backend: 'dbt' as const };

        test('never applies an explicit backend to an unrelated fallback root', () => {
            // Regression: panel sends { root: undefined, backend: 'dataform' } while active Project is dbt
            const matched = matchXfTarget({ root: undefined, backend: 'dataform' }, [dbt], dbt);
            assert.deepStrictEqual(matched, { root: '/repo/dbt', backend: 'dbt', ambiguousBackend: false });
        });

        test('honours explicit backend on a dual-backend root and marks ambiguousBackend', () => {
            const matched = matchXfTarget({ root: '/repo/both', backend: 'dbt' }, [bothDf, bothDbt], bothDf);
            assert.deepStrictEqual(matched, { root: '/repo/both', backend: 'dbt', ambiguousBackend: true });
        });

        test('asks to pick when multiple projects exist and none is active', () => {
            assert.strictEqual(matchXfTarget(undefined, [df, dbt], undefined), 'pick');
            assert.strictEqual(matchXfTarget(undefined, [], undefined), 'none');
            assert.deepStrictEqual(matchXfTarget(undefined, [dbt], undefined), { root: '/repo/dbt', backend: 'dbt', ambiguousBackend: false });
        });
    });

    suite('buildXfCheckCommand', () => {
        test('builds bare command when no extra settings are configured', () => {
            const cmd = buildXfCheckCommand({
                executable: '/opt/homebrew/bin/xf',
                check: 'cost',
                backend: 'dataform',
                platform: 'darwin',
            });
            assert.strictEqual(cmd, '/opt/homebrew/bin/xf cost');
        });

        test('forwards Dataform settings, --dataform-bin, and passes --dev-compiler-options only for impact', () => {
            const impactCmd = buildXfCheckCommand({
                executable: 'xf',
                check: 'impact',
                backend: 'dataform',
                defaultBranch: 'develop',
                dataformBin: '/repo/node_modules/.bin/dataform',
                prodCompilerOptions: '--default-database=prod-proj --vars=env=prod',
                devCompilerOptions: '--schema-suffix=dev',
                platform: 'darwin',
            });
            assert.strictEqual(
                impactCmd,
                "xf impact --default-branch=develop --dataform-bin=/repo/node_modules/.bin/dataform '--prod-compiler-options=--default-database=prod-proj --vars=env=prod' --dev-compiler-options=--schema-suffix=dev",
            );

            const costCmd = buildXfCheckCommand({
                executable: 'xf',
                check: 'cost',
                backend: 'dataform',
                defaultBranch: 'develop',
                dataformBin: '/repo/node_modules/.bin/dataform',
                prodCompilerOptions: '--default-database=prod-proj',
                devCompilerOptions: '--schema-suffix=dev',
                platform: 'darwin',
            });
            assert.strictEqual(
                costCmd,
                'xf cost --default-branch=develop --dataform-bin=/repo/node_modules/.bin/dataform --prod-compiler-options=--default-database=prod-proj',
            );
        });

        test('forwards explicit empty prodCompilerOptions as --prod-compiler-options=', () => {
            const cmd = buildXfCheckCommand({
                executable: 'xf',
                check: 'impact',
                backend: 'dataform',
                prodCompilerOptions: '',
                platform: 'darwin',
            });
            assert.strictEqual(cmd, 'xf impact --prod-compiler-options=');
        });

        test('forwards dbt settings, --dbt-bin, and --backend when directory has both backends', () => {
            const cmd = buildXfCheckCommand({
                executable: 'xf',
                check: 'cost',
                backend: 'dbt',
                ambiguousBackend: true,
                defaultBranch: 'main',
                dbtBin: '/repo/.venv/bin/dbt',
                dbtTarget: 'dev',
                dbtProdTarget: 'prod',
                dbtCompileWithHooks: true,
                platform: 'linux',
            });
            assert.strictEqual(
                cmd,
                'xf cost --backend=dbt --default-branch=main --dbt-bin=/repo/.venv/bin/dbt --dbt-target=dev --dbt-prod-target=prod --dbt-compile-with-hooks',
            );
        });

        test('panel dbtTarget override beats .xf/config.json dbtTarget while plain setting does not', () => {
            const plain = buildXfCheckCommand({
                executable: 'xf',
                check: 'cost',
                backend: 'dbt',
                dbtTarget: 'dev',
                dbtTargetOverridden: false,
                xfConfigKeys: new Set(['dbtTarget']),
                platform: 'linux',
            });
            assert.strictEqual(plain, 'xf cost');

            const overridden = buildXfCheckCommand({
                executable: 'xf',
                check: 'cost',
                backend: 'dbt',
                dbtTarget: 'qa',
                dbtTargetOverridden: true,
                xfConfigKeys: new Set(['dbtTarget']),
                platform: 'linux',
            });
            assert.strictEqual(overridden, 'xf cost --dbt-target=qa');
        });

        test('does not override keys already set in .xf/config.json', () => {
            const cmd = buildXfCheckCommand({
                executable: 'xf',
                check: 'impact',
                backend: 'dataform',
                defaultBranch: 'develop',
                dataformBin: '/repo/node_modules/.bin/dataform',
                prodCompilerOptions: '--default-database=prod-proj',
                devCompilerOptions: '--schema-suffix=dev',
                xfConfigKeys: new Set(['defaultBranch', 'dataformBin', 'prodCompilerOptions']),
                platform: 'darwin',
            });
            assert.strictEqual(cmd, 'xf impact --dev-compiler-options=--schema-suffix=dev');
        });

        test('quotes Windows cmd arguments safely (spaces, =, % and quotes)', () => {
            const cmd = buildXfCheckCommand({
                executable: 'C:\\Users\\First Last\\go\\bin\\xf.exe',
                check: 'impact',
                backend: 'dataform',
                prodCompilerOptions: '--table-prefix="AA" --vars=pct=%HOME%',
                platform: 'win32',
            });
            assert.ok(cmd.startsWith('"C:\\Users\\First Last\\go\\bin\\xf.exe" impact '));
            assert.ok(cmd.includes('^"'), 'embedded quotes should be caret-escaped for cmd');
            assert.ok(cmd.includes('^%HOME^%'), 'embedded % should be caret-escaped for cmd');
        });
    });

    suite('xf executable discovery', () => {
        test('includes $GOBIN, multiple $GOPATH entries, and ~/go/bin on POSIX', () => {
            const paths = getCommonExecutablePaths('xf', {
                windows: false,
                delimiter: ':',
                env: { HOME: '/Users/alice', GOBIN: '/custom/gobin', GOPATH: '/go1:/go2' },
            });
            assert.ok(paths.includes('/custom/gobin/xf'));
            assert.ok(paths.includes('/go1/bin/xf'));
            assert.ok(paths.includes('/go2/bin/xf'));
            assert.ok(paths.includes('/Users/alice/go/bin/xf'));
            assert.ok(paths.includes('/opt/homebrew/bin/xf'));
            assert.ok(paths.includes('/Users/alice/.local/bin/xf'));
        });

        test('includes Windows install script, WinGet, Scoop and Go locations on win32', () => {
            const paths = getCommonExecutablePaths('xf', {
                windows: true,
                delimiter: ';',
                env: {
                    USERPROFILE: 'C:\\Users\\Alice',
                    LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
                    ProgramFiles: 'C:\\Program Files',
                    GOBIN: 'C:\\tools\\gobin',
                    GOPATH: 'C:\\gopath1;C:\\gopath2',
                },
            });
            assert.ok(paths.includes('C:\\tools\\gobin\\xf.exe'));
            assert.ok(paths.includes('C:\\gopath1\\bin\\xf.exe'));
            assert.ok(paths.includes('C:\\gopath2\\bin\\xf.exe'));
            assert.ok(paths.includes('C:\\Users\\Alice\\go\\bin\\xf.exe'));
            assert.ok(paths.includes('C:\\Users\\Alice\\AppData\\Local\\Programs\\xf\\xf.exe'));
            assert.ok(paths.includes('C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WinGet\\Links\\xf.exe'));
            assert.ok(paths.includes('C:\\Program Files\\WinGet\\Links\\xf.exe'));
            assert.ok(paths.includes('C:\\Users\\Alice\\scoop\\shims\\xf.exe'));
        });
    });

    suite('UI handoff affordances', () => {
        test('CostEstimatorTab includes a handoff button to run xf cost', () => {
            const state: PanelState = { dataform: { ...EMPTY_DATAFORM_BLOCK } };
            const html = renderToStaticMarkup(createElement(CostEstimatorTab, { state }));
            assert.ok(html.includes('xf cost'));
            assert.ok(html.includes('Run xf cost'));
        });

        test('ImpactSummary shows the xf impact callout at the top when ready, and hides it while running', () => {
            const bridge: Bridge = { hosted: true, post: () => {}, subscribe: () => () => {} };
            const readyHtml = renderToStaticMarkup(createElement(ImpactSummary, {
                impact: { status: 'ready', changedCount: 1, atRisk: [], safe: [], new: [], unchecked: [] },
                bridge,
                now: Date.now(),
            }));
            assert.ok(readyHtml.includes('Run xf impact'));
            assert.ok(readyHtml.indexOf('Run xf impact') < readyHtml.indexOf('Nothing at risk.'), 'callout should appear near the top of the report');

            const runningHtml = renderToStaticMarkup(createElement(ImpactSummary, {
                impact: { status: 'running', changedCount: 0, atRisk: [], safe: [], new: [], unchecked: [], progress: { phase: 'Checking', done: 0, total: 1 } },
                bridge,
                now: Date.now(),
            }));
            assert.ok(!runningHtml.includes('Run xf impact'));
        });
    });
});

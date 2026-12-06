import * as vscode from 'vscode';
import os from 'os';
import { QueryWtType, Target, WorkflowUrlEntry } from './types';
import { CustomViewProvider } from './views/register-query-results-panel';
import { registerRunsPanel } from './views/register-runs-panel';
import { initRunsController } from './runs/runsController';
import { ownRuns } from './shared/cliRunJobs';
import { dataformCodeActionProviderDisposable, applyCodeActionUsingDiagnosticMessage } from './codeActionProvider';
import { DataformRequireDefinitionProvider, DataformJsDefinitionProvider, DataformCTEDefinitionProvider } from './definitionProvider';
import { DataformColumnHoverProvider, DataformHoverProvider } from './hoverProvider';
import { registerBigQueryFunctionProviders } from './bigquery/functionProviders';
import { registerConfigBlockFeatures } from './configBlock/providers';
import { defaultCdnLinks } from './constants';
import { getWorkspaceFolder, getCurrentFileMetadata, sendNotificationToUserOnExtensionUpdate, selectWorkspaceFolder } from './utils';
import { executableIsAvailable, prewarmCliCompilation } from './utils';
import { initCliCompileCache } from './utils/cliCompileCache';
import { clearExecutablePathCache, prefetchExecutablePath } from './utils/executableResolver';
import { sourcesAutoCompletionDisposable, dependenciesAutoCompletionDisposable, tagsAutoCompletionDisposable, schemaAutoCompletionDisposable } from './completions';
import { runFilesTagsWtOptions } from './runFilesTagsWtOptions';
import { runChangedActionsCommand, RunChangedActionsArgs } from './runChangedActionsCommand';
import { createNewDataformProject } from './createNewDataformProject';
import { AssertionRunnerCodeLensProvider, TagsRunnerCodeLensProvider } from './codeLensProvider';
import { registerCtePreview } from './ctePreviewCommand';
import { cancelBigQueryJob } from './bigqueryRunQuery';
import { renameProvider } from './renameProvider';
import { formatDataformSqlxFile, lintCurrentFile } from './formatCurrentFile';
import { initRemoteCompiler } from './utils/remoteCompiler';
import { clearRemoteCompileCache } from './utils/remoteCompileCache';
import { getQueryStringForPreview, previewDeclaration, previewQueryResults, runQueryInPanel } from './previewQueryResults';
import { runTag } from './runTag';
import { runTests } from './runTests';
import { searchTableColumns } from './searchTableColumns';
import { runCurrentFile } from './runCurrentFile';
import { initLastRun } from './lastRun';
import { initCliRunJobs } from './cliRunJobs';
import { initRunFeedback } from './runFeedback';
import { initChangedActions } from './changedActions';
import { rerunLastExecution } from './rerunLastExecution';
import { CompiledQueryPanel, onDidPostPanelMessage, refreshCompiledQueryPanel, registerCompiledQueryPanel } from './views/register-preview-compiled-panel';
import { initXf, runXfCheck } from './xf';
import type { DbtPanelMessage } from './shared/panelContract';
import type { DbtRunMessage } from './views/register-preview-compiled-panel';
import { initDeferToProd } from './defer/deferStatusBar';
import { initProdTargets } from './defer/prodTargets';
import { registerDeferEditorHints } from './defer/deferEditorHints';
import { dbtRefHintsOf, registerDbtDeferEditorHints } from './defer/dbtDeferEditorHints';
import { registerExecutedSqlProvider } from './workflowJobTelemetry';
import { logger } from './logger';
import { initScratchQueries, isScratchDocument, runScratchQuery } from './scratch';
import { createDependencyGraphPanel } from './views/depedancyGraphPanel';
import { createDependencyInspectorPanel, inspectorForTests } from './views/dependency-inspector-panel';
import { ColumnLineagePanel } from './views/columnLineagePanel';
import { GraphSampleSource, focusFromEditor, wordAtCursor } from './columnLineage/graphSampleSource';
import { SqlxDocumentSymbolProvider } from './documentSymbols';
import { debounce } from './debounce';
import { getPerfSnapshot, perfStart, resetPerf } from './perf';
import { extensionConfiguration } from './project/settings';
import { backendContext, currentDataformRoot, initProjects, projects, requiredTools } from './project';
import { dbtTool, initDbtTools } from './project/dbtTool';
import { clearDbtArtifacts, compileDbtProject, forgetDbtCompile, initDbtCompile } from './project/dbtCompile';
import { initDbtRuns, lastDbtRun } from './project/dbtRun';
import { initDbtChanges } from './project/dbtChanges';
import { initDbtDiagnostics } from './project/dbtDiagnostics';
import { initDbtEditor } from './project/dbtEditor';
import { initDbtWithoutPanel, setDbtWithoutPanel } from './project/dbtWithoutPanel';
import { heldTableCount, initDbtSchemas, setTableFetch } from './project/dbtSchemas';
import { setDbtDryRun } from './project/dbtBigQuery';
import { dbtPreviewFile, dbtRerun, dbtRunChanged, dbtRunFile, dbtRunTag, dbtRunTestsOfFile, dbtRunWithOptions } from './project/dbtCommands';
import { isRemoteMode, resolveDataformOptions } from './project/dataformOptions';

let lastDataformFilePath: string | undefined;


// This method is called when your extension is activated
export async function activate(context: vscode.ExtensionContext) {
    const endActivateSpan = perfStart('activate');
    // Initialize logger at the start
    logger.initialize();
    logger.info('Activating Dataform Tools extension');

    sendNotificationToUserOnExtensionUpdate(context);

    // Add logger to subscriptions for cleanup
    context.subscriptions.push({
        dispose: () => logger.dispose()
    });

    globalThis.declarationsAndTargets = [] as string[];
    globalThis.dataformTags = [] as string[];
    globalThis.isRunningOnWindows = os.platform() === 'win32' ? true : false;
    globalThis.isWsl = vscode.env.remoteName === "wsl";
    globalThis.bigQueryJob = undefined;
    globalThis._bigQueryJobId = undefined;
    globalThis.cancelBigQueryJobSignal = false;
    globalThis.queryLimit = 1000;
    globalThis.diagnosticCollection = undefined;
    globalThis.cdnLinks = defaultCdnLinks;
    globalThis.compiledQuerySchema = undefined;
    globalThis.incrementalCheckBox = false;
    globalThis.schemaAutoCompletions = [];
    globalThis.columnHoverDescription = { fields: [] };
    globalThis.activeEditorFileName = undefined;
    globalThis.activeDocumentObj = undefined;
    globalThis.workspaceFolder = undefined;
    globalThis.errorInPreOpsDenyList = false;
    globalThis.compilerOptionsMap = {};
    globalThis.DEBOUNCE_WAIT = 750;

    initRemoteCompiler(context);
    initLastRun(context);
    initRunFeedback(context);
    // The run history, which the panels show and the CLI runs write
    const runs = initRunsController(context);
    initCliRunJobs(context);
    initChangedActions(context);
    initProjects(context);
    initDbtTools(context);
    initDbtCompile(context);
    initDbtRuns(context);
    initDbtChanges(context);
    initDbtDiagnostics(context);
    initXf(context);
    initDbtSchemas(context);
    initDbtEditor(context);
    initScratchQueries(context);
    initDbtWithoutPanel(context);
    initProdTargets(context);
    initCliCompileCache(context);

    // Searching PATH runs `which`/`where`: do it in the background, then warn about anything missing.
    // Only for a Dataform Project, and only its own tool: a window without one is left alone.
    const activationWorkspaceFolder = currentDataformRoot() ?? projects.projects.find((project) => project.backend === 'dataform')?.root;
    if (activationWorkspaceFolder) {
        const executablesNeeded = requiredTools('dataform', { compilationMode: isRemoteMode() ? 'api' : 'cli' });
        Promise.all(executablesNeeded.map((executable) => prefetchExecutablePath(executable, activationWorkspaceFolder))).then(() => {
            for (const executable of executablesNeeded) {
                executableIsAvailable(executable, true, activationWorkspaceFolder); // Show error if not found
            }
        }).catch((error) => logger.error(`Failed to look up executables: ${error}`));
    }
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
        if (['dataformCliScope', 'dataformExecutablePath', 'gcloudExecutablePath', 'sqlfluffExecutablePath'].some((key) => event.affectsConfiguration(`vscode-dataform-tools.${key}`))) {
            clearExecutablePathCache();
        }
    }));

    diagnosticCollection = vscode.languages.createDiagnosticCollection('myDiagnostics');
    context.subscriptions.push(diagnosticCollection);

    registerCompiledQueryPanel(context);
    initDeferToProd(context, refreshCompiledQueryPanel);

    // Only when the project is unambiguous: the compiled JSON is shared by the whole window
    const dataformFolders = projects.projects.filter((project) => project.backend === 'dataform').map((project) => project.root);
    if (dataformFolders.length === 1) {
        prewarmCliCompilation(dataformFolders[0], resolveDataformOptions(dataformFolders[0])).catch((error) => logger.error(`Failed to prepare the saved compilation: ${error}`));
    }
    registerDeferEditorHints(context);
    registerDbtDeferEditorHints(context);
    registerExecutedSqlProvider(context);

    registerRunsPanel(context, runs);

    const queryResultsViewProvider = new CustomViewProvider(context.extensionUri);
    context.subscriptions.push(vscode.window.registerWebviewViewProvider('queryResultsView', queryResultsViewProvider, {
        webviewOptions: { retainContextWhenHidden: true }
    }));


    context.subscriptions.push(
        vscode.commands.registerCommand('vscode-dataform-tools.runQuery', async () => {
            logger.info('Running query command');
            const editor = vscode.window.activeTextEditor;
            if (editor && isScratchDocument(editor.document)) {
                await runScratchQuery(editor, queryResultsViewProvider);
                return;
            }
            const dbt = CompiledQueryPanel.activeDbtFile();
            if (dbt) {
                await dbtPreviewFile(dbt);
                return;
            }
            await previewQueryResults(queryResultsViewProvider);
        })
    );

    // Runs a query the extension generated rather than one taken from the active file,
    // e.g. the starter GQL query built from a property graph.
    context.subscriptions.push(
        vscode.commands.registerCommand('vscode-dataform-tools.runGeneratedQuery', async (query: string, type: string, place?: QueryWtType['place']) => {
            if (!query) {
                return;
            }
            await runQueryInPanel({ query: query, type: type || "table", ...(place ? { place } : {}) }, queryResultsViewProvider);
        })
    );

    // Previews a declared table from the row of it in the compiled query panel
    context.subscriptions.push(
        vscode.commands.registerCommand('vscode-dataform-tools.previewDeclaration', async (target: QueryWtType['table']) => {
            if (target?.name) {
                await previewDeclaration(target, queryResultsViewProvider);
            }
        })
    );

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.dependencyGraphPanel', async () => {
        createDependencyGraphPanel(context, vscode.ViewColumn.One);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.dependencyInspector', () => {
        const activeFilePath = vscode.window.activeTextEditor?.document?.uri?.fsPath;
        createDependencyInspectorPanel(context, activeFilePath ?? lastDataformFilePath);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.columnLineage', () => {
        // From the compiled query panel no text editor is active, so find the one showing its file
        const editor = vscode.window.activeTextEditor
            ?? vscode.window.visibleTextEditors.find((visible) => visible.document === activeDocumentObj);
        const document = editor?.document ?? activeDocumentObj;
        if (!document) {
            vscode.window.showInformationMessage('Open a .sqlx file to see the lineage of its columns.');
            return;
        }
        // Open as a tab beside the compiled query panel when it sits in another group, rather than splitting again
        const compiledColumn = CompiledQueryPanel.centerPanel?.webviewPanel?.viewColumn;
        const column = compiledColumn !== undefined && compiledColumn !== editor?.viewColumn ? compiledColumn : vscode.ViewColumn.Beside;
        ColumnLineagePanel.showColumns(context, document, editor && wordAtCursor(editor), column);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.columnImpactOfChanges', () => ColumnLineagePanel.showImpact(context)));
    context.subscriptions.push(
        vscode.commands.registerCommand('vscode-dataform-tools.xfCost', () => {
            const dbt = CompiledQueryPanel.activeDbtFile();
            return runXfCheck('cost', dbt ? { root: dbt.project.root, backend: 'dbt' } : undefined);
        }),
        vscode.commands.registerCommand('vscode-dataform-tools.xfImpact', () => {
            const dbt = CompiledQueryPanel.activeDbtFile();
            return runXfCheck('impact', dbt ? { root: dbt.project.root, backend: 'dbt' } : undefined);
        }),
    );

    // For trying the panel where Dataplex has no lineage; in the palette only when developing the extension
    void vscode.commands.executeCommand('setContext', 'vscode-dataform-tools.devMode', context.extensionMode === vscode.ExtensionMode.Development);
    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.traceColumnLineageGuessed', async () => {
        const picked = await focusFromEditor();
        if (picked) {
            const source = new GraphSampleSource(picked.schemas, picked.index);
            ColumnLineagePanel.showTrace(context, picked.focus, source, source.resolveFile);
        }
    }));

    const debouncedActiveEditorChange = debounce(async (editor: vscode.TextEditor | undefined) => {
        const ext = editor?.document?.uri?.fsPath?.split('.').pop();
        if (ext === 'sqlx' || ext === 'js') {
            lastDataformFilePath = editor!.document.uri.fsPath;
        }
        // A scratch query is no file of the Project: the results view keeps the query of what last ran
        if (editor && !isScratchDocument(editor.document) && queryResultsViewProvider._view?.visible) {
            let curFileMeta = await getCurrentFileMetadata(false);
            if (curFileMeta?.fileMetadata) {
                let type = curFileMeta.fileMetadata.queryMeta.type;
                let query = getQueryStringForPreview(curFileMeta.fileMetadata, incrementalCheckBox);
                queryResultsViewProvider._view.webview.postMessage({ "type": type, "incrementalCheckBox": incrementalCheckBox, "query": query });
            }
        }
    }, globalThis.DEBOUNCE_WAIT);

    vscode.window.onDidChangeActiveTextEditor(debouncedActiveEditorChange, null, context.subscriptions);

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.runTests', async (workspaceFolder: string) => {
        await runTests(workspaceFolder);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.cancelQuery', async () => { await cancelBigQueryJob(); }));

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.selectWorkspaceFolder', async () => { await selectWorkspaceFolder(); }));

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.searchTableColumns', async (target?: Target) => { await searchTableColumns(target); }));

    const assertionCodeLensProvider = new AssertionRunnerCodeLensProvider();
    context.subscriptions.push(
        vscode.languages.registerCodeLensProvider(
            { language: 'sqlx' },
            assertionCodeLensProvider
        )
    );


    registerCtePreview(context);

    const tagsCodeLensProvider = new TagsRunnerCodeLensProvider();
    context.subscriptions.push(
        vscode.languages.registerCodeLensProvider(
            { language: 'sqlx' },
            tagsCodeLensProvider
        )
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('vscode-dataform-tools.runAssertions', async () => {
            // In a dbt Project: build the tests attached to the open model
            const dbt = CompiledQueryPanel.activeDbtFile();
            if (dbt) {
                await dbtRunTestsOfFile(dbt);
                return;
            }
            let curFileMeta = await getCurrentFileMetadata(false);
            if (!curFileMeta?.fileMetadata) {
                return;
            }
            let query = curFileMeta.fileMetadata.queryMeta.assertionQuery;
            await runQueryInPanel({ query: query, type: "assertion" }, queryResultsViewProvider);
        })
    );

    context.subscriptions.push(vscode.languages.registerDefinitionProvider(
        { language: 'sqlx' },
        new DataformRequireDefinitionProvider()
    ));
    context.subscriptions.push(vscode.languages.registerDefinitionProvider(
        { language: 'sqlx' },
        new DataformJsDefinitionProvider()
    ));

    context.subscriptions.push(vscode.languages.registerHoverProvider(
        { language: 'sqlx' },
        new DataformHoverProvider()
    ));

    context.subscriptions.push(vscode.languages.registerDocumentSymbolProvider(
        { language: 'sqlx' },
        new SqlxDocumentSymbolProvider()
    ));

    // Completions come from the snippet files in package.json
    context.subscriptions.push(...registerBigQueryFunctionProviders({ language: 'sqlx' }, false));

    context.subscriptions.push(vscode.languages.registerHoverProvider(
        { language: 'sqlx' },
        new DataformColumnHoverProvider()
    ));

    registerConfigBlockFeatures(context);

    context.subscriptions.push(
        vscode.languages.registerDefinitionProvider(
            { language: 'sqlx' },
            new DataformCTEDefinitionProvider()
        )
    );


    context.subscriptions.push(
        vscode.commands.registerCommand('vscode-dataform-tools.fixError',
            async (document: vscode.TextDocument, range: vscode.Range, diagnosticMessage: string) => {
                applyCodeActionUsingDiagnosticMessage(range, diagnosticMessage);
                document.save();
            })
    );

    context.subscriptions.push(dataformCodeActionProviderDisposable());

    context.subscriptions.push(sourcesAutoCompletionDisposable());
    context.subscriptions.push(schemaAutoCompletionDisposable());

    context.subscriptions.push(dependenciesAutoCompletionDisposable());

    context.subscriptions.push(tagsAutoCompletionDisposable());


    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.clearExtensionCache', () => {
        const cachedKeys = context.globalState.keys().filter(key => key.startsWith('vscode_dataform_tools_'));
        cachedKeys.forEach(key => {
            context.globalState.update(key, undefined);
            logger.info(`Cleared cached data for key: ${key}`);
        });
        clearRemoteCompileCache();
        clearDbtArtifacts().catch((error) => logger.error(`Failed to clear the dbt artifacts: ${error}`));
        vscode.window.showInformationMessage('Dataform Tools extension cache cleared.');
    }));

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.rerunLastExecution', () => {
        const dbt = CompiledQueryPanel.activeDbtFile();
        return dbt ? dbtRerun(dbt) : rerunLastExecution(context);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.openLastWorkflowExecution', async () => {
        const workflowUrls = context.workspaceState.get<WorkflowUrlEntry[]>('dataform_workflow_urls') || [];
        // A CLI run has no page to open, and a watched workflow is not one of yours
        const lastEntry = ownRuns(workflowUrls).filter((entry) => entry.url).pop();
        if (!lastEntry) {
            vscode.window.showInformationMessage('No workflow execution found. Run a file or tag using the API first.');
            return;
        }
        await vscode.env.openExternal(vscode.Uri.parse(lastEntry.url));
    }));

    // A scratch query is no file of the Project: a run command bound to a key (Ctrl+Enter, say) runs the query instead
    const runScratchInstead = async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || !isScratchDocument(editor.document)) {
            return false;
        }
        await runScratchQuery(editor, queryResultsViewProvider);
        return true;
    };

    // In a dbt Project the run commands are `dbt build` in the extension's terminal (xf#63)
    const runFile = (includeDependencies: boolean, includeDependents: boolean) => async () => {
        if (await runScratchInstead()) {
            return;
        }
        const dbt = CompiledQueryPanel.activeDbtFile();
        return dbt ? dbtRunFile(dbt, { includeDependencies, includeDependents, fullRefresh: false }) : runCurrentFile(context, includeDependencies, includeDependents, false, "cli");
    };
    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.runCurrentFile', runFile(false, false)));
    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.runCurrentFileWtDeps', runFile(true, false)));
    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.runCurrentFileWtDownstreamDeps', runFile(false, true)));

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.runCurrentFileWtApi', async () => {
        if (await runScratchInstead()) {
            return;
        }
        let transitiveDependenciesIncluded = false;
        let transitiveDependentsIncluded = false;
        let fullyRefreshIncrementalTablesEnabled = false;
        runCurrentFile(context, transitiveDependenciesIncluded, transitiveDependentsIncluded, fullyRefreshIncrementalTablesEnabled, "api");
    }));

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.runCurrentFileWtDependenciesApi', async () => {
        if (await runScratchInstead()) {
            return;
        }
        let transitiveDependenciesIncluded = true;
        let transitiveDependentsIncluded = false;
        let fullyRefreshIncrementalTablesEnabled = false;
        runCurrentFile(context, transitiveDependenciesIncluded, transitiveDependentsIncluded, fullyRefreshIncrementalTablesEnabled, "api");
    }));

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.runCurrentFileWtDependentsApi', async () => {
        if (await runScratchInstead()) {
            return;
        }
        let transitiveDependenciesIncluded = false;
        let transitiveDependentsIncluded = true;
        let fullyRefreshIncrementalTablesEnabled = false;
        runCurrentFile(context, transitiveDependenciesIncluded, transitiveDependentsIncluded, fullyRefreshIncrementalTablesEnabled, "api");
    }));

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.runTagWtApi', () => {
        let transitiveDependenciesIncluded = false;
        let transitiveDependentsIncluded = false;
        let fullyRefreshIncrementalTablesEnabled = false;
        runTag(context, transitiveDependenciesIncluded, transitiveDependentsIncluded, fullyRefreshIncrementalTablesEnabled, "api");
    }));

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.runTagWtDependenciesApi', () => {
        let transitiveDependenciesIncluded = true;
        let transitiveDependentsIncluded = false;
        let fullyRefreshIncrementalTablesEnabled = false;
        runTag(context, transitiveDependenciesIncluded, transitiveDependentsIncluded, fullyRefreshIncrementalTablesEnabled, "api");
    }));

    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.runTagWtDependentsApi', () => {
        let transitiveDependenciesIncluded = false;
        let transitiveDependentsIncluded = true;
        let fullyRefreshIncrementalTablesEnabled = false;
        runTag(context, transitiveDependenciesIncluded, transitiveDependentsIncluded, fullyRefreshIncrementalTablesEnabled, "api");
    }));

    context.subscriptions.push(
        vscode.commands.registerCommand('vscode-dataform-tools.runFilesTagsWtOptions', () => {
            const dbt = CompiledQueryPanel.activeDbtFile();
            return dbt ? dbtRunWithOptions(dbt) : runFilesTagsWtOptions(context, "cli");
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('vscode-dataform-tools.runFilesTagsWtOptionsApi', () => { runFilesTagsWtOptions(context, "api"); })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('vscode-dataform-tools.runFilesTagsWtOptionsInRemoteWorkspace', () => { runFilesTagsWtOptions(context, "api_workspace"); })
    );

    context.subscriptions.push(
        // In a dbt Project, what changed is what dbt finds changed (`state:modified`)
        vscode.commands.registerCommand('vscode-dataform-tools.runChangedActions', (args?: RunChangedActionsArgs) => {
            const dbt = CompiledQueryPanel.activeDbtFile();
            return dbt ? dbtRunChanged(dbt, args) : runChangedActionsCommand(context, "cli", args);
        }),
        vscode.commands.registerCommand('vscode-dataform-tools.runChangedActionsApi', (args?: RunChangedActionsArgs) => runChangedActionsCommand(context, "api", args)),
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('vscode-dataform-tools.createNewDataformProject', createNewDataformProject)
    );

    context.subscriptions.push(
        vscode.languages.registerDocumentFormattingEditProvider('sqlx', {
            async provideDocumentFormattingEdits(document): Promise<vscode.TextEdit[]> {
                const formattingOutput = await formatDataformSqlxFile(document);
                if (formattingOutput && formattingOutput.length > 0) {
                    return formattingOutput;
                }
                return []; // Return empty array if no formatting was done
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('vscode-dataform-tools.showCompiledQueryWtDryRun', async (_editor) => {
            CompiledQueryPanel.getInstance(context.extensionUri, context, true, true, undefined);
        }));

    const runATag = (includeDependencies: boolean, includeDependents: boolean) => () => {
        const dbt = CompiledQueryPanel.activeDbtFile();
        return dbt ? dbtRunTag(dbt, { includeDependencies, includeDependents, fullRefresh: false }) : runTag(context, includeDependencies, includeDependents, false, "cli");
    };
    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.runTag', runATag(false, false)));
    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.runTagWtDeps', runATag(true, false)));
    context.subscriptions.push(vscode.commands.registerCommand('vscode-dataform-tools.runTagWtDownstreamDeps', runATag(false, true)));

    const errorLensExtensionInstalled = vscode.extensions.getExtension("usernamehw.errorlens");
    //NOTE: in wsl the extension is not visible in wsl remote by the api as it can be installed in client side (windows) if vscode thinks its is a UI based extension instead of workspace based
    // Recommended once, not on every activation
    const errorLensRecommendedKey = 'vscode-dataform-tools.errorLensRecommended';
    if (!errorLensExtensionInstalled && !isWsl && !context.globalState.get<boolean>(errorLensRecommendedKey)) {
        context.globalState.update(errorLensRecommendedKey, true);
        const message = "The Dataform tools extension recommends installing the Error Lens extension to show error messages inline.";
        const installButton = "Install Error Lens";
        vscode.window.showInformationMessage(message, installButton).then(selection => {
            if (selection === installButton) {
                vscode.env.openExternal(vscode.Uri.parse("vscode:extension/usernamehw.errorlens"));
            }
        });
    }

    // Add logging to key operations
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('vscode-dataform-tools.enableLogging')) {
                logger.initialize();
                logger.info('Logging configuration updated');
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('vscode-dataform-tools.formatDocument', () => {
            vscode.commands.executeCommand('editor.action.formatDocument');
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('vscode-dataform-tools.lintCurrentFile', async () => {
            if (diagnosticCollection) {
                await lintCurrentFile(diagnosticCollection);
            }
        })
    );

    context.subscriptions.push(renameProvider);


    // Not awaited: with several workspace folders this can wait on a folder picker, which must not hold up
    // activation. The BigQuery client is created when a feature first needs it.
    getWorkspaceFolder().then((folder) => {
        workspaceFolder ??= folder;
    }).catch((error) => logger.error(`Failed to resolve the workspace folder: ${error}`));

    logger.info('Dataform Tools extension activated successfully');
    endActivateSpan();

    // Internal: read by `just bench` (src/bench), not a public API
    return {
        __perf: { getPerfSnapshot, resetPerf },
        __panel: {
            onDidPostMessage: onDidPostPanelMessage,
            forgetSentSlices: () => CompiledQueryPanel.centerPanel?.forgetSentSlices(),
            // As if the panel's page had just begun to listen
            resendAll: () => CompiledQueryPanel.centerPanel?.resendAll(),
            // As if a button of a dbt Project's panel had been clicked
            dbtMessage: (message: DbtPanelMessage) => CompiledQueryPanel.centerPanel?.onDbtMessage(message),
            // As if Run, a Run Tag or Repeat had been clicked in a dbt Project's panel. Resolves to false when the panel shows no dbt file
            dbtRunMessage: (message: DbtRunMessage) => CompiledQueryPanel.centerPanel?.onDbtRunMessage(message),
            // As if the Changed list of a Dataform Project's panel had been opened
            computeChangedActions: () => CompiledQueryPanel.centerPanel?.postChangedActions(true),
        },
        // What the last dependency inspector opened was sent, and a way to send it what its page would (src/demoCapture)
        __inspector: inspectorForTests,
        // What the tests of a dbt workspace read (src/dbtWorkspace)
        __projects: { list: () => projects.projects.map(({ root, backend }) => ({ root, backend })), active: () => projects.active?.root,
            /** For tests: a setting as the extension reads it for the Project at `root` */
            setting: (name: string, root: string) => extensionConfiguration(vscode.Uri.file(root)).get(name),
            backendContext: () => backendContext(), dbtTool, lastDbtRun,
            /** For tests: compiles a dbt Project for a file as showing it in the panel does, and drops what its compiles left */
            compileDbt: async (root: string, file: string) => { const project = projects.find(root, 'dbt'); if (project) { await compileDbtProject(project, file, 'open'); } },
            /** For tests: what asks BigQuery for a table's schema, and how many are held */
            setTableFetch, heldTableCount, setDbtDryRun,
            /** For tests: whether a dbt Project is parsed, and compiled on save, while the panel is closed */
            setDbtWithoutPanel,
            /** For tests: the defer to prod labels after the `ref()`s of a document */
            dbtRefLabels: (document: vscode.TextDocument) => dbtRefHintsOf(document)?.map((hint) => hint.label),
            forgetDbt: (root: string) => { const project = projects.find(root, 'dbt'); if (project) { forgetDbtCompile(project); } },
        },
    };
}

// This method is called when your extension is deactivated
export function deactivate() {
    logger.info('Deactivating Dataform Tools extension');
    logger.info('Extension "vscode-dataform-tools" is now deactivated.');
}

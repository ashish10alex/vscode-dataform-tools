import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { AlertCircle, ChevronDown, ChevronRight, GitCompare, Loader2, Play, RefreshCw, Terminal } from "lucide-react";
import { ChangedActionsView } from "../types";
import { vscode } from "../utils/vscode";
import { changedFileKey, describeComparison, displayReasons, renamedFromLabels } from "../../../src/shared/changeComparison";
import { countTypeNames, describeTypeCounts, typeLabel } from "../../../src/shared/actionTypes";
import { ACTION_TYPE_BADGE_STYLES, DEFAULT_BADGE_STYLE } from "../utils/constants";

const REASONS = ["new", "renamed", "sql", "config", "macro"] as const;

const REASON_LABELS: Record<string, { label: string; title: string }> = {
  new: { label: "new", title: "Not in the default branch" },
  renamed: { label: "renamed", title: "A renamed file, or a new schema or name: the action it was is gone from the default branch's list" },
  sql: { label: "SQL", title: "Compiled query, incremental query or pre/post operations differ" },
  config: { label: "config", title: "Materialization settings differ (type, partitioning, clustering, unique key, ...)" },
};

/** Why dbt finds an action changed (`state:modified`). A reason without a title here has Dataform's */
const DBT_REASON_TITLES: Record<string, string> = {
  sql: "The file's contents differ: the SQL of a model or test, the rows of a seed",
  config: "A setting dbt compares differs: its configuration, or e.g. its contract or a persisted description",
  macro: "A macro it calls differs",
};

const BackendContext = React.createContext<"dataform" | "dbt">("dataform");

/** Up to this many changed actions, every file starts expanded. */
const EXPAND_ALL_UP_TO = 5;

const NONE_CHANGED: NonNullable<ChangedActionsView["changed"]> = [];
const NONE_DELETED: NonNullable<ChangedActionsView["deleted"]> = [];

interface RunChangedButtonProps {
  changedActions?: ChangedActionsView;
  /**
   * Whose panel the button is in. A dbt Project's asks dbt what changed each time the popover opens, and has one
   * way to run: `dbt build` in the terminal.
   */
  backend?: "dataform" | "dbt";
  /** Dataform only */
  isRemoteMode?: boolean;
  disabled: boolean;
  includeDependencies: boolean;
  includeDependents: boolean;
  fullRefresh: boolean;
  /** Dataform only */
  onApiRunDispatched?: () => void;
  /** As small as a button of a summary row, with a few words: a part of the group of run buttons there */
  compact?: boolean;
  /** How the button looks while `compact`, given by the group it is a part of */
  className?: string;
  /** Dataform only. Where the run goes, when that is chosen outside: there is then one button to run, not one for each way */
  via?: "cli" | "api";
}

/** The project is nearly always the same, so only the dataset (muted) and name are shown. */
function splitTarget(target: string): { dataset: string; name: string } {
  const parts = target.split(".");
  return { dataset: parts.length > 1 ? parts[parts.length - 2] : "", name: parts[parts.length - 1] };
}

/** File name first, since the folder (without the common `definitions/`) is only context. */
function splitFile(rawFileName: string): { base: string; dir: string } {
  const fileName = rawFileName.replace(/\\/g, "/");
  const slash = fileName.lastIndexOf("/");
  const dir = slash >= 0 ? fileName.slice(0, slash).replace(/^definitions\/?/, "") : "";
  return { base: slash >= 0 ? fileName.slice(slash + 1) : fileName, dir };
}

/** `renamedFrom`: what the file's renamed action was, e.g. "← old.sqlx (95%)" */
const FileHeading: React.FC<{ fileName: string; renamedFrom?: string }> = ({ fileName, renamedFrom }) => {
  const { base, dir } = splitFile(fileName);
  return (
    <div className="flex items-baseline gap-2 min-w-0" title={fileName}>
      <span className="font-semibold text-[var(--vscode-foreground)] break-all">{base}</span>
      {renamedFrom && <span className="text-xs text-[var(--vscode-descriptionForeground)] whitespace-nowrap" title="Renamed from">{renamedFrom}</span>}
      {dir && <span className="text-xs text-[var(--vscode-descriptionForeground)] truncate">{dir}</span>}
    </div>
  );
};

const ActionName: React.FC<{ target: string; className?: string }> = ({ target, className = "" }) => {
  const { dataset, name } = splitTarget(target);
  return (
    <span className={`font-mono [overflow-wrap:anywhere] ${className}`} title={target}>
      {dataset && <span className="text-[var(--vscode-descriptionForeground)]">{dataset}.</span>}
      {name}
    </span>
  );
};

type ChangedAction = NonNullable<ChangedActionsView["changed"]>[number];

const ReasonBadge: React.FC<{ reason: string }> = ({ reason }) => {
  const backend = React.useContext(BackendContext);
  return (
    <span
      title={(backend === "dbt" && DBT_REASON_TITLES[reason]) || REASON_LABELS[reason]?.title}
      className="px-1 rounded text-[10px] bg-[var(--vscode-badge-background)] text-[var(--vscode-badge-foreground)]"
    >
      {REASON_LABELS[reason]?.label ?? reason}
    </span>
  );
};

/**
 * A file's changed actions: one row with its type counts and reasons, expanding to the actions. The
 * checkbox decides whether the file's changes run; it is separate from the row so it does not expand it.
 */
const ChangedFileGroup: React.FC<{
  fileName: string;
  renamedFrom?: string;
  actions: ChangedAction[];
  expanded: boolean;
  onToggle: () => void;
  selected: boolean;
  onSelect: (selected: boolean) => void;
}> = ({ fileName, renamedFrom, actions, expanded, onToggle, selected, onSelect }) => {
  const reasons = REASONS.filter((reason) => actions.some((a) => displayReasons(a).includes(reason)));
  return (
    <div className="py-1.5 border-t first:border-t-0 border-[var(--vscode-widget-border)]">
      <div className="grid grid-cols-[auto_1fr] items-center gap-1.5">
        <input
          type="checkbox"
          checked={selected}
          onChange={(e) => onSelect(e.target.checked)}
          aria-label={`Run changes in ${fileName}`}
          title={selected ? "Leave this file's changes out of the run" : "Include this file's changes in the run"}
          className="cursor-pointer accent-[var(--vscode-button-background)]"
        />
        <button
          onClick={onToggle}
          aria-expanded={expanded}
          className={`w-full grid grid-cols-[auto_1fr_auto] items-center gap-1.5 rounded text-left hover:bg-[var(--vscode-toolbar-hoverBackground)] ${selected ? "" : "opacity-50"}`}
        >
          {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          <FileHeading fileName={fileName} renamedFrom={renamedFrom} />
          <span className="flex items-center gap-1 whitespace-nowrap">
            <span className="text-xs text-[var(--vscode-descriptionForeground)]">{describeTypeCounts(countTypeNames(actions.map((a) => a.type)))}</span>
            {reasons.map((reason) => <ReasonBadge key={reason} reason={reason} />)}
          </span>
        </button>
      </div>
      {expanded && (
        <ul className={`mt-1 space-y-1 ${selected ? "" : "opacity-50"}`}>
          {actions.map((action) => {
            const badge = ACTION_TYPE_BADGE_STYLES[action.type] ?? DEFAULT_BADGE_STYLE;
            return (
              <li key={action.target} className="grid grid-cols-[1fr_auto] items-start gap-3 pl-10">
                <ActionName target={action.target} />
                <span className="flex items-center gap-1 whitespace-nowrap">
                  <span className={`px-1 rounded border text-[10px] ${badge.bg} ${badge.text} ${badge.border}`}>{typeLabel(action.type)}</span>
                  {displayReasons(action).map((reason) => <ReasonBadge key={reason} reason={reason} />)}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};

function groupByFile<T extends { fileName: string }>(items: T[]): [string, T[]][] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = changedFileKey(item.fileName);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.entries()];
}

/** Runs only the actions that changed vs the default branch; the popover lists what would run. */
export const RunChangedButton: React.FC<RunChangedButtonProps> = ({
  changedActions,
  backend = "dataform",
  isRemoteMode = false,
  disabled,
  includeDependencies,
  includeDependents,
  fullRefresh,
  onApiRunDispatched,
  compact = false,
  className,
  via,
}) => {
  const dbt = backend === "dbt";
  const [open, setOpen] = useState(false);
  // Files whose expansion differs from the default, which depends on the size of the change set
  const [toggledFiles, setToggledFiles] = useState<Set<string>>(new Set());
  // Files left out of the run. Everything starts included, including files that become changed while open.
  const [uncheckedFiles, setUncheckedFiles] = useState<Set<string>>(new Set());
  const ref = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  // Left offset from the button's wrapper. Undefined until measured, when the popover is right-aligned.
  const [popoverLeft, setPopoverLeft] = useState<number | undefined>(undefined);

  // Right-align with the button when there is room, otherwise shift so the popover stays inside the
  // panel; the toolbar wraps, so the button can sit anywhere along the row.
  useLayoutEffect(() => {
    if (!open) { return; }
    const place = () => {
      const anchor = ref.current?.getBoundingClientRect();
      const popover = popoverRef.current;
      if (!anchor || !popover) { return; }
      const margin = 16;
      const width = popover.offsetWidth;
      const viewportWidth = document.documentElement.clientWidth;
      const left = Math.max(margin, Math.min(anchor.right - width, viewportWidth - margin - width));
      setPopoverLeft(left - anchor.left);
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
    // The button moves when its count or its spinner comes or goes, so the popover is placed again then
  }, [open, changedActions?.status, changedActions?.changed?.length]);

  useEffect(() => {
    if (!open) { return; }
    const onDocMouseDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) { setOpen(false); }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setOpen(false); }
    };
    document.addEventListener("mousedown", onDocMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onDocMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const changed = changedActions?.changed ?? NONE_CHANGED;
  const deleted = changedActions?.deleted ?? NONE_DELETED;
  const changedGroups = useMemo(() => groupByFile(changed), [changed]);
  const renamedFrom = useMemo(() => renamedFromLabels(changed), [changed]);
  // A renamed action is listed once, under its new name
  const removed = useMemo(() => deleted.filter((action) => !action.renamedTo), [deleted]);
  const deletedGroups = useMemo(() => groupByFile(removed), [removed]);

  // A file that drops out of the change set is forgotten, so it comes back included if it changes again.
  // Only a finished result counts: while recomputing there is no list, and the selection must survive it.
  const status = changedActions?.status;
  useEffect(() => {
    if (status !== "ready") { return; }
    setUncheckedFiles((prev) => {
      const present = new Set(changedGroups.map(([fileName]) => fileName));
      const next = new Set([...prev].filter((fileName) => present.has(fileName)));
      return next.size === prev.size ? prev : next;
    });
  }, [changedGroups, status]);

  if (!changedActions || status === "unavailable") {
    return null;
  }

  const baseRef = changedActions.baseRef ?? "default branch";
  const headRef = changedActions.headRef;
  const comparison = describeComparison(headRef, baseRef);
  const noChanges = status === "ready" && changed.length === 0;
  const onDefaultBranch = status === "ready" && !!changedActions.onDefaultBranch;
  const defaultBranch = changedActions.defaultBranch ?? baseRef.replace(/^origin\//, "");
  const flags = [
    includeDependencies && "+dependencies",
    includeDependents && "+dependents",
    fullRefresh && "full refresh",
  ].filter(Boolean) as string[];

  const selectedGroups = changedGroups.filter(([fileName]) => !uncheckedFiles.has(fileName));
  const selectedActions = selectedGroups.flatMap(([, actions]) => actions);
  const allSelected = selectedGroups.length === changedGroups.length;
  const noneSelected = selectedGroups.length === 0;
  const setFileSelected = (fileName: string, selected: boolean) => setUncheckedFiles((prev) => {
    const next = new Set(prev);
    if (selected) { next.delete(fileName); } else { next.add(fileName); }
    return next;
  });
  const setAllSelected = (select: boolean) =>
    setUncheckedFiles(select ? new Set() : new Set(changedGroups.map(([fileName]) => fileName)));

  // Either tool pulls actions in by graph, so an unchecked file can still run through these flags
  const pulledInAs = [includeDependencies && "dependencies", includeDependents && "dependents"].filter(Boolean).join(" or ");
  const depsHint = !allSelected && pulledInAs ? `unchecked files may still run as ${pulledInAs}` : "";

  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  const reasonCounts = REASONS
    .map((reason) => [reason, selectedActions.filter((a) => displayReasons(a).includes(reason)).length] as const)
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => `${count} ${REASON_LABELS[reason]?.label ?? reason}`);
  const typeCounts = describeTypeCounts(countTypeNames(selectedActions.map((a) => a.type)));
  const breakdown = `${typeCounts ? `: ${typeCounts}` : ""} · ${reasonCounts.join(" · ")}`;
  const summary = noneSelected
    ? "No files selected. Select at least one to run."
    : allSelected
      ? `${plural(changed.length, "action")} in ${plural(changedGroups.length, "file")}${breakdown}`
      : `${selectedActions.length} of ${plural(changed.length, "action")} in ${selectedGroups.length} of ${plural(changedGroups.length, "file")} selected${breakdown}`;

  const expandedByDefault = changed.length <= EXPAND_ALL_UP_TO;
  const isExpanded = (fileName: string) => expandedByDefault !== toggledFiles.has(fileName);
  const allExpanded = changedGroups.every(([fileName]) => isExpanded(fileName));
  const toggleFile = (fileName: string) => setToggledFiles((prev) => {
    const next = new Set(prev);
    if (!next.delete(fileName)) { next.add(fileName); }
    return next;
  });
  // Expanding all toggles every file only when they start collapsed, and collapsing all the reverse
  const setAllExpanded = (expand: boolean) =>
    setToggledFiles(expand === expandedByDefault ? new Set() : new Set(changedGroups.map(([fileName]) => fileName)));

  const canRun = status === "ready" && selectedActions.length > 0;
  const runLabel = status === "ready" && selectedActions.length > 0 ? `Run ${selectedActions.length}` : "Run";
  const runTitle = status === "ready" && changed.length > 0 && noneSelected ? "Select at least one file to run" : undefined;

  const compute = () => vscode.postMessage({ command: dbt ? "dbt.computeChangedActions" : "dataform.computeChangedActions" });

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next) {
      setToggledFiles(new Set());
      setUncheckedFiles(new Set());
    }
    // Dataform's list is kept current by every compile. dbt's is made by a dbt process, so it is made when asked for
    if (next && status !== "computing" && (dbt || status !== "ready")) {
      compute();
    }
  };

  const run = (api: boolean) => {
    const scope = { includeDependencies, includeDependents, fullRefresh, files: selectedGroups.map(([fileName]) => fileName) };
    vscode.postMessage(dbt ? { command: "dbt.runChangedActions", ...scope } : { command: "dataform.runChangedActions", api, ...scope });
    if (api) { onApiRunDispatched?.(); }
    setOpen(false);
  };

  return (
    <BackendContext.Provider value={backend}>
    <div ref={ref} className={compact ? "relative flex" : "relative"} data-run-changed={backend}>
      <button
        onClick={toggle}
        disabled={disabled}
        className={compact
          ? className
          : "pl-3 pr-2 py-1.5 text-sm bg-[var(--vscode-button-background)] hover:bg-[var(--vscode-button-hoverBackground)] text-[var(--vscode-button-foreground)] rounded flex items-center disabled:opacity-50 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-[var(--vscode-focusBorder)]"}
        title={noChanges ? `No changes ${comparison}. Click to recheck` : `Run only the actions changed ${comparison}`}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        {compact ? <Play className="w-3 h-3" /> : <GitCompare className="w-4 h-4 mr-1.5" />} {compact ? "Changed" : "Run Changed"}
        {status === "ready" && (
          <span className={clsx(!compact && "ml-1.5", "text-[10px] leading-none px-1.5 py-0.5 rounded-full")} style={{ background: "color-mix(in srgb, currentColor 22%, transparent)" }}>
            {changed.length}
          </span>
        )}
        {status === "computing" && <Loader2 className={clsx("w-3.5 h-3.5 animate-spin", !compact && "ml-1.5")} />}
        {!compact && <ChevronDown className="w-3.5 h-3.5 ml-1 opacity-80" />}
      </button>
      {open && (
        <div
          ref={popoverRef}
          role="dialog"
          style={{
            ...(popoverLeft === undefined ? { right: 0 } : { left: popoverLeft }),
            // widget-border is transparent or near the background in many themes, so derive a faint edge from the text colour
            borderColor: "color-mix(in srgb, var(--vscode-foreground) 22%, transparent)",
          }}
          className="absolute top-full mt-1 z-20 w-[min(640px,calc(100vw-2rem))] p-3 rounded-lg border bg-[var(--vscode-editor-background)] shadow-lg"
        >
          <div className="flex items-start justify-between gap-2 mb-2">
            <p className="text-xs text-[var(--vscode-descriptionForeground)]">
              {onDefaultBranch && (
                <span className="block mb-0.5 text-[var(--vscode-foreground)]">
                  You're on <span className="font-mono">{defaultBranch}</span>, the branch Run Changed compares against.
                </span>
              )}
              {status === "ready" ? (
                <>
                  Changes {headRef && <>in <span className="font-mono">{headRef}</span> </>}vs <span className="font-mono">{baseRef}</span>
                  {changedActions.mergeBaseSha && (
                    <> @ <span className="font-mono">{changedActions.mergeBaseSha.slice(0, 7)}</span> (merge-base)</>
                  )}
                  {changedActions.headLabel && <> · {changedActions.headLabel}</>}
                </>
              ) : (
                <>Changes {headRef && <>in <span className="font-mono">{headRef}</span> </>}vs <span className="font-mono">{baseRef}</span></>
              )}
            </p>
            <button
              onClick={compute}
              disabled={status === "computing"}
              className="p-1 rounded hover:bg-[var(--vscode-toolbar-hoverBackground)] disabled:opacity-50"
              title="Recompute"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="mb-3 pb-3 border-b border-[var(--vscode-widget-border)]">
            {flags.length > 0 && (
              <p className="mb-2 text-xs text-[var(--vscode-descriptionForeground)]">
                With {flags.join(", ")}{depsHint && <> · {depsHint}</>}
              </p>
            )}
            <div className="flex items-center gap-2">
              <button
                onClick={() => setOpen(false)}
                className="px-3 py-1.5 text-xs bg-[var(--vscode-button-secondaryBackground)] hover:bg-[var(--vscode-button-secondaryHoverBackground)] text-[var(--vscode-button-secondaryForeground)] rounded"
              >
                Cancel
              </button>
              {(dbt || (!isRemoteMode && via !== "api")) && (
                <button
                  onClick={() => run(false)}
                  disabled={!canRun}
                  title={runTitle ?? (dbt ? "dbt build --select state:modified, in the terminal" : undefined)}
                  className="flex-1 justify-center px-3 py-1.5 text-xs bg-[var(--vscode-button-background)] hover:bg-[var(--vscode-button-hoverBackground)] text-[var(--vscode-button-foreground)] rounded flex items-center disabled:opacity-50"
                >
                  <Play className="w-3.5 h-3.5 mr-1.5" /> {dbt ? runLabel : `${runLabel} (CLI)`}
                </button>
              )}
              {!dbt && (isRemoteMode || via !== "cli") && (
                <button
                  onClick={() => run(true)}
                  disabled={!canRun}
                  title={runTitle}
                  className="flex-1 justify-center px-3 py-1.5 text-xs bg-[var(--vscode-button-background)] hover:bg-[var(--vscode-button-hoverBackground)] text-[var(--vscode-button-foreground)] rounded flex items-center disabled:opacity-50"
                >
                  <Play className="w-3.5 h-3.5 mr-1.5" /> {runLabel} (API)
                </button>
              )}
            </div>
          </div>
          {status === "ready" && changed.length > 0 && (
            <div className="mb-2 flex items-start justify-between gap-2 text-xs">
              <p className={noneSelected ? "text-[var(--vscode-errorForeground)]" : "text-[var(--vscode-foreground)]"}>{summary}</p>
              {changedGroups.length > 1 && (
                <span className="shrink-0 flex items-center">
                  <button
                    onClick={() => setAllSelected(!allSelected)}
                    className="px-1.5 py-0.5 rounded text-[var(--vscode-textLink-foreground)] hover:bg-[var(--vscode-toolbar-hoverBackground)]"
                  >
                    {allSelected ? "Select none" : "Select all"}
                  </button>
                  <button
                    onClick={() => setAllExpanded(!allExpanded)}
                    className="px-1.5 py-0.5 rounded text-[var(--vscode-textLink-foreground)] hover:bg-[var(--vscode-toolbar-hoverBackground)]"
                  >
                    {allExpanded ? "Collapse all" : "Expand all"}
                  </button>
                </span>
              )}
            </div>
          )}

          <div className="max-h-[50vh] overflow-y-auto text-xs pr-1">
            {status === "computing" && (
              <div className="flex items-center gap-2 py-3 text-[var(--vscode-descriptionForeground)]">
                <Loader2 className="w-4 h-4 animate-spin" /> {dbt ? "Asking dbt what changed since the merge-base…" : "Compiling the default branch at the merge-base…"}
              </div>
            )}
            {status === "error" && (
              <div className="flex items-start gap-2 py-2 text-[var(--vscode-errorForeground)] whitespace-pre-wrap break-words">
                <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" /> {changedActions.error}
              </div>
            )}
            {noChanges && (
              <p className="py-2 text-[var(--vscode-descriptionForeground)]">
                {onDefaultBranch
                  ? "Nothing to compare. Switch to a feature branch, or edit files."
                  : "No changed actions."}
              </p>
            )}
            {status === "ready" && changedGroups.map(([fileName, actions]) => (
              <ChangedFileGroup
                key={fileName}
                fileName={fileName}
                renamedFrom={renamedFrom.get(fileName)}
                actions={actions}
                expanded={isExpanded(fileName)}
                onToggle={() => toggleFile(fileName)}
                selected={!uncheckedFiles.has(fileName)}
                onSelect={(selected) => setFileSelected(fileName, selected)}
              />
            ))}
            {status === "ready" && removed.length > 0 && (
              <div className="mt-2 pt-2 border-t border-[var(--vscode-widget-border)] opacity-60">
                <p className="mb-1">Removed on this branch (not run):</p>
                {deletedGroups.map(([fileName, actions]) => (
                  <div key={fileName} className="mb-1">
                    <FileHeading fileName={fileName} />
                    {actions.map((action) => (
                      <div key={action.target} className="pl-3 line-through">
                        <ActionName target={action.target} />
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </div>

          {status === "ready" && (changed.length > 0 || removed.length > 0) && (
            <div className="mt-2.5 pt-2 border-t border-[var(--vscode-widget-border)] flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-[var(--vscode-descriptionForeground)]">
                Before merging, check with <span className="font-mono text-[var(--vscode-foreground)]">xf</span>
              </span>
              <span className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => { vscode.postMessage({ command: "runXfCheck", check: "cost" }); setOpen(false); }}
                  aria-label="Run xf cost"
                  title="Run xf cost in the terminal: branch scan cost diff vs default branch and partition filter warnings"
                  className="px-2 py-1 rounded text-xs bg-[var(--vscode-button-secondaryBackground)] hover:bg-[var(--vscode-button-secondaryHoverBackground)] text-[var(--vscode-button-secondaryForeground)] flex items-center gap-1 cursor-pointer focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-[var(--vscode-focusBorder)]"
                >
                  <Terminal className="w-3 h-3" /> Cost
                </button>
                <button
                  type="button"
                  onClick={() => { vscode.postMessage({ command: "runXfCheck", check: "impact" }); setOpen(false); }}
                  aria-label="Run xf impact"
                  title="Run xf impact in the terminal: downstream column impact across lineage, views and query history"
                  className="px-2 py-1 rounded text-xs bg-[var(--vscode-button-secondaryBackground)] hover:bg-[var(--vscode-button-secondaryHoverBackground)] text-[var(--vscode-button-secondaryForeground)] flex items-center gap-1 cursor-pointer focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-[var(--vscode-focusBorder)]"
                >
                  <Terminal className="w-3 h-3" /> Impact
                </button>
              </span>
            </div>
          )}

        </div>
      )}
    </div>
    </BackendContext.Provider>
  );
};

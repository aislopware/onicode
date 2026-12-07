import type {
  EnvironmentId,
  PluginDelivery,
  PluginInspection,
  PluginProviderGroup,
  PluginStagingId,
  PluginSummary,
  PluginSurfaceName,
  PluginUserConfigField,
  PluginUserConfigValue,
} from "@onicode/contracts";
import { formatBytes } from "@onicode/client-runtime/byteSize";
import {
  PLUGIN_PROVIDER_GROUPS,
  type PluginConfigDraft,
  pluginConfigClearable,
  pluginConfigDraft,
  pluginConfigInput,
  pluginConfigMissing,
  pluginDeliveryRows,
  pluginSourceFromInput,
  type PluginSourceProblem,
  pluginStagingHolder,
  type PluginStagingHolder,
} from "@onicode/client-runtime/plugins";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { toastManager } from "../ui/toast";

type UpdateCheck =
  | { readonly kind: "fetching" }
  | { readonly kind: "current" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "ready"; readonly inspection: PluginInspection };

type Mode =
  | { readonly kind: "add" }
  | { readonly kind: "update"; readonly plugin: PluginSummary; readonly check: UpdateCheck }
  | { readonly kind: "settings"; readonly plugin: PluginSummary };

/** Adding a plugin, reviewing its update, and changing its settings. */
export function usePluginDialog(environmentId: EnvironmentId) {
  const m = useMessages();
  const checkUpdate = useAtomCommand(serverEnvironment.checkPluginUpdate, { reportFailure: false });
  const discard = useAtomCommand(serverEnvironment.discardPluginReview, { reportFailure: false });
  const [session, setSession] = useState<{ readonly mode: Mode; readonly id: number } | null>(null);
  // An install or update in flight keeps the dialog open, so its fetched copy stays put.
  const [saving, setSaving] = useState(false);
  // Never reset, so a request that finishes late can't touch a dialog opened after it.
  const sessions = useRef(0);
  const shown = useRef<number | null>(null);
  // The fetched copy the open session reviews; closing the session drops it unless it was used.
  const staging = useRef<{ readonly id: number; readonly holder: PluginStagingHolder } | null>(
    null,
  );
  const drop = (stagingId: PluginStagingId) =>
    void discard({ environmentId, input: { stagingId } });
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- drops the server's staged copy when Settings unmounts mid-review.
  useEffect(
    () => () => {
      shown.current = null;
      staging.current?.holder.close();
    },
    [],
  );
  const open = (mode: Mode, reuse?: number) => {
    let id = reuse;
    if (id === undefined) {
      sessions.current += 1;
      id = sessions.current;
      staging.current?.holder.close();
      staging.current = { id, holder: pluginStagingHolder(drop) };
    }
    shown.current = id;
    setSession({ mode, id });
    return id;
  };
  const holderOf = (id: number) => {
    if (staging.current?.id === id) return staging.current.holder;
    const stale = pluginStagingHolder(drop);
    stale.close();
    return stale;
  };
  const close = (id: number) => {
    if (shown.current === id) shown.current = null;
    if (staging.current?.id === id) staging.current.holder.close();
    setSession((current) => (current?.id === id ? null : current));
  };
  const update = async (plugin: PluginSummary, reuse?: number) => {
    const id = open({ kind: "update", plugin, check: { kind: "fetching" } }, reuse);
    const holder = holderOf(id);
    const result = await checkUpdate({ environmentId, input: { id: plugin.id } });
    let check: UpdateCheck;
    if (result._tag === "Failure") {
      check = { kind: "failed", message: formatEnvironmentQueryError(result.cause, m) };
    } else if (result.value.update?.changed !== true) {
      drop(result.value.stagingId);
      check = { kind: "current" };
    } else if (holder.hold(result.value.stagingId)) {
      check = { kind: "ready", inspection: result.value };
    } else return;
    if (shown.current === id) setSession({ id, mode: { kind: "update", plugin, check } });
  };
  const body = (() => {
    if (session === null) return null;
    const { mode, id } = session;
    const done = () => close(id);
    const hold = (stagingId: PluginStagingId) => holderOf(id).hold(stagingId);
    const used = () => holderOf(id).release();
    switch (mode.kind) {
      case "settings":
        return (
          <PluginSettingsForm
            key={id}
            environmentId={environmentId}
            plugin={mode.plugin}
            onClose={done}
          />
        );
      case "add":
        return (
          <PluginAddFlow
            key={id}
            environmentId={environmentId}
            hold={hold}
            onSaving={setSaving}
            onUsed={used}
            onClose={done}
          />
        );
      case "update":
        return mode.check.kind === "ready" ? (
          <PluginReviewStep
            key={id}
            environmentId={environmentId}
            inspection={mode.check.inspection}
            updating={mode.plugin}
            onSaving={setSaving}
            onUsed={used}
            onClose={done}
          />
        ) : (
          <PluginUpdateStatus
            key={id}
            name={mode.plugin.name}
            check={mode.check}
            onRetry={() => void update(mode.plugin, id)}
            onClose={done}
          />
        );
    }
  })();
  const dialog = (
    <Dialog
      open={session !== null}
      onOpenChange={(next) => {
        if (!next && session !== null && !saving) close(session.id);
      }}
    >
      <DialogPopup className="max-w-2xl">{body}</DialogPopup>
    </Dialog>
  );
  return {
    add: () => void open({ kind: "add" }),
    update: (plugin: PluginSummary) => void update(plugin),
    settings: (plugin: PluginSummary) => void open({ kind: "settings", plugin }),
    dialog,
  };
}

function PluginUpdateStatus({
  name,
  check,
  onRetry,
  onClose,
}: {
  readonly name: string;
  readonly check: Exclude<UpdateCheck, { kind: "ready" }>;
  readonly onRetry: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt`Update ${{ name }}`}</DialogTitle>
        <DialogDescription>
          {check.kind === "fetching" ? (
            <span role="status">
              <T>Fetching its source…</T>
            </span>
          ) : check.kind === "current" ? (
            <T>It's up to date: its source has nothing new.</T>
          ) : (
            <span role="alert" className="text-destructive-foreground">
              {check.message}
            </span>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter variant="bare">
        {check.kind === "failed" ? (
          <Button variant="outline" onClick={onRetry}>
            <T>Try again</T>
          </Button>
        ) : null}
        <Button variant={check.kind === "current" ? "default" : "outline"} onClick={onClose}>
          {check.kind === "current" ? <T>Done</T> : <T>Cancel</T>}
        </Button>
      </DialogFooter>
    </>
  );
}

function PluginAddFlow({
  environmentId,
  hold,
  onSaving,
  onUsed,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  /** Keeps the fetched copy for the review; false when the dialog closed and it was dropped. */
  readonly hold: (stagingId: PluginStagingId) => boolean;
  readonly onSaving: (saving: boolean) => void;
  readonly onUsed: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const inspect = useAtomCommand(serverEnvironment.inspectPlugin, { reportFailure: false });
  const discard = useAtomCommand(serverEnvironment.discardPluginReview, { reportFailure: false });
  const [location, setLocation] = useState("");
  const [ref, setRef] = useState("");
  const [subdir, setSubdir] = useState("");
  const [problem, setProblem] = useState<PluginSourceProblem | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [inspection, setInspection] = useState<PluginInspection | null>(null);

  const fetchSource = async () => {
    const parsed = pluginSourceFromInput({ location, ref, subdir });
    if ("problem" in parsed) {
      setProblem(parsed.problem);
      return;
    }
    setProblem(null);
    setFailure(null);
    setBusy(true);
    const result = await inspect({ environmentId, input: { source: parsed.source } });
    setBusy(false);
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    if (result.value.update !== undefined) {
      void discard({ environmentId, input: { stagingId: result.value.stagingId } });
      setFailure(
        gt`${{ name: result.value.name }} is already installed. Check it for an update instead.`,
      );
      return;
    }
    if (hold(result.value.stagingId)) setInspection(result.value);
  };

  if (inspection !== null) {
    return (
      <PluginReviewStep
        environmentId={environmentId}
        inspection={inspection}
        onSaving={onSaving}
        onUsed={onUsed}
        onClose={onClose}
      />
    );
  }
  const typed = pluginSourceFromInput({ location });
  const isGit = "source" in typed && typed.source.type === "git";
  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt`Add a plugin`}</DialogTitle>
        <DialogDescription>
          <T>
            From a folder on this environment or a Git repository. Nothing runs until you review it.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form
          id={formId}
          className="grid gap-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy) void fetchSource();
          }}
        >
          <Field label={<T>Folder or Git URL</T>} problem={sourceProblemText(problem)}>
            <Input
              value={location}
              autoComplete="off"
              spellCheck={false}
              placeholder="/path/to/plugin or https://github.com/owner/repo"
              aria-invalid={problem !== null}
              onChange={(event) => setLocation(event.target.value)}
            />
          </Field>
          {isGit ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={<T>Branch, tag or commit</T>}>
                <Input
                  value={ref}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={gt`Default branch`}
                  onChange={(event) => setRef(event.target.value)}
                />
              </Field>
              <Field label={<T>Folder in the repository</T>}>
                <Input
                  value={subdir}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={gt`Repository root`}
                  onChange={(event) => setSubdir(event.target.value)}
                />
              </Field>
            </div>
          ) : null}
          {failure === null ? null : (
            <p role="alert" className="text-sm text-destructive-foreground">
              {failure}
            </p>
          )}
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" form={formId} disabled={busy} aria-busy={busy}>
          {busy && <Spinner size="sm" />}
          <T>Review</T>
        </Button>
      </DialogFooter>
    </>
  );
}

/** The review an install or update is confirmed from; closing it unused drops the fetched copy. */
function PluginReviewStep({
  environmentId,
  inspection,
  updating,
  onSaving,
  onUsed,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly inspection: PluginInspection;
  /** The installed plugin this review updates. */
  readonly updating?: PluginSummary;
  readonly onSaving: (saving: boolean) => void;
  /** The fetched copy was installed or applied, so closing must not drop it. */
  readonly onUsed: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const install = useAtomCommand(serverEnvironment.installPlugin, { reportFailure: false });
  const applyUpdate = useAtomCommand(serverEnvironment.applyPluginUpdate, {
    reportFailure: false,
  });
  const [draft, setDraft] = useState<PluginConfigDraft>(() =>
    pluginConfigDraft(inspection.userConfigFields),
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const adding = updating === undefined;
  const missing =
    adding && attempted ? pluginConfigMissing(inspection.userConfigFields, draft) : [];

  const cancel = () => onClose();

  const confirm = async () => {
    setAttempted(true);
    if (adding && pluginConfigMissing(inspection.userConfigFields, draft).length > 0) return;
    setSaving(true);
    onSaving(true);
    setFailure(null);
    const result = adding
      ? await install({
          environmentId,
          input: {
            stagingId: inspection.stagingId,
            userConfig: pluginConfigInput(inspection.userConfigFields, draft),
          },
        })
      : await applyUpdate({
          environmentId,
          input: { id: updating.id, stagingId: inspection.stagingId },
        });
    setSaving(false);
    onSaving(false);
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    onUsed();
    onClose();
    toastManager.add({
      type: "success",
      title: adding
        ? gt`Installed ${{ name: inspection.name }}`
        : gt`Updated ${{ name: inspection.name }}`,
    });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {adding
            ? gt`Install ${{ name: pluginTitle(inspection) }}?`
            : inspection.version === undefined
              ? gt`Update ${{ name: inspection.name }}?`
              : gt`Update ${{ name: inspection.name }} to ${{ version: inspection.version }}?`}
        </DialogTitle>
        {inspection.description === undefined ? null : (
          <DialogDescription>{inspection.description}</DialogDescription>
        )}
      </DialogHeader>
      <DialogPanel>
        <form
          id={formId}
          className="grid gap-5"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (!saving) void confirm();
          }}
        >
          <PluginReview inspection={inspection} />
          {adding && inspection.userConfigFields.length > 0 ? (
            <section className="grid gap-3">
              <h3 className="text-sm font-medium">
                <T>Settings</T>
              </h3>
              <PluginConfigFields
                fields={inspection.userConfigFields}
                draft={draft}
                onChange={setDraft}
                missing={missing}
              />
            </section>
          ) : null}
          {failure === null ? null : (
            <p role="alert" className="text-sm text-destructive-foreground">
              {failure}
            </p>
          )}
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" disabled={saving} onClick={cancel}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" form={formId} disabled={saving} aria-busy={saving}>
          {saving && <Spinner size="sm" />}
          {adding ? <T>Install</T> : <T>Update</T>}
        </Button>
      </DialogFooter>
    </>
  );
}

const pluginTitle = (plugin: { readonly name: string; readonly version?: string }) =>
  plugin.version === undefined ? plugin.name : `${plugin.name} ${plugin.version}`;

function sourceProblemText(problem: PluginSourceProblem | null): ReactNode {
  switch (problem) {
    case null:
      return null;
    case "empty":
      return <T>Enter a folder's full path or a Git URL.</T>;
    case "homePath":
      return <T>Write the folder's full path, without ~.</T>;
    case "relativePath":
      return <T>Enter the folder's full path, starting with /.</T>;
  }
}

/** What a plugin runs, changes and gives each agent, for the person approving it. */
function PluginReview({ inspection }: { readonly inspection: PluginInspection }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const update = inspection.update;
  const runs = update === undefined ? inspection.executables : update.executablesAdded;
  const changedFiles =
    update === undefined
      ? []
      : [
          ...update.added.map((file) => gt`Added ${{ file }}`),
          ...update.modified.map((file) => gt`Changed ${{ file }}`),
          ...update.removed.map((file) => gt`Removed ${{ file }}`),
        ];
  return (
    <div className="grid gap-5 text-sm">
      <section className="grid gap-2">
        <h3 className="font-medium">
          {update === undefined ? (
            <T>It runs these on this machine</T>
          ) : (
            <T>It newly runs these on this machine</T>
          )}
        </h3>
        {runs.length === 0 ? (
          <p className="text-muted-foreground">
            <T>Nothing: it has no hooks, servers or programs.</T>
          </p>
        ) : (
          <ul className="grid max-h-40 gap-1 overflow-y-auto rounded-md border bg-muted/40 p-2 font-mono text-xs">
            {runs.map((line) => (
              <li key={line} className="break-all">
                {line}
              </li>
            ))}
          </ul>
        )}
      </section>
      {update === undefined ? null : (
        <section className="grid gap-2">
          <h3 className="font-medium">
            <T>Changed files</T>
          </h3>
          <ul className="grid max-h-40 gap-1 overflow-y-auto rounded-md border p-2 font-mono text-xs">
            {changedFiles.map((line) => (
              <li key={line} className="break-all">
                {line}
              </li>
            ))}
          </ul>
        </section>
      )}
      <PluginDeliveryTable inspection={inspection} />
      <details className="group">
        <summary className="cursor-pointer text-muted-foreground">
          {gt`${plural({ count: inspection.fileCount }, { one: part`${{ count: inspection.fileCount }} file, ${{ size: formatBytes(inspection.totalBytes, locale, m) }}`, other: part`${{ count: inspection.fileCount }} files, ${{ size: formatBytes(inspection.totalBytes, locale, m) }}` })}`}
        </summary>
        <ul className="mt-2 grid max-h-48 gap-0.5 overflow-y-auto rounded-md border p-2 font-mono text-xs">
          {inspection.files.map((file) => (
            <li key={file.path} className="flex justify-between gap-3">
              <span className="break-all">{file.path}</span>
              <span className="shrink-0 text-muted-foreground">
                {file.executable ? `${gt`runs`} · ` : ""}
                {formatBytes(file.size, locale, m)}
              </span>
            </li>
          ))}
        </ul>
      </details>
      {inspection.warnings.length === 0 ? null : (
        <ul className="grid gap-1 text-warning-foreground">
          {inspection.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PluginDeliveryTable({ inspection }: { readonly inspection: PluginInspection }) {
  const rows = pluginDeliveryRows(inspection.surfaces);
  if (rows.length === 0) return null;
  return (
    <section className="grid gap-2">
      <h3 className="font-medium">
        <T>What each agent gets</T>
      </h3>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>
              <span className="sr-only">
                <T>Part</T>
              </span>
            </TableHead>
            {PLUGIN_PROVIDER_GROUPS.map((group) => (
              <TableHead key={group}>
                <ProviderGroupLabel group={group} />
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.surface}>
              <TableCell className="align-top">
                <div className="font-medium">
                  <SurfaceLabel surface={row.surface} />
                </div>
                <div className="max-w-48 break-words text-muted-foreground">
                  {row.names.join(", ")}
                </div>
              </TableCell>
              {PLUGIN_PROVIDER_GROUPS.map((group) => (
                <TableCell key={group} className="align-top">
                  <DeliveryLabel delivery={row.delivery[group]} />
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}

function ProviderGroupLabel({ group }: { readonly group: PluginProviderGroup }) {
  switch (group) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "antigravity":
      return "Antigravity";
    case "other":
      return <T>Other agents</T>;
  }
}

function SurfaceLabel({ surface }: { readonly surface: PluginSurfaceName }) {
  switch (surface) {
    case "mcpServers":
      return <T>MCP servers</T>;
    case "skills":
      return <T>Skills</T>;
    case "commands":
      return <T>Commands</T>;
    case "agents":
      return <T>Subagents</T>;
    case "hooks":
      return <T>Hooks</T>;
    case "rules":
      return <T>Rules</T>;
    case "lspServers":
      return <T>Language servers</T>;
    case "outputStyles":
      return <T>Output styles</T>;
    case "monitors":
      return <T>Monitors</T>;
    case "bin":
      return <T>Programs on PATH</T>;
  }
}

function DeliveryLabel({ delivery }: { readonly delivery: PluginDelivery }) {
  switch (delivery) {
    case "native":
      return <T>Yes</T>;
    case "converted":
      return <T>Converted</T>;
    case "onicode":
      return <T>Through Onicode</T>;
    case "none":
      return (
        <span className="text-muted-foreground">
          <T>No</T>
        </span>
      );
  }
}

function PluginConfigFields({
  fields,
  draft,
  onChange,
  missing,
  values = {},
  cleared = [],
  onClearedChange,
}: {
  readonly fields: ReadonlyArray<PluginUserConfigField>;
  readonly draft: PluginConfigDraft;
  readonly onChange: (draft: PluginConfigDraft) => void;
  readonly missing: ReadonlyArray<string>;
  /** What is set now: sensitive settings only as whether a value is stored. */
  readonly values?: Readonly<Record<string, PluginUserConfigValue>>;
  /** Sensitive settings whose stored value goes on save. */
  readonly cleared?: ReadonlyArray<string>;
  readonly onClearedChange?: (cleared: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  return fields.map((field) => {
    const value = draft[field.key];
    if (field.type === "boolean") {
      return (
        <label key={field.key} className="flex items-center justify-between gap-3 text-sm">
          <span className="grid gap-0.5">
            <span className="font-medium">{field.title}</span>
            {field.description === undefined ? null : (
              <span className="text-muted-foreground">{field.description}</span>
            )}
          </span>
          <Switch
            checked={value === true}
            onCheckedChange={(checked) => onChange({ ...draft, [field.key]: checked })}
          />
        </label>
      );
    }
    const current = values[field.key];
    const stored = typeof current === "object" && current.stored;
    const clearing = cleared.includes(field.key);
    const clearable = onClearedChange !== undefined && pluginConfigClearable(field, values);
    const input = (
      <Input
        value={typeof value === "string" ? value : ""}
        type={field.sensitive ? "password" : field.type === "number" ? "number" : "text"}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={missing.includes(field.key)}
        placeholder={
          !stored
            ? undefined
            : clearing
              ? gt`Removed when you save.`
              : gt`Stored. Leave empty to keep it.`
        }
        onChange={(event) => onChange({ ...draft, [field.key]: event.target.value })}
      />
    );
    return (
      <Field
        key={field.key}
        label={field.title}
        hint={field.description}
        problem={missing.includes(field.key) ? <T>Enter a value.</T> : null}
      >
        {clearable ? (
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">{input}</div>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                onClearedChange(
                  clearing ? cleared.filter((key) => key !== field.key) : [...cleared, field.key],
                )
              }
            >
              {clearing ? <T>Keep stored value</T> : <T>Clear</T>}
            </Button>
          </div>
        ) : (
          input
        )}
      </Field>
    );
  });
}

function PluginSettingsForm({
  environmentId,
  plugin,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginSummary;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const save = useAtomCommand(serverEnvironment.setPluginConfig, { reportFailure: false });
  const [draft, setDraft] = useState(() =>
    pluginConfigDraft(plugin.userConfigFields, plugin.userConfig),
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [cleared, setCleared] = useState<ReadonlyArray<string>>([]);
  const missing = attempted
    ? pluginConfigMissing(plugin.userConfigFields, draft, plugin.userConfig)
    : [];
  const submit = async () => {
    setAttempted(true);
    if (pluginConfigMissing(plugin.userConfigFields, draft, plugin.userConfig).length > 0) return;
    setSaving(true);
    setFailure(null);
    const result = await save({
      environmentId,
      input: {
        id: plugin.id,
        userConfig: pluginConfigInput(plugin.userConfigFields, draft, cleared),
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    onClose();
    toastManager.add({ type: "success", title: gt`Saved ${{ name: plugin.name }}'s settings` });
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt`${{ name: plugin.name }} settings`}</DialogTitle>
        <DialogDescription>
          <T>Sensitive values are kept in this environment's secret store.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form
          id={formId}
          className="grid gap-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <PluginConfigFields
            fields={plugin.userConfigFields}
            draft={draft}
            onChange={setDraft}
            missing={missing}
            values={plugin.userConfig}
            cleared={cleared}
            onClearedChange={setCleared}
          />
          {failure === null ? null : (
            <p role="alert" className="text-sm text-destructive-foreground">
              {failure}
            </p>
          )}
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" form={formId} disabled={saving} aria-busy={saving}>
          {saving && <Spinner size="sm" />}
          <T>Save</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function Field({
  label,
  hint,
  problem,
  children,
}: {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly problem?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <label className="grid gap-1.5 text-sm">
      <span className="font-medium">{label}</span>
      {children}
      {hint === undefined || hint === null ? null : (
        <span className="text-xs text-muted-foreground">{hint}</span>
      )}
      {problem === undefined || problem === null ? null : (
        <span role="alert" className="text-xs text-destructive-foreground">
          {problem}
        </span>
      )}
    </label>
  );
}

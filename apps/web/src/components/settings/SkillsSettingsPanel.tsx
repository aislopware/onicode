import {
  type EnvironmentId,
  PROVIDER_DISPLAY_NAMES,
  type ProjectId,
  SKILL_SLUG_PATTERN,
  type SkillFileRead,
  type SkillPreview,
  type SkillRegistryHit,
  type SkillRow,
  type SkillUpdateCheck,
} from "@onicode/contracts";
import { skillProviderSummary } from "@onicode/client-runtime/skills";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { EllipsisIcon, PlusIcon } from "~/icons";
import { useState } from "react";

import { useEnvironment } from "../../state/environments";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { SyncedProfileStatusBar } from "./SyncedProfileStatusBar";
import { settingsScopeCheckoutLabel } from "./settingsScopeAxis";
import { useSettingsScope } from "./SettingsScopeContext";

/**
 * Settings → Skills: every skill the environment's agents get, from Onicode's store and from each
 * provider's own folders, with the switches that apply here and the ways to add, update and remove.
 */
export function SkillsSettingsPanel() {
  const gt = useGT();
  const { environment, connectedEnvironments, scope } = useSettingsScope();
  const [runtimeEnvId, setRuntimeEnvId] = useState<EnvironmentId | null>(null);
  const activeEnvironment =
    (runtimeEnvId !== null
      ? connectedEnvironments.find((candidate) => candidate.environmentId === runtimeEnvId)
      : undefined) ?? environment;
  if (activeEnvironment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="skills" title={gt`Skills`}>
          {null}
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  const members =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members.filter((member) => member.environmentId === activeEnvironment.environmentId)
      : [];
  // A project scope over several checkouts here gets one labelled list per checkout.
  const targets: ReadonlyArray<{ readonly projectId?: ProjectId; readonly label?: string }> =
    members.length === 0
      ? [{}]
      : members.map((member) => ({
          projectId: member.id,
          ...(members.length > 1 ? { label: settingsScopeCheckoutLabel(member, members) } : {}),
        }));
  return (
    <SkillsGate
      key={`${activeEnvironment.environmentId}:${members.map((member) => member.id).join(",")}`}
      environmentId={activeEnvironment.environmentId}
      onSelectRuntimeEnvironment={setRuntimeEnvId}
      targets={targets}
    />
  );
}

function SkillsGate({
  environmentId,
  onSelectRuntimeEnvironment,
  targets,
}: {
  readonly environmentId: EnvironmentId;
  readonly onSelectRuntimeEnvironment: (environmentId: EnvironmentId) => void;
  readonly targets: ReadonlyArray<{ readonly projectId?: ProjectId; readonly label?: string }>;
}) {
  const gt = useGT();
  const serverConfig = useEnvironment(environmentId)?.serverConfig;
  if (
    serverConfig !== undefined &&
    serverConfig !== null &&
    serverConfig.environment.capabilities.skills !== true
  ) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="skills" title={gt`Skills`}>
          <SettingsRow
            title={<T>This environment's server is older than skills</T>}
            description={<T>Update it to manage skills here.</T>}
          />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer>
      <SyncedProfileStatusBar
        selectedEnvironmentId={environmentId}
        onSelectEnvironmentId={onSelectRuntimeEnvironment}
        approvalNamespaces={["skill"]}
        runtimeSelectorLabel={gt`Machine status:`}
      />
      {targets.map((target, index) => (
        <SkillsSections
          key={target.projectId ?? ""}
          environmentId={environmentId}
          projectId={target.projectId}
          label={target.label}
          first={index === 0}
        />
      ))}
    </SettingsPageContainer>
  );
}

type Dialogs =
  | { readonly kind: "add" }
  | { readonly kind: "view"; readonly file: SkillFileRead }
  | { readonly kind: "update"; readonly check: SkillUpdateCheck }
  | { readonly kind: "delete"; readonly slug: string };

function SkillsSections({
  environmentId,
  projectId,
  label,
  first,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  /** The checkout, when the scope covers several here. */
  readonly label: string | undefined;
  /** The first list carries the page's search anchor and the environment-wide Add skill. */
  readonly first: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    serverEnvironment.skillsLive({
      environmentId,
      input: projectId === undefined ? {} : { projectId },
    }),
    m,
  );
  const canWrite = useAtomValue(serverEnvironment.skillsInstall.permissionAtom(environmentId));
  const [dialog, setDialog] = useState<Dialogs | null>(null);
  const close = () => setDialog(null);

  return (
    <>
      <SettingsSection
        {...(first ? { id: "skills" } : {})}
        title={label === undefined ? gt`Skills` : gt`Skills · ${{ checkout: label }}`}
        description={
          projectId === undefined ? (
            <T>Every agent gets each skill once. Switches here apply to the whole environment.</T>
          ) : (
            <T>Switches here apply to this project and override the environment's.</T>
          )
        }
        headerAction={
          canWrite && first ? (
            <Button size="sm" variant="outline" onClick={() => setDialog({ kind: "add" })}>
              <PlusIcon aria-hidden />
              <T>Add skill</T>
            </Button>
          ) : null
        }
      >
        {query.data === null ? (
          query.error === null ? (
            <SettingsRow title={<T>Loading skills…</T>} role="status" aria-busy="true" />
          ) : (
            <SettingsRow
              title={<T>Couldn't load skills</T>}
              description={<span role="alert">{query.error}</span>}
              control={
                <Button variant="outline" size="sm" onClick={() => query.refresh()}>
                  <T>Try again</T>
                </Button>
              }
            />
          )
        ) : query.data.skills.length === 0 ? (
          <SettingsRow
            title={<T>No skills yet</T>}
            description={<T>Add one from a git repository, the skills.sh registry or a folder.</T>}
          />
        ) : (
          query.data.skills.map((row) => (
            <SkillSettingsRow
              key={`${row.origin}:${row.mcpServer ?? ""}:${row.name}`}
              environmentId={environmentId}
              projectId={projectId}
              row={row}
              canWrite={canWrite}
              onDialog={setDialog}
            />
          ))
        )}
      </SettingsSection>
      <Dialog
        open={dialog?.kind === "add" || dialog?.kind === "view" || dialog?.kind === "update"}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogPopup className="max-w-2xl">
          {dialog?.kind === "add" ? (
            <AddSkillForm environmentId={environmentId} onClose={close} />
          ) : dialog?.kind === "view" ? (
            <SkillFileView file={dialog.file} onClose={close} />
          ) : dialog?.kind === "update" ? (
            <SkillUpdateView environmentId={environmentId} check={dialog.check} onClose={close} />
          ) : null}
        </DialogPopup>
      </Dialog>
      <DeleteSkillDialog
        environmentId={environmentId}
        slug={dialog?.kind === "delete" ? dialog.slug : null}
        onClose={close}
      />
    </>
  );
}

function sourceLabel(row: SkillRow, gt: ReturnType<typeof useGT>) {
  if (row.origin === "mcp") return gt`MCP: ${{ server: row.mcpServer ?? "" }}`;
  if (row.origin === "native") {
    return row.driver === undefined ? "" : (PROVIDER_DISPLAY_NAMES[row.driver] ?? row.driver);
  }
  switch (row.source?._tag) {
    case "plugin":
      return gt`Plugin: ${{ plugin: row.source.pluginName }}`;
    case "git":
    case "registry":
      return gt`Onicode · installed`;
    case "imported":
      return gt`Onicode · copied`;
    default:
      return gt`Onicode`;
  }
}

/** One line on how the providers get it: loaded natively, delivered by Onicode, or not at all. */
function useProviderSummary(environmentId: EnvironmentId, row: SkillRow) {
  const m = useMessages();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  return skillProviderSummary(row, providers ?? null, m);
}

function SkillSettingsRow({
  environmentId,
  projectId,
  row,
  canWrite,
  onDialog,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly row: SkillRow;
  readonly canWrite: boolean;
  readonly onDialog: (dialog: Dialogs) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const summary = useProviderSummary(environmentId, row);
  const setEnabled = useAtomCommand(serverEnvironment.skillsSetEnabled, { reportFailure: false });
  const read = useAtomCommand(serverEnvironment.skillsRead, { reportFailure: false });
  const checkUpdate = useAtomCommand(serverEnvironment.skillsCheckUpdate, {
    reportFailure: false,
  });
  const importSkill = useAtomCommand(serverEnvironment.skillsImport, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const fail = (title: string, cause: Parameters<typeof formatEnvironmentQueryError>[0]) =>
    toastManager.add({
      type: "error",
      title,
      description: formatEnvironmentQueryError(cause, m),
    });

  const toggle = async (enabled: boolean) => {
    setBusy(true);
    const result = await setEnabled({
      environmentId,
      input: { name: row.name, enabled, ...(projectId === undefined ? {} : { projectId }) },
    });
    setBusy(false);
    if (result._tag === "Failure") fail(gt`Couldn't switch ${{ skill: row.name }}`, result.cause);
  };
  const view = async () => {
    const result = await read({
      environmentId,
      input: { name: row.name, ...(projectId === undefined ? {} : { projectId }) },
    });
    if (result._tag === "Failure") fail(gt`Couldn't open ${{ skill: row.name }}`, result.cause);
    else onDialog({ kind: "view", file: result.value });
  };
  const update = async (slug: string) => {
    setBusy(true);
    const result = await checkUpdate({ environmentId, input: { slug } });
    setBusy(false);
    if (result._tag === "Failure") {
      fail(gt`Couldn't check ${{ skill: row.name }} for updates`, result.cause);
    } else if (result.value.upToDate) {
      toastManager.add({ type: "success", title: gt`${{ skill: row.name }} is up to date` });
    } else {
      onDialog({ kind: "update", check: result.value });
    }
  };
  const copy = async (path: string, driver: NonNullable<SkillRow["driver"]>) => {
    setBusy(true);
    const result = await importSkill({ environmentId, input: { path, driver } });
    setBusy(false);
    if (result._tag === "Failure") fail(gt`Couldn't copy ${{ skill: row.name }}`, result.cause);
    else toastManager.add({ type: "success", title: gt`Copied ${{ skill: row.name }} to Onicode` });
  };

  const owned = row.origin === "onicode" && row.slug !== undefined && row.source?._tag !== "plugin";
  const slug = row.slug;
  const copyable = row.origin === "native" && row.path !== undefined && row.driver !== undefined;
  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate">{row.name}</span>
          <Badge variant="outline" size="sm">
            {sourceLabel(row, gt)}
          </Badge>
        </span>
      }
      description={row.description}
      status={summary.length > 0 ? summary : undefined}
      control={
        <div className="flex items-center gap-1.5">
          {row.origin === "mcp" ? null : (
            <Switch
              checked={row.settingsEnabled}
              disabled={!canWrite || busy}
              aria-label={gt`Use ${{ skill: row.name }}`}
              onCheckedChange={(checked) => void toggle(Boolean(checked))}
            />
          )}
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`More for ${{ skill: row.name }}`}
                />
              }
            >
              <EllipsisIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => void view()}>
                <T>View SKILL.md</T>
              </MenuItem>
              {owned && canWrite && slug !== undefined ? (
                <MenuItem disabled={busy} onClick={() => void update(slug)}>
                  <T>Check for update</T>
                </MenuItem>
              ) : null}
              {copyable && canWrite ? (
                <MenuItem disabled={busy} onClick={() => void copy(row.path!, row.driver!)}>
                  <T>Copy to Onicode</T>
                </MenuItem>
              ) : null}
              {owned && canWrite && slug !== undefined ? (
                <MenuItem variant="destructive" onClick={() => onDialog({ kind: "delete", slug })}>
                  <T>Delete</T>
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        </div>
      }
    />
  );
}

function SkillFileView({
  file,
  onClose,
}: {
  readonly file: SkillFileRead;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  return (
    <>
      <DialogHeader>
        <DialogTitle>{file.name}</DialogTitle>
        <DialogDescription>{file.directory ?? file.file}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words font-mono text-xs">
          {file.text}
        </pre>
        {file.files.length > 0 ? (
          <p className="mt-3 text-xs text-muted-foreground">
            {gt`Other files: ${{ files: file.files.join(", ") }}`}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onClose}>
          <T>Close</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function SkillUpdateView({
  environmentId,
  check,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly check: SkillUpdateCheck;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const apply = useAtomCommand(serverEnvironment.skillsApplyUpdate, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const submit = async () => {
    if (check.token === undefined) return;
    setBusy(true);
    const result = await apply({ environmentId, input: { slug: check.slug, token: check.token } });
    setBusy(false);
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    toastManager.add({ type: "success", title: gt`Updated ${{ skill: check.slug }}` });
    onClose();
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt`Update ${{ skill: check.slug }}`}</DialogTitle>
        <DialogDescription>
          <T>Review what changes. Nothing changes until you apply it.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-3">
          {check.files.map((file) => (
            <div key={file.path} className="grid gap-1">
              <p className="text-sm font-medium">
                {file.path}{" "}
                <Badge
                  size="sm"
                  variant={
                    file.status === "added"
                      ? "success"
                      : file.status === "removed"
                        ? "error"
                        : "secondary"
                  }
                >
                  {file.status === "added" ? (
                    <T>Added</T>
                  ) : file.status === "removed" ? (
                    <T>Removed</T>
                  ) : (
                    <T>Changed</T>
                  )}
                </Badge>
              </p>
              {file.diff === undefined ? (
                <p className="text-xs text-muted-foreground">
                  {file.binary ? <T>Binary file</T> : <T>Too large to show</T>}
                </p>
              ) : (
                <pre className="max-h-64 overflow-auto rounded-md bg-muted p-2 font-mono text-xs">
                  {file.diff}
                </pre>
              )}
            </div>
          ))}
          {failure === null ? null : (
            <p role="alert" className="text-sm text-destructive-foreground">
              {failure}
            </p>
          )}
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button disabled={busy} aria-busy={busy} onClick={() => void submit()}>
          <T>Apply update</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function DeleteSkillDialog({
  environmentId,
  slug,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly slug: string | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const remove = useAtomCommand(serverEnvironment.skillsRemove, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    if (slug === null || !SKILL_SLUG_PATTERN.test(slug)) return;
    setBusy(true);
    const result = await remove({ environmentId, input: { slug } });
    setBusy(false);
    onClose();
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't delete ${{ skill: slug }}`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : { type: "success", title: gt`Deleted ${{ skill: slug }}` },
    );
  };
  return (
    <AlertDialog
      open={slug !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`Delete ${{ skill: slug ?? "" }}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            <T>Onicode deletes its copy, and no agent gets the skill from Onicode again.</T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="destructive"
            disabled={busy}
            aria-busy={busy}
            onClick={() => void confirm()}
          >
            <T>Delete</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function AddSkillForm({
  environmentId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const previewSource = useAtomCommand(serverEnvironment.skillsPreview, { reportFailure: false });
  const search = useAtomCommand(serverEnvironment.skillsSearch, { reportFailure: false });
  const install = useAtomCommand(serverEnvironment.skillsInstall, { reportFailure: false });
  const [source, setSource] = useState("");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<ReadonlyArray<SkillRegistryHit> | null>(null);
  const [preview, setPreview] = useState<SkillPreview | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [rename, setRename] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const load = async (from: string) => {
    if (from.trim().length === 0) return;
    setBusy(true);
    setFailure(null);
    const result = await previewSource({ environmentId, input: { source: from.trim() } });
    setBusy(false);
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    setPreview(result.value);
    setChosen(new Set(result.value.skills.map((skill) => skill.name)));
    setRename({});
  };
  const find = async () => {
    if (query.trim().length === 0) return;
    setBusy(true);
    setFailure(null);
    const result = await search({ environmentId, input: { query: query.trim() } });
    setBusy(false);
    if (result._tag === "Failure") setFailure(formatEnvironmentQueryError(result.cause, m));
    else setHits(result.value.skills);
  };
  // An unchecked skill's field is hidden, so only chosen skills' new names count.
  const chosenRename = Object.fromEntries(
    Object.entries(rename).filter(([name]) => chosen.has(name)),
  );
  const invalidRename = Object.values(chosenRename).some((slug) => !SKILL_SLUG_PATTERN.test(slug));
  const submit = async () => {
    if (preview === null || chosen.size === 0 || invalidRename) return;
    setBusy(true);
    setFailure(null);
    const result = await install({
      environmentId,
      input: {
        token: preview.token,
        skills: [...chosen],
        ...(Object.keys(chosenRename).length === 0 ? {} : { rename: chosenRename }),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Added ${{ skills: result.value.installed.join(", ") }}`,
    });
    onClose();
  };

  if (preview !== null) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>
            <T>Choose skills to add</T>
          </DialogTitle>
          <DialogDescription>
            <T>Every agent in this environment gets them.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            {preview.skills.map((skill) => {
              const checked = chosen.has(skill.name);
              const renamed = rename[skill.name];
              return (
                <div key={skill.name} className="grid gap-1.5">
                  <label className="flex items-start gap-2 text-sm">
                    <Checkbox
                      checked={checked}
                      onCheckedChange={(next) =>
                        setChosen((current) => {
                          const updated = new Set(current);
                          if (next) updated.add(skill.name);
                          else updated.delete(skill.name);
                          return updated;
                        })
                      }
                    />
                    <span className="grid min-w-0 gap-0.5">
                      <span className="font-medium">{skill.name}</span>
                      {skill.description === undefined ? null : (
                        <span className="line-clamp-2 text-xs text-muted-foreground">
                          {skill.description}
                        </span>
                      )}
                      {skill.longDescription ? (
                        <span className="text-xs text-warning-foreground">
                          <T>Its description is longer than agents list, so they see it cut.</T>
                        </span>
                      ) : null}
                    </span>
                  </label>
                  {skill.slugTaken && checked ? (
                    <label className="ms-6 grid gap-1 text-xs">
                      <span className="text-muted-foreground">
                        {gt`Onicode already has a skill named ${{ skill: skill.slug }}. Add this one as:`}
                      </span>
                      <Input
                        size="sm"
                        value={renamed ?? ""}
                        placeholder={`${skill.slug}-2`}
                        autoComplete="off"
                        spellCheck={false}
                        aria-invalid={renamed !== undefined && !SKILL_SLUG_PATTERN.test(renamed)}
                        onChange={(event) =>
                          setRename((current) => {
                            const next = { ...current };
                            if (event.target.value.length === 0) delete next[skill.name];
                            else next[skill.name] = event.target.value;
                            return next;
                          })
                        }
                      />
                    </label>
                  ) : null}
                </div>
              );
            })}
            {invalidRename ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                <T>Use lowercase letters, digits, - and _, starting with a letter or digit.</T>
              </p>
            ) : null}
            {failure === null ? null : (
              <p role="alert" className="text-sm text-destructive-foreground">
                {failure}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={() => setPreview(null)}>
            <T>Back</T>
          </Button>
          <Button
            disabled={busy || chosen.size === 0 || invalidRename}
            aria-busy={busy}
            onClick={() => void submit()}
          >
            <T>Add skills</T>
          </Button>
        </DialogFooter>
      </>
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Add a skill</T>
        </DialogTitle>
        <DialogDescription>
          <T>From a git repository, the skills.sh registry, or a folder on this environment.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-4">
          <form
            className="grid gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              void load(source);
            }}
          >
            <span className="text-sm font-medium">
              <T>Source</T>
            </span>
            <div className="flex gap-2">
              <Input
                className="min-w-0 flex-1"
                value={source}
                autoComplete="off"
                spellCheck={false}
                // oxlint-disable-next-line onicode/no-untranslated-copy -- example sources, which stay English
                placeholder="owner/repo, https://github.com/owner/repo or /path/to/skill"
                aria-label={gt`Source`}
                onChange={(event) => setSource(event.target.value)}
              />
              <Button type="submit" variant="outline" disabled={busy || source.trim().length === 0}>
                <T>Preview</T>
              </Button>
            </div>
          </form>
          <form
            className="grid gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              void find();
            }}
          >
            <span className="text-sm font-medium">
              <T>Search skills.sh</T>
            </span>
            <div className="flex gap-2">
              <Input
                className="min-w-0 flex-1"
                value={query}
                autoComplete="off"
                aria-label={gt`Search skills.sh`}
                onChange={(event) => setQuery(event.target.value)}
              />
              <Button type="submit" variant="outline" disabled={busy || query.trim().length === 0}>
                <T>Search</T>
              </Button>
            </div>
            {hits === null ? null : hits.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>No skills match.</T>
              </p>
            ) : (
              <ul className="grid divide-y">
                {hits.map((hit) => (
                  <li key={hit.source} className="flex items-center gap-2 py-1.5">
                    <span className="grid min-w-0 flex-1">
                      <span className="truncate text-sm">{hit.name}</span>
                      <span className="truncate text-xs text-muted-foreground">{hit.source}</span>
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        setSource(hit.source);
                        void load(hit.source);
                      }}
                    >
                      <T>Preview</T>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </form>
          {failure === null ? null : (
            <p role="alert" className="text-sm text-destructive-foreground">
              {failure}
            </p>
          )}
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
      </DialogFooter>
    </>
  );
}

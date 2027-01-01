import { useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { useCurrentMember } from "@multica/core/permissions";
import { useWorkspaceId } from "@multica/core/hooks";
import { isImeComposing } from "@multica/core/utils";
import type { Issue, IssuePullRequestSummary } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { cn } from "@multica/ui/lib/utils";
import { PointResult } from "./point-result";
import { useT } from "../i18n";
import { useLocalDaemonStatus } from "../platform/use-local-daemon-status";
import { openExternal } from "../platform";

type Run = Awaited<ReturnType<typeof api.listWorkRuns>>["runs"][number];

/** The picture of a result. With a parent, a click on it starts a sub-issue about that spot. */
export function Picture({ run, className, parent }: { run: Run; className?: string; parent?: Issue }) {
  const ws = useWorkspaceId();
  const picture = useQuery({
    queryKey: ["work", ws, "picture", run.id, run.picture_at],
    queryFn: async ({ signal }) => {
      const blob = await api.workRunPicture(run.id, signal);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let data = "";
      for (let i = 0; i < bytes.length; i += 8192) data += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return "data:image/jpeg;base64," + btoa(data);
    },
    staleTime: Infinity,
    gcTime: 0,
  });
  if (parent && picture.data) return <PointResult key={run.id} parent={parent} src={picture.data} sha={run.head_sha} />;
  return picture.data ? <img alt="" className={className} src={picture.data} /> : null;
}

/** Asks the computer that holds the run for something, and waits for its answer. */
async function ask(id: string, action: "open" | "share" | "unshare") {
  let result = await api.workRunCommand(id, action);
  for (let n = 0; result?.status === "pending" && n < 45; n++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    result = await api.workRunCommand(id, { commandId: result.id });
  }
  if (result?.status !== "succeeded") throw new Error(result?.error);
  return result.output;
}

/** Opens the window of a native program on the computer that built it. `here` is whether that is this one. */
function NativeWindow({ run, here }: { run: Run; here: boolean }) {
  const { t } = useT("work");
  const open = useMutation({ mutationFn: () => ask(run.id, "open"), gcTime: 0 });
  const computer = run.computer_name;
  return <>
    {run.plan?.picture && !run.picture_at && !run.reason && <p role="status">{t(($) => $.result.native.drawing)}</p>}
    <Button disabled={open.isPending || run.reason === "window_open"} onClick={() => open.mutate()}>
      {here ? t(($) => $.result.native.open) : t(($) => $.result.native.open_on, { computer })}
    </Button>
    {!here && <p>{t(($) => $.result.native.elsewhere, { computer })}</p>}
    {open.isError && run.reason !== "program_failed" && <p role="alert">{t(($) => $.result.native.unopened)}</p>}
  </>;
}

function Phone({ id }: { id: string }) {
  const { t } = useT("work");
  const link = useMutation({
    mutationFn: async (action: "share" | "unshare") => {
      const output = await ask(id, action);
      if (action === "unshare") return "";
      if (!/^http:\/\/100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}:\d{1,5}\/__multica\/open\?ticket=[a-f0-9]{64}$/.test(output)) throw new Error();
      return output;
    },
    gcTime: 0,
  });
  return <>
    <Button variant="outline" disabled={link.isPending} onClick={() => link.mutate("share")}>{t(($) => $.result.phone)}</Button>
    <Button variant="ghost" disabled={link.isPending} onClick={() => link.mutate("unshare")}>{t(($) => $.result.unshare)}</Button>
    {link.data && <Button onClick={() => openExternal(link.data)}>{t(($) => $.result.visit)}</Button>}
    {link.isError && <p role="alert">{t(($) => $.result.network)}</p>}
  </>;
}

/** Every reason a run can end with that needs a sentence. */
const REASONS = [
  "branch_missing", "checkout_failed", "no_command", "invalid_plan", "scripts_changed", "full", "start_failed", "exited",
  "install_failed", "install_timeout", "no_page", "exposed", "memory_limit", "process_limit", "not_here", "expired",
  "daemon_stopped", "stop_pending", "no_access", "invalid_config", "program_missing",
  "window_open", "program_failed", "picture_failed",
] as const;

/** A whole command, however long: nobody should approve a part they cannot see. It stays one line for the shell. */
function Command({ label, ...props }: { label: string; name: string; defaultValue: string; required?: boolean }) {
  return <label>{label}<Textarea
    rows={1}
    maxLength={2000}
    spellCheck={false}
    className="min-h-0 resize-none break-all"
    onKeyDown={(event) => {
      if (isImeComposing(event) || event.key !== "Enter") return;
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }}
    {...props}
  /></label>;
}

/** The viewer's own results and computers. One query for the whole tree. */
export function useResults(open: boolean) {
  const ws = useWorkspaceId();
  const { userId } = useCurrentMember(ws);
  return useQuery({
    queryKey: ["work", ws, "tree", "results", userId],
    queryFn: () => api.listWorkRuns(),
    enabled: !!userId && !!ws,
    staleTime: 10000,
    refetchInterval: open ? 2500 : false,
    gcTime: 0,
  });
}

/** Pull requests whose result has a picture to show on the card. */
export function picturedPullRequests(runs: readonly Run[] | undefined): ReadonlySet<string> {
  return new Set(runs?.flatMap((run) => (run.status === "running" && run.picture_at ? [run.pull_request_id] : [])));
}

/** What runs: the branch of a pull request, or a release. */
export type RunTarget = { pull_request_id: string } | { release_id: string };

const runOf = (runs: readonly Run[] | undefined, target: RunTarget) =>
  runs?.find((run) =>
    "release_id" in target ? run.release_id === target.release_id : run.pull_request_id === target.pull_request_id,
  );

function useRunState(): (run: Run | undefined) => string {
  const { t } = useT("work");
  return (run) => {
    const native = run?.plan?.source === "native";
    if (!run) return t(($) => $.result.idle);
    if (native && run.status === "installing") return t(($) => $.result.native.building);
    if (native && run.status === "running") return t(($) => $.result.native.built);
    return t(($) => $.result.states[run.status]);
  };
}

/** The window of a result: where to run it, what would run, and how it stands. */
export function RunDialog({
  target,
  title,
  parent,
  open,
  onOpenChange,
  children,
}: {
  target: RunTarget;
  title: string;
  /** A click on the picture starts a sub-issue of it. */
  parent?: Issue;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children?: ReactNode;
}) {
  const { t } = useT("work");
  const stateOf = useRunState();
  const query = useResults(open);
  const action = useMutation({
    mutationFn: (perform: () => Promise<void>) => perform(),
    onSettled: () => query.refetch(),
  });
  const { daemonId } = useLocalDaemonStatus();
  const computers = query.data?.computers.filter((c) => !daemonId || c.id === daemonId) ?? [];
  const run = runOf(query.data?.runs, target);
  const active = run && run.status !== "failed" && run.status !== "stopped";
  const plan = run?.plan;
  const native = plan?.source === "native";
  const code = REASONS.find((reason) => reason === run?.reason);
  const usable = computers.some((c) => c.state === "ready" || c.state === "update");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-work-control="" className={cn("max-h-[85%] overflow-y-auto", run?.status === "running" && "sm:max-w-3xl")}>
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        {children}
        {query.isLoading && <p>{t(($) => $.page.loading)}</p>}
        {(query.isError || action.isError) && <p role="alert">{t(($) => $.result.error)}</p>}
        {run && <div className="flex items-start justify-between gap-3">
          <p className="min-w-0 wrap-anywhere">{run.computer_name} · {run.branch} · {run.head_sha.slice(0, 8)} · {stateOf(run)}</p>
          {active && <Button size="sm" variant="outline" disabled={action.isPending} onClick={() => action.mutate(() => api.stopWorkRun(run.id))}>{t(($) => $.result.stop)}</Button>}
        </div>}
        {run?.outdated && <p>{t(($) => $.result.old)}</p>}
        {run && (!active || (native && run.status === "running")) && code && <p role="status">
          {native && code === "install_failed" ? t(($) => $.result.native.build_failed) : t(($) => $.result.reasons[code])}
        </p>}
        {native && run?.status === "installing" && run.detail && <p role="status" className="truncate text-label text-muted-foreground">{run.detail}</p>}
        {(run?.status === "failed" || (native && run?.status === "running")) && run.detail && <pre className="max-h-40 overflow-auto rounded-md bg-muted p-2 text-label whitespace-pre-wrap break-all">{run.detail}</pre>}
        {!active && query.data && <>
          {!usable && <p>{computers.some((c) => c.state === "blocked") ? t(($) => $.result.reasons.not_here) : t(($) => $.result.offline)}</p>}
          {computers.map((c) =>
            <Button key={c.id} disabled={action.isPending || c.state !== "ready"} onClick={() => action.mutate(() => api.prepareWorkRun(target, c.id))}>
              {c.name} · {t(($) => $.result.computer[c.state])}
            </Button>)}
        </>}
        {run?.status === "ready" && plan && <form key={run.id + plan.scripts_hash} className="grid gap-3" onSubmit={(event) => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          const line = (name: string) => String(fields.get(name)).replace(/\s*[\r\n]+\s*/g, " ");
          action.mutate(() => api.startWorkRun(run.id, { install: line("install"), start: line("start"), scripts_hash: plan.scripts_hash }));
        }}>
          <p>{t(($) => $.result.warning)}</p>
          {plan.source === "none" && <p>{t(($) => $.result.none)}</p>}
          {native ? <>
            <p>{t(($) => $.result.native.hint)}</p>
            <input type="hidden" name="install" value={plan.install} />
            <input type="hidden" name="start" value={plan.start} />
            <dl className="grid gap-1">
              {([["build", plan.install], ["program", plan.start], ["picture", plan.picture]] as const).map(([name, command]) => command && <div key={name}>
                <dt>{t(($) => $.result.native[name])}</dt>
                <dd><code className="block rounded-md bg-muted p-2 text-label whitespace-pre-wrap break-all">{command}</code></dd>
              </div>)}
            </dl>
          </> : <>
            <Command label={t(($) => $.result.install)} name="install" defaultValue={plan.install} />
            <Command label={t(($) => $.result.start)} name="start" defaultValue={plan.start} required={plan.source !== "static"} />
          </>}
          {plan.source === "static" && <p>{t(($) => $.result.static)}</p>}
          {Object.keys(plan.scripts).length > 0 && <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(plan.scripts, null, 2)}</pre>}
          <Button type="submit" disabled={action.isPending}>{t(($) => $.result.allow)}</Button>
        </form>}
        {run?.status === "running" && <>
          {run.picture_at && <Picture run={run} parent={parent} />}
          {run.url && (!daemonId || daemonId === run.computer_id) && <Button onClick={() => openExternal(run.url)}>{t(($) => $.result.local)}</Button>}
          {native ? <NativeWindow key={run.id} run={run} here={daemonId === run.computer_id} /> : <Phone key={run.id} id={run.id} />}
        </>}
      </DialogContent>
    </Dialog>
  );
}

/** The result of a card's branch: how it stands, its picture, and the window to open it. `children` share its line. */
export function RunResult({
  parent,
  prs,
  far,
  brief = false,
  children,
}: {
  parent: Issue;
  prs: IssuePullRequestSummary[];
  far: boolean;
  /** Only the button, where there is no room for the picture. */
  brief?: boolean;
  children?: ReactNode;
}) {
  const { t } = useT("work");
  const stateOf = useRunState();
  const [open, setOpen] = useState(false);
  const [selected, select] = useState("");
  const { data } = useResults(false);
  const pictured = picturedPullRequests(data?.runs);
  const pr = prs.find((p) => p.id === selected) ?? prs.find((p) => pictured.has(p.id)) ?? prs[0];
  if (!pr) return null;
  const run = runOf(data?.runs, { pull_request_id: pr.id });
  const state = stateOf(run);
  const show = !brief && run && pictured.has(pr.id);
  return <>
    {show && <button
      type="button"
      data-work-control=""
      aria-label={t(($) => $.result.open_for, { task: parent.title })}
      onClick={() => setOpen(true)}
      className="relative z-1 h-20 w-full shrink-0 overflow-hidden rounded-md border outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Picture run={run} className="size-full object-cover object-top" />
      <span aria-hidden className={cn("absolute right-1.5 bottom-1.5 rounded-sm bg-primary px-2 py-0.5 text-primary-foreground", far ? "text-title" : "text-label")}>
        {t(($) => $.result.open)}
      </span>
    </button>}
    {!far && <div className="flex min-w-0 shrink-0 items-center gap-1.5 text-label text-muted-foreground">
      {!show && <Button data-work-control="" className="relative z-1" size="xs" variant="outline" onClick={() => setOpen(true)}>{t(($) => $.result.open)}</Button>}
      {!brief && <span title={state} className="max-w-1/2 shrink-0 truncate">{state}</span>}
      {children}
    </div>}
    <RunDialog target={{ pull_request_id: pr.id }} title={`${pr.repo_owner}/${pr.repo_name} #${pr.number}`} parent={parent} open={open} onOpenChange={setOpen}>
      {prs.length > 1 && <div className="flex flex-wrap gap-1">{prs.map((p) =>
          <Button key={p.id} size="xs" variant={p.id === pr.id ? "default" : "outline"} onClick={() => select(p.id)}>#{p.number}</Button>)}</div>}
    </RunDialog>
  </>;
}

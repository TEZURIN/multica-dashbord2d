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

function Phone({ id }: { id: string }) {
  const { t } = useT("work");
  const link = useMutation({
    mutationFn: async (action: "share" | "unshare") => {
      let result = await api.workRunCommand(id, action);
      for (let n = 0; result?.status === "pending" && n < 45; n++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        result = await api.workRunCommand(id, { commandId: result.id });
      }
      if (result?.status !== "succeeded") throw new Error(result?.error);
      if (action === "unshare") return "";
      if (!/^http:\/\/100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}:\d{1,5}\/__multica\/open\?ticket=[a-f0-9]{64}$/.test(result.output)) throw new Error();
      return result.output;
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
  "daemon_stopped", "stop_pending",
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

/** The result of a card's branch: how it stands, its picture, and the window to open it. `children` share its line. */
export function RunResult({ parent, prs, far, children }: { parent: Issue; prs: IssuePullRequestSummary[]; far: boolean; children: ReactNode }) {
  const { t } = useT("work");
  const [open, setOpen] = useState(false);
  const [selected, select] = useState("");
  const query = useResults(open);
  const action = useMutation({
    mutationFn: (perform: () => Promise<void>) => perform(),
    onSettled: () => query.refetch(),
  });
  const { daemonId } = useLocalDaemonStatus();
  const computers = query.data?.computers.filter((c) => !daemonId || c.id === daemonId) ?? [];
  const runs = query.data?.runs ?? [];
  const pictured = picturedPullRequests(runs);
  const pr = prs.find((p) => p.id === selected) ?? prs.find((p) => pictured.has(p.id)) ?? prs[0];
  if (!pr) return null;
  const run = runs.find((r) => r.pull_request_id === pr.id);
  const active = run && run.status !== "failed" && run.status !== "stopped";
  const plan = run?.plan;
  const state = run ? t(($) => $.result.states[run.status]) : t(($) => $.result.idle);
  const code = REASONS.find((reason) => reason === run?.reason);
  const show = run && pictured.has(pr.id);
  const usable = computers.some((c) => c.state === "ready" || c.state === "update");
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
      <span title={state} className="max-w-1/2 shrink-0 truncate">{state}</span>
      {children}
    </div>}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent data-work-control="" className={cn("max-h-[85%] overflow-y-auto", run?.status === "running" && "sm:max-w-3xl")}>
        <DialogHeader><DialogTitle>{pr.repo_owner}/{pr.repo_name} #{pr.number}</DialogTitle></DialogHeader>
        {prs.length > 1 && <div className="flex flex-wrap gap-1">{prs.map((p) =>
          <Button key={p.id} size="xs" variant={p.id === pr.id ? "default" : "outline"} onClick={() => select(p.id)}>#{p.number}</Button>)}</div>}
        {query.isLoading && <p>{t(($) => $.page.loading)}</p>}
        {(query.isError || action.isError) && <p role="alert">{t(($) => $.result.error)}</p>}
        {run && <div className="flex items-start justify-between gap-3">
          <p className="min-w-0 wrap-anywhere">{run.computer_name} · {run.branch} · {run.head_sha.slice(0, 8)} · {state}</p>
          {active && <Button size="sm" variant="outline" disabled={action.isPending} onClick={() => action.mutate(() => api.stopWorkRun(run.id))}>{t(($) => $.result.stop)}</Button>}
        </div>}
        {run?.outdated && <p>{t(($) => $.result.old)}</p>}
        {run && !active && code && <p role="status">{t(($) => $.result.reasons[code])}</p>}
        {run?.status === "failed" && run.detail && <pre className="max-h-40 overflow-auto rounded-md bg-muted p-2 text-label whitespace-pre-wrap break-all">{run.detail}</pre>}
        {!active && query.data && <>
          {!usable && <p>{computers.some((c) => c.state === "blocked") ? t(($) => $.result.reasons.not_here) : t(($) => $.result.offline)}</p>}
          {computers.map((c) =>
            <Button key={c.id} disabled={action.isPending || c.state !== "ready"} onClick={() => action.mutate(() => api.prepareWorkRun(pr.id, c.id))}>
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
          <Command label={t(($) => $.result.install)} name="install" defaultValue={plan.install} />
          <Command label={t(($) => $.result.start)} name="start" defaultValue={plan.start} required={plan.source !== "static"} />
          {plan.source === "static" && <p>{t(($) => $.result.static)}</p>}
          {Object.keys(plan.scripts).length > 0 && <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(plan.scripts, null, 2)}</pre>}
          <Button type="submit" disabled={action.isPending}>{t(($) => $.result.allow)}</Button>
        </form>}
        {run?.status === "running" && <>
          {run.picture_at && <Picture run={run} parent={parent} />}
          {run.url && (!daemonId || daemonId === run.computer_id) && <Button onClick={() => openExternal(run.url)}>{t(($) => $.result.local)}</Button>}
          <Phone key={run.id} id={run.id} />
        </>}
      </DialogContent>
    </Dialog>
  </>;
}

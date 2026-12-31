import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { useCurrentMember } from "@multica/core/permissions";
import { useWorkspaceId } from "@multica/core/hooks";
import type { Issue, IssuePullRequestSummary } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { Input } from "@multica/ui/components/ui/input";
import { PointResult } from "./point-result";
import { useT } from "../i18n";
import { useLocalDaemonStatus } from "../platform/use-local-daemon-status";
import { openExternal } from "../platform";

type Run = Awaited<ReturnType<typeof api.listWorkRuns>>["runs"][number];

function Picture({ run, parent }: { run: Run; parent?: Issue }) {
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
  return picture.data ? <img alt="" className="max-h-60 rounded-md object-contain" src={picture.data} /> : null;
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

export function RunResult({ prs, parent }: { parent: Issue; prs: IssuePullRequestSummary[] }) {
  const { t } = useT("work");
  const ws = useWorkspaceId();
  const { userId: user } = useCurrentMember(ws);
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [selected, select] = useState("");
  const key = ["work", ws, "tree", "results", user];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api.listWorkRuns(),
    enabled: !!user && !!ws,
    staleTime: 10000,
    refetchInterval: open ? 2500 : false,
    gcTime: 0,
  });
  const action = useMutation({
    mutationFn: (perform: () => Promise<void>) => perform(),
    onSettled: () => client.invalidateQueries({ queryKey: key }),
  });
  const { daemonId } = useLocalDaemonStatus();
  const computers = query.data?.computers.filter((c) => !daemonId || c.id === daemonId) ?? [];
  const pr = prs.find((p) => p.id === selected) ?? prs[0];
  if (!pr) return null;
  const run = query.data?.runs.find((r) => r.pull_request_id === pr.id);
  const active = run && run.status !== "failed" && run.status !== "stopped";
  const plan = run?.plan;
  const state = run ? t(($) => $.result.states[run.status]) : t(($) => $.result.idle);
  return <div data-work-control="" className="flex min-w-0 shrink-0 max-w-full items-center gap-1">
    <Button size="xs" variant="outline" onClick={() => setOpen(true)}>{t(($) => $.result.open)}</Button>
    {run?.status === "running" && run.picture_at && <div className="w-10 shrink-0"><Picture run={run} /></div>}
    <span title={state} className="truncate text-label text-muted-foreground">{state}</span>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[85%] overflow-y-auto">
        <DialogHeader><DialogTitle>{pr.repo_owner}/{pr.repo_name} #{pr.number}</DialogTitle></DialogHeader>
        {prs.length > 1 && <div className="flex flex-wrap gap-1">{prs.map((p) =>
          <Button key={p.id} size="xs" variant={p.id === pr.id ? "default" : "outline"} onClick={() => select(p.id)}>#{p.number}</Button>)}</div>}
        {query.isLoading && <p>{t(($) => $.page.loading)}</p>}
        {(query.isError || action.isError) && <p role="alert">{t(($) => $.result.error)}</p>}
        {run && <p>{run.computer_name} · {run.branch} · {run.head_sha.slice(0, 8)} · {state}</p>}
        {run?.outdated && <p>{t(($) => $.result.old)}</p>}
        {run?.status === "failed" && <pre className="whitespace-pre-wrap break-all">{run.reason} {run.detail}</pre>}
        {!active && query.data && <>
          {!computers.some((c) => c.state === "ready") && <p>{t(($) => $.result.offline)}</p>}
          {computers.map((c) =>
            <Button key={c.id} disabled={action.isPending || c.state !== "ready"} onClick={() => action.mutate(() => api.prepareWorkRun(pr.id, c.id))}>
              {c.name} · {t(($) => $.result.computer[c.state])}
            </Button>)}
        </>}
        {run?.status === "ready" && plan && <form key={run.id + plan.scripts_hash} className="grid gap-3" onSubmit={(event) => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          action.mutate(() => api.startWorkRun(run.id, { install: String(fields.get("install")), start: String(fields.get("start")), scripts_hash: plan.scripts_hash }));
        }}>
          <p>{t(($) => $.result.warning)}</p>
          <label>{t(($) => $.result.install)}<Input name="install" defaultValue={plan.install} maxLength={2000} /></label>
          <label>{t(($) => $.result.start)}<Input name="start" defaultValue={plan.start} maxLength={2000} required={plan.source !== "static"} /></label>
          {plan.source === "static" && <p>{t(($) => $.result.static)}</p>}
          {Object.keys(plan.scripts).length > 0 && <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(plan.scripts, null, 2)}</pre>}
          <Button type="submit" disabled={action.isPending}>{t(($) => $.result.allow)}</Button>
        </form>}
        {run?.status === "running" && <>
          {run.picture_at && <Picture run={run} parent={parent} />}
          {run.url && (!daemonId || daemonId === run.computer_id) && <Button onClick={() => openExternal(run.url)}>{t(($) => $.result.local)}</Button>}
          <Phone key={run.id} id={run.id} />
        </>}
        {active && <Button variant="outline" disabled={action.isPending} onClick={() => action.mutate(() => api.stopWorkRun(run.id))}>{t(($) => $.result.stop)}</Button>}
      </DialogContent>
    </Dialog>
  </div>;
}

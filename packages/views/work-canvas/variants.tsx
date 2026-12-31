import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useWorkspaceId } from "@multica/core/hooks";
import { useCreateIssue, useUpdateIssue } from "@multica/core/issues/mutations";
import { projectResourcesOptions } from "@multica/core/projects";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { useT } from "../i18n";
import { AgentSelect } from "./create-work";
import { Picture, useResults } from "./run-result";
import { useWorkAgents } from "./use-create-work";
import { openPullRequests, type WorkNode } from "./use-work-tree";

export function Variants({ node, childrenOfIssue, onClose }: {
  node: WorkNode;
  childrenOfIssue: WorkNode[];
  onClose: () => void;
}) {
  const { t } = useT("work");
  const ws = useWorkspaceId();
  const parent = node.issue;
  const project = parent.project_id ?? "";
  const resources = useQuery({ ...projectResourcesOptions(ws, project), enabled: !!project });
  const allowed = resources.data?.length === 1 && resources.data[0]?.resource_type === "github_repo";
  const { agents, defaultAgentId } = useWorkAgents(node.agentIds[0]);
  const [first, setFirst] = useState<string | null>(defaultAgentId);
  const [second, setSecond] = useState<string | null>(agents.find((a) => a.id !== first)?.id ?? null);
  const [created, setCreated] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const create = useCreateIssue();
  const update = useUpdateIssue();
  const results = useResults(true);
  const [selected, select] = useState<string[]>([]);
  const [keep, choose] = useState("");
  const candidates = childrenOfIssue.flatMap((child) => {
    if (child.finished || child.issue.assignee_type !== "agent" || child.issue.project_id !== parent.project_id) return [];
    const prs = openPullRequests(child);
    if (prs.length !== 1) return [];
    const run = results.data?.runs.find((r) => r.pull_request_id === prs[0]?.id);
    return run?.status === "running" && !run.outdated && run.picture_at ? [{ child, run }] : [];
  });
  const pair = candidates.filter(({ child }) => selected.includes(child.issue.id));
  const [a, b] = pair;
  const comparable = a && b && a.run.branch !== b.run.branch && a.child.issue.assignee_id !== b.child.issue.assignee_id;
  const loser = comparable && pair.some(({ child }) => child.issue.id === keep)
    ? pair.find(({ child }) => child.issue.id !== keep)?.child.issue : undefined;

  const start = async () => {
    if (!allowed || !first || !second || first === second || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      for (const id of [first, second]) {
        if (created.includes(id)) continue;
        const agent = agents.find((item) => item.id === id);
        if (!agent) throw new Error();
        const side = id === first ? "A" : "B";
        await create.mutateAsync({
          title: `${parent.identifier} · ${side} · ${agent.name} · ${parent.title}`,
          description: t(($) => $.variants.task, { issue: parent.identifier }) + "\n\n" + (parent.description ?? parent.title),
          project_id: project, parent_issue_id: parent.id, status: "todo", assignee_type: "agent", assignee_id: id,
        });
        setCreated((previous) => [...previous, id]);
      }
      onClose();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const decide = async () => {
    if (!loser || busy) return;
    setBusy(true);
    try {
      await update.mutateAsync({ id: loser.id, status: "cancelled" });
      onClose();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-h-[85%] overflow-y-auto sm:max-w-3xl">
        <DialogHeader><DialogTitle>{t(($) => $.variants.title)} · {parent.identifier}</DialogTitle></DialogHeader>
        {resources.isSuccess && allowed && agents.length >= 2 ? <>
          <p>{t(($) => $.variants.about)}</p>
          <fieldset disabled={busy || created.length > 0} className="grid grid-cols-2 gap-2">
            <AgentSelect agents={agents} agentId={first} onChange={setFirst} required />
            <AgentSelect agents={agents} agentId={second} onChange={setSecond} required />
          </fieldset>
          <Button disabled={busy || !first || !second || first === second} onClick={() => void start()}>
            {created.length ? t(($) => $.page.retry) : t(($) => $.variants.start)}
          </Button>
        </> : !resources.isLoading && <p>{t(($) => $.variants.need)}</p>}
        {failed && <p role="alert">{t(($) => $.variants.failed, { made: created.length })}</p>}
        <p>{t(($) => $.variants.compare)}</p>
        <div className="flex flex-wrap gap-2">
          {candidates.map(({ child: { issue } }) => {
            const checked = selected.includes(issue.id);
            return <Button key={issue.id} variant={checked ? "default" : "outline"} aria-pressed={checked}
              disabled={busy || (!checked && selected.length === 2)} onClick={() => {
                choose("");
                select(checked ? selected.filter((id) => id !== issue.id) : [...selected, issue.id]);
              }}>{issue.identifier}</Button>;
          })}
        </div>
        <div className="grid grid-cols-2 gap-3">
          {pair.map(({ child: { issue }, run }) => (
            <div className="grid min-w-0 content-start gap-2" key={issue.id}>
              <p className="wrap-anywhere">{issue.title} · {run.branch}</p>
              <Picture run={run} className="w-full rounded-md border" />
              <Button variant={keep === issue.id ? "default" : "outline"} disabled={!comparable || busy}
                onClick={() => choose(issue.id)}>{t(($) => $.variants.keep, { issue: issue.identifier })}</Button>
            </div>
          ))}
        </div>
        {loser && <Button disabled={busy} onClick={() => void decide()}>{t(($) => $.variants.close, { issue: loser.identifier })}</Button>}
      </DialogContent>
    </Dialog>
  );
}

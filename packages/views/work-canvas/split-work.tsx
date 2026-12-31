import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { useUpdateIssue } from "@multica/core/issues/mutations";
import { PROPOSAL_KEY } from "@multica/core/work-tree";
import { useT } from "../i18n";
import { AgentSelect } from "./create-work";
import { Variants } from "./variants";
import { useWorkAgents } from "./use-create-work";
import { useAskAgent } from "./use-repair";
import type { WorkNode } from "./use-work-tree";

/** Accepts proposed sub-issues, which starts them, or removes them. */
export function useDecideProposals() {
  const { t } = useT("work");
  const { mutateAsync } = useUpdateIssue();
  return async (nodes: readonly Pick<WorkNode, "issue">[], accept: boolean) => {
    const results = await Promise.allSettled(
      nodes.map(({ issue }) =>
        mutateAsync({
          id: issue.id,
          status: accept ? "todo" : "cancelled",
          // Without anyone on it, whoever proposed it does it.
          ...(accept && !issue.assignee_id && issue.creator_type === "agent"
            ? { assignee_type: "agent" as const, assignee_id: issue.creator_id }
            : {}),
        }),
      ),
    );
    const failed = nodes.filter((_, index) => results[index]!.status === "rejected").map(({ issue }) => issue.title);
    if (failed.length > 0) toast.error(t(($) => $.propose.failed, { names: failed.join(", ") }));
  };
}

/** Asks an agent to propose sub-issues. Nothing is made before a person asks. */
export function SplitWorkDialog({ node, childrenOfIssue, onClose }: { node: WorkNode; childrenOfIssue: WorkNode[]; onClose: () => void }) {
  const { t } = useT("work");
  const { issue } = node;
  const { agents, defaultAgentId } = useWorkAgents(node.agentIds[0]);
  const [picked, setPicked] = useState<string | null>(null);
  const agentId = picked ?? defaultAgentId;
  const { ask, isPending } = useAskAgent(issue);

  const [variants, showVariants] = useState(false);
  if (variants) return <Variants node={node} childrenOfIssue={childrenOfIssue} onClose={onClose} />;

  const submit = async () => {
    if (!agentId || !(await ask(agentId, t(($) => $.propose.request, { key: PROPOSAL_KEY })))) return;
    toast.success(t(($) => $.propose.asked));
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !isPending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(($) => $.propose.title, { issue: issue.identifier })}</DialogTitle>
          <DialogDescription>{t(($) => $.propose.about)}</DialogDescription>
        </DialogHeader>
        <p className="wrap-anywhere">{issue.title}</p>
        {agents.length === 0 ? (
          <p className="text-muted-foreground">{t(($) => $.undo.no_agent)}</p>
        ) : (
          <AgentSelect agents={agents} agentId={agentId} onChange={setPicked} required />
        )}
        <Button variant="outline" disabled={isPending} onClick={() => showVariants(true)}>{t(($) => $.variants.title)}</Button>
        <DialogFooter>
          <Button variant="outline" disabled={isPending} onClick={onClose}>
            {t(($) => $.create.cancel)}
          </Button>
          <Button disabled={isPending || !agentId} onClick={() => void submit()}>
            {t(($) => $.propose.submit)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

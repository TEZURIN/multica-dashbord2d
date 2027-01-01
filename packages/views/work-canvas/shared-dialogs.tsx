import { useState } from "react";
import { toast } from "sonner";
import { useWorkspaceId } from "@multica/core/hooks";
import { useChangeWorkShared, useCombineWork, workRefusal, workUntouched, type CombinePart } from "@multica/core/work-tree";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { useT } from "../i18n";
import { useInsideText } from "./shared-card";
import type { SharedNode } from "./use-work-tree";

/**
 * Whether a part of it can be taken out. The rest is put together again, which
 * needs all of it to be known.
 */
export const canLeaveShared = ({ shared, state, inside }: SharedNode) =>
  state.kind !== "merged" && !inside && shared.hidden_count === 0 && shared.sources.length > 1;

/** Why pull requests were not combined, updated or split, in a plain sentence. */
export function useSharedProblem(): (error: unknown, repo: string) => string {
  const { t } = useT("work");
  return (error, repo) => {
    const refusal = workRefusal(error);
    const names = refusal?.details.join(", ") ?? "";
    switch (refusal?.code) {
      case "conflict":
        return t(($) => $.shared.problem.conflict, { names });
      case "in_shared":
        return names ? t(($) => $.shared.problem.in_shared, { names }) : t(($) => $.shared.problem.busy);
      case "not_open":
        return t(($) => $.shared.problem.not_open, { names });
      case "fork":
        return t(($) => $.shared.problem.fork, { names });
      case "different_base":
        return t(($) => $.shared.problem.different_base);
      case "different_repository":
        return t(($) => $.shared.problem.repository);
      case "merged":
        return t(($) => $.blocked.merged);
      case "provider_unsupported":
        return t(($) => $.blocked.provider_unsupported);
      case "github_off":
        return t(($) => $.blocked.github_off);
      case "connect_github":
        return t(($) => $.blocked.connect_github);
      case "app_missing":
        return t(($) => $.blocked.app_missing, { repo });
      case "app_permission":
        return t(($) => $.blocked.app_permission, { repo });
      case "no_repo_access":
        return t(($) => $.blocked.no_repo_access, { repo });
      case "refused":
        return t(($) => $.merge.refused, { message: refusal.message });
      default:
        return workUntouched(error) ? t(($) => $.shared.problem.failed) : t(($) => $.shared.problem.unclear);
    }
  };
}

/** Says what combining makes before it makes it. */
export function CombineDialog({
  parts,
  onCombined,
  onClose,
}: {
  parts: readonly CombinePart[];
  onCombined: (id: string) => void;
  onClose: () => void;
}) {
  const { t } = useT("work");
  const { mutateAsync, isPending } = useCombineWork(useWorkspaceId());
  const explain = useSharedProblem();
  const [problem, setProblem] = useState<string | null>(null);
  const repo = `${parts[0]?.repo_owner}/${parts[0]?.repo_name}`;

  const combine = async () => {
    setProblem(null);
    try {
      const made = await mutateAsync(parts.map((part) => part.id));
      if (made) {
        toast.success(t(($) => $.shared.combined, { number: made.number }));
        onCombined(made.id);
      }
      onClose();
    } catch (error) {
      setProblem(explain(error, repo));
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !isPending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(($) => $.shared.combine_title)}</DialogTitle>
          <DialogDescription>{t(($) => $.shared.combine_about, { repo })}</DialogDescription>
        </DialogHeader>
        <ul className="flex max-h-60 flex-col gap-1 overflow-y-auto">
          {parts.map((part) => (
            <li key={part.id} className="wrap-anywhere">
              {`#${part.number} ${part.title}`}
            </li>
          ))}
        </ul>
        {problem && (
          <p role="alert" className="text-destructive">
            {problem}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={isPending} onClick={onClose}>
            {t(($) => $.create.cancel)}
          </Button>
          <Button disabled={isPending} onClick={() => void combine()}>
            {isPending ? t(($) => $.shared.combining) : t(($) => $.shared.combine)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Takes a shared pull request apart after saying what stays. */
export function SplitSharedDialog({ node, onClose }: { node: SharedNode; onClose: () => void }) {
  const { t } = useT("work");
  const { mutateAsync, isPending } = useChangeWorkShared(useWorkspaceId());
  const explain = useSharedProblem();
  const insideText = useInsideText();
  const [problem, setProblem] = useState<string | null>(null);
  const { id, pull_request: pr } = node.shared;

  const split = async () => {
    setProblem(null);
    try {
      await mutateAsync({ id, action: "split" });
      toast.success(t(($) => $.shared.split_done, { number: pr.number }));
      onClose();
    } catch (error) {
      setProblem(explain(error, `${pr.repo_owner}/${pr.repo_name}`));
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !isPending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(($) => $.shared.split_title, { number: pr.number })}</DialogTitle>
          <DialogDescription>{t(($) => $.shared.split_about)}</DialogDescription>
        </DialogHeader>
        <p className="wrap-anywhere">{t(($) => $.shared.inside, { names: insideText(node) })}</p>
        {problem && (
          <p role="alert" className="text-destructive">
            {problem}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={isPending} onClick={onClose}>
            {t(($) => $.create.cancel)}
          </Button>
          <Button disabled={isPending} onClick={() => void split()}>
            {t(($) => $.shared.split)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Takes one part out of an open shared pull request: it is split, and the rest is combined again. */
export function TakePartDialog({
  node,
  part,
  name,
  onCombined,
  onClose,
}: {
  node: SharedNode;
  /** The pull requests that leave. */
  part: readonly string[];
  name: string;
  onCombined: (id: string) => void;
  onClose: () => void;
}) {
  const { t } = useT("work");
  const wsId = useWorkspaceId();
  const change = useChangeWorkShared(wsId);
  const combine = useCombineWork(wsId);
  const explain = useSharedProblem();
  const [problem, setProblem] = useState<string | null>(null);
  const [isPending, setPending] = useState(false);
  /** It is split already, so there is nothing left to take apart. */
  const [isSplit, setSplit] = useState(false);
  const { id, pull_request: pr, sources } = node.shared;
  const rest = sources.filter((source) => !part.includes(source.pull_request_id));
  const again = rest.length > 1;
  const repo = `${pr.repo_owner}/${pr.repo_name}`;

  const takeOut = async () => {
    setProblem(null);
    setPending(true);
    let split = isSplit;
    try {
      if (!split) await change.mutateAsync({ id, action: "split" });
      split = true;
      setSplit(true);
      const made = again ? await combine.mutateAsync(rest.map((source) => source.pull_request_id)) : undefined;
      toast.success(made ? t(($) => $.parts.taken_out, { name, number: made.number }) : t(($) => $.shared.split_done, { number: pr.number }));
      if (made) onCombined(made.id);
      onClose();
    } catch (error) {
      const why = explain(error, repo);
      setProblem(split ? t(($) => $.parts.rest_apart, { number: pr.number, problem: why }) : why);
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !isPending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(($) => $.parts.take_out_title, { name, number: pr.number })}</DialogTitle>
          <DialogDescription>
            {again ? t(($) => $.parts.take_out_about, { number: pr.number }) : t(($) => $.shared.split_about)}
          </DialogDescription>
        </DialogHeader>
        {again && <p className="wrap-anywhere">{t(($) => $.parts.stays, { names: rest.map(({ number }) => `#${number}`).join(", ") })}</p>}
        {problem && (
          <p role="alert" className="text-destructive">
            {problem}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={isPending} onClick={onClose}>
            {t(($) => $.create.cancel)}
          </Button>
          <Button disabled={isPending} onClick={() => void takeOut()}>
            {isSplit ? t(($) => $.shared.combine) : t(($) => $.undo.take_out)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

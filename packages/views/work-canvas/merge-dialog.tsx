import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useWorkspaceId } from "@multica/core/hooks";
import type { WorkMergeBlocker, WorkMergeMethod, WorkMergePreview } from "@multica/core/types";
import { useMergeWork, workMergeOptions, workRefusal, workUntouched } from "@multica/core/work-tree";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@multica/ui/components/ui/select";
import { Spinner } from "@multica/ui/components/ui/spinner";
import { openExternal } from "../platform";
import { useT } from "../i18n";
import { useAskAgent } from "./use-repair";
import { openPullRequests, type WorkNode } from "./use-work-tree";

/** Why a pull request cannot be merged, one plain sentence each. */
function useBlockerText(): (blocker: WorkMergeBlocker, preview: WorkMergePreview) => string {
  const { t } = useT("work");
  return ({ code, details }, { pull_request: pr }) => {
    const names = details.join(", ");
    switch (code) {
      case "checks_failed":
        return t(($) => $.blocked.checks_failed, { names });
      case "checks_running":
        return names ? t(($) => $.blocked.checks_running_named, { names }) : t(($) => $.blocked.checks_running);
      case "changes_requested":
        return t(($) => $.blocked.changes_requested, { names });
      case "conflict":
        return t(($) => $.blocked.conflict, { base: pr.base });
      case "behind":
        return t(($) => $.blocked.behind, { base: pr.base });
      case "app_missing":
        return t(($) => $.blocked.app_missing, { repo: `${pr.repo_owner}/${pr.repo_name}` });
      case "app_permission":
        return t(($) => $.blocked.app_permission, { repo: `${pr.repo_owner}/${pr.repo_name}` });
      case "no_repo_access":
        return t(($) => $.blocked.no_repo_access, { repo: `${pr.repo_owner}/${pr.repo_name}` });
      case "provider_unsupported":
        return t(($) => $.blocked.provider_unsupported);
      case "github_off":
        return t(($) => $.blocked.github_off);
      case "connect_github":
        return t(($) => $.blocked.connect_github);
      case "merged":
        return t(($) => $.blocked.merged);
      case "closed":
        return t(($) => $.blocked.closed);
      case "draft":
        return t(($) => $.blocked.draft);
      case "rules":
        return t(($) => $.blocked.rules);
      default:
        return t(($) => $.blocked.unknown);
    }
  };
}

/** What an agent can mend, and how to ask for it. */
function useFixRequest(): (blockers: readonly WorkMergeBlocker[], base: string) => string | null {
  const { t } = useT("work");
  return (blockers, base) => {
    const parts = blockers.flatMap(({ code, details }) => {
      if (code === "checks_failed") return [t(($) => $.card.repair_checks_named, { checks: details.join(", ") })];
      if (code === "conflict" || code === "behind") return [t(($) => $.merge.ask_update, { base })];
      if (code === "changes_requested") return [t(($) => $.merge.ask_changes, { names: details.join(", ") })];
      return [];
    });
    return parts.length > 0 ? parts.join("\n\n") : null;
  };
}

/**
 * The confirmation before a merge. It asks GitHub what the pull request looks
 * like now, says what goes where, and merges only what was shown. While
 * something is in the way it says what, and offers no merge.
 */
export function MergeDialog({ node, onClose }: { node: WorkNode; onClose: () => void }) {
  const { t } = useT("work");
  const wsId = useWorkspaceId();
  const open = openPullRequests(node);
  // The dialog stays on the one it opened with, also once that one is merged.
  const [pullRequest] = useState(() => open[0]);
  const id = pullRequest?.id ?? "";
  const { data: preview, isError, isFetching, refetch } = useQuery(workMergeOptions(wsId, id));
  const { mutateAsync, isPending } = useMergeWork(wsId, id);
  const { ask, isPending: isAsking } = useAskAgent(node.issue);
  const blockerText = useBlockerText();
  const fixRequest = useFixRequest();
  const [picked, setPicked] = useState<WorkMergeMethod | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const pr = preview?.pull_request;
  const blockers = preview?.blockers ?? [];
  // A failed question leaves the last answer behind; that one is no longer enough to merge on.
  const ready = !!preview && !isError && blockers.length === 0;
  const method = picked ?? preview?.methods[0] ?? "merge";
  const request = pr && !isError ? fixRequest(blockers, pr.base) : null;
  const agentId = node.agentIds[0];
  const others = open.filter((other) => other.id !== id).length;

  const merge = async () => {
    if (!pr) return;
    setProblem(null);
    try {
      await mutateAsync({ head_sha: pr.head_sha, base: pr.base, method });
      toast.success(t(($) => $.merge.done, { number: pr.number, base: pr.base }));
      onClose();
    } catch (error) {
      const refusal = workRefusal(error);
      setProblem(
        refusal?.code === "changed" || refusal?.code === "blocked"
          ? t(($) => $.merge.changed)
          : refusal?.code === "refused"
            ? t(($) => $.merge.refused, { message: refusal.message })
            : workUntouched(error)
              ? t(($) => $.merge.failed)
              : t(($) => $.merge.unclear),
      );
      if (!refusal?.preview) void refetch();
    }
  };

  let body: ReactNode;
  if (isError) {
    body = (
      <div className="flex items-center gap-3">
        <p className="flex-1">{t(($) => $.merge.unavailable)}</p>
        <Button size="sm" variant="outline" disabled={isFetching} onClick={() => void refetch()}>
          {t(($) => $.page.retry)}
        </Button>
      </div>
    );
  } else if (!preview || !pr) {
    body = (
      <p role="status" className="flex items-center gap-2 text-muted-foreground">
        <Spinner />
        {t(($) => $.merge.asking)}
      </p>
    );
  } else {
    body = (
      <>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
          <dt className="text-muted-foreground">{t(($) => $.merge.what)}</dt>
          <dd className="min-w-0 wrap-anywhere">{pr.title}</dd>
          <dt className="text-muted-foreground">{t(($) => $.merge.issues)}</dt>
          <dd className="min-w-0 wrap-anywhere">{preview.issues.map((issue) => issue.identifier).join(", ")}</dd>
          <dt className="text-muted-foreground">{t(($) => $.merge.from)}</dt>
          <dd className="min-w-0 wrap-anywhere">{pr.branch}</dd>
          <dt className="text-muted-foreground">{t(($) => $.merge.into)}</dt>
          <dd className="min-w-0 wrap-anywhere">{`${pr.base} (${pr.repo_owner}/${pr.repo_name})`}</dd>
        </dl>
        {others > 0 && <p>{t(($) => $.merge.others, { count: others })}</p>}
        {ready && preview.checks_total === 0 && <p>{t(($) => $.merge.no_checks)}</p>}
        {ready && <p className="text-muted-foreground">{t(($) => $.merge.joins_next)}</p>}
        {blockers.length > 0 && (
          <div>
            <p className="font-medium">{t(($) => $.merge.not_now)}</p>
            <ul className="list-disc pl-5">
              {blockers.map((blocker) => (
                <li key={blocker.code}>{blockerText(blocker, preview)}</li>
              ))}
            </ul>
          </div>
        )}
        {ready && preview.methods.length > 1 && (
          <MethodSelect methods={preview.methods} value={method} onChange={setPicked} />
        )}
      </>
    );
  }

  return (
    <Dialog open onOpenChange={(next) => !next && !isPending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {pr && pr.base
              ? t(($) => $.merge.title, { number: pr.number, base: pr.base })
              : t(($) => $.merge.title_short, { number: pullRequest?.number ?? "" })}
          </DialogTitle>
          <DialogDescription className="sr-only">{t(($) => $.merge.about)}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          {body}
          {problem && (
            <p role="alert" className="text-destructive">
              {problem}
            </p>
          )}
        </div>
        <DialogFooter>
          {(pr?.html_url || pullRequest?.html_url) && (
            <Button variant="ghost" className="sm:mr-auto" onClick={() => openExternal((pr?.html_url || pullRequest?.html_url)!)}>
              {t(($) => $.merge.open_pull_request)}
            </Button>
          )}
          <Button variant="outline" disabled={isPending} onClick={onClose}>
            {t(($) => $.create.cancel)}
          </Button>
          {request && agentId && (
            <Button disabled={isAsking} onClick={() => void ask(agentId, request).then((sent) => sent && onClose())}>
              {t(($) => $.card.give_to_agent)}
            </Button>
          )}
          {ready && (
            <Button disabled={isPending || isFetching} onClick={() => void merge()}>
              {isPending ? t(($) => $.merge.merging) : t(($) => $.merge.submit)}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function MethodSelect({
  methods,
  value,
  onChange,
}: {
  methods: readonly WorkMergeMethod[];
  value: WorkMergeMethod;
  onChange: (method: WorkMergeMethod) => void;
}) {
  const { t } = useT("work");
  const items = methods.map((method) => ({ value: method, label: t(($) => $.merge.methods[method]) }));
  return (
    <Select items={items} value={value} onValueChange={(next) => next && onChange(next)}>
      <SelectTrigger size="sm" aria-label={t(($) => $.merge.how)} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false}>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

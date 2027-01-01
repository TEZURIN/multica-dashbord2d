import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { useWorkspaceId } from "@multica/core/hooks";
import { useCreateIssue } from "@multica/core/issues/mutations";
import type { Issue, WorkReleaseItem, WorkReleases } from "@multica/core/types";
import { useCreateWorkRelease, workRefusal, workUntouched } from "@multica/core/work-tree";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { Input } from "@multica/ui/components/ui/input";
import { Label } from "@multica/ui/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@multica/ui/components/ui/select";
import { useT } from "../i18n";
import { AgentSelect } from "./create-work";
import { duplicateOf, useWorkAgents } from "./use-create-work";

const MAX_NAME = 60;

/** Pull requests of a release, each with the way back out. */
function ReleaseItems({
  items,
  hiddenCount,
  otherNumbers = [],
  onTakeOut,
}: {
  items: readonly WorkReleaseItem[];
  hiddenCount: number;
  /** Pull requests no issue is linked to. */
  otherNumbers?: readonly number[];
  onTakeOut: (item: WorkReleaseItem) => void;
}) {
  const { t } = useT("work");
  return (
    <div className="flex max-h-72 flex-col overflow-y-auto">
      <ul className="flex flex-col divide-y">
        {items.map((item) => (
          <li key={item.pull_request_id} className="flex items-center gap-2 py-1.5">
            <div className="min-w-0 flex-1">
              <a href={item.html_url} target="_blank" rel="noreferrer" className="block truncate hover:underline">
                {`#${item.number} ${item.title}`}
              </a>
              <p className="truncate text-caption text-muted-foreground">
                {item.issues.map((issue) => `${issue.identifier} ${issue.title}`).join(", ") || t(($) => $.release.issue_deleted)}
              </p>
            </div>
            <Button
              size="xs"
              variant="outline"
              aria-label={t(($) => $.undo.take_out_named, { number: item.number })}
              onClick={() => onTakeOut(item)}
            >
              {t(($) => $.undo.take_out)}
            </Button>
          </li>
        ))}
      </ul>
      {otherNumbers.length > 0 && (
        <p className="py-1.5 text-caption text-muted-foreground">
          {t(($) => $.release.without_issue, { names: otherNumbers.map((number) => `#${number}`).join(", ") })}
        </p>
      )}
      {hiddenCount > 0 && (
        <p className="py-1.5 text-caption text-muted-foreground">{t(($) => $.release.hidden, { count: hiddenCount })}</p>
      )}
    </div>
  );
}

/** What the next release holds, and for owners and admins the click that makes it. */
export function NextReleaseDialog({
  releases: { next, can_release: canRelease },
  onTakeOut,
  onClose,
}: {
  releases: WorkReleases;
  onTakeOut: (item: WorkReleaseItem) => void;
  onClose: () => void;
}) {
  const { t } = useT("work");
  const { mutateAsync, isPending } = useCreateWorkRelease(useWorkspaceId());
  const [typed, setTyped] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const name = typed ?? next.suggested_name;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (isPending || !name.trim()) return;
    setProblem(null);
    try {
      await mutateAsync({ name: name.trim(), pull_request_ids: next.items.map((item) => item.pull_request_id) });
      toast.success(t(($) => $.release.done, { name: name.trim() }));
      onClose();
    } catch (error) {
      const code = workRefusal(error)?.code;
      setProblem(
        code === "name_taken"
          ? t(($) => $.release.name_taken)
          : code === "changed"
            ? t(($) => $.release.changed)
            : workUntouched(error)
              ? t(($) => $.release.failed)
              : t(($) => $.release.unclear),
      );
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !isPending && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t(($) => $.release.next)}</DialogTitle>
          <DialogDescription>{canRelease ? t(($) => $.release.about) : t(($) => $.release.not_allowed)}</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} className="flex min-w-0 flex-col gap-4">
          <ReleaseItems items={next.items} hiddenCount={next.hidden_count} onTakeOut={onTakeOut} />
          {canRelease && (
            <Label className="flex flex-col items-start gap-1.5">
              {t(($) => $.release.name)}
              <Input value={name} maxLength={MAX_NAME} disabled={isPending} onChange={(event) => setTyped(event.target.value)} />
            </Label>
          )}
          {problem && (
            <p role="alert" className="text-destructive">
              {problem}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={isPending} onClick={onClose}>
              {canRelease ? t(($) => $.create.cancel) : t(($) => $.release.close)}
            </Button>
            {canRelease && (
              <Button type="submit" disabled={isPending || !name.trim() || next.items.length === 0}>
                {t(($) => $.release.submit, { count: next.items.length })}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** What the last releases held. */
export function PastReleasesDialog({
  releases: { releases },
  onTakeOut,
  onClose,
}: {
  releases: WorkReleases;
  onTakeOut: (item: WorkReleaseItem) => void;
  onClose: () => void;
}) {
  const { t } = useT("work");
  const label = useReleaseLabel();
  const [id, setId] = useState(releases[0]?.id);
  const release = releases.find((one) => one.id === id) ?? releases[0];
  if (!release) return null;
  const repos = new Set(releases.map((one) => one.repo_name).filter(Boolean));
  // Two repositories may well have a tag of the same name.
  const items = releases.map((one) => ({
    value: one.id,
    label: repos.size > 1 && one.repo_name ? `${one.name} · ${one.repo_name}` : one.name,
  }));
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t(($) => $.release.titled, { name: release.name })}</DialogTitle>
          <DialogDescription>
            {label(release)}
            {release.released_by_name && ` · ${release.released_by_name}`}
          </DialogDescription>
        </DialogHeader>
        {releases.length > 1 && (
          <Select items={items} value={release.id} onValueChange={(value) => value && setId(value)}>
            <SelectTrigger size="sm" aria-label={t(($) => $.release.choose)} className="w-full">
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
        )}
        {release.contents_known ? (
          <ReleaseItems items={release.items} hiddenCount={release.hidden_count} otherNumbers={release.other_numbers} onTakeOut={onTakeOut} />
        ) : (
          <p className="text-muted-foreground">{t(($) => $.release.contents_unknown)}</p>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** "Dec 20 · Pull requests: 4" */
export function useReleaseLabel(): (release: WorkReleases["releases"][number]) => string {
  const { t, i18n } = useT("work");
  const locale = i18n.resolvedLanguage ?? i18n.language;
  return (release) => {
    const at = new Date(release.released_at);
    const count = release.contents_known
      ? t(($) => $.release.count, { count: release.items.length + release.hidden_count + release.other_numbers.length })
      : t(($) => $.release.unknown);
    return Number.isNaN(at.getTime())
      ? count
      : `${at.toLocaleDateString(locale, { month: "short", day: "numeric" })} · ${count}`;
  };
}

/**
 * Asks an agent to undo one merged pull request. The agent opens a pull
 * request of its own; nothing leaves the main line until a person merges that.
 */
export function TakeOutDialog({
  item,
  onCreated,
  onClose,
}: {
  item: WorkReleaseItem;
  onCreated: (issues: Issue[]) => void;
  onClose: () => void;
}) {
  const { t } = useT("work");
  const { agents, defaultAgentId } = useWorkAgents();
  const [picked, setPicked] = useState<string | null>(null);
  const agentId = picked ?? defaultAgentId;
  // In the project of the issue it belonged to, so the same people see the undo.
  const projectId = item.issues[0]?.project_id;
  const { mutateAsync, isPending } = useCreateIssue();
  const [problem, setProblem] = useState<string | null>(null);

  const takeOut = async () => {
    if (!agentId) return;
    setProblem(null);
    try {
      const issue = await mutateAsync({
        title: t(($) => $.undo.issue_title, { number: item.number, title: item.title }),
        description: t(($) => $.undo.issue_text, { url: item.html_url }),
        status: "todo",
        assignee_type: "agent",
        assignee_id: agentId,
        ...(projectId ? { project_id: projectId } : {}),
      });
      onCreated([issue]);
      onClose();
    } catch (error) {
      const issue = duplicateOf(error);
      setProblem(issue ? t(($) => $.undo.already, { issue }) : t(($) => $.create.failed));
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !isPending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(($) => $.undo.title, { number: item.number })}</DialogTitle>
          <DialogDescription>{t(($) => $.undo.about)}</DialogDescription>
        </DialogHeader>
        <p className="wrap-anywhere">{item.title}</p>
        {agents.length === 0 ? (
          <p className="text-muted-foreground">{t(($) => $.undo.no_agent)}</p>
        ) : (
          <AgentSelect agents={agents} agentId={agentId} onChange={setPicked} required />
        )}
        {problem && (
          <p role="alert" className="text-destructive">
            {problem}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={isPending} onClick={onClose}>
            {t(($) => $.create.cancel)}
          </Button>
          <Button disabled={isPending || !agentId} onClick={() => void takeOut()}>
            {t(($) => $.undo.submit)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

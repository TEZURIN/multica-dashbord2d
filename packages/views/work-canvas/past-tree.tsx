import { useEffect, useMemo, useRef, useState } from "react";
import { useCreateIssue } from "@multica/core/issues/mutations";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import type { Issue, WorkRelease } from "@multica/core/types";
import { pastCards, releasesAround, type PastCard } from "@multica/core/work-tree";
import { Button, buttonVariants } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { X } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { AppLink } from "../navigation";
import { AgentSelect } from "./create-work";
import { useReleaseLabel } from "./release-dialogs";
import { RunDialog } from "./run-result";
import type { TreeStage } from "./tree-stage";
import { duplicateOf, useWorkAgents } from "./use-create-work";
import type { WorkNode } from "./use-work-tree";
import { WorkCanvas, type WorkCanvasProps } from "./work-canvas";
import { useEscape } from "./work-chat";
import { WorkSteps } from "./work-steps";

/** Which end of a tree the keyboard lands on after going through a release. */
export type TreeLanding = "last" | "next";

/** More numbers than this say nothing a person would read. */
const NUMBERS_SHOWN = 12;
const MAX_TITLE = 120;
const NONE: never[] = [];
const noop = () => {};

/** What can be done on the current tree and not on a past one. */
const VIEW_ONLY = {
  shared: NONE,
  clashes: NONE,
  releases: undefined,
  updatingShared: null,
  matches: () => true,
  closeUp: new Set<string>(),
  assemblable: new Set<string>(),
  deciding: new Set<string>(),
  nameOf: () => "",
  toNextRelease: () => ({ text: "" }),
  toCard: () => null,
  onClash: noop,
  onLook: noop,
  onPull: noop,
  onPullStart: noop,
  onAssemble: noop,
  onSplit: noop,
  onDecide: noop,
  onSplitShared: noop,
  onUpdateShared: noop,
  onNextRelease: noop,
  onPastReleases: noop,
  onMerge: noop,
  onTakeOut: noop,
} satisfies Partial<WorkCanvasProps>;

const useReleaseNames = (releases: readonly WorkRelease[]) => {
  const several = new Set(releases.map((one) => one.repo_name).filter(Boolean)).size > 1;
  // Two repositories may well have a tag of the same name.
  return (release: WorkRelease) => (several && release.repo_name ? `${release.name} · ${release.repo_name}` : release.name);
};

/** The trees of the last releases, and the one growing now. */
export function ReleaseSwitcher({
  releases,
  current,
  onGo,
}: {
  releases: readonly WorkRelease[];
  /** The past release on show. */
  current: string | null;
  onGo: (id: string | null) => void;
}) {
  const { t } = useT("work");
  const nameOf = useReleaseNames(releases);
  const list = useRef<HTMLDivElement>(null);
  // Time runs to the right, so the newest ones are out of sight on a phone.
  useEffect(() => {
    list.current?.querySelector("[aria-pressed=true]")?.scrollIntoView?.({ block: "nearest", inline: "center" });
  }, [current, releases.length]);
  const choice = (id: string | null, label: string) => (
    <Button key={id ?? "now"} size="xs" variant={id === current ? "default" : "ghost"} aria-pressed={id === current} onClick={() => onGo(id)} className="shrink-0">
      {label}
    </Button>
  );
  return (
    <div role="group" aria-label={t(($) => $.past.switcher)} className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5">
      <span aria-hidden className="shrink-0 text-label text-muted-foreground max-sm:hidden">
        {t(($) => $.past.switcher)}
      </span>
      <div ref={list} className="flex min-w-0 gap-1 overflow-x-auto p-0.5">
        {[...releases].reverse().map((release) => choice(release.id, nameOf(release)))}
        {choice(null, t(($) => $.past.now))}
      </div>
    </div>
  );
}

const toNode = (card: PastCard): WorkNode => ({
  // Only what a card of the tree reads; who held the task then is not known.
  issue: {
    id: card.id,
    number: card.number,
    identifier: card.name,
    title: card.title,
    parent_issue_id: card.parentId,
    stage: card.stage,
    status: "done",
    assignee_type: null,
    assignee_id: null,
  } as Issue,
  state: { kind: "merged", tone: "ok" },
  waits: false,
  finished: true,
  agentIds: NONE,
  changed: null,
  added: null,
  failedChecks: NONE,
  pullRequests: NONE,
  shared: false,
  proposed: false,
  review: null,
  auto: null,
  inNext: NONE,
  read: false,
});

/** The tree a release grew from. Nothing here changes anything of the current work. */
export function PastTree({
  release,
  releases,
  stage,
  still,
  compact,
  onGo,
  onCreated,
}: {
  release: WorkRelease;
  releases: readonly WorkRelease[];
  stage: TreeStage;
  still: boolean;
  compact: boolean;
  /** To another release, or to the current tree. */
  onGo: (id: string | null, landing?: TreeLanding) => void;
  onCreated: (issues: Issue[]) => void;
}) {
  const { t } = useT("work");
  const nameOf = useReleaseNames(releases);
  const labelOf = useReleaseLabel();
  const cards = useMemo(() => pastCards(release), [release]);
  const nodes = useMemo(() => cards.map(toNode), [cards]);
  const { earlier, later } = releasesAround(releases, release.id);
  const [openFrame, setOpenFrame] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"run" | "fix" | null>(null);
  const card = cards.find((one) => one.id === openId);
  const close = () => {
    setOpenId(null);
    if (openId) requestAnimationFrame(() => stage.focusCard(openId));
  };
  useEscape(dialog ? null : card ? close : openFrame ? () => setOpenFrame(null) : null);

  const name = nameOf(release);
  const fixed = release.commit_sha !== "";
  const numbers = release.other_numbers;
  const notes = [
    ...(release.contents_known ? [] : [t(($) => $.release.contents_unknown)]),
    ...(numbers.length > 0
      ? [
          t(($) => $.release.without_issue, {
            names: [...numbers.slice(0, NUMBERS_SHOWN).map((number) => `#${number}`), ...(numbers.length > NUMBERS_SHOWN ? [`+${numbers.length - NUMBERS_SHOWN}`] : [])].join(", "),
          }),
        ]
      : []),
    ...(release.hidden_count > 0 ? [t(($) => $.release.hidden, { count: release.hidden_count })] : []),
  ];
  return (
    <>
      <section
        aria-label={t(($) => $.past.title, { name })}
        className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b bg-muted px-3 py-2"
      >
        <div className="min-w-0 flex-1 basis-60">
          <h2 className="text-body font-medium wrap-anywhere">{t(($) => $.past.title, { name })}</h2>
          <p className="text-label text-muted-foreground">{fixed ? t(($) => $.past.about) : t(($) => $.past.no_commit)}</p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" variant="outline" disabled={!fixed} onClick={() => setDialog("run")}>
            {t(($) => $.past.open)}
          </Button>
          <Button size="sm" variant="outline" disabled={!fixed} onClick={() => setDialog("fix")}>
            {t(($) => $.past.fix)}
          </Button>
          <Button size="sm" onClick={() => onGo(null)}>
            {t(($) => $.past.back)}
          </Button>
        </div>
      </section>
      <div className="relative flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1 overflow-hidden" inert={compact && !!card}>
          <WorkCanvas
            {...VIEW_ONLY}
            nodes={nodes}
            stage={stage}
            still={still}
            selectedId={openId}
            openFrame={openFrame}
            onFrame={setOpenFrame}
            columns={compact ? 1 : 3}
            onOpen={setOpenId}
            past={{
              from: {
                title: earlier ? t(($) => $.release.titled, { name: nameOf(earlier) }) : t(($) => $.past.before),
                detail: earlier ? labelOf(earlier) : t(($) => $.past.before_unknown),
                action: earlier && t(($) => $.past.show_before),
                onClick: () => earlier && onGo(earlier.id, "next"),
              },
              to: {
                title: t(($) => $.release.titled, { name }),
                detail: labelOf(release),
                action: t(($) => $.past.show_after),
                onClick: () => onGo(later?.id ?? null, "last"),
              },
            }}
          />
          {notes.length > 0 && (
            <div className="pointer-events-none absolute inset-x-3 bottom-3 flex justify-center">
              <div role="status" className="pointer-events-auto max-w-lg rounded-md border bg-popover px-3 py-1.5 text-label text-popover-foreground">
                {notes.map((note) => (
                  <p key={note}>{note}</p>
                ))}
              </div>
            </div>
          )}
        </div>
        {card && <PastTask key={card.id} card={card} release={name} compact={compact} onClose={close} />}
      </div>
      <RunDialog target={{ release_id: release.id }} title={t(($) => $.release.titled, { name })} open={dialog === "run"} onOpenChange={(open) => setDialog(open ? "run" : null)} />
      {dialog === "fix" && <FixDialog release={release} onCreated={onCreated} onClose={() => setDialog(null)} />}
    </>
  );
}

/** What is known of a task in a release. Its chat goes on in the current tree. */
function PastTask({ card, release, compact, onClose }: { card: PastCard; release: string; compact: boolean; onClose: () => void }) {
  const { t } = useT("work");
  const p = useWorkspacePaths();
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => closeRef.current?.focus({ preventScroll: true }), []);
  return (
    <section
      aria-label={card.title}
      className={cn("flex flex-col gap-3 overflow-y-auto bg-background p-4", compact ? "absolute inset-0 z-20" : "w-90 shrink-0 border-l")}
    >
      <header className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-caption text-muted-foreground">{card.name}</p>
          <h3 className="text-body font-medium wrap-anywhere">{card.title}</h3>
        </div>
        <Button ref={closeRef} size="icon-sm" variant="ghost" aria-label={t(($) => $.release.close)} onClick={onClose}>
          <X />
        </Button>
      </header>
      {card.items.length > 0 && (
        <div>
          <p className="text-label text-muted-foreground">{t(($) => $.past.went_into, { name: release })}</p>
          <ul>
            {card.items.map((item) => (
              <li key={item.pull_request_id}>
                <a href={item.html_url} target="_blank" rel="noreferrer" className="block py-1 wrap-anywhere hover:underline">
                  {`#${item.number} ${item.title}`}
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
      {card.issue && (
        <>
          <WorkSteps issueId={card.issue.id} narrow={false} />
          <p className="text-label text-muted-foreground">{t(($) => $.past.chat)}</p>
          <AppLink href={p.workIssue(issueRouteRef(card.issue))} className={buttonVariants({ size: "sm", variant: "outline", className: "self-start" })}>
            {t(($) => $.past.open_chat)}
          </AppLink>
        </>
      )}
    </section>
  );
}

/**
 * Makes a task that starts from a release. Its branch begins at the commit of
 * the release and its pull request goes into the main branch, so the result is
 * in the next release; the one it starts from stays as it is.
 */
function FixDialog({ release, onCreated, onClose }: { release: WorkRelease; onCreated: (issues: Issue[]) => void; onClose: () => void }) {
  const { t } = useT("work");
  const { agents, defaultAgentId } = useWorkAgents();
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const agentId = picked === undefined ? defaultAgentId : picked;
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const { mutateAsync, isPending } = useCreateIssue();
  // In a project whose work is in the release, so the same people see it.
  const projectId = release.items.flatMap((item) => item.issues).find((issue) => issue.project_id)?.project_id;

  const create = async () => {
    const what = text.trim();
    if (!what) return;
    setProblem(null);
    try {
      const issue = await mutateAsync({
        title: what.split("\n")[0]!.slice(0, MAX_TITLE),
        description: t(($) => $.past.fix_text, {
          what,
          name: release.name,
          repo: `${release.repo_owner}/${release.repo_name}`,
          commit: release.commit_sha,
        }),
        status: "todo",
        ...(agentId ? { assignee_type: "agent" as const, assignee_id: agentId } : {}),
        ...(projectId ? { project_id: projectId } : {}),
      });
      onCreated([issue]);
    } catch (error) {
      const issue = duplicateOf(error);
      setProblem(issue ? t(($) => $.undo.already, { issue }) : t(($) => $.create.failed));
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !isPending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(($) => $.past.fix_title, { name: release.name })}</DialogTitle>
          <DialogDescription>{t(($) => $.past.fix_about, { name: release.name })}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <Textarea
            required
            rows={3}
            value={text}
            disabled={isPending}
            onChange={(event) => setText(event.target.value)}
            aria-label={t(($) => $.past.fix_what)}
            placeholder={t(($) => $.past.fix_what)}
          />
          {agents.length > 0 && <AgentSelect agents={agents} agentId={agentId} onChange={setPicked} />}
          <p className="text-label text-muted-foreground">{agentId ? t(($) => $.past.fix_starts) : t(($) => $.past.fix_waits)}</p>
          {problem && (
            <p role="alert" className="text-destructive">
              {problem}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={isPending} onClick={onClose}>
              {t(($) => $.create.cancel)}
            </Button>
            <Button type="submit" disabled={isPending || !text.trim()}>
              {agentId ? t(($) => $.past.fix_submit) : t(($) => $.past.fix_submit_only)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

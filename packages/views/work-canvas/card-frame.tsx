import { memo, type CSSProperties, type ReactNode } from "react";
import type { WorkCardTone } from "@multica/core/work-tree";
import { Button } from "@multica/ui/components/ui/button";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { AutoSign, isAutoGoing } from "./auto";
import { ReviewLine, SharedReview, isBusy, isReviewed } from "./role-actions";
import { RunResult } from "./run-result";
import { SharedActions, useInsideText, useSharedStateLabel } from "./shared-card";
import type { TreeStage } from "./tree-stage";
import { openPullRequests, type SharedNode, type WorkNode } from "./use-work-tree";
import { CardActions, CardActors, CardState, CardTitle, PullPort, TONE_COLOR, lineColor, type CardActionsProps } from "./work-card";

/** What a card that opens in place says about its parts while it is closed. */
export interface CardBranch {
  /** In rows, each after the one above. */
  rows: readonly (readonly { id: string; number: number; tone: WorkCardTone }[])[];
  links: readonly { from: string; to: string }[];
  /** Parts an agent only proposed are in neither number. */
  done: number;
  total: number;
  /** Parts nobody has accepted yet. */
  proposed: number;
  /** The state to show: of the part that needs attention first, or of the task itself. */
  urgent: WorkNode;
  /** Somewhere inside something waits for the viewer. */
  waits: boolean;
  /** Only what went into one release, which may not be all of the task. */
  past: boolean;
}

/** "Done 2 of 5", or for a release how many parts are in it. */
function usePartsText(): (branch: Pick<CardBranch, "done" | "total" | "past">) => string[] {
  const { t } = useT("work");
  return ({ done, total, past }) =>
    total === 0 ? [] : [past ? t(($) => $.past.parts, { count: total }) : t(($) => $.parts.done, { done, total })];
}

/** The parts of a card as dots, in the order they can be done. */
export function MiniMap({ branch: { rows, links } }: { branch: Pick<CardBranch, "rows" | "links"> }) {
  const wide = Math.max(...rows.map((row) => row.length));
  const at = new Map(
    rows.flatMap((row, y) => row.map(({ id }, x) => [id, { x: 8 + (x + (wide - row.length) / 2) * 20, y: 8 + y * 17 }] as const)),
  );
  const [width, height] = [wide * 20 - 4, rows.length * 17 - 1];
  return (
    <svg
      aria-hidden
      data-work-map=""
      className="max-h-12 max-w-20 shrink-0"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
    >
      {links.map(({ from, to }) => {
        const [a, b] = [at.get(from), at.get(to)];
        return a && b && <path key={`${from}:${to}`} d={`M${a.x} ${a.y}L${b.x} ${b.y}`} className="stroke-muted-foreground/50" strokeWidth={1.5} />;
      })}
      {rows.flat().map(({ id, number, tone }) => (
        <circle
          key={id}
          cx={at.get(id)!.x}
          cy={at.get(id)!.y}
          r={5}
          style={{ "--work-line": lineColor(number) } as CSSProperties}
          fill={TONE_COLOR[tone]}
        />
      ))}
    </svg>
  );
}

/** The edges of more cards under a card: there is something inside. */
export function CardStack({ children, className, style }: { children: ReactNode; className?: string; style?: CSSProperties }) {
  return (
    <>
      {["translate-2.5", "translate-1.25"].map((step) => (
        <span key={step} aria-hidden className={cn("absolute inset-0 rounded-lg border border-foreground/20 bg-card", step)} />
      ))}
      <div style={style} className={cn("absolute inset-0 flex flex-col gap-1 rounded-lg border bg-card px-3 pt-2", className)}>
        {children}
      </div>
    </>
  );
}

/** A task with parts of its own: how far they are, and the one that needs attention first. */
export const BigCard = memo(function BigCard({
  node,
  branch,
  stage,
  far,
  closeUp,
  hidden,
  selected,
  onFocus,
}: {
  node: WorkNode;
  branch: CardBranch;
  stage: TreeStage;
  far: boolean;
  closeUp: boolean;
  hidden: boolean;
  selected: boolean;
  onFocus: (id: string) => void;
}) {
  const { t } = useT("work");
  const { issue } = node;
  const partsText = usePartsText();
  const { done, total, proposed, urgent, waits, past } = branch;
  return (
    <div
      ref={stage.ref("card", issue.id)}
      data-work-card={issue.id}
      data-work-big=""
      data-state={urgent.state.kind}
      inert={hidden}
      style={{ "--work-line": lineColor(issue.number), "--work-tone": TONE_COLOR[urgent.state.tone] } as CSSProperties}
      className="group/card absolute top-0 left-0 w-60 cursor-pointer text-card-foreground select-none"
    >
      <CardStack
        className={cn(
          "border-foreground/20 group-hover/card:border-(--work-line)",
          far && "justify-center gap-2 pt-0",
          waits && "border-(--work-tone) ring-4 ring-(--work-tone)/20",
          selected && "outline-2 outline-offset-4 outline-foreground",
        )}
      >
        {!far && (
          <div className="flex h-6 shrink-0 items-center gap-1 text-caption text-muted-foreground">
            <span className="min-w-0 flex-1 truncate tabular-nums">{issue.identifier}</span>
            <AutoSign node={node} />
            <CardActors node={node} />
          </div>
        )}
        <CardTitle id={issue.id} title={issue.title} far={far} lines={1} expanded={false} onFocus={onFocus} />
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <p className={cn("truncate", far ? "text-title" : "text-label text-muted-foreground")}>
              {[
                ...partsText(branch),
                ...(proposed > 0 ? [t(($) => $.parts.proposed, { count: proposed })] : []),
              ].join(" · ")}
            </p>
            {total > 0 && !far && !past && (
              <span aria-hidden className="h-1.25 overflow-hidden rounded-full bg-border">
                <span className="block h-full bg-success" style={{ width: `${(100 * done) / total}%` }} />
              </span>
            )}
            <CardState node={urgent} far={far} closeUp={closeUp} />
          </div>
          {!far && <MiniMap branch={branch} />}
        </div>
      </CardStack>
      {!node.finished && <PullPort title={t(($) => $.card.pull)} label={t(($) => $.card.pull_for, { task: issue.title })} />}
    </div>
  );
});

/** The box around the parts of an open card. Its heading is the card itself. */
function CardFrame({
  id,
  number,
  tone,
  title,
  stage,
  far,
  selected = false,
  onClose,
  children,
  port,
}: {
  id: string;
  number: number;
  tone: WorkCardTone;
  title: string;
  stage: TreeStage;
  far: boolean;
  selected?: boolean;
  onClose: () => void;
  children: ReactNode;
  port: ReactNode;
}) {
  const { t } = useT("work");
  return (
    <section
      ref={stage.ref("card", id)}
      aria-label={title}
      data-work-card={id}
      data-work-frame=""
      style={{ "--work-line": lineColor(number), "--work-tone": TONE_COLOR[tone] } as CSSProperties}
      className={cn(
        "absolute top-0 left-0 cursor-pointer rounded-lg border-2 border-foreground/60 bg-muted text-foreground select-none",
        selected && "outline-2 outline-offset-4 outline-foreground",
      )}
    >
      <div className="relative flex flex-col gap-1 px-4 pt-2">
        <Button
          size={far ? "default" : "xs"}
          variant="outline"
          data-work-control=""
          data-work-close=""
          aria-expanded
          aria-label={t(($) => $.parts.close_named, { title })}
          className="absolute top-2 right-4"
          onClick={onClose}
        >
          {t(($) => $.parts.close)}
        </Button>
        {children}
      </div>
      {port}
    </section>
  );
}

/** A task opened in place. */
export function TaskFrame({
  stage,
  far,
  closeUp,
  selected,
  branch,
  onClose,
  ...actions
}: CardActionsProps & {
  stage: TreeStage;
  far: boolean;
  closeUp: boolean;
  selected: boolean;
  branch: CardBranch;
  onClose: () => void;
}) {
  const { t } = useT("work");
  const partsText = usePartsText();
  const { node, handlers } = actions;
  const { issue, state } = node;
  const pullRequests = openPullRequests(node);
  return (
    <CardFrame
      id={issue.id}
      number={issue.number}
      tone={state.tone}
      title={issue.title}
      stage={stage}
      far={far}
      selected={selected}
      onClose={onClose}
      port={!node.finished && <PullPort title={t(($) => $.card.pull)} label={t(($) => $.card.pull_for, { task: issue.title })} />}
    >
      <div className={cn("flex h-6 shrink-0 items-center gap-1 pr-28 text-caption text-muted-foreground", far && "text-label")}>
        <span className="truncate tabular-nums">
          {[issue.identifier, ...partsText(branch)].join(" · ")}
        </span>
        <AutoSign node={node} />
        <CardActors node={node} />
      </div>
      <CardTitle id={issue.id} title={issue.title} far={far} lines={1} onFocus={handlers.onFocus} />
      <CardState node={node} far={false} closeUp={closeUp} />
      {!far && (
        <div data-work-control="" className="flex w-fit max-w-full cursor-default items-center gap-1.5 overflow-x-auto empty:hidden">
          {pullRequests.length > 0 && <RunResult parent={issue} prs={pullRequests} far={far} brief />}
          <CardActions {...actions} hasParts />
          {isReviewed(node) && (
            <ReviewLine issue={issue} pullRequests={pullRequests} review={node.review} busy={isBusy(node) || isAutoGoing(node)} className="shrink-0" />
          )}
        </div>
      )}
    </CardFrame>
  );
}

/** A shared pull request opened in place: what it is made of. */
export function SharedFrame({
  node,
  stage,
  far,
  loose,
  onFocus,
  onClose,
  ...actions
}: {
  node: SharedNode;
  stage: TreeStage;
  far: boolean;
  /** What is in it but has no card of its own, as "#12". */
  loose: readonly string[];
  onFocus: (id: string) => void;
  onClose: () => void;
  onMerge: (id: string) => void;
  onSplit: (id: string) => void;
  onUpdate: (id: string) => void;
  updating: boolean;
}) {
  const { t } = useT("work");
  const sharedLabel = useSharedStateLabel();
  const insideText = useInsideText();
  const { shared, state, inside } = node;
  const { number } = shared.pull_request;
  const title = t(($) => $.shared.title, { number });
  return (
    <CardFrame
      id={shared.id}
      number={number}
      tone={state.tone}
      title={title}
      stage={stage}
      far={far}
      onClose={onClose}
      port={state.kind !== "merged" && !inside && <PullPort title={t(($) => $.shared.pull)} label={t(($) => $.shared.pull_for, { title })} />}
    >
      <p className={cn("h-6 truncate pr-28 text-caption leading-6 text-muted-foreground", far && "text-label")} title={insideText(node)}>
        {[
          t(($) => $.shared.count, { count: shared.sources.length + shared.hidden_count }),
          ...(loose.length > 0 ? [t(($) => $.shared.no_card, { names: loose.join(", ") })] : []),
          ...(shared.hidden_count > 0 ? [t(($) => $.shared.hidden, { count: shared.hidden_count })] : []),
        ].join(" · ")}
      </p>
      <CardTitle id={shared.id} title={title} far={far} lines={1} onFocus={onFocus} />
      <div className="flex min-w-0 items-center gap-1.5 text-label">
        <span aria-hidden className="size-2 shrink-0 rounded-full bg-(--work-tone)" />
        <span className="truncate">{sharedLabel(state.kind)}</span>
      </div>
      {!far && (
        <div className="flex w-fit max-w-full gap-1.5 overflow-x-auto">
          <SharedActions node={node} {...actions} />
          <SharedReview node={node} className="shrink-0" />
        </div>
      )}
    </CardFrame>
  );
}

import { memo, type CSSProperties } from "react";
import { Button } from "@multica/ui/components/ui/button";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { SharedReview } from "./role-actions";
import type { TreeStage } from "./tree-stage";
import type { SharedNode } from "./use-work-tree";
import { CardStack, MiniMap, type CardBranch } from "./card-frame";
import { CardTitle, PullPort, TONE_COLOR, lineColor } from "./work-card";

/** What is inside, by issue, then by what only has a number. */
export function useInsideText(): (node: SharedNode) => string {
  const { t } = useT("work");
  return ({ names, shared }) => {
    const inside = names.join(", ");
    return shared.hidden_count > 0 ? `${inside} · ${t(($) => $.shared.hidden, { count: shared.hidden_count })}` : inside;
  };
}

interface SharedActionsProps {
  node: SharedNode;
  onMerge: (id: string) => void;
  onSplit: (id: string) => void;
  onUpdate: (id: string) => void;
  updating: boolean;
  /** Takes it out of the shared one it is shown in. */
  onTakeOut?: (id: string) => void;
}

export function SharedActions({ node: { shared, state, inside }, onMerge, onSplit, onUpdate, updating, onTakeOut }: SharedActionsProps) {
  const { t } = useT("work");
  if (onTakeOut) {
    return (
      <div data-work-control="" className="relative z-1 flex w-fit gap-1.5 pb-2">
        <Button size="xs" variant="outline" onClick={() => onTakeOut(shared.id)}>
          {t(($) => $.undo.take_out)}
        </Button>
      </div>
    );
  }
  if (state.kind === "merged" || inside) return null;
  return (
    <div data-work-control="" className="relative z-1 flex w-fit gap-1.5 pb-2">
      {state.kind === "outdated" ? (
        <Button size="xs" disabled={updating} onClick={() => onUpdate(shared.id)}>
          {t(($) => $.shared.update)}
        </Button>
      ) : (
        <Button size="xs" variant={state.kind === "ready_to_merge" ? "default" : "outline"} onClick={() => onMerge(shared.id)}>
          {t(($) => $.merge.submit)}
        </Button>
      )}
      <Button size="xs" variant="outline" onClick={() => onSplit(shared.id)}>
        {t(($) => $.shared.split)}
      </Button>
    </div>
  );
}

export interface SharedCardProps extends SharedActionsProps {
  /** What it is made of, when a click can show it. */
  branch?: Pick<CardBranch, "rows" | "links">;
  stage: TreeStage;
  far: boolean;
  hidden: boolean;
  onFocus: (id: string) => void;
}

/** Several pull requests as one. */
export function useSharedStateLabel(): (kind: SharedNode["state"]["kind"]) => string {
  const { t } = useT("work");
  return (kind) =>
    kind === "fix_first" || kind === "review_outdated" || kind === "tests_unchecked"
      ? t(($) => $.state[kind])
      : t(($) => $.shared.state[kind]);
}

export const SharedCard = memo(function SharedCard({ branch, stage, far, hidden, onFocus, ...actions }: SharedCardProps) {
  const { t } = useT("work");
  const label = useSharedStateLabel();
  const insideText = useInsideText();
  const { shared, state, inside } = actions.node;
  const { number, additions = 0 } = shared.pull_request;
  const title = t(($) => $.shared.title, { number });
  const ready = state.kind === "ready_to_merge" && !inside;
  const content = (
    <>
      {!far && (
        <div className="flex h-6 shrink-0 items-center text-caption text-muted-foreground tabular-nums">
          {t(($) => $.shared.count, { count: shared.sources.length + shared.hidden_count })}
          {additions > 0 && ` · +${additions}`}
        </div>
      )}
      <CardTitle id={shared.id} title={title} far={far} expanded={branch && false} onFocus={onFocus} />
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className={cn("flex min-w-0 items-center gap-1.5 text-label", far && "gap-2 text-title")}>
            <span aria-hidden className={cn("shrink-0 rounded-full bg-(--work-tone)", far ? "size-4" : "size-2")} />
            <span className="truncate">{label(state.kind)}</span>
          </div>
          {!far && (
            <div className="truncate text-label text-muted-foreground" title={insideText(actions.node)}>
              {t(($) => $.shared.inside, { names: insideText(actions.node) })}
            </div>
          )}
        </div>
        {!far && branch && <MiniMap branch={branch} />}
      </div>
      {!far && <SharedReview node={actions.node} />}
      {!far && <div className="mt-auto"><SharedActions {...actions} /></div>}
    </>
  );
  const look = cn("border-2 border-(--work-line)", far && "justify-center gap-2 pt-0", ready && "ring-4 ring-(--work-tone)/20");
  return (
    <div
      ref={stage.ref("card", shared.id)}
      data-work-card={shared.id}
      data-work-shared=""
      data-state={state.kind}
      inert={hidden}
      style={{ "--work-line": lineColor(number), "--work-tone": TONE_COLOR[state.tone] } as CSSProperties}
      className={cn(
        "absolute top-0 left-0 w-60 cursor-pointer text-card-foreground select-none",
        !branch && cn("flex flex-col gap-1 rounded-lg bg-card px-3 pt-2", look),
      )}
    >
      {branch ? <CardStack className={look}>{content}</CardStack> : content}
      {state.kind !== "merged" && !inside && <PullPort title={t(($) => $.shared.pull)} label={t(($) => $.shared.pull_for, { title })} />}
    </div>
  );
});

import { memo, type CSSProperties } from "react";
import { Button } from "@multica/ui/components/ui/button";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import type { TreeStage } from "./tree-stage";
import type { SharedNode } from "./use-work-tree";
import { PullPort, TONE_COLOR, lineColor } from "./work-card";

/** What is inside, by issue, then by what only has a number. */
export function useInsideText(): (node: SharedNode) => string {
  const { t } = useT("work");
  return ({ names, shared }) => {
    const inside = names.join(", ");
    return shared.hidden_count > 0 ? `${inside} · ${t(($) => $.shared.hidden, { count: shared.hidden_count })}` : inside;
  };
}

export interface SharedCardProps {
  node: SharedNode;
  stage: TreeStage;
  far: boolean;
  hidden: boolean;
  onFocus: (id: string) => void;
  onMerge: (id: string) => void;
  onSplit: (id: string) => void;
  onUpdate: (id: string) => void;
  updating: boolean;
}

/** Several pull requests as one: it hangs below the cards it was made from. */
export const SharedCard = memo(function SharedCard({
  node,
  stage,
  far,
  hidden,
  onFocus,
  onMerge,
  onSplit,
  onUpdate,
  updating,
}: SharedCardProps) {
  const { t } = useT("work");
  const insideText = useInsideText();
  const { shared, state, inside } = node;
  const { number, additions = 0 } = shared.pull_request;
  const open = state.kind !== "merged";
  const title = t(($) => $.shared.title, { number });
  return (
    <div
      ref={stage.ref("card", shared.id)}
      data-work-card={shared.id}
      data-work-shared=""
      data-state={state.kind}
      inert={hidden}
      style={{ "--work-line": lineColor(number), "--work-tone": TONE_COLOR[state.tone] } as CSSProperties}
      className={cn(
        "absolute top-0 left-0 flex w-60 cursor-pointer flex-col gap-1 rounded-lg border-2 border-(--work-line) bg-card px-3 pt-2 text-card-foreground select-none",
        far && "justify-center gap-2 pt-0",
        state.kind === "ready_to_merge" && !inside && "ring-4 ring-(--work-tone)/20",
      )}
    >
      {!far && (
        <div className="flex h-6 shrink-0 items-center text-caption text-muted-foreground tabular-nums">
          {t(($) => $.shared.count, { count: shared.sources.length + shared.hidden_count })}
          {additions > 0 && ` · +${additions}`}
        </div>
      )}
      <button
        type="button"
        data-work-open=""
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) onFocus(shared.id);
        }}
        className={cn("shrink-0 text-left font-medium outline-none focus-visible:underline", far ? "line-clamp-2 text-display-sm" : "truncate text-body")}
      >
        {title}
      </button>
      <div className={cn("flex min-w-0 items-center gap-1.5 text-label", far && "gap-2 text-title")}>
        <span aria-hidden className={cn("shrink-0 rounded-full bg-(--work-tone)", far ? "size-4" : "size-2")} />
        <span className="truncate">{t(($) => $.shared.state[state.kind])}</span>
      </div>
      {!far && (
        <>
          <div className="truncate text-label text-muted-foreground" title={insideText(node)}>
            {t(($) => $.shared.inside, { names: insideText(node) })}
          </div>
          {open && !inside && (
            <div data-work-control="" className="relative z-1 mt-auto flex w-fit gap-1.5 pb-2">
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
          )}
        </>
      )}
      {open && !inside && <PullPort title={t(($) => $.shared.pull)} label={t(($) => $.shared.pull_for, { title })} />}
    </div>
  );
});

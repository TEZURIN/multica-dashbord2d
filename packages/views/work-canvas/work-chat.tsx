import { useEffect, useRef, useState, type ReactNode } from "react";
import { useCommentDraftStore, type CommentDraftKey } from "@multica/core/issues/stores/comment-draft-store";
import { useIssueOpeningStore } from "@multica/core/issues/stores/issue-opening-store";
import { useModalStore } from "@multica/core/modals";
import { isEditableShortcutTarget, isPortalLayerShortcutTarget } from "@multica/core/shortcuts";
import type { Issue } from "@multica/core/types";
import { isImeComposing } from "@multica/core/utils";
import { useActorName } from "@multica/core/workspace/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { ArrowLeft, ChevronDown, Maximize2, SkipForward, X } from "@multica/ui/icons";
import { ActorAvatar } from "../common/actor-avatar";
import { hasFullscreenPreview } from "../editor/preview-dock";
import { useT } from "../i18n";
import { IssueDetail } from "../issues/components/issue-detail";
import { IssuePeekHost } from "../issues/components/issue-peek";
import { AssigneePicker } from "../issues/components/pickers/assignee-picker";
import { DockDivider, MIN_CONTENT_WIDTH } from "../layout/dock-divider";
import { addressDraft, draftRecipients, type Recipient } from "./recipient";
import { WorkSteps } from "./work-steps";

/**
 * Who the message goes to, always in sight above the composer. It reads and
 * writes the mentions in the draft, so picking here and typing @ are the same
 * thing; without a mention the message goes to whoever holds the task.
 */
export function RecipientPicker({ issue }: { issue: Pick<Issue, "id" | "assignee_type" | "assignee_id"> }) {
  const { t } = useT("work");
  const { getActorName } = useActorName();
  const key: CommentDraftKey = `new:${issue.id}`;
  const draft = useCommentDraftStore((s) => s.drafts[key]?.content ?? "");
  const mentioned = draftRecipients(draft);
  const recipients: Recipient[] =
    mentioned.length > 0
      ? mentioned
      : issue.assignee_type && issue.assignee_id
        ? [{ type: issue.assignee_type, id: issue.assignee_id }]
        : [];
  const names = recipients.map(({ type, id }) => getActorName(type, id)).join(", ");
  const first = recipients[0];

  return (
    <div className="flex min-w-0 items-center gap-1.5 pb-1.5 text-label">
      <span className="shrink-0 text-muted-foreground">{t(($) => $.chat.to)}</span>
      <AssigneePicker
        assigneeType={first?.type ?? null}
        assigneeId={first?.id ?? null}
        recordPicks={false}
        searchPlaceholder={t(($) => $.chat.find_recipient)}
        emptyLabel={t(($) => $.chat.default_recipient)}
        align="start"
        side="top"
        onUpdate={({ assignee_type: type, assignee_id: id }) => {
          const next = type && id ? { type, id, name: getActorName(type, id) } : null;
          const store = useCommentDraftStore.getState();
          store.setDraft(key, addressDraft(store.getDraft(key) ?? "", next));
        }}
        triggerRender={
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-w-0 max-w-full"
            aria-label={t(($) => $.chat.change_recipient, { names: names || t(($) => $.chat.nobody) })}
          />
        }
        trigger={
          <>
            {first && <ActorAvatar actorType={first.type} actorId={first.id} size="xs" profileLink={false} />}
            <span className="truncate">{names || t(($) => $.chat.nobody)}</span>
            <ChevronDown className="text-muted-foreground" />
          </>
        }
      />
    </div>
  );
}

/** The task's own conversation, beside the tree or over the whole page. */
export function WorkChat({
  issue,
  full,
  narrow,
  waiting,
  onNext,
  onFull,
  onTree,
  onClose,
}: {
  issue: Issue;
  full: boolean;
  /** No room for both: the chat is always full and closing it leads back. */
  narrow: boolean;
  /** Other tasks that wait for the viewer. */
  waiting: number;
  onNext: () => void;
  onFull: () => void;
  onTree: () => void;
  onClose: () => void;
}) {
  const { t } = useT("work");
  const { t: tIssues } = useT("issues");
  const panelRef = useRef<HTMLElement>(null);
  const storedWidth = useIssueOpeningStore((s) => s.dockedPeekWidth);
  const setStoredWidth = useIssueOpeningStore((s) => s.setDockedPeekWidth);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const width = dragWidth ?? storedWidth;

  const next: ReactNode = waiting > 0 && (
    <Button size="sm" variant="brandSubtle" onClick={onNext}>
      <SkipForward />
      {t(($) => $.chat.next, { count: waiting })}
    </Button>
  );
  const composerHeader = (
    <>
      <WorkSteps key={issue.id} issueId={issue.id} narrow={narrow} />
      <RecipientPicker issue={issue} />
    </>
  );

  if (full) {
    return (
      <section aria-label={t(($) => $.chat.label)} className="absolute inset-0 z-20 flex flex-col bg-background">
        <IssuePeekHost>
          <IssueDetail
            key={issue.id}
            issueId={issue.id}
            layoutId="multica_work_tree_issue"
            onDelete={onClose}
            composerHeader={composerHeader}
            leadingAction={
              <div className="flex shrink-0 items-center gap-1.5">
                <Button size="sm" variant="outline" onClick={narrow ? onClose : onTree}>
                  <ArrowLeft />
                  {t(($) => $.chat.show_tree)}
                </Button>
                {next}
              </div>
            }
          />
        </IssuePeekHost>
      </section>
    );
  }
  return (
    <section
      ref={panelRef}
      aria-label={t(($) => $.chat.label)}
      style={{ width: `min(${width}px, calc(100% - ${MIN_CONTENT_WIDTH}px))` }}
      className="relative flex h-full shrink-0 flex-col border-l bg-background"
    >
      <DockDivider
        panelRef={panelRef}
        label={tIssues(($) => $.peek.resize)}
        width={width}
        onDrag={setDragWidth}
        onCommit={setStoredWidth}
      />
      <IssueDetail
        key={issue.id}
        issueId={issue.id}
        variant="peek"
        onDelete={onClose}
        composerHeader={composerHeader}
        // The page's own header beside it already has the way back to the nav.
        leadingAction={<></>}
        trailingActions={
          <>
            {next}
            <Button size="icon-sm" variant="ghost" aria-label={t(($) => $.chat.full_screen)} onClick={onFull}>
              <Maximize2 />
            </Button>
            <Button size="icon-sm" variant="ghost" aria-label={t(($) => $.chat.close)} onClick={onClose}>
              <X />
            </Button>
          </>
        }
      />
    </section>
  );
}

/** Escape closes the chat or the new-task form, unless something nearer to the focus uses the key. */
export function useEscape(onEscape: (() => void) | null) {
  const latest = useRef(onEscape);
  useEffect(() => {
    latest.current = onEscape;
  });
  const active = onEscape !== null;
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat || isImeComposing(event)) return;
      if (isEditableShortcutTarget(event.target) || isPortalLayerShortcutTarget(event.target)) return;
      if (hasFullscreenPreview() || useModalStore.getState().modal) return;
      event.preventDefault();
      latest.current?.();
    };
    // On the window, after the document listeners of a peek or a preview open over the chat.
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active]);
}

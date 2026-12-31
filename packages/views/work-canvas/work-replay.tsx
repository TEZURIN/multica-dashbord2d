import { useEffect, useState } from "react";
import { useReducedMotion } from "@multica/core/appearance";
import { useWorkspaceId } from "@multica/core/hooks";
import { useCurrentMember } from "@multica/core/permissions";
import type { WorkReleases } from "@multica/core/types";
import { missedSince, useWorkTreeStore, workMoments, type WorkMoment } from "@multica/core/work-tree";
import { Button } from "@multica/ui/components/ui/button";
import { useLocale, useT } from "../i18n";
import type { TreeStage } from "./tree-stage";
import type { WorkNode } from "./use-work-tree";

/** How often a visible page counts as looked at. */
const LOOK_MS = 60_000;
const STEP_MS = 1600;
/** The latest changes are shown one by one; the list has all of them. */
const STEPS = 5;

interface Props {
  nodes: readonly WorkNode[];
  releases?: WorkReleases;
  stage: TreeStage;
}

/** What changed while the viewer was away. It only shows; nothing here acts on a task. */
export function WorkReplay(props: Props) {
  const { userId } = useCurrentMember(useWorkspaceId());
  return userId ? <Visits key={userId} {...props} user={userId} /> : null;
}

const missed = (user: string) => missedSince(useWorkTreeStore.getState().seenByUser[user], Date.now());

function Visits({ user, ...props }: Props & { user: string }) {
  const [visit, setVisit] = useState(() => missed(user));
  useEffect(() => {
    const seen = () => useWorkTreeStore.getState().visit(user, Date.now());
    // Also fires as the page is hidden, which is the last moment it was seen.
    const look = () => {
      const away = missed(user);
      if (away) setVisit(away);
      seen();
    };
    const tick = () => {
      if (!document.hidden) look();
    };
    seen();
    const timer = setInterval(tick, LOOK_MS);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
      if (!document.hidden) seen();
    };
  }, [user]);
  return visit && <Replay key={visit.until} {...props} visit={visit} onClose={() => setVisit(null)} />;
}

function Replay({ nodes, releases, stage, visit, onClose }: Props & { visit: { since: number; until: number }; onClose: () => void }) {
  const { t } = useT("work");
  const still = useReducedMotion();
  const locale = useLocale();
  const [step, setStep] = useState(0);
  const [listed, setListed] = useState(false);
  const moments = workMoments(nodes.map((n) => n.issue), releases, visit.since, visit.until);
  const latest = moments.slice(-STEPS);
  const shown = still ? undefined : latest[step];
  const card = shown?.issueId;

  useEffect(() => {
    if (!shown) return;
    if (card) stage.reveal(card);
    const timer = setTimeout(() => setStep(step + 1), STEP_MS);
    return () => clearTimeout(timer);
    // The step alone drives the replay; moments are new objects on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, card, stage, !shown]);

  // Moving the tree under someone who has started to use it would be rude.
  useEffect(() => {
    const stop = () => setStep(STEPS);
    const uses = ["pointerdown", "wheel", "keydown"] as const;
    for (const use of uses) window.addEventListener(use, stop, { capture: true, passive: true });
    return () => {
      for (const use of uses) window.removeEventListener(use, stop, { capture: true });
    };
  }, []);

  if (moments.length === 0) return null;
  const line = ({ kind, subject, at }: WorkMoment) => (
    <>
      <span className="text-muted-foreground tabular-nums">
        {new Date(at).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" })} · {t(($) => $.away[kind])}
      </span>{" "}
      {subject}
    </>
  );
  const list = () => {
    setStep(STEPS);
    setListed(true);
  };
  return (
    <section
      aria-label={t(($) => $.away.title)}
      className="pointer-events-auto w-full max-w-lg rounded-lg border bg-popover px-3 py-2 text-label text-popover-foreground"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="min-w-0 flex-1 font-medium">
          {t(($) => $.away.title)} · {moments.length}
        </h2>
        {!listed && (
          <Button size="xs" variant="outline" onClick={list}>
            {t(($) => $.away.list)}
          </Button>
        )}
        <Button size="xs" variant="ghost" onClick={onClose}>
          {t(($) => $.away.skip)}
        </Button>
      </div>
      {shown && !listed && (
        <p aria-live="polite" className="mt-1 truncate">
          {line(shown)}
        </p>
      )}
      {listed && (
        <ol className="mt-2 grid max-h-60 gap-2 overflow-y-auto">
          {moments.map((moment, index) => (
            <li key={index} className="wrap-anywhere">
              {line(moment)}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

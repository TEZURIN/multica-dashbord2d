import { useEffect, useState } from "react";
import { useReducedMotion } from "@multica/core/appearance";
import { useWorkspaceId } from "@multica/core/hooks";
import { useCurrentMember } from "@multica/core/permissions";
import type { WorkReleases } from "@multica/core/types";
import { useWorkTreeStore, workMoments } from "@multica/core/work-tree";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { useLocale, useT } from "../i18n";
import type { WorkNode } from "./use-work-tree";

interface Props {
  nodes: readonly WorkNode[];
  releases?: WorkReleases;
}

export function WorkReplay(props: Props) {
  const { userId } = useCurrentMember(useWorkspaceId());
  return userId ? <Visit key={userId} {...props} user={userId} /> : null;
}

function Visit({ nodes, releases, user }: Props & { user: string }) {
  const { t } = useT("work");
  const still = useReducedMotion();
  const locale = useLocale();
  const [visit] = useState(() => ({ since: useWorkTreeStore.getState().seenByUser[user], until: Date.now() }));
  const [closed, close] = useState(false);
  const [step, advance] = useState(0);
  const moments = workMoments(nodes.map((n) => n.issue), releases, visit.since ?? 0, visit.until);
  const count = Math.min(5, moments.length);
  const playing = !still && !closed && step < count;
  useEffect(() => {
    useWorkTreeStore.getState().visit(user, visit.until);
  }, [user, visit]);
  useEffect(() => {
    if (!playing) return;
    const timer = setTimeout(() => advance(step + 1), 1600);
    return () => clearTimeout(timer);
  }, [step, playing]);
  if (closed || !moments.length) return null;
  const shown = playing ? moments.slice(moments.length - count + step, moments.length - count + step + 1) : moments;
  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(true); }}>
      <DialogContent className="max-h-[85%] overflow-y-auto">
        <DialogHeader><DialogTitle>{t(($) => $.away.title)}</DialogTitle></DialogHeader>
        <ol className="grid gap-3">
          {shown.map(({ kind, subject, at }, index) => (
            <li key={index} className="break-words">
              <div className="text-label text-muted-foreground">{new Date(at).toLocaleString(locale)} · {t(($) => $.away[kind])}</div>
              {subject}
            </li>
          ))}
        </ol>
        {playing && <Button variant="outline" onClick={() => advance(count)}>{t(($) => $.away.list)}</Button>}
        <Button onClick={() => close(true)}>{t(($) => $.away.skip)}</Button>
      </DialogContent>
    </Dialog>
  );
}

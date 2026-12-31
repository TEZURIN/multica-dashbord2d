import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import { useCreateIssue } from "@multica/core/issues/mutations";
import { getCurrentWsId } from "@multica/core/platform";
import type { Issue } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { useT } from "../i18n";

export function PointResult({ parent, src, sha }: { parent: Issue; src: string; sha: string }) {
  const { t } = useT("work");
  const ws = useWorkspaceId();
  const [point, setPoint] = useState<{ x: number; y: number }>();
  const [title, setTitle] = useState("");
  const create = useCreateIssue();
  const send = useMutation({
    mutationFn: async () => {
      if (!point || !title.trim() || !src.startsWith("data:image/jpeg;base64,")) return;
      const bytes = Uint8Array.from(atob(src.slice(src.indexOf(",") + 1)), (c) => c.charCodeAt(0));
      const file = new File([bytes], "preview.jpg", { type: "image/jpeg" });
      const attachment = await api.uploadFile(file);
      if (!attachment.id || attachment.workspace_id !== ws || parent.workspace_id !== ws || getCurrentWsId() !== ws) throw new Error();
      const issue = await create.mutateAsync({
        parent_issue_id: parent.id,
        project_id: parent.project_id ?? undefined,
        title: title.trim(),
        status: "todo",
        description: t(($) => $.point.location, { ...point, sha }),
        attachment_ids: [attachment.id],
      });
      toast.success(issue.identifier);
      setPoint(undefined);
      setTitle("");
    },
  });
  return (
    <div className="grid gap-2">
      <button
        type="button"
        disabled={send.isPending}
        className="relative cursor-crosshair overflow-hidden rounded-md"
        onClick={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          setPoint(event.detail === 0 ? { x: 50, y: 50 } : {
            x: Math.round(100 * (event.clientX - box.left) / box.width),
            y: Math.round(100 * (event.clientY - box.top) / box.height),
          });
        }}
        onKeyDown={(event) => {
          if (!point || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
          event.preventDefault();
          setPoint({
            x: Math.max(0, Math.min(100, point.x + Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft"))),
            y: Math.max(0, Math.min(100, point.y + Number(event.key === "ArrowDown") - Number(event.key === "ArrowUp"))),
          });
        }}
      >
        <img src={src} alt={t(($) => $.point.choose)} className="block w-full" />
        {point && <span className="absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-background bg-primary ring-2 ring-foreground" style={{ left: point.x + "%", top: point.y + "%" }} />}
      </button>
      {point ? (
        <form className="grid gap-2" onSubmit={(event) => { event.preventDefault(); send.mutate(); }}>
          <span aria-live="polite">{parent.identifier} · {t(($) => $.point.location, { ...point, sha: sha.slice(0, 8) })}</span>
          <Input required disabled={send.isPending} value={title} onChange={(event) => setTitle(event.target.value)} placeholder={t(($) => $.point.change)} />
          <Button type="submit" disabled={!title.trim() || send.isPending}>{t(($) => $.point.send)}</Button>
          {send.isError && <p role="alert">{t(($) => $.create.failed)}</p>}
        </form>
      ) : <p>{t(($) => $.point.choose)}</p>}
    </div>
  );
}

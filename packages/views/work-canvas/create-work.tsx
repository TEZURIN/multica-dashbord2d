import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { Issue } from "@multica/core/types";
import { isImeComposing } from "@multica/core/utils";
import { MAX_PHRASE_TASKS, splitPhrase } from "@multica/core/work-tree";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@multica/ui/components/ui/select";
import { X } from "@multica/ui/icons";
import { useT } from "../i18n";
import type { TreeStage } from "./tree-stage";
import { useCreateWork, useWorkAgents } from "./use-create-work";

const NO_AGENT = "none";

export function AgentSelect({
  agentId,
  agents,
  onChange,
  required = false,
}: {
  agentId: string | null;
  agents: readonly { id: string; name: string }[];
  onChange: (agentId: string | null) => void;
  /** Leaves out "No agent". */
  required?: boolean;
}) {
  const { t } = useT("work");
  const items = [
    ...agents.map((agent) => ({ value: agent.id, label: agent.name })),
    ...(required ? [] : [{ value: NO_AGENT, label: t(($) => $.create.no_agent) }]),
  ];
  return (
    <Select
      items={items}
      value={agentId ?? NO_AGENT}
      onValueChange={(value) => onChange(value === NO_AGENT ? null : value)}
    >
      <SelectTrigger size="sm" aria-label={t(($) => $.create.agent)} className="max-w-40 min-w-0">
        <SelectValue />
      </SelectTrigger>
      <SelectContent side="top" alignItemWithTrigger={false}>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

interface Draft {
  id: number;
  title: string;
  reason?: string;
}

/**
 * The line under the tree. One clear task is created right away; a phrase that
 * may hold several is first shown as the list of tasks it would become.
 */
export function CommandBar({ onCreated }: { onCreated: (issues: Issue[]) => void }) {
  const { t } = useT("work");
  const [text, setText] = useState("");
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const { agents, defaultAgentId } = useWorkAgents();
  const agentId = picked === undefined ? defaultAgentId : picked;
  const create = useCreateWork();
  const nextId = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  const toDrafts = (rows: { title: string; reason?: string }[]) =>
    rows.map((row) => ({ ...row, id: nextId.current++ }));

  const run = async (titles: string[]) => {
    setBusy(true);
    const { created, failed } = await create(titles, agentId);
    setBusy(false);
    setTruncated(false);
    if (created.length > 0) onCreated(created);
    if (failed.length > 0) {
      setDrafts(toDrafts(failed));
    } else {
      setText("");
      setDrafts(null);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (drafts) {
      const titles = drafts.map((draft) => draft.title.trim()).filter(Boolean);
      if (titles.length > 0) void run(titles);
      return;
    }
    const split = splitPhrase(text);
    if (split.titles.length === 0) return inputRef.current?.focus();
    if (split.certain) return void run(split.titles);
    setTruncated(split.truncated);
    setDrafts(toDrafts(split.titles.map((title) => ({ title }))));
  };

  const cancel = () => {
    setDrafts(null);
    setTruncated(false);
    inputRef.current?.focus();
  };

  return (
    <form
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !drafts || isImeComposing(event)) return;
        event.preventDefault();
        cancel();
      }}
      className="pointer-events-auto flex w-full max-w-2xl flex-col gap-2 rounded-lg border bg-popover p-2 text-popover-foreground shadow-floating"
    >
      {drafts && (
        <div id={listId} role="group" aria-label={t(($) => $.create.preview)} className="flex flex-col gap-1.5">
          <p className="px-1 text-label text-muted-foreground">
            {t(($) => $.create.preview)}
            {truncated && ` ${t(($) => $.create.truncated, { max: MAX_PHRASE_TASKS })}`}
          </p>
          {drafts.map((draft, index) => (
            <div key={draft.id} className="flex flex-col gap-0.5">
              <div className="flex items-center gap-1">
                <Input
                  value={draft.title}
                  aria-label={t(($) => $.create.task_number, { number: index + 1 })}
                  aria-invalid={draft.reason ? true : undefined}
                  disabled={busy}
                  onChange={(event) => {
                    const title = event.target.value;
                    setDrafts((rows) => rows?.map((row) => (row.id === draft.id ? { id: row.id, title } : row)) ?? null);
                  }}
                />
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={t(($) => $.create.remove, { task: draft.title })}
                  onClick={() => (drafts.length > 1 ? setDrafts(drafts.filter((row) => row.id !== draft.id)) : cancel())}
                >
                  <X />
                </Button>
              </div>
              {draft.reason && <p className="px-1 text-caption text-destructive">{draft.reason}</p>}
            </div>
          ))}
        </div>
      )}
      <div className="flex items-center gap-2">
        {drafts ? (
          <Button type="button" size="sm" variant="ghost" disabled={busy} className="mr-auto" onClick={cancel}>
            {t(($) => $.create.back)}
          </Button>
        ) : (
          <Input
            ref={inputRef}
            value={text}
            disabled={busy}
            onChange={(event) => setText(event.target.value)}
            placeholder={t(($) => $.create.placeholder)}
            aria-label={t(($) => $.create.placeholder)}
            className="min-w-0 flex-1 border-transparent"
          />
        )}
        <AgentSelect agents={agents} agentId={agentId} onChange={setPicked} />
        <Button type="submit" size="sm" disabled={busy}>
          {drafts && drafts.length > 1 ? t(($) => $.create.submit_all, { count: drafts.length }) : t(($) => $.create.submit)}
        </Button>
      </div>
    </form>
  );
}

/** The form at the end of a line pulled out of a card. */
export function SubTaskForm({
  parent,
  stage,
  onCreated,
  onClose,
}: {
  parent: Issue;
  stage: TreeStage;
  onCreated: (issues: Issue[]) => void;
  onClose: () => void;
}) {
  const { t } = useT("work");
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState<string>();
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const { agents, defaultAgentId } = useWorkAgents(parent.assignee_type === "agent" ? parent.assignee_id : null);
  const agentId = picked === undefined ? defaultAgentId : picked;
  const create = useCreateWork();
  const inputRef = useRef<HTMLInputElement>(null);
  // Focusing must not scroll the canvas, which pans by itself.
  useEffect(() => inputRef.current?.focus({ preventScroll: true }), []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !title.trim()) return;
    setBusy(true);
    const { created, failed } = await create([title.trim()], agentId, parent);
    setBusy(false);
    setReason(failed[0]?.reason);
    if (created.length > 0) onCreated(created);
  };
  const heading = t(($) => $.create.sub_task_for, { task: parent.identifier });

  return (
    <div
      ref={stage.ref("popover")}
      role="dialog"
      aria-label={heading}
      data-work-control=""
      className="absolute top-0 left-0 w-80 max-w-[calc(100%-1rem)] cursor-default rounded-lg border bg-popover p-3 text-popover-foreground shadow-floating"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || isImeComposing(event)) return;
        event.preventDefault();
        onClose();
      }}
    >
      <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-2">
        <p className="text-label text-muted-foreground">{heading}</p>
        <Input
          ref={inputRef}
          value={title}
          disabled={busy}
          onChange={(event) => setTitle(event.target.value)}
          placeholder={t(($) => $.create.sub_task_placeholder)}
          aria-label={t(($) => $.create.sub_task_placeholder)}
        />
        {reason && <p className="text-caption text-destructive">{reason}</p>}
        <div className="flex items-center gap-2">
          <AgentSelect agents={agents} agentId={agentId} onChange={setPicked} />
          <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={onClose}>
            {t(($) => $.create.cancel)}
          </Button>
          <Button type="submit" size="sm" disabled={busy || !title.trim()}>
            {t(($) => $.create.submit)}
          </Button>
        </div>
      </form>
    </div>
  );
}

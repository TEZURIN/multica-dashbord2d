import { useCallback, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCreateChatSession } from "@multica/core/chat/mutations";
import { chatKeys, chatSessionsOptions, pendingChatTasksOptions } from "@multica/core/chat/queries";
import { refetchChatSessionsAfterCommit } from "@multica/core/chat/session-list";
import { useWorkspaceId } from "@multica/core/hooks";
import { useIssueOpeningStore } from "@multica/core/issues/stores/issue-opening-store";
import { useCurrentMember } from "@multica/core/permissions";
import { projectListOptions } from "@multica/core/projects/queries";
import type { Agent, ChatSession, Project } from "@multica/core/types";
import { WHOLE_TREE, useWorkTreeStore } from "@multica/core/work-tree";
import { agentListOptions } from "@multica/core/workspace/queries";
import { IconButton } from "@multica/ui/components/common/icon-button";
import { Button } from "@multica/ui/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@multica/ui/components/ui/select";
import { Spinner } from "@multica/ui/components/ui/spinner";
import { ArrowLeft, ChevronDown, Plus, X } from "@multica/ui/icons";
import { ChatBarHistory } from "../chat/components/chat-bar-history";
import { chatActivity } from "../chat/components/chat-bar-sessions";
import { ChatConversationBody } from "../chat/components/chat-conversation-body";
import { AgentPicker } from "../chat/components/new-chat-button";
import { useChatContextItems } from "../chat/components/use-chat-context-items";
import { useChatConversation, type SendAcceptedContext } from "../chat/components/use-chat-conversation";
import { ActorAvatar } from "../common/actor-avatar";
import { useT } from "../i18n";
import { DockDivider, MIN_CONTENT_WIDTH } from "../layout/dock-divider";
import { useWorkAgents } from "./use-create-work";

const NO_AGENTS: Agent[] = [];
const NO_PROJECTS: Project[] = [];
const NO_SESSIONS: ChatSession[] = [];

/** The project a tree chat is about, WHOLE_TREE, or null for any other chat. */
export function treeChatScope(session: ChatSession): string | null {
  if (session.work_tree_scope === "workspace") return WHOLE_TREE;
  // The chat of a deleted project is about no tree at all.
  if (session.work_tree_scope === "project") return session.project_id ?? null;
  return null;
}

/** Without a choice: the one project the whole tree is in, if it is one. */
export function defaultTreeScope(projectIds: readonly (string | null | undefined)[]): string {
  const [first, ...others] = new Set(projectIds);
  return first && others.length === 0 ? first : WHOLE_TREE;
}

/**
 * A chat with an agent about the whole tree, beside it or, where there is no
 * room, over it. The chats are ordinary ones, kept apart by what they are
 * about: each project has its own, and so has the tree of all projects.
 */
export function TreeChat({
  narrow,
  projectIds,
  total,
  onClose,
}: {
  narrow: boolean;
  /** The project of each issue on the tree. */
  projectIds: readonly (string | null | undefined)[];
  /** Open issues in all projects. */
  total: number;
  onClose: () => void;
}) {
  const { t } = useT("work");
  const { t: tIssues } = useT("issues");
  const { t: tChat } = useT("chat");
  const wsId = useWorkspaceId();
  const { userId } = useCurrentMember(wsId);
  const panelRef = useRef<HTMLElement>(null);
  const storedWidth = useIssueOpeningStore((s) => s.dockedPeekWidth);
  const setStoredWidth = useIssueOpeningStore((s) => s.setDockedPeekWidth);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const width = dragWidth ?? storedWidth;

  // ---- What the chat is about.
  const projectList = useQuery(projectListOptions(wsId));
  const allProjects = projectList.data ?? NO_PROJECTS;
  const projects = useMemo(() => allProjects.filter((project) => !project.archived_at), [allProjects]);
  const storedScope = useWorkTreeStore((s) => s.chatScope);
  const setScope = useWorkTreeStore((s) => s.setChatScope);
  const wanted = storedScope ?? defaultTreeScope(projectIds);
  const project = projects.find(({ id }) => id === wanted);
  const scope = project?.id ?? WHOLE_TREE;
  const scopes = [
    { value: WHOLE_TREE, label: t(($) => $.tree_chat.all_projects) },
    ...projects.map(({ id, title }) => ({ value: id, label: title })),
  ];
  const openIssues = project ? Math.max(0, project.issue_count - project.done_count) : total;

  // ---- Its chats: the one opened last here, else the latest.
  const sessionList = useQuery(chatSessionsOptions(wsId));
  const allSessions = sessionList.data ?? NO_SESSIONS;
  const sessions = useMemo(
    () =>
      allSessions
        .filter((session) => session.status === "active" && treeChatScope(session) === scope)
        .sort((a, b) => Date.parse(chatActivity(b)) - Date.parse(chatActivity(a))),
    [allSessions, scope],
  );
  const { data: pending } = useQuery(pendingChatTasksOptions(wsId));
  const running = useMemo(() => new Set((pending?.tasks ?? []).map((task) => task.chat_session_id)), [pending]);
  // By scope; null is a new chat. `agentId` also names the agent of a chat
  // just created, which is not listed yet.
  const [picked, setPicked] = useState<Record<string, { sessionId: string | null; agentId: string }>>({});
  const pick = useCallback(
    (sessionId: string | null, agentId: string) => setPicked((all) => ({ ...all, [scope]: { sessionId, agentId } })),
    [scope],
  );
  const last = picked[scope];
  // One archived on the Chat page meanwhile is over here too.
  const archived = allSessions.some(({ id, status }) => id === last?.sessionId && status === "archived");
  const choice = last && archived ? { ...last, sessionId: null } : last;
  const session = choice ? sessions.find(({ id }) => id === choice.sessionId) : sessions[0];
  const sessionId = choice ? choice.sessionId : (session?.id ?? null);

  // ---- Who it is with.
  const { data: everyAgent = NO_AGENTS } = useQuery(agentListOptions(wsId));
  const { agents, defaultAgentId } = useWorkAgents();
  const agentId = session?.agent_id ?? choice?.agentId ?? defaultAgentId;
  const agent = everyAgent.find(({ id }) => id === agentId) ?? null;

  const header = (
    <header className="flex shrink-0 flex-col gap-2 border-b px-3 py-2">
      <div className="flex items-center gap-1">
        {narrow && (
          <Button size="sm" variant="outline" onClick={onClose}>
            <ArrowLeft />
            {t(($) => $.chat.show_tree)}
          </Button>
        )}
        <h2 className="min-w-0 flex-1 truncate px-1 text-body font-medium">{t(($) => $.tree_chat.label)}</h2>
        <ChatBarHistory sessions={sessions} runningSessionIds={running} onSelect={(one) => pick(one.id, one.agent_id)} />
        <IconButton
          size="icon-sm"
          variant="ghost"
          label={tChat(($) => $.window.new_chat_tooltip)}
          disabled={!sessionId || !agentId}
          onClick={() => agentId && pick(null, agentId)}
        >
          <Plus />
        </IconButton>
        {!narrow && (
          <IconButton size="icon-sm" variant="ghost" label={t(($) => $.chat.close)} onClick={onClose}>
            <X />
          </IconButton>
        )}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="flex min-w-0 max-w-full items-center gap-1.5">
          <span className="shrink-0 text-label text-muted-foreground">{t(($) => $.tree_chat.about)}</span>
          <Select items={scopes} value={scope} onValueChange={(value) => value && setScope(value)}>
            <SelectTrigger size="sm" aria-label={t(($) => $.tree_chat.choose_scope)} className="min-w-0 max-w-52">
              <SelectValue />
            </SelectTrigger>
            <SelectContent alignItemWithTrigger={false}>
              {scopes.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex min-w-0 max-w-full items-center gap-1.5">
          <span className="shrink-0 text-label text-muted-foreground">{t(($) => $.chat.to)}</span>
          <AgentPicker
            agents={agents}
            userId={userId ?? undefined}
            currentAgentId={agent?.id}
            // A chat stays with its agent, so another one starts a new chat.
            onSelect={(next) => next.id !== agentId && pick(null, next.id)}
            triggerRender={
              <Button
                size="sm"
                variant="outline"
                className="min-w-0 max-w-44"
                aria-label={t(($) => $.chat.change_recipient, { names: agent?.name ?? t(($) => $.chat.nobody) })}
              />
            }
            trigger={
              <>
                {agent && <ActorAvatar actorType="agent" actorId={agent.id} size="xs" profileLink={false} />}
                <span className="truncate">{agent?.name ?? t(($) => $.chat.nobody)}</span>
                <ChevronDown className="text-muted-foreground" />
              </>
            }
          />
        </div>
      </div>
      <p className="text-label text-muted-foreground">{t(($) => $.tree_chat.covers, { count: openIssues })}</p>
    </header>
  );

  // Without the projects the chosen one is unknown, and a message must not go
  // to a chat about everything instead.
  const body =
    !projectList.data && projectList.isError ? (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-body text-muted-foreground">
        <p>{t(($) => $.tree_chat.load_failed)}</p>
        <Button variant="outline" onClick={() => void projectList.refetch()}>
          {t(($) => $.page.retry)}
        </Button>
      </div>
    ) : projectList.isLoading || sessionList.isLoading ? (
      <div className="flex flex-1 items-center justify-center" role="status" aria-label={t(($) => $.tree_chat.loading)}>
        <Spinner />
      </div>
    ) : (
      <Conversation
        key={scope}
        scope={scope}
        session={session}
        sessionId={sessionId}
        agent={agent}
        focusInput={!narrow}
        onSession={pick}
      />
    );

  if (narrow) {
    return (
      <section aria-label={t(($) => $.tree_chat.label)} className="absolute inset-0 z-20 flex flex-col bg-background">
        {header}
        {body}
      </section>
    );
  }
  return (
    <section
      ref={panelRef}
      aria-label={t(($) => $.tree_chat.label)}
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
      {header}
      {body}
    </section>
  );
}

/** The chat itself, on the engine every chat uses. Mounted once per scope. */
function Conversation({
  scope,
  session,
  sessionId,
  agent,
  focusInput,
  onSession,
}: {
  scope: string;
  session: ChatSession | undefined;
  sessionId: string | null;
  agent: Agent | null;
  focusInput: boolean;
  onSession: (sessionId: string | null, agentId: string) => void;
}) {
  const { t } = useT("work");
  const wsId = useWorkspaceId();
  const qc = useQueryClient();
  const { mutateAsync: createSession } = useCreateChatSession();
  const agentId = agent?.id;

  const ensureSession = useCallback(async () => {
    if (!agentId) return null;
    const created = await createSession({
      workspaceId: wsId,
      agent_id: agentId,
      project_id: scope === WHOLE_TREE ? null : scope,
      work_tree: true,
    });
    return created.id;
  }, [agentId, createSession, scope, wsId]);

  const shown = useRef(sessionId);
  shown.current = sessionId;
  const onSendAccepted = useCallback(
    ({ sessionId: sentTo, sentFromSessionId, agentId: sentToAgent, stillInSourceWorkspace, commitInput }: SendAcceptedContext) => {
      if (sentTo !== sentFromSessionId) void refetchChatSessionsAfterCommit(qc, chatKeys.sessions(wsId));
      if (!stillInSourceWorkspace) return;
      // Whoever moved on to another chat meanwhile stays there.
      const stillHere = shown.current === sentFromSessionId;
      if (stillHere) onSession(sentTo, sentToAgent);
      commitInput?.({ clearEditor: stillHere });
    },
    [onSession, qc, wsId],
  );

  const draftKey = `work-tree:${wsId}:${scope}`;
  const conversation = useChatConversation({
    sessionId,
    agent,
    noAgent: !agent,
    draftKeyOverride: draftKey,
    editorKeyOverride: draftKey,
    ensureSession,
    onSendAccepted,
    hasUnread: session?.has_unread ?? false,
  });
  const contextItems = useChatContextItems(wsId, true);

  return (
    <ChatConversationBody
      conversation={conversation}
      showMinimap={false}
      extraFocusRequest={focusInput ? 1 : 0}
      statusBannerSlotKey="tree-chat-status-banner"
      freshContextMode="new_chat"
      onNewChat={agentId ? () => onSession(null, agentId) : undefined}
      inputContextItems={contextItems}
      emptyState={
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center-safe gap-1.5 overflow-y-auto px-6 py-8 text-center">
          <h3 className="text-body font-medium">{t(($) => $.tree_chat.empty_title)}</h3>
          <p className="max-w-sm text-label text-muted-foreground">{t(($) => $.tree_chat.empty_text)}</p>
        </div>
      }
    />
  );
}

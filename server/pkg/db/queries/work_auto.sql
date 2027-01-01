-- Work page: issues that go on without a person (see migration 1093)

-- name: ListWorkAuto :many
SELECT a.issue_id, a.root_issue_id, a.enabled_by, a.developer_id, a.reviewer_id,
       a.step, a.reason, a.fix_rounds, i.project_id,
       (SELECT count(*) FROM agent_task_queue t WHERE t.issue_id = a.issue_id AND t.created_at >= a.enabled_at)::int AS runs
FROM work_auto a
JOIN issue i ON i.id = a.issue_id AND i.workspace_id = a.workspace_id
WHERE a.workspace_id = $1 AND a.enabled
ORDER BY i.number;

-- name: GetWorkAuto :one
SELECT * FROM work_auto WHERE workspace_id = $1 AND issue_id = $2;

-- name: IsWorkAutoOn :one
SELECT EXISTS (SELECT 1 FROM work_auto WHERE workspace_id = $1 AND issue_id = $2 AND enabled)::bool AS enabled;

-- name: ListWorkAutoWorkspaces :many
SELECT DISTINCT workspace_id FROM work_auto WHERE enabled;

-- name: ListEnabledWorkAuto :many
-- In the order the work was created, so what came first gets the free place.
SELECT a.* FROM work_auto a
JOIN issue i ON i.id = a.issue_id AND i.workspace_id = a.workspace_id
WHERE a.workspace_id = $1 AND a.enabled
ORDER BY i.number;

-- name: EnableWorkAuto :exec
-- Starts over: rounds and runs count from now. Takes the workspace write fence
-- (see LockWorkspaceForDelete).
INSERT INTO work_auto (issue_id, workspace_id, root_issue_id, enabled, enabled_by, developer_id, reviewer_id)
SELECT sqlc.arg('issue_id')::uuid, sqlc.arg('workspace_id')::uuid, sqlc.arg('issue_id')::uuid, true,
       sqlc.arg('enabled_by')::uuid, sqlc.arg('developer_id')::uuid, sqlc.arg('reviewer_id')::uuid
WHERE EXISTS (SELECT 1 FROM workspace WHERE workspace.id = sqlc.arg('workspace_id')::uuid FOR KEY SHARE)
ON CONFLICT (workspace_id, issue_id) DO UPDATE SET
    root_issue_id = EXCLUDED.root_issue_id, enabled = true, enabled_by = EXCLUDED.enabled_by, enabled_at = now(),
    developer_id = EXCLUDED.developer_id, reviewer_id = EXCLUDED.reviewer_id,
    step = '', reason = '', fix_rounds = 0, acted_key = '', acted_at = NULL, wakeup_id = NULL;

-- name: DropWorkAutoParts :exec
-- The parts follow the issue above again. They get new rows on the next pass.
DELETE FROM work_auto
WHERE workspace_id = $1 AND root_issue_id = $2 AND issue_id <> $2;

-- name: DisableWorkAuto :many
-- Turns an issue off together with the parts that follow it. The issue itself
-- keeps its row, which is what keeps a part out when the issue above is on.
UPDATE work_auto SET
    enabled = false, step = '', reason = '',
    root_issue_id = CASE WHEN issue_id = sqlc.arg('issue_id')::uuid THEN issue_id ELSE root_issue_id END
WHERE workspace_id = sqlc.arg('workspace_id')
  AND (issue_id = sqlc.arg('issue_id')::uuid OR root_issue_id = sqlc.arg('issue_id')::uuid)
  AND enabled
RETURNING *;

-- name: AddWorkAutoParts :execrows
-- Parts of what runs by itself run by themselves too, one level per pass. Not
-- those an agent only proposed: a person has yet to accept them.
INSERT INTO work_auto (issue_id, workspace_id, root_issue_id, enabled, enabled_by, developer_id, reviewer_id)
SELECT i.id, a.workspace_id, a.root_issue_id, true, a.enabled_by, a.developer_id, a.reviewer_id
FROM work_auto a
JOIN issue i ON i.parent_issue_id = a.issue_id AND i.workspace_id = a.workspace_id
WHERE a.workspace_id = $1 AND a.enabled
  AND i.triage_state IS NULL
  AND NOT (i.status = 'backlog' AND i.metadata->'proposal' IS NOT DISTINCT FROM 'true'::jsonb)
ON CONFLICT (workspace_id, issue_id) DO NOTHING;

-- name: SetWorkAutoStep :execrows
UPDATE work_auto SET step = sqlc.arg('step'), reason = sqlc.arg('reason')
WHERE workspace_id = sqlc.arg('workspace_id') AND issue_id = sqlc.arg('issue_id') AND enabled AND enabled_at = sqlc.arg('enabled_at')
  AND (step, reason) IS DISTINCT FROM (sqlc.arg('step')::text, sqlc.arg('reason')::text);

-- name: ClaimWorkAutoRun :execrows
-- Writes down a run before it is asked for. Zero rows means another pass or a
-- person was faster, and nothing may start.
UPDATE work_auto SET
    step = sqlc.arg('step'), reason = '', acted_key = sqlc.arg('acted_key'), acted_at = now(),
    fix_rounds = fix_rounds + sqlc.arg('fixes')::int
WHERE workspace_id = sqlc.arg('workspace_id') AND issue_id = sqlc.arg('issue_id') AND enabled AND enabled_at = sqlc.arg('enabled_at')
  AND acted_at IS NOT DISTINCT FROM sqlc.narg('seen_acted_at')::timestamptz;

-- name: SetWorkAutoWakeup :execrows
UPDATE work_auto SET wakeup_id = sqlc.arg('wakeup_id')
WHERE workspace_id = sqlc.arg('workspace_id') AND issue_id = sqlc.arg('issue_id') AND enabled AND enabled_at = sqlc.arg('enabled_at');

-- name: ListWorkAutoTasks :many
-- The runs since the switch and any older one that is still going, newest first.
SELECT id, agent_id, status, created_at, completed_at, (created_at >= sqlc.arg('since')::timestamptz)::bool AS counted
FROM agent_task_queue
WHERE issue_id = sqlc.arg('issue_id')
  AND (created_at >= sqlc.arg('since')::timestamptz
       OR status IN ('queued', 'deferred', 'dispatched', 'running', 'waiting_local_directory'))
ORDER BY created_at DESC, id DESC;

-- name: GetWorkAutoFacts :one
SELECT
    EXISTS (SELECT 1 FROM comment c WHERE c.issue_id = i.id AND c.question IS NOT NULL
            AND c.question_answered_at IS NULL AND c.deleted_at IS NULL)::bool AS question,
    (SELECT count(*) FROM issue p WHERE p.parent_issue_id = i.id AND p.workspace_id = i.workspace_id
        AND NOT (p.status = 'backlog' AND p.metadata->'proposal' IS NOT DISTINCT FROM 'true'::jsonb))::int AS parts,
    (SELECT count(*) FROM issue p WHERE p.parent_issue_id = i.id AND p.workspace_id = i.workspace_id
        AND NOT (p.status = 'backlog' AND p.metadata->'proposal' IS NOT DISTINCT FROM 'true'::jsonb)
        AND p.status NOT IN ('done', 'cancelled')
        AND NOT EXISTS (SELECT 1 FROM issue_status s WHERE s.workspace_id = p.workspace_id AND s.key = p.status
                        AND s.category IN ('done', 'closed')))::int AS open_parts,
    issue_has_open_blockers(i.workspace_id, i.id)::bool AS blocked,
    now()::timestamptz AS now
FROM issue i
WHERE i.id = $1;

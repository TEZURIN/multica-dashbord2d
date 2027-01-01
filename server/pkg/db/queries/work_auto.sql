-- Work page: issues that go on without a person (see migration 1093)

-- name: ListWorkAuto :many
SELECT a.issue_id, a.root_issue_id, a.enabled_by, a.developer_id, a.reviewer_id,
       a.step, a.reason, a.fix_rounds, a.merges, a.merges_without_checks, i.project_id,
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
SELECT workspace_id FROM work_auto WHERE enabled
UNION
SELECT workspace_id FROM work_auto_project;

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
    step = '', reason = '', fix_rounds = 0, acted_key = '', acted_at = NULL, wakeup_id = NULL, project_id = NULL,
    merges = false, merges_without_checks = false, merges_by = NULL, merge_tried_at = NULL;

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
INSERT INTO work_auto (issue_id, workspace_id, root_issue_id, enabled, enabled_by, developer_id, reviewer_id, merges, merges_without_checks, merges_by)
SELECT i.id, a.workspace_id, a.root_issue_id, true, a.enabled_by, a.developer_id, a.reviewer_id, a.merges, a.merges_without_checks, a.merges_by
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

-- name: ListWorkAutoProjects :many
-- out_issue_ids are the issues the switch of the project does not bring in.
SELECT p.project_id, p.enabled_by, p.developer_id, p.reviewer_id, p.merges, p.merges_without_checks,
       ARRAY(SELECT a.issue_id FROM work_auto a
             JOIN issue i ON i.id = a.issue_id AND i.workspace_id = a.workspace_id
             WHERE a.workspace_id = p.workspace_id AND i.project_id = p.project_id
               AND NOT a.enabled AND a.root_issue_id = a.issue_id)::uuid[] AS out_issue_ids
FROM work_auto_project p
WHERE p.workspace_id = $1
ORDER BY p.enabled_at, p.project_id;

-- name: EnableWorkAutoProject :exec
-- Takes the project row, so it cannot outlive a project that is being deleted.
INSERT INTO work_auto_project (workspace_id, project_id, enabled_by, developer_id, reviewer_id)
SELECT p.workspace_id, p.id, sqlc.arg('enabled_by')::uuid, sqlc.arg('developer_id')::uuid, sqlc.arg('reviewer_id')::uuid
FROM project p
WHERE p.workspace_id = sqlc.arg('workspace_id') AND p.id = sqlc.arg('project_id')
FOR KEY SHARE OF p
ON CONFLICT (workspace_id, project_id) DO UPDATE SET
    enabled_by = EXCLUDED.enabled_by, enabled_at = now(),
    developer_id = EXCLUDED.developer_id, reviewer_id = EXCLUDED.reviewer_id,
    merges = false, merges_without_checks = false, merges_by = NULL;

-- name: ForgetWorkAutoOfProject :exec
-- Issues an earlier switch of the project brought in, and that are off now,
-- may join again.
DELETE FROM work_auto a
WHERE a.workspace_id = sqlc.arg('workspace_id') AND NOT a.enabled
  AND a.root_issue_id IN (SELECT r.issue_id FROM work_auto r
                          WHERE r.workspace_id = sqlc.arg('workspace_id') AND r.project_id = sqlc.arg('project_id') AND NOT r.enabled);

-- name: DisableWorkAutoProject :execrows
DELETE FROM work_auto_project WHERE workspace_id = $1 AND project_id = $2;

-- name: ListWorkAutoOfProject :many
SELECT issue_id FROM work_auto
WHERE workspace_id = $1 AND project_id = $2 AND enabled;

-- name: AddWorkAutoFromProjects :execrows
-- Issues a person started since their project was switched on: a run they
-- asked for themselves, not one an agent or a schedule caused, not an answer to
-- a comment, and not a review. That run counts. The lock makes switching the
-- project off wait, so it sees every issue that came in.
INSERT INTO work_auto (issue_id, workspace_id, root_issue_id, enabled, enabled_by, enabled_at, developer_id, reviewer_id, project_id, merges, merges_without_checks, merges_by)
SELECT i.id, p.workspace_id, i.id, true, p.enabled_by, started.at, p.developer_id, p.reviewer_id, p.project_id, p.merges, p.merges_without_checks, p.merges_by
FROM work_auto_project p
JOIN project ON project.id = p.project_id AND project.workspace_id = p.workspace_id AND project.archived_at IS NULL
JOIN issue i ON i.project_id = p.project_id AND i.workspace_id = p.workspace_id
JOIN LATERAL (
    SELECT min(t.created_at)::timestamptz AS at
    FROM agent_task_queue t
    JOIN agent ON agent.id = t.agent_id
    WHERE t.issue_id = i.id AND t.created_at >= p.enabled_at
      AND t.originator_source = 'direct_human' AND t.trigger_comment_id IS NULL
      AND agent.work_role IS DISTINCT FROM 'reviewer'
) started ON started.at IS NOT NULL
WHERE p.workspace_id = $1
  AND i.triage_state IS NULL AND i.status NOT IN ('done', 'cancelled')
  AND NOT EXISTS (SELECT 1 FROM work_auto a WHERE a.workspace_id = p.workspace_id AND a.issue_id = i.id)
FOR KEY SHARE OF p
ON CONFLICT (workspace_id, issue_id) DO NOTHING;

-- name: KeepOutOfWorkAutoProject :exec
-- A person decided about this issue, whatever the switch of its project says.
INSERT INTO work_auto (issue_id, workspace_id, root_issue_id, enabled, enabled_by, developer_id, reviewer_id)
SELECT i.id, i.workspace_id, i.id, false, p.enabled_by, p.developer_id, p.reviewer_id
FROM issue i
JOIN work_auto_project p ON p.workspace_id = i.workspace_id AND p.project_id = i.project_id
WHERE i.workspace_id = sqlc.arg('workspace_id') AND i.id = sqlc.arg('issue_id')
ON CONFLICT (workspace_id, issue_id) DO UPDATE SET project_id = NULL;

-- name: SetWorkAutoMerges :execrows
-- For an issue that is on and the parts that follow it.
UPDATE work_auto SET merges = sqlc.arg('merges'), merges_without_checks = sqlc.arg('merges_without_checks'),
    merges_by = sqlc.arg('merges_by')::uuid, merge_tried_at = NULL
WHERE workspace_id = sqlc.arg('workspace_id') AND enabled
  AND (issue_id = sqlc.arg('issue_id')::uuid OR root_issue_id = sqlc.arg('issue_id')::uuid);

-- name: SetWorkAutoProjectMerges :execrows
UPDATE work_auto_project SET merges = sqlc.arg('merges'), merges_without_checks = sqlc.arg('merges_without_checks'),
    merges_by = sqlc.arg('merges_by')::uuid
WHERE workspace_id = sqlc.arg('workspace_id') AND project_id = sqlc.arg('project_id');

-- name: ClaimWorkAutoMerge :execrows
-- Zero rows means another pass was faster, or a person switched it off.
UPDATE work_auto SET step = sqlc.arg('step'), reason = '', merge_tried_at = now()
WHERE workspace_id = sqlc.arg('workspace_id') AND issue_id = sqlc.arg('issue_id') AND enabled AND merges
  AND enabled_at = sqlc.arg('enabled_at')
  AND merge_tried_at IS NOT DISTINCT FROM sqlc.narg('seen_tried_at')::timestamptz;

-- name: GetWorkAutoMerges :one
-- Asked once more right before the merge.
SELECT merges, merges_without_checks FROM work_auto
WHERE workspace_id = $1 AND issue_id = $2 AND enabled;

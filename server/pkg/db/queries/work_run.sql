-- Results a person opened on their own computer from the Work page. Every query
-- a person's request reaches names user_id: a result is theirs alone.

-- name: ListWorkRuns :many
-- Without the picture itself, which has a route of its own.
WITH RECURSIVE inside(root_id, pull_request_id) AS (
    SELECT wr.pull_request_id, wr.pull_request_id FROM work_run wr
    WHERE wr.workspace_id = $1 AND wr.user_id = $2 AND wr.pull_request_id IS NOT NULL
    UNION
    SELECT inside.root_id, src.pull_request_id FROM inside
    JOIN shared_pull_request s ON s.workspace_id = $1 AND s.pull_request_id = inside.pull_request_id
    JOIN shared_pull_request_source src ON src.workspace_id = s.workspace_id AND src.shared_id = s.id
)
SELECT r.id, r.pull_request_id, r.repo_tag_id, r.runtime_id, r.daemon_id, r.repo_url, r.branch, r.head_sha,
       r.status, r.reason, r.detail, r.plan, r.url, r.picture_at, r.expires_at, r.created_at, r.updated_at,
       COALESCE(rt.status = 'online', false)::bool AS computer_online,
       COALESCE(NULLIF(rt.custom_name, ''), NULLIF(rt.device_info, ''), rt.name, '')::text AS computer_name,
       COALESCE(COALESCE(pr.head_sha, tag.commit_sha) <> r.head_sha, false)::bool AS outdated
FROM work_run r
LEFT JOIN github_pull_request pr ON pr.id = r.pull_request_id AND pr.workspace_id = r.workspace_id
LEFT JOIN work_repo_tag tag ON tag.id = r.repo_tag_id AND tag.workspace_id = r.workspace_id
LEFT JOIN agent_runtime rt ON rt.id = r.runtime_id AND rt.workspace_id = r.workspace_id
WHERE r.workspace_id = $1 AND r.user_id = $2
  AND (pr.id IS NOT NULL AND EXISTS (
    SELECT 1 FROM inside
    JOIN issue_pull_request ipr ON ipr.pull_request_id = inside.pull_request_id
    JOIN issue i ON i.id = ipr.issue_id AND i.workspace_id = r.workspace_id
    WHERE inside.root_id = r.pull_request_id AND (i.project_id IS NULL OR sqlc.narg('hidden_project_ids')::uuid[] IS NULL
       OR NOT (i.project_id = ANY(sqlc.narg('hidden_project_ids')::uuid[])))
  ) OR tag.id IS NOT NULL AND EXISTS (
    -- Whoever can see one issue with work in the repository may know its tags.
    SELECT 1 FROM github_pull_request own
    JOIN issue_pull_request ipr ON ipr.pull_request_id = own.id
    JOIN issue i ON i.id = ipr.issue_id AND i.workspace_id = r.workspace_id
    WHERE own.workspace_id = r.workspace_id AND own.repo_owner = tag.repo_owner AND own.repo_name = tag.repo_name
      AND (i.project_id IS NULL OR sqlc.narg('hidden_project_ids')::uuid[] IS NULL
       OR NOT (i.project_id = ANY(sqlc.narg('hidden_project_ids')::uuid[])))
  ))
ORDER BY r.created_at DESC
LIMIT 100;

-- name: GetWorkRun :one
SELECT * FROM work_run
WHERE workspace_id = $1 AND id = $2 AND user_id = $3;

-- name: ListLiveWorkRunsOf :many
-- What this person has open for one pull request or one release.
SELECT id, runtime_id FROM work_run
WHERE workspace_id = $1 AND user_id = $2 AND COALESCE(pull_request_id, repo_tag_id) = sqlc.arg('target_id')::uuid
  AND status NOT IN ('stopped', 'failed');

-- name: DeleteEndedWorkRunsOf :exec
-- Opening again replaces the last result of the same pull request or release.
DELETE FROM work_run
WHERE workspace_id = $1 AND user_id = $2 AND COALESCE(pull_request_id, repo_tag_id) = sqlc.arg('target_id')::uuid
  AND status IN ('stopped', 'failed');

-- name: CreateWorkRun :one
INSERT INTO work_run (
    workspace_id, id, user_id, pull_request_id, repo_tag_id, runtime_id, daemon_id, repo_url, branch, head_sha, app_origin, reason
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'queued')
RETURNING *;

-- name: ReportWorkRun :one
-- What the daemon says about a run. An ended run stays ended: a report that
-- was on its way when the run ended changes nothing. The plan and the picture
-- are only sent when there is a new one.
UPDATE work_run SET
    status = sqlc.arg('status'),
    reason = sqlc.arg('reason'),
    detail = sqlc.arg('detail'),
    plan = COALESCE(sqlc.narg('plan'), plan),
    url = sqlc.arg('url'),
    picture = COALESCE(sqlc.narg('picture')::bytea, picture),
    picture_at = CASE WHEN sqlc.narg('picture')::bytea IS NULL THEN picture_at ELSE now() END,
    expires_at = sqlc.narg('expires_at'),
    updated_at = now()
WHERE workspace_id = sqlc.arg('workspace_id') AND id = sqlc.arg('id') AND runtime_id = sqlc.arg('runtime_id')
  AND status NOT IN ('stopped', 'failed')
RETURNING *;

-- name: EndWorkRun :exec
-- For a run whose computer cannot answer for it any more.
UPDATE work_run SET status = 'stopped', reason = $3, url = '', updated_at = now()
WHERE workspace_id = $1 AND id = $2 AND status NOT IN ('stopped', 'failed');

-- name: QueueWorkRunStart :one
-- 'queued' lasts until the daemon says something, so a start nobody answered
-- can be told from a slow one. Only the first of two clicks finds 'ready'.
UPDATE work_run SET status = 'starting', reason = 'queued', updated_at = now()
WHERE workspace_id = $1 AND id = $2 AND status = 'ready'
RETURNING *;

-- name: CreateWorkRunCommand :one
INSERT INTO work_run_command (workspace_id, id, run_id, runtime_id, action, payload)
VALUES ($1, $2, $3, $4, $5, $6)
RETURNING *;

-- name: ClaimWorkRunCommands :many
-- A command nobody claimed in time was already shown as unanswered, so it is
-- never carried out late.
UPDATE work_run_command SET status = 'claimed', claimed_at = now()
WHERE (workspace_id, id) IN (
    SELECT c.workspace_id, c.id FROM work_run_command c
    WHERE c.workspace_id = sqlc.arg('workspace_id') AND c.runtime_id = sqlc.arg('runtime_id')
      AND (c.action = 'stop' OR EXISTS (
          SELECT 1 FROM work_run r
          JOIN agent_runtime a ON a.workspace_id = r.workspace_id AND a.id = r.runtime_id
          WHERE r.workspace_id = c.workspace_id AND r.id = c.run_id AND r.runtime_id = c.runtime_id
            AND a.owner_id = r.user_id AND a.daemon_id = r.daemon_id
            AND r.status NOT IN ('failed', 'stopped')
      ))
      AND c.status = 'pending' AND c.created_at > sqlc.arg('pending_after')::timestamptz
    ORDER BY c.created_at
    LIMIT 20
    FOR UPDATE SKIP LOCKED
)
RETURNING *;

-- name: CompleteWorkRunCommand :one
UPDATE work_run_command SET status = $4, error = $5, output = $6
WHERE workspace_id = $1 AND id = $2 AND runtime_id = $3 AND status = 'claimed'
RETURNING *;

-- name: GetWorkRunCommand :one
SELECT * FROM work_run_command
WHERE workspace_id = $1 AND run_id = $2 AND id = $3;

-- name: DeleteWorkRunCommandsBefore :execrows
DELETE FROM work_run_command WHERE created_at < $1;

-- name: GetWorkRunConsent :one
SELECT * FROM work_run_consent
WHERE workspace_id = $1 AND user_id = $2 AND daemon_id = $3 AND repo_url = $4;

-- name: SetWorkRunConsent :exec
INSERT INTO work_run_consent (workspace_id, user_id, daemon_id, repo_url, install, start, scripts_hash)
VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT (workspace_id, user_id, daemon_id, repo_url) DO UPDATE SET
    install = EXCLUDED.install, start = EXCLUDED.start, scripts_hash = EXCLUDED.scripts_hash, agreed_at = now();

-- name: ListOwnComputers :many
-- The runtimes this person's own daemons registered here, the ones that can
-- take a command first. A computer has one per agent; any of them reaches it.
SELECT id, daemon_id, name, custom_name, device_info, status, metadata, last_seen_at
FROM agent_runtime
WHERE workspace_id = $1 AND owner_id = $2 AND runtime_mode = 'local'
  AND provider <> 'qoder_cloud' AND COALESCE(daemon_id, '') <> ''
ORDER BY daemon_id, (status = 'online') DESC, last_seen_at DESC NULLS LAST, id;

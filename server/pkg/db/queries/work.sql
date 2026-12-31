-- =====================
-- Work page: releases
-- =====================

-- name: ListWorkReleases :many
-- Newest first. released_by_name is empty once that person left.
SELECT r.name, r.released_by, r.released_at, r.collects_since,
       COALESCE(u.name, '')::text AS released_by_name
FROM work_release r
LEFT JOIN member m ON m.user_id = r.released_by AND m.workspace_id = r.workspace_id
LEFT JOIN "user" u ON u.id = m.user_id
WHERE r.workspace_id = $1
ORDER BY r.released_at DESC, r.name DESC
LIMIT $2;

-- name: GetWorkReleaseStart :one
-- Where collecting began: fixed by the first release, NULL before it.
SELECT MIN(collects_since)::timestamptz AS collects_since
FROM work_release
WHERE workspace_id = $1
HAVING COUNT(*) > 0;

-- name: ListReleasedWork :many
-- What is in the named releases, one row per pull request and linked issue.
-- A pull request whose issue was deleted since keeps its row without an issue.
WITH pulls AS (
    SELECT w.release_name, w.provider, pr.id, pr.repo_owner, pr.repo_name,
           pr.pr_number, pr.title, pr.html_url, pr.merged_at, ipr.issue_id
    FROM work_release_item w
    JOIN github_pull_request pr ON pr.id = w.pull_request_id
    LEFT JOIN issue_pull_request ipr ON ipr.pull_request_id = pr.id
    WHERE w.workspace_id = sqlc.arg('workspace_id')
      AND w.provider = 'github'
      AND w.release_name = ANY(sqlc.arg('names')::text[])
    UNION ALL
    SELECT w.release_name, w.provider, pr.id, pr.repo_owner, pr.repo_name,
           pr.pr_number, pr.title, pr.html_url, pr.merged_at, ipr.issue_id
    FROM work_release_item w
    JOIN vcs_pull_request pr ON pr.id = w.pull_request_id
    LEFT JOIN issue_vcs_pull_request ipr ON ipr.pull_request_id = pr.id
    WHERE w.workspace_id = sqlc.arg('workspace_id')
      AND w.provider <> 'github'
      AND w.release_name = ANY(sqlc.arg('names')::text[])
)
SELECT p.release_name, p.provider, p.id, p.repo_owner, p.repo_name,
       p.pr_number, p.title, p.html_url, p.merged_at,
       i.id AS issue_id, i.number AS issue_number, i.title AS issue_title,
       i.project_id AS issue_project_id
FROM pulls p
LEFT JOIN issue i ON i.id = p.issue_id AND i.workspace_id = sqlc.arg('workspace_id')
ORDER BY p.merged_at DESC, p.id, i.number;

-- name: ListUnreleasedWork :many
-- Merged pull requests of issues that no release has yet, one row per pull
-- request and linked issue. One that was merged into the branch of another
-- open pull request has not reached the main line, so it waits for that one.
WITH pulls AS (
    SELECT 'github'::text AS provider, pr.id, pr.repo_owner, pr.repo_name,
           pr.pr_number, pr.title, pr.html_url, pr.merged_at, ipr.issue_id
    FROM github_pull_request pr
    JOIN issue_pull_request ipr ON ipr.pull_request_id = pr.id
    WHERE pr.workspace_id = sqlc.arg('workspace_id')
      AND pr.state = 'merged'
      AND pr.merged_at >= sqlc.arg('since')::timestamptz
      AND NOT EXISTS (
          SELECT 1 FROM github_pull_request onto
          WHERE onto.workspace_id = pr.workspace_id
            AND onto.repo_owner = pr.repo_owner
            AND onto.repo_name = pr.repo_name
            AND onto.branch = pr.base_ref
            AND onto.state IN ('open', 'draft')
      )
    UNION ALL
    SELECT pr.provider, pr.id, pr.repo_owner, pr.repo_name,
           pr.pr_number, pr.title, pr.html_url, pr.merged_at, ipr.issue_id
    FROM vcs_pull_request pr
    JOIN issue_vcs_pull_request ipr ON ipr.pull_request_id = pr.id
    WHERE pr.workspace_id = sqlc.arg('workspace_id')
      AND pr.state = 'merged'
      AND pr.merged_at >= sqlc.arg('since')::timestamptz
)
SELECT p.provider, p.id, p.repo_owner, p.repo_name,
       p.pr_number, p.title, p.html_url, p.merged_at,
       i.id AS issue_id, i.number AS issue_number, i.title AS issue_title,
       i.project_id AS issue_project_id
FROM pulls p
JOIN issue i ON i.id = p.issue_id AND i.workspace_id = sqlc.arg('workspace_id')
WHERE NOT EXISTS (
    SELECT 1 FROM work_release_item w
    WHERE w.workspace_id = sqlc.arg('workspace_id') AND w.pull_request_id = p.id
)
ORDER BY p.merged_at DESC, p.id, i.number;

-- name: CreateWorkRelease :execrows
-- Takes the workspace write fence (see LockWorkspaceForDelete). Zero rows
-- means the workspace is gone; a used name is a unique violation.
INSERT INTO work_release (workspace_id, name, released_by, collects_since)
SELECT sqlc.arg('workspace_id')::uuid, sqlc.arg('name')::text, sqlc.arg('released_by')::uuid, sqlc.arg('collects_since')::timestamptz
WHERE EXISTS (SELECT 1 FROM workspace WHERE workspace.id = sqlc.arg('workspace_id')::uuid FOR KEY SHARE);

-- name: AddWorkReleaseItems :exec
INSERT INTO work_release_item (workspace_id, pull_request_id, provider, release_name)
SELECT sqlc.arg('workspace_id')::uuid, items.id, items.provider, sqlc.arg('release_name')::text
FROM (
    SELECT unnest(sqlc.arg('pull_request_ids')::uuid[]) AS id,
           unnest(sqlc.arg('providers')::text[]) AS provider
) AS items;

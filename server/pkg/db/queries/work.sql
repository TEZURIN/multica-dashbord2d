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

-- name: ListWorkRepoTags :many
-- Newest first.
SELECT * FROM work_repo_tag
WHERE workspace_id = $1
ORDER BY tagged_at DESC, repo_owner, repo_name, name DESC;

-- name: ListTaggedWork :many
-- What Multica knows of the pull requests in the version tags, one row per tag,
-- pull request and linked issue. One without an issue keeps its row.
SELECT t.id AS tag_id, pr.id, pr.repo_owner, pr.repo_name,
       pr.pr_number, pr.title, pr.html_url, pr.merged_at,
       i.id AS issue_id, i.number AS issue_number, i.title AS issue_title,
       i.project_id AS issue_project_id
FROM work_repo_tag t
JOIN github_pull_request pr ON pr.workspace_id = t.workspace_id
    AND pr.repo_owner = t.repo_owner
    AND pr.repo_name = t.repo_name
    AND pr.pr_number = ANY(t.pull_request_numbers)
LEFT JOIN issue_pull_request ipr ON ipr.pull_request_id = pr.id
LEFT JOIN issue i ON i.id = ipr.issue_id AND i.workspace_id = t.workspace_id
WHERE t.workspace_id = $1
ORDER BY pr.merged_at DESC, pr.id, i.number;

-- name: ListWorkRepoProjects :many
-- The projects whose issues have pull requests in each repository with tags:
-- whoever can see one of them may know the repository.
SELECT DISTINCT pr.repo_owner, pr.repo_name, i.project_id
FROM github_pull_request pr
JOIN issue_pull_request ipr ON ipr.pull_request_id = pr.id
JOIN issue i ON i.id = ipr.issue_id AND i.workspace_id = pr.workspace_id
WHERE pr.workspace_id = $1
  AND EXISTS (
      SELECT 1 FROM work_repo_tag t
      WHERE t.workspace_id = pr.workspace_id
        AND t.repo_owner = pr.repo_owner
        AND t.repo_name = pr.repo_name
  );

-- name: ListWorkIssuePlaces :many
-- Where issues stand among others: their stage, and the issue they are a part of.
SELECT i.id, i.stage, p.id AS parent_id, p.number AS parent_number, p.title AS parent_title,
       p.project_id AS parent_project_id
FROM issue i
LEFT JOIN issue p ON p.id = i.parent_issue_id AND p.workspace_id = i.workspace_id
WHERE i.workspace_id = sqlc.arg('workspace_id') AND i.id = ANY(sqlc.arg('ids')::uuid[]);

-- name: ListLocalGitHubReposForOwner :many
-- The repositories without a GitHub App in which this member linked a pull
-- request to an issue. Only their own computer reads the tags of those.
SELECT DISTINCT pr.repo_owner, pr.repo_name
FROM github_pull_request pr
JOIN issue_pull_request ipr ON ipr.pull_request_id = pr.id
WHERE pr.workspace_id = sqlc.arg('workspace_id')
  AND pr.installation_id = 0
  AND ipr.linked_by_id = sqlc.arg('owner_id')::uuid
ORDER BY pr.repo_owner, pr.repo_name
LIMIT sqlc.arg('max_rows');

-- name: UpsertWorkRepoTag :execrows
-- Takes the workspace write fence (see LockWorkspaceForDelete). Zero rows
-- means the workspace is gone.
INSERT INTO work_repo_tag (workspace_id, repo_owner, repo_name, name, commit_sha, tagged_at, previous, contents_known, pull_request_numbers)
SELECT sqlc.arg('workspace_id')::uuid, sqlc.arg('repo_owner')::text, sqlc.arg('repo_name')::text, sqlc.arg('name')::text,
       sqlc.arg('commit_sha')::text, sqlc.arg('tagged_at')::timestamptz, sqlc.arg('previous')::text,
       sqlc.arg('contents_known')::boolean, sqlc.arg('pull_request_numbers')::integer[]
WHERE EXISTS (SELECT 1 FROM workspace WHERE workspace.id = sqlc.arg('workspace_id')::uuid FOR KEY SHARE)
ON CONFLICT (workspace_id, repo_owner, repo_name, name) DO UPDATE SET
    commit_sha = EXCLUDED.commit_sha,
    tagged_at = EXCLUDED.tagged_at,
    previous = EXCLUDED.previous,
    contents_known = EXCLUDED.contents_known,
    pull_request_numbers = EXCLUDED.pull_request_numbers;

-- name: DeleteWorkRepoTagsExcept :exec
DELETE FROM work_repo_tag
WHERE workspace_id = sqlc.arg('workspace_id')
  AND repo_owner = sqlc.arg('repo_owner')
  AND repo_name = sqlc.arg('repo_name')
  AND NOT name = ANY(sqlc.arg('names')::text[]);

-- =====================
-- Work page: shared pull requests
-- =====================

-- name: ListSharedPullRequests :many
-- The open ones, and those merged since the given time.
SELECT s.id, s.pull_request_id::uuid AS pull_request_id, s.created_at, pr.base_ref
FROM shared_pull_request s
JOIN github_pull_request pr ON pr.id = s.pull_request_id AND pr.workspace_id = s.workspace_id
WHERE s.workspace_id = sqlc.arg('workspace_id')
  AND (pr.state IN ('open', 'draft') OR (pr.state = 'merged' AND pr.merged_at >= sqlc.arg('merged_since')::timestamptz))
ORDER BY s.created_at, s.id;

-- name: GetSharedPullRequest :one
SELECT s.id, s.pull_request_id, s.created_at
FROM shared_pull_request s
WHERE s.workspace_id = $1 AND s.id = $2;

-- name: ListSharedPullRequestSources :many
-- Every source in the workspace, one row per linked issue. A source that is a
-- shared pull request itself has no issue of its own.
SELECT src.shared_id, src.head_sha AS combined_sha, s.pull_request_id AS shared_pull_request_id,
       pr.id, pr.pr_number, pr.title, pr.state, pr.html_url, pr.head_sha,
       i.id AS issue_id, i.project_id AS issue_project_id
FROM shared_pull_request_source src
JOIN shared_pull_request s ON s.workspace_id = src.workspace_id AND s.id = src.shared_id
JOIN github_pull_request pr ON pr.id = src.pull_request_id AND pr.workspace_id = src.workspace_id
LEFT JOIN issue_pull_request ipr ON ipr.pull_request_id = pr.id
LEFT JOIN issue i ON i.id = ipr.issue_id AND i.workspace_id = src.workspace_id
WHERE src.workspace_id = $1
ORDER BY pr.pr_number, pr.id, i.number;

-- name: ListWorkPullRequestIssueIDs :many
-- The issues a pull request delivers: its own, and for a shared one those of
-- everything combined in it, to any depth.
WITH RECURSIVE inside(pull_request_id) AS (
    SELECT sqlc.arg('pull_request_id')::uuid
    UNION
    SELECT src.pull_request_id
    FROM inside
    JOIN shared_pull_request s ON s.pull_request_id = inside.pull_request_id AND s.workspace_id = sqlc.arg('workspace_id')
    JOIN shared_pull_request_source src ON src.workspace_id = s.workspace_id AND src.shared_id = s.id
)
SELECT DISTINCT ipr.issue_id
FROM inside
JOIN issue_pull_request ipr ON ipr.pull_request_id = inside.pull_request_id
ORDER BY ipr.issue_id;

-- name: GetOpenSharedPullRequestOf :one
-- The open shared pull request this one is part of, if any.
SELECT pr.pr_number
FROM shared_pull_request_source src
JOIN shared_pull_request s ON s.workspace_id = src.workspace_id AND s.id = src.shared_id
JOIN github_pull_request pr ON pr.id = s.pull_request_id
WHERE src.workspace_id = $1 AND src.pull_request_id = $2 AND pr.state IN ('open', 'draft');

-- name: ReleaseSharedPullRequestSources :exec
-- Frees sources of shared pull requests that are over: closed on GitHub, never
-- opened because the server stopped on the way, or merged there in a way that
-- left the source open.
DELETE FROM shared_pull_request_source src
USING shared_pull_request s
LEFT JOIN github_pull_request pr ON pr.id = s.pull_request_id
WHERE src.workspace_id = $1
  AND s.workspace_id = src.workspace_id
  AND s.id = src.shared_id
  AND CASE WHEN s.pull_request_id IS NULL THEN s.created_at < now() - INTERVAL '10 minutes'
           ELSE COALESCE(pr.state, 'closed') NOT IN ('open', 'draft') END
  AND NOT EXISTS (
      SELECT 1 FROM github_pull_request own
      WHERE own.id = src.pull_request_id AND own.state = 'merged'
  );

-- name: CreateSharedPullRequest :execrows
-- Takes the workspace write fence (see LockWorkspaceForDelete). Zero rows
-- means the workspace is gone.
INSERT INTO shared_pull_request (workspace_id, id, created_by)
SELECT sqlc.arg('workspace_id')::uuid, sqlc.arg('id')::uuid, sqlc.arg('created_by')::uuid
WHERE EXISTS (SELECT 1 FROM workspace WHERE workspace.id = sqlc.arg('workspace_id')::uuid FOR KEY SHARE);

-- name: AddSharedPullRequestSources :exec
INSERT INTO shared_pull_request_source (workspace_id, pull_request_id, shared_id, head_sha)
SELECT sqlc.arg('workspace_id')::uuid, items.id, sqlc.arg('shared_id')::uuid, items.head_sha
FROM (
    SELECT unnest(sqlc.arg('pull_request_ids')::uuid[]) AS id,
           unnest(sqlc.arg('head_shas')::text[]) AS head_sha
) AS items;

-- name: SetSharedPullRequestOpened :exec
UPDATE shared_pull_request SET pull_request_id = $3
WHERE workspace_id = $1 AND id = $2;

-- name: SetSharedPullRequestSourceHead :exec
UPDATE shared_pull_request_source SET head_sha = $4
WHERE workspace_id = $1 AND shared_id = $2 AND pull_request_id = $3;

-- name: DeleteSharedPullRequest :exec
WITH sources AS (
    DELETE FROM shared_pull_request_source src
    WHERE src.workspace_id = sqlc.arg('workspace_id') AND src.shared_id = sqlc.arg('shared_id')
)
DELETE FROM shared_pull_request s
WHERE s.workspace_id = sqlc.arg('workspace_id') AND s.id = sqlc.arg('shared_id');

-- name: ListWorkClashCandidates :many
-- Open pull requests that go into their base on their own: linked to an issue
-- or shared, and not inside an open shared one. One row per linked issue.
SELECT pr.id, pr.installation_id, pr.repo_owner, pr.repo_name, pr.pr_number, pr.head_sha,
       COALESCE(pr.base_ref, '')::text AS base_ref,
       i.id AS issue_id, i.project_id AS issue_project_id,
       EXISTS (
           SELECT 1 FROM shared_pull_request s
           WHERE s.workspace_id = pr.workspace_id AND s.pull_request_id = pr.id
       )::bool AS is_shared,
       EXISTS (
           SELECT 1 FROM github_installation gi
           WHERE gi.workspace_id = pr.workspace_id AND gi.installation_id = pr.installation_id
       )::bool AS connected
FROM github_pull_request pr
LEFT JOIN issue_pull_request ipr ON ipr.pull_request_id = pr.id
LEFT JOIN issue i ON i.id = ipr.issue_id AND i.workspace_id = pr.workspace_id
WHERE pr.workspace_id = $1
  AND pr.state IN ('open', 'draft')
  AND NOT EXISTS (
      SELECT 1
      FROM shared_pull_request_source src
      JOIN shared_pull_request s ON s.workspace_id = src.workspace_id AND s.id = src.shared_id
      JOIN github_pull_request whole ON whole.id = s.pull_request_id
      WHERE src.workspace_id = pr.workspace_id AND src.pull_request_id = pr.id AND whole.state IN ('open', 'draft')
  )
ORDER BY pr.pr_updated_at DESC, pr.id;

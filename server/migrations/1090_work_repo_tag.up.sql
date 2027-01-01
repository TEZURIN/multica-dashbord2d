-- Version tags of the repositories whose pull requests reach Multica without a
-- GitHub App, as the computer of a member who is signed in to GitHub reads
-- them. The Work page shows them as releases.
--
-- pull_request_numbers are the merged pull requests between this tag and the
-- one before it (previous, empty for the first). contents_known is false when
-- that could not be read, and the list is empty then: unknown, not nothing.
--
-- The primary key leads with workspace_id, which is what workspace deletion
-- removes these rows by. No foreign keys (repo rule).
CREATE TABLE IF NOT EXISTS work_repo_tag (
    workspace_id         UUID NOT NULL,
    repo_owner           TEXT NOT NULL,
    repo_name            TEXT NOT NULL,
    name                 TEXT NOT NULL,
    id                   UUID NOT NULL DEFAULT gen_random_uuid(),
    commit_sha           TEXT NOT NULL,
    tagged_at            TIMESTAMPTZ NOT NULL,
    previous             TEXT NOT NULL DEFAULT '',
    contents_known       BOOLEAN NOT NULL,
    pull_request_numbers INTEGER[] NOT NULL DEFAULT '{}',
    PRIMARY KEY (workspace_id, repo_owner, repo_name, name)
);

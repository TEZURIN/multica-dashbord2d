-- A result can be a release too: repo_tag_id names the version tag
-- (work_repo_tag.id) whose commit runs, and pull_request_id is empty then.
ALTER TABLE work_run
    ADD COLUMN IF NOT EXISTS repo_tag_id UUID,
    ALTER COLUMN pull_request_id DROP NOT NULL;

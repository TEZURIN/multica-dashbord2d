DELETE FROM work_run WHERE pull_request_id IS NULL;
ALTER TABLE work_run
    DROP COLUMN IF EXISTS repo_tag_id,
    ALTER COLUMN pull_request_id SET NOT NULL;

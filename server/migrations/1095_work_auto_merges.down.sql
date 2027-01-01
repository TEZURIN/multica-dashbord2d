ALTER TABLE IF EXISTS work_auto_project
    DROP COLUMN IF EXISTS merges_by,
    DROP COLUMN IF EXISTS merges_without_checks,
    DROP COLUMN IF EXISTS merges;

ALTER TABLE IF EXISTS work_auto
    DROP COLUMN IF EXISTS merge_tried_at,
    DROP COLUMN IF EXISTS merges_by,
    DROP COLUMN IF EXISTS merges_without_checks,
    DROP COLUMN IF EXISTS merges;

-- Work without a person may merge too, when a person says so separately.
-- merges_without_checks allows it for a repository that runs no checks.
-- merges_by is who said so: their rights on GitHub count, not those of whoever
-- switched the rest on. merge_tried_at is when GitHub was last asked to, which spaces out attempts
-- and keeps two servers from merging at once.
ALTER TABLE work_auto
    ADD COLUMN IF NOT EXISTS merges BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS merges_without_checks BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS merges_by UUID,
    ADD COLUMN IF NOT EXISTS merge_tried_at TIMESTAMPTZ;

ALTER TABLE work_auto_project
    ADD COLUMN IF NOT EXISTS merges BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS merges_without_checks BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS merges_by UUID;

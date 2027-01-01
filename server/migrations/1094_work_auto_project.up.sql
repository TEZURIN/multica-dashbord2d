-- Projects whose issues go on without a person (see migration 1093). A row
-- means the switch is on. An issue joins when a person starts work on it after
-- enabled_at, and gets a row of its own in work_auto.
--
-- work_auto.project_id says which switch brought an issue in. It is NULL when a
-- person decided about the issue itself, and that decision wins. No foreign
-- keys (repo rule).
CREATE TABLE IF NOT EXISTS work_auto_project (
    workspace_id  UUID NOT NULL,
    project_id    UUID NOT NULL,
    enabled_by    UUID NOT NULL,
    enabled_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    developer_id  UUID NOT NULL,
    reviewer_id   UUID NOT NULL,
    PRIMARY KEY (workspace_id, project_id)
);

ALTER TABLE work_auto ADD COLUMN IF NOT EXISTS project_id UUID;

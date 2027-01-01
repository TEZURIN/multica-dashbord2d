-- Issues of the Work page that go on without a person: agents take every step
-- up to the merge, which stays with a person. The row is the whole state, so a
-- restart of the server loses nothing and starts nothing twice.
--
-- root_issue_id is the issue a person switched, or the nearest one above it;
-- the parts of a big issue get rows of their own from it. A part a person
-- switched is its own root, so the switch above leaves it alone.
--
-- step says what happens next and reason why it waits. acted_key and acted_at
-- name the last run asked for, wakeup_id the rule that starts it. Values are
-- checked by the API, not constraints.
--
-- The primary key leads with workspace_id, which is what workspace deletion
-- removes these rows by. No foreign keys (repo rule).
CREATE TABLE IF NOT EXISTS work_auto (
    workspace_id  UUID NOT NULL,
    issue_id      UUID NOT NULL,
    root_issue_id UUID NOT NULL,
    enabled       BOOLEAN NOT NULL,
    enabled_by    UUID NOT NULL,
    enabled_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    developer_id  UUID NOT NULL,
    reviewer_id   UUID NOT NULL,
    step          TEXT NOT NULL DEFAULT '',
    reason        TEXT NOT NULL DEFAULT '',
    fix_rounds    INTEGER NOT NULL DEFAULT 0,
    acted_key     TEXT NOT NULL DEFAULT '',
    acted_at      TIMESTAMPTZ,
    wakeup_id     UUID,
    PRIMARY KEY (workspace_id, issue_id)
);

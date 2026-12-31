-- Shared pull requests of the Work page: several open pull requests combined
-- into one that GitHub can check and merge as a whole.
--
-- shared_pull_request is one that Multica opened. pull_request_id is its
-- github_pull_request row, NULL while GitHub is still being asked.
-- shared_pull_request_source names what it was made from, and the commit of
-- each source it holds. A source may be a shared pull request itself.
--
-- The primary key of the sources is the guard: a pull request is in one shared
-- pull request at a time, so a second click cannot combine it again. Splitting
-- deletes the rows; the pull requests and branches on GitHub stay. Both keys
-- lead with workspace_id, which is what workspace deletion removes these rows
-- by. No foreign keys (repo rule).
CREATE TABLE IF NOT EXISTS shared_pull_request (
    workspace_id    UUID NOT NULL,
    id              UUID NOT NULL,
    pull_request_id UUID,
    created_by      UUID NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS shared_pull_request_source (
    workspace_id    UUID NOT NULL,
    pull_request_id UUID NOT NULL,
    shared_id       UUID NOT NULL,
    head_sha        TEXT NOT NULL,
    PRIMARY KEY (workspace_id, pull_request_id)
);

-- Releases of the Work page. A release is a record a person makes in Multica:
-- its name, who made it, and the merged pull requests in it. It starts no
-- workflow and creates no tag.
--
-- What goes into the next release is not stored. It is every merged pull
-- request since collects_since of the first release that is in no release yet.
--
-- The primary keys do the guarding: a name is used once per workspace, and a
-- pull request is released once, so a second click cannot release it again.
-- pull_request_id is a github_pull_request id when provider is 'github' and a
-- vcs_pull_request id otherwise. Both keys lead with workspace_id, which is
-- what workspace deletion removes these rows by. No foreign keys (repo rule).
CREATE TABLE IF NOT EXISTS work_release (
    workspace_id   UUID NOT NULL,
    name           TEXT NOT NULL,
    released_by    UUID NOT NULL,
    released_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    collects_since TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (workspace_id, name)
);

CREATE TABLE IF NOT EXISTS work_release_item (
    workspace_id    UUID NOT NULL,
    pull_request_id UUID NOT NULL,
    provider        TEXT NOT NULL,
    release_name    TEXT NOT NULL,
    PRIMARY KEY (workspace_id, pull_request_id)
);

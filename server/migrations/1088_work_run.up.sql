-- "Open" on the Work page: a person runs the branch of a pull request on their
-- own computer and looks at the result.
--
-- work_run is one such result. It belongs to user_id alone: nobody else in the
-- workspace can see it, because its address leads to that person's computer.
-- runtime_id is a runtime they own on that computer (daemon_id). plan is what
-- the daemon found to run, picture a small JPEG of the running result.
--
-- work_run_command is what the person clicked, for the daemon to claim. output
-- holds a link or a log for a short time; old rows are deleted.
--
-- work_run_consent is what the person agreed to run, per computer and
-- repository. Another command, or other scripts behind it, ask again.
--
-- The primary keys lead with workspace_id, which is what workspace deletion
-- removes these rows by, and the unique ones with user_id, for the deletion of
-- an account. No foreign keys (repo rule).
CREATE TABLE IF NOT EXISTS work_run (
    workspace_id    UUID NOT NULL,
    id              UUID NOT NULL,
    user_id         UUID NOT NULL,
    pull_request_id UUID NOT NULL,
    runtime_id      UUID NOT NULL,
    daemon_id       TEXT NOT NULL,
    repo_url        TEXT NOT NULL,
    branch          TEXT NOT NULL,
    head_sha        TEXT NOT NULL,
    app_origin      TEXT NOT NULL DEFAULT '',
    status          TEXT NOT NULL DEFAULT 'preparing' CHECK (status IN
                        ('preparing', 'ready', 'installing', 'starting', 'running', 'stopped', 'failed')),
    reason          TEXT NOT NULL DEFAULT '',
    detail          TEXT NOT NULL DEFAULT '',
    plan            JSONB,
    url             TEXT NOT NULL DEFAULT '',
    picture         BYTEA,
    picture_at      TIMESTAMPTZ,
    expires_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, id),
    UNIQUE (user_id, workspace_id, id)
);

CREATE TABLE IF NOT EXISTS work_run_command (
    workspace_id UUID NOT NULL,
    id           UUID NOT NULL,
    run_id       UUID NOT NULL,
    runtime_id   UUID NOT NULL,
    action       TEXT NOT NULL CHECK (action IN ('prepare', 'start', 'stop', 'share', 'unshare', 'log')),
    payload      JSONB NOT NULL DEFAULT '{}',
    status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'succeeded', 'failed')),
    error        TEXT NOT NULL DEFAULT '',
    output       TEXT NOT NULL DEFAULT '',
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    claimed_at   TIMESTAMPTZ,
    PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS work_run_consent (
    workspace_id UUID NOT NULL,
    user_id      UUID NOT NULL,
    daemon_id    TEXT NOT NULL,
    repo_url     TEXT NOT NULL,
    install      TEXT NOT NULL,
    start        TEXT NOT NULL,
    scripts_hash TEXT NOT NULL,
    agreed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, user_id, daemon_id, repo_url),
    UNIQUE (user_id, workspace_id, daemon_id, repo_url)
);

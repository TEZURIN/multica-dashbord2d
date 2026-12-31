-- The branch a pull request merges into, as GitHub names it. NULL until the
-- next event or read of that pull request. The Work page uses it to keep work
-- that was merged into another open pull request out of a release.
ALTER TABLE github_pull_request ADD COLUMN IF NOT EXISTS base_ref TEXT;

-- Computers read the contents of version tags without the pull requests that
-- came in through a release branch. Unknown contents are read again, so this is
-- all it takes to have them corrected.
UPDATE work_repo_tag SET contents_known = false, pull_request_numbers = '{}' WHERE contents_known;

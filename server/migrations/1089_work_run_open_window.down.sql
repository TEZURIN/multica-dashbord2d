-- Rows with 'open' may stay: the restored constraint only rejects new ones, and
-- commands are deleted after a few minutes.
ALTER TABLE work_run_command
    DROP CONSTRAINT IF EXISTS work_run_command_action_check,
    ADD CONSTRAINT work_run_command_action_check
    CHECK (action IN ('prepare', 'start', 'stop', 'share', 'unshare', 'log')) NOT VALID;

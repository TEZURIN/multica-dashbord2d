-- A result can be a native program: 'open' shows its window on the computer that
-- built it, once per click. Widening a CHECK list with NOT VALID is catalog-only.
ALTER TABLE work_run_command
    DROP CONSTRAINT IF EXISTS work_run_command_action_check,
    ADD CONSTRAINT work_run_command_action_check
    CHECK (action IN ('prepare', 'start', 'stop', 'share', 'unshare', 'log', 'open')) NOT VALID;

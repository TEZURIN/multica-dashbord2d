-- What a chat opened beside the Work tree is about: 'project' (the tree of
-- project_id) or 'workspace' (the whole tree). NULL for every other chat.
-- Kept apart from project_id so that a deleted project never widens the chat
-- to the whole workspace.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';
ALTER TABLE chat_session ADD COLUMN IF NOT EXISTS work_tree_scope text;

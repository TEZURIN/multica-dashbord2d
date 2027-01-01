-- What an agent does on the Work page: 'developer' starts issues, 'reviewer'
-- reviews their pull requests, '' is neither. Only a person sets it. Values are
-- checked by the API, not a constraint, so a later value needs no table rewrite.
ALTER TABLE agent
    ADD COLUMN IF NOT EXISTS work_role TEXT NOT NULL DEFAULT '';

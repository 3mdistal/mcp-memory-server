-- The app each note was saved with ("Codex", "Claude", ...), as that app named itself when it
-- registered with the server. A label, not a verified identity.
ALTER TABLE notes ADD COLUMN created_with TEXT;

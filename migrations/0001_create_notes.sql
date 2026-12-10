-- Notes table: one row per remembered note.
CREATE TABLE notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  topic      TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_by TEXT,            -- GitHub login of whoever saved it
  deleted_at TEXT             -- set by forget; recall skips these, and restore clears it
);

-- Full-text index over topic and text. The porter tokenizer stems words, but not consistently:
-- "deploys" indexes as "deploi" and "deployment" as "deploy", so recall also searches common word forms.
-- External-content table: the text lives once, in notes; this holds only the index.
CREATE VIRTUAL TABLE notes_fts USING fts5(
  topic,
  text,
  content = 'notes',
  content_rowid = 'id',
  tokenize = 'porter unicode61 remove_diacritics 2'
);

-- Keep the index in step with the table.
CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts (rowid, topic, text) VALUES (new.id, new.topic, new.text);
END;

CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts (notes_fts, rowid, topic, text) VALUES ('delete', old.id, old.topic, old.text);
END;

CREATE TRIGGER notes_au AFTER UPDATE ON notes BEGIN
  INSERT INTO notes_fts (notes_fts, rowid, topic, text) VALUES ('delete', old.id, old.topic, old.text);
  INSERT INTO notes_fts (rowid, topic, text) VALUES (new.id, new.topic, new.text);
END;

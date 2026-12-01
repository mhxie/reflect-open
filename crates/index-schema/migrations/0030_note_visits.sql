-- When this device last opened each note, for the palette's Recent list.
-- DURABLE like chat_* (0008): not derived from markdown, so `index_clear` and
-- projection-wipe migrations must leave it alone. No FK to `notes`: a cascade
-- would empty it on every rebuild. Reads join `notes` to drop deleted paths.
-- An app on an older schema moves a note without its visit, so that note
-- leaves Recent until it is opened again.
--
-- Upstream numbers this migration 0024. An index that the official app made at
-- its schema 24 has the table already, with visits in it: this fork reads that
-- version as its own 24 and runs the migrations after it, so the table and
-- its index are created only where they are missing.

CREATE TABLE IF NOT EXISTS note_visits (
  path TEXT PRIMARY KEY NOT NULL,
  visited_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS note_visits_visited ON note_visits(visited_ms);

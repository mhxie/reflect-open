-- EmbeddingGemma's truncated vectors replace all-MiniLM-L6-v2's. vec0 has a
-- fixed width and no ALTER TABLE, and the old vectors mean nothing to the new
-- model, so empty `embedding_chunks` and recreate `embedding_vectors`. The
-- embedding sync re-embeds every note.
--
-- Upstream's 0025. There an older app keeps using the index; this fork's
-- MIN_COMPATIBLE_SCHEMA_VERSION always equals the latest version, so an older
-- build refuses it. The vector table may be of any width here: this fork's
-- earlier builds recreated it for the model the user chose.

DELETE FROM embedding_chunks;
DROP TABLE embedding_vectors;
CREATE VIRTUAL TABLE embedding_vectors USING vec0(embedding float[256] distance_metric=cosine);

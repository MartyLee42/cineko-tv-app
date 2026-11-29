-- +goose Up
-- Torrents that recently gave this server nothing: no metadata, or not one
-- connected peer and no byte after a viewer waited for them. The release list
-- ranks them lower for a while (never hides them); any byte or peer later
-- clears the row. Keyed by the info hash (lowercase hex).
CREATE TABLE release_health (
    info_hash  text PRIMARY KEY,
    dead_at    timestamptz NOT NULL,
    dead_count integer     NOT NULL DEFAULT 1
);

-- +goose Down
DROP TABLE release_health;

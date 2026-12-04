-- Zylph canonical schema, version 1.
-- This file is executed verbatim by `migrate.ts` and by the schema unit test.
-- Migrations are forward-only: never edit a shipped statement, add a new migration
-- step instead.

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE scan_roots (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, added_at INTEGER NOT NULL);
CREATE TABLE artists (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, name_folded TEXT NOT NULL UNIQUE,
  sort_name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE art (
  id INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, mime TEXT NOT NULL, width INTEGER NOT NULL,
  height INTEGER NOT NULL, byte_size INTEGER NOT NULL, rel_path TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE albums (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, title_folded TEXT NOT NULL,
  album_artist_id INTEGER REFERENCES artists(id) ON DELETE SET NULL, year INTEGER,
  art_id INTEGER REFERENCES art(id) ON DELETE SET NULL, created_at INTEGER NOT NULL);
CREATE UNIQUE INDEX idx_albums_identity ON albums(title_folded, coalesce(album_artist_id, 0));
CREATE TABLE tracks (
  id INTEGER PRIMARY KEY, root_id INTEGER NOT NULL REFERENCES scan_roots(id) ON DELETE CASCADE,
  path TEXT NOT NULL UNIQUE, file_size INTEGER NOT NULL, file_mtime INTEGER NOT NULL,
  last_seen_scan INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL, title_sort TEXT NOT NULL,
  artist_id INTEGER REFERENCES artists(id) ON DELETE SET NULL, artist_name TEXT NOT NULL DEFAULT '',
  album_id INTEGER REFERENCES albums(id) ON DELETE SET NULL, album_title TEXT NOT NULL DEFAULT '',
  album_artist_name TEXT, track_no INTEGER, disc_no INTEGER, year INTEGER,
  duration_ms INTEGER NOT NULL, codec TEXT NOT NULL, bitrate_kbps INTEGER, sample_rate INTEGER,
  channels INTEGER, bit_depth INTEGER,
  is_lossless INTEGER NOT NULL DEFAULT 0 CHECK (is_lossless IN (0, 1)),
  gain_track_db REAL, gain_album_db REAL, art_id INTEGER REFERENCES art(id) ON DELETE SET NULL,
  added_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  play_count INTEGER NOT NULL DEFAULT 0, last_played_at INTEGER,
  missing INTEGER NOT NULL DEFAULT 0 CHECK (missing IN (0, 1)));
CREATE INDEX idx_tracks_root_scan ON tracks(root_id, last_seen_scan);
CREATE INDEX idx_tracks_album ON tracks(album_id, disc_no, track_no);
CREATE INDEX idx_tracks_artist ON tracks(artist_id);
CREATE INDEX idx_tracks_available_title ON tracks(title_sort) WHERE missing = 0;
CREATE INDEX idx_tracks_available_artist ON tracks(artist_name COLLATE NOCASE) WHERE missing = 0;
CREATE INDEX idx_tracks_available_album ON tracks(album_title COLLATE NOCASE) WHERE missing = 0;
CREATE INDEX idx_tracks_available_added ON tracks(added_at DESC) WHERE missing = 0;
CREATE INDEX idx_tracks_available_plays ON tracks(play_count DESC) WHERE missing = 0;
CREATE INDEX idx_tracks_available_played ON tracks(last_played_at DESC) WHERE missing = 0;
CREATE INDEX idx_tracks_available_duration ON tracks(duration_ms) WHERE missing = 0;
CREATE TABLE playlists (id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX idx_playlists_name ON playlists(name COLLATE NOCASE);
CREATE TABLE playlist_items (
  id INTEGER PRIMARY KEY, playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0), added_at INTEGER NOT NULL);
CREATE INDEX idx_playlist_items_order ON playlist_items(playlist_id, position);
CREATE INDEX idx_playlist_items_track ON playlist_items(track_id);
CREATE TABLE play_history (
  id INTEGER PRIMARY KEY, track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  played_at INTEGER NOT NULL, ms_played INTEGER NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
  source TEXT NOT NULL DEFAULT 'library'
    CHECK (source IN ('library', 'album', 'artist', 'playlist', 'queue', 'search')));
CREATE INDEX idx_history_played ON play_history(played_at DESC);
CREATE INDEX idx_history_track ON play_history(track_id, played_at DESC);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE VIRTUAL TABLE tracks_fts USING fts5(
  title, artist_name, album_title, album_artist_name,
  content = 'tracks', content_rowid = 'id',
  tokenize = "unicode61 remove_diacritics 2", prefix = '2 3');
CREATE TRIGGER trg_tracks_ai AFTER INSERT ON tracks BEGIN
  INSERT INTO tracks_fts(rowid, title, artist_name, album_title, album_artist_name)
  VALUES (new.id, new.title, new.artist_name, new.album_title, new.album_artist_name);
END;
CREATE TRIGGER trg_tracks_ad AFTER DELETE ON tracks BEGIN
  INSERT INTO tracks_fts(tracks_fts, rowid, title, artist_name, album_title, album_artist_name)
  VALUES ('delete', old.id, old.title, old.artist_name, old.album_title, old.album_artist_name);
END;
CREATE TRIGGER trg_tracks_au AFTER UPDATE OF title, artist_name, album_title, album_artist_name ON tracks BEGIN
  INSERT INTO tracks_fts(tracks_fts, rowid, title, artist_name, album_title, album_artist_name)
  VALUES ('delete', old.id, old.title, old.artist_name, old.album_title, old.album_artist_name);
  INSERT INTO tracks_fts(rowid, title, artist_name, album_title, album_artist_name)
  VALUES (new.id, new.title, new.artist_name, new.album_title, new.album_artist_name);
END;
CREATE TRIGGER trg_artists_name_au AFTER UPDATE OF name ON artists BEGIN
  UPDATE tracks SET artist_name = new.name WHERE artist_id = new.id;
  UPDATE tracks SET album_artist_name = new.name
   WHERE album_id IN (SELECT id FROM albums WHERE album_artist_id = new.id);
END;
CREATE TRIGGER trg_albums_title_au AFTER UPDATE OF title ON albums BEGIN
  UPDATE tracks SET album_title = new.title WHERE album_id = new.id;
END;
CREATE TRIGGER trg_albums_album_artist_au AFTER UPDATE OF album_artist_id ON albums BEGIN
  UPDATE tracks SET album_artist_name = (SELECT name FROM artists WHERE id = new.album_artist_id)
  WHERE album_id = new.id;
END;
CREATE VIEW track_view AS
SELECT t.id, t.title, t.title_sort, t.artist_id, t.artist_name, t.album_id, t.album_title,
  t.album_artist_name, t.track_no, t.disc_no, t.year, t.duration_ms, t.codec, t.bitrate_kbps,
  t.sample_rate, t.channels, t.bit_depth, t.is_lossless, t.gain_track_db, t.gain_album_db,
  coalesce(t.art_id, al.art_id) AS art_id, t.added_at, t.play_count, t.last_played_at, t.missing
FROM tracks AS t LEFT JOIN albums AS al ON al.id = t.album_id;
INSERT INTO meta(key, value) VALUES ('schema_version', '1'), ('last_scan_generation', '0');

-- 一次开庭一张卡。引用保留当时的名称和原件指纹，原证据整理后仍可回看。
CREATE TABLE hearings (
    id TEXT PRIMARY KEY NOT NULL,
    case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    held_on TEXT NOT NULL,
    round_no INTEGER NOT NULL CHECK(round_no > 0),
    title TEXT NOT NULL,
    UNIQUE(case_id, round_no)
);

CREATE TABLE hearing_notes (
    id TEXT PRIMARY KEY NOT NULL,
    hearing_id TEXT NOT NULL REFERENCES hearings(id) ON DELETE CASCADE,
    recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    todo_id TEXT UNIQUE
);
CREATE INDEX hearing_notes_hearing ON hearing_notes(hearing_id);

-- 更正时只追加一行。todo_id 保留首次转入的标记，待办归档或删除不重复创建。
CREATE TABLE hearing_note_versions (
    note_id TEXT NOT NULL REFERENCES hearing_notes(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision > 0),
    saved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    phase TEXT NOT NULL,
    speaker TEXT NOT NULL,
    verbatim TEXT NOT NULL,
    summary TEXT NOT NULL,
    issue_id TEXT, issue_title TEXT,
    evidence_id TEXT, evidence_name TEXT,
    document_id TEXT, filename TEXT, page INTEGER, sha256 TEXT,
    PRIMARY KEY (note_id,revision),
    CHECK ((document_id IS NULL AND page IS NULL AND sha256 IS NULL) OR
           (document_id IS NOT NULL AND page IS NOT NULL AND page > 0 AND sha256 IS NOT NULL))
);

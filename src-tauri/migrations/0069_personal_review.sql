-- Personal case review. All review state stays local. Existing sync tables are unchanged.
CREATE VIEW recognition_allowed AS
 SELECT d.id,d.case_id,d.source_path FROM documents d
 JOIN material_source_decisions m ON m.case_id=d.case_id AND m.source_path=d.source_path
 WHERE d.deleted_at IS NULL AND d.missing=0 AND d.is_ai_artifact=0 AND m.disposition='recognize'
 AND (m.document_id IS NULL OR m.document_id=d.id)
 AND NOT EXISTS (SELECT 1 FROM document_tags t WHERE t.document_id=d.id
    AND t.namespace='importance' AND t.value='忽略' AND t.source='user');
ALTER TABLE material_processing_items ADD COLUMN text_only_retry INTEGER NOT NULL DEFAULT 0;
ALTER TABLE material_processing_items ADD COLUMN ocr_succeeded INTEGER NOT NULL DEFAULT 0;
ALTER TABLE material_processing_items ADD COLUMN skipped_execution INTEGER NOT NULL DEFAULT 0;
CREATE TABLE payment_review (
 id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
 fingerprint TEXT NOT NULL, amount_fen INTEGER NOT NULL CHECK(amount_fen>0), paid_at TEXT NOT NULL,
 payer TEXT NOT NULL, reference_no TEXT NOT NULL, source_note TEXT NOT NULL,
 decision TEXT NOT NULL DEFAULT 'pending' CHECK(decision IN ('pending','accepted','rejected')),
 payment_id TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now')),
 UNIQUE(case_id,fingerprint)
);
CREATE TABLE case_review_settings (
 case_id TEXT PRIMARY KEY REFERENCES cases(id) ON DELETE CASCADE,
 client_scope TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0,
 risk_path TEXT, deep_path TEXT, full_path TEXT,
 report_revision INTEGER, date_review TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE case_review_history (
 message_id TEXT PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL
);
CREATE TRIGGER tag_conversation_scope AFTER INSERT ON chat_messages
 WHEN EXISTS(SELECT 1 FROM case_review_settings WHERE case_id=NEW.case_id AND revision>0)
 BEGIN
    INSERT OR REPLACE INTO case_review_history(message_id,revision)
        SELECT NEW.id,revision FROM case_review_settings WHERE case_id=NEW.case_id;
 END;

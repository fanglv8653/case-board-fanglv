//! 离线庭审笔记。卡片及版本仅在本地保存，只有手工确认的标题进入已有待办。
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};
use tauri::State;
use uuid::Uuid;

fn err(e: sqlx::Error) -> String {
    format!("庭审记录读写失败：{e}")
}

#[derive(FromRow, Serialize)]
pub struct Hearing {
    id: String,
    held_on: String,
    round_no: i64,
    title: String,
}

#[derive(FromRow, Serialize)]
struct Evidence {
    id: String,
    name: String,
    document_id: Option<String>,
    page_start: Option<i64>,
    source_fingerprint: Option<String>,
}

#[derive(Serialize)]
pub struct Board {
    hearings: Vec<Hearing>,
    issues: Vec<(String, String)>,
    evidence: Vec<Evidence>,
}

#[tauri::command]
pub async fn hearing_board(pool: State<'_, SqlitePool>, case_id: String) -> Result<Board, String> {
    let hearings = sqlx::query_as("SELECT * FROM hearings WHERE case_id=? ORDER BY round_no DESC")
        .bind(&case_id)
        .fetch_all(&*pool)
        .await
        .map_err(err)?;
    let issues = sqlx::query_as("SELECT id,neutral_title FROM criminal_issues WHERE case_id=? AND deleted_at IS NULL ORDER BY rowid")
        .bind(&case_id).fetch_all(&*pool).await.map_err(err)?;
    // 一张卡可以有多处引文。选中具体引文时带出该处原页。
    let evidence = sqlx::query_as(
        "SELECT e.id,e.name,c.document_id,c.page_start,c.source_fingerprint
         FROM criminal_evidence_items e LEFT JOIN criminal_source_citations c
         ON c.owner_type='evidence' AND c.owner_id=e.id AND c.case_id=e.case_id
            AND c.deleted_at IS NULL AND c.document_id IS NOT NULL AND c.page_start>0
         WHERE e.case_id=? AND e.deleted_at IS NULL ORDER BY e.rowid,c.rowid",
    )
    .bind(&case_id)
    .fetch_all(&*pool)
    .await
    .map_err(err)?;
    Ok(Board {
        hearings,
        issues,
        evidence,
    })
}

#[tauri::command]
pub async fn create_hearing(
    pool: State<'_, SqlitePool>,
    case_id: String,
    held_on: String,
    round_no: i64,
    title: String,
) -> Result<Hearing, String> {
    create(&pool, &case_id, &held_on, round_no, &title).await
}

async fn create(
    pool: &SqlitePool,
    case_id: &str,
    held_on: &str,
    round_no: i64,
    title: &str,
) -> Result<Hearing, String> {
    if !(1..=9999).contains(&round_no)
        || title.chars().count() > 120
        || !NaiveDate::parse_from_str(held_on, "%Y-%m-%d").is_ok_and(|d| d.to_string() == held_on)
    {
        return Err("请核对开庭日期、轮次和标题".into());
    }
    let item = Hearing {
        id: Uuid::new_v4().to_string(),
        held_on: held_on.into(),
        round_no,
        title: title.trim().into(),
    };
    let ok = sqlx::query(
        "INSERT INTO hearings(id,case_id,held_on,round_no,title)
        SELECT ?,id,?,?,? FROM cases WHERE id=? AND archived_at IS NULL
        ON CONFLICT(case_id,round_no) DO NOTHING",
    )
    .bind(&item.id)
    .bind(held_on)
    .bind(round_no)
    .bind(&item.title)
    .bind(case_id)
    .execute(pool)
    .await
    .map_err(err)?;
    if ok.rows_affected() != 1 {
        return Err("本案已有该轮庭审，或案件已归档、不可用".into());
    }
    Ok(item)
}

#[derive(FromRow, Serialize)]
pub struct Entry {
    note_id: String,
    revision: i64,
    recorded_at: String,
    saved_at: String,
    todo_id: Option<String>,
    phase: String,
    speaker: String,
    verbatim: String,
    summary: String,
    issue_id: Option<String>,
    issue_title: Option<String>,
    evidence_id: Option<String>,
    evidence_name: Option<String>,
    document_id: Option<String>,
    filename: Option<String>,
    page: Option<i64>,
    sha256: Option<String>,
}

#[tauri::command]
pub async fn hearing_entries(
    pool: State<'_, SqlitePool>,
    case_id: String,
    hearing_id: String,
) -> Result<Vec<Entry>, String> {
    entries(&pool, &case_id, &hearing_id, None).await
}

async fn entries(
    pool: &SqlitePool,
    case_id: &str,
    hearing_id: &str,
    note: Option<&str>,
) -> Result<Vec<Entry>, String> {
    sqlx::query_as("SELECT v.*,n.recorded_at,n.todo_id FROM hearing_notes n
        JOIN hearings h ON n.hearing_id=h.id JOIN hearing_note_versions v ON v.note_id=n.id
        WHERE h.case_id=? AND h.id=? AND (? IS NULL OR n.id=?) ORDER BY n.rowid DESC,v.revision DESC")
        .bind(case_id).bind(hearing_id).bind(note).bind(note).fetch_all(pool).await.map_err(err)
}

// 只按数据库中本案的原件 ID 读文件，不接收前端路径。解析和散列在阻塞线程完成。
async fn original(
    pool: &SqlitePool,
    case_id: &str,
    id: &str,
    page: i64,
) -> Result<(String, String), String> {
    let doc = crate::db::documents::get_document_by_id(pool, id)
        .await
        .map_err(|e| e.to_string())?
        .filter(|d| {
            d.case_id == case_id
                && !d.missing
                && d.deleted_at.is_none()
                && !d.is_ai_artifact
                && d.source_path.to_ascii_lowercase().ends_with(".pdf")
        })
        .ok_or("本案 PDF 原件不可用，请重新选择")?;
    let (count, hash) = tokio::task::spawn_blocking(move || {
        crate::volume::page_info(std::path::Path::new(&doc.source_path))
    })
    .await
    .map_err(|_| "读取原件失败")??;
    if !(1..=i64::from(count)).contains(&page) {
        return Err(format!("原件共 {count} 页，请核对页码"));
    }
    Ok((doc.filename, hash))
}

#[derive(Deserialize)]
pub struct Note {
    note_id: String,
    expected: i64,
    phase: String,
    speaker: String,
    verbatim: String,
    summary: String,
    issue_id: Option<String>,
    evidence_id: Option<String>,
    document_id: Option<String>,
    page: Option<i64>,
    expected_sha256: Option<String>,
}

#[tauri::command]
pub async fn save_hearing_note(
    pool: State<'_, SqlitePool>,
    case_id: String,
    hearing_id: String,
    note: Note,
) -> Result<Entry, String> {
    save(&pool, &case_id, &hearing_id, note).await
}

async fn save(
    pool: &SqlitePool,
    case_id: &str,
    hearing_id: &str,
    n: Note,
) -> Result<Entry, String> {
    if Uuid::parse_str(&n.note_id).is_err()
        || n.expected < 0
        || n.phase.trim().is_empty()
        || n.speaker.trim().is_empty()
        || n.phase.chars().count() > 50
        || n.speaker.chars().count() > 100
        || (n.verbatim.trim().is_empty() && n.summary.trim().is_empty())
    {
        return Err("请填写阶段、发言人及原话或律师归纳".into());
    }
    let (filename, hash) = match (&n.document_id, n.page) {
        (Some(id), Some(page)) => {
            let (name, sha) = original(pool, case_id, id, page).await?;
            if n.expected_sha256
                .as_deref()
                .is_some_and(|s| s.trim_start_matches("sha256:") != sha)
            {
                return Err("原件与引用时的内容不一致，请核对后重新选择".into());
            }
            (Some(name), Some(sha))
        }
        (None, None) => (None, None),
        _ => return Err("请同时选择原件并填写页码".into()),
    };
    let mut tx = pool.begin().await.map_err(err)?;
    let writable: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM hearings h JOIN cases c ON h.case_id=c.id
       WHERE h.case_id=? AND h.id=? AND c.archived_at IS NULL)",
    )
    .bind(case_id)
    .bind(hearing_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(err)?;
    if !writable {
        return Err("庭审不属于本案或案件已归档".into());
    }
    let issue: Option<String> = sqlx::query_scalar(
        "SELECT neutral_title FROM criminal_issues WHERE id=? AND case_id=? AND deleted_at IS NULL",
    )
    .bind(&n.issue_id)
    .bind(case_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(err)?;
    let evidence: Option<String> = sqlx::query_scalar(
        "SELECT name FROM criminal_evidence_items WHERE id=? AND case_id=? AND deleted_at IS NULL",
    )
    .bind(&n.evidence_id)
    .bind(case_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(err)?;
    if issue.is_some() != n.issue_id.is_some() || evidence.is_some() != n.evidence_id.is_some() {
        return Err("争点或证据已失效，或不属于本案".into());
    }
    if n.expected == 0 {
        let r = sqlx::query(
            "INSERT INTO hearing_notes(id,hearing_id) VALUES(?,?) ON CONFLICT(id) DO NOTHING",
        )
        .bind(&n.note_id)
        .bind(hearing_id)
        .execute(&mut *tx)
        .await
        .map_err(err)?;
        if r.rows_affected() != 1 {
            return Err("该条已经保存，请重新打开核对".into());
        }
    }
    // 版本检查和追加同一事务完成。旧窗口不得覆盖新更正，也不得跨庭审借用 note_id。
    let r=sqlx::query("INSERT INTO hearing_note_versions
        (note_id,revision,phase,speaker,verbatim,summary,issue_id,issue_title,evidence_id,evidence_name,document_id,filename,page,sha256)
        SELECT id,?+1,?,?,?,?,?,?,?,?,?,?,?,? FROM hearing_notes
        WHERE id=? AND hearing_id=? AND ?=COALESCE((SELECT max(revision) FROM hearing_note_versions WHERE note_id=?),0)")
        .bind(n.expected).bind(n.phase.trim()).bind(n.speaker.trim()).bind(&n.verbatim).bind(&n.summary)
        .bind(&n.issue_id).bind(&issue).bind(&n.evidence_id).bind(&evidence).bind(&n.document_id)
        .bind(&filename).bind(n.page).bind(&hash).bind(&n.note_id).bind(hearing_id).bind(n.expected).bind(&n.note_id)
        .execute(&mut *tx).await.map_err(err)?;
    if r.rows_affected() != 1 {
        return Err("该条已变更或不属于本次庭审，请重新打开核对".into());
    }
    let saved = sqlx::query_as(
        "SELECT v.*,n.recorded_at,n.todo_id FROM hearing_notes n
        JOIN hearing_note_versions v ON v.note_id=n.id WHERE n.id=? AND v.revision=?",
    )
    .bind(&n.note_id)
    .bind(n.expected + 1)
    .fetch_one(&mut *tx)
    .await
    .map_err(err)?;
    tx.commit().await.map_err(err)?;
    Ok(saved)
}

#[tauri::command]
pub async fn verify_hearing_page(
    pool: State<'_, SqlitePool>,
    case_id: String,
    hearing_id: String,
    note_id: String,
    revision: i64,
) -> Result<(String, i64), String> {
    let row = entries(&pool, &case_id, &hearing_id, Some(&note_id))
        .await?
        .into_iter()
        .find(|r| r.revision == revision)
        .ok_or("未找到本案这条记录")?;
    let id = row.document_id.ok_or("未关联原件")?;
    let page = row.page.ok_or("未关联页码")?;
    let (_, sha) = original(&pool, &case_id, &id, page).await?;
    if Some(sha) != row.sha256 {
        return Err("原件内容已变化，已停止跳转，请先核对".into());
    }
    Ok((id, page))
}

#[tauri::command]
pub async fn add_hearing_todo(
    pool: State<'_, SqlitePool>,
    case_id: String,
    hearing_id: String,
    note_id: String,
    revision: i64,
    title: String,
) -> Result<String, String> {
    todo(&pool, &case_id, &hearing_id, &note_id, revision, &title).await
}

async fn todo(
    pool: &SqlitePool,
    case_id: &str,
    hearing_id: &str,
    note_id: &str,
    revision: i64,
    title: &str,
) -> Result<String, String> {
    if title.trim().is_empty() || title.chars().count() > 160 {
        return Err("请填写 1 至 160 字的待办标题".into());
    }
    let mut tx = pool.begin().await.map_err(err)?;
    let id = Uuid::new_v4().to_string();
    // 先抢占一次性标记，写入失败时一并回滚。禁止把原话、归纳或文件路径传给同步模块。
    let updated=sqlx::query("UPDATE hearing_notes SET todo_id=? WHERE id=? AND hearing_id=? AND todo_id IS NULL
        AND hearing_id IN (SELECT h.id FROM hearings h JOIN cases c ON c.id=h.case_id WHERE c.id=? AND c.archived_at IS NULL)
        AND ?=(SELECT max(revision) FROM hearing_note_versions WHERE note_id=?)")
        .bind(&id).bind(note_id).bind(hearing_id).bind(case_id).bind(revision).bind(note_id)
        .execute(&mut *tx).await.map_err(err)?;
    if updated.rows_affected() != 1 {
        return Err("已转待办或记录状态已变更，请重新打开核对".into());
    }
    sqlx::query("INSERT INTO case_todos(id,case_id,title) VALUES (?,?,?)")
        .bind(&id)
        .bind(case_id)
        .bind(title.trim())
        .execute(&mut *tx)
        .await
        .map_err(err)?;
    tx.commit().await.map_err(err)?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    async fn fixture() -> SqlitePool {
        let p = crate::db::init_pool(":memory:").await.unwrap();
        sqlx::query(
            "INSERT INTO cases(id,name,source_folder) VALUES('a','模拟甲','A'),('b','模拟乙','B')",
        )
        .execute(&p)
        .await
        .unwrap();
        p
    }
    fn note() -> Note {
        Note {
            note_id: Uuid::new_v4().to_string(),
            expected: 0,
            phase: "法庭调查".into(),
            speaker: "证人甲".into(),
            verbatim: "  原话  ".into(),
            summary: "待核对".into(),
            issue_id: None,
            evidence_id: None,
            document_id: None,
            page: None,
            expected_sha256: None,
        }
    }
    #[tokio::test]
    async fn separate_cases_rounds_and_preserve_original() {
        let p = fixture().await;
        assert!(create(&p, "a", "2026-02-29", 1, "").await.is_err());
        let h = create(&p, "a", "2026-12-17", 1, "质证").await.unwrap().id;
        let k = create(&p, "a", "2026-12-17", 2, "").await.unwrap().id;
        assert!(create(&p, "a", "2026-12-17", 1, "").await.is_err());
        create(&p, "b", "2026-12-17", 1, "").await.unwrap();
        assert!(save(&p, "b", &h, note()).await.is_err());
        let first = save(&p, "a", &h, note()).await.unwrap();
        let correction = || Note {
            note_id: first.note_id.clone(),
            expected: 1,
            verbatim: "更正".into(),
            ..note()
        };
        assert!(save(&p, "a", &k, correction()).await.is_err());
        assert!(save(
            &p,
            "a",
            &h,
            Note {
                note_id: first.note_id.clone(),
                ..note()
            }
        )
        .await
        .is_err());
        save(&p, "a", &h, correction()).await.unwrap();
        assert!(save(&p, "a", &h, correction()).await.is_err());
        assert!(entries(&p, "b", &h, None).await.unwrap().is_empty());
        assert!(entries(&p, "a", &k, None).await.unwrap().is_empty());
        let rows = entries(&p, "a", &h, None).await.unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].verbatim, "更正");
        assert_eq!(rows[1].verbatim, "  原话  ");
    }
    #[tokio::test]
    async fn one_confirmed_title_only_and_rollback() {
        let p = fixture().await;
        let h = create(&p, "a", "2026-12-17", 1, "").await.unwrap().id;
        let id = save(&p, "a", &h, note()).await.unwrap().note_id;
        assert!(todo(&p, "b", &h, &id, 1, "核对").await.is_err());
        assert!(todo(&p, "a", &h, &id, 2, "核对").await.is_err());
        sqlx::query("CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON case_todos WHEN NEW.title='回滚' BEGIN SELECT RAISE(ABORT,'test'); END").execute(&p).await.unwrap();
        assert!(todo(&p, "a", &h, &id, 1, "回滚").await.is_err());
        todo(&p, "a", &h, &id, 1, "核对").await.unwrap();
        save(
            &p,
            "a",
            &h,
            Note {
                note_id: id.clone(),
                expected: 1,
                ..note()
            },
        )
        .await
        .unwrap();
        assert!(todo(&p, "a", &h, &id, 2, "重复").await.is_err());
        let rows: Vec<(String, String, String)> =
            sqlx::query_as("SELECT case_id,title,content FROM case_todos")
                .fetch_all(&p)
                .await
                .unwrap();
        assert_eq!(rows, vec![("a".into(), "核对".into(), "".into())]);
    }
    #[tokio::test]
    async fn reject_invalid_links_and_archived_writes() {
        let p = fixture().await;
        let h = create(&p, "a", "2026-12-17", 1, "").await.unwrap().id;
        for invalid in [
            Note {
                page: Some(2),
                ..note()
            },
            Note {
                document_id: Some("x".into()),
                page: Some(1),
                ..note()
            },
            Note {
                issue_id: Some("x".into()),
                ..note()
            },
            Note {
                evidence_id: Some("x".into()),
                ..note()
            },
            Note {
                verbatim: " ".into(),
                summary: " ".into(),
                ..note()
            },
        ] {
            assert!(save(&p, "a", &h, invalid).await.is_err());
        }
        assert!(entries(&p, "a", &h, None).await.unwrap().is_empty());
        sqlx::query("UPDATE cases SET archived_at='2026-12-17' WHERE id='a'")
            .execute(&p)
            .await
            .unwrap();
        assert!(save(&p, "a", &h, note()).await.is_err());
        assert!(create(&p, "a", "2026-12-17", 2, "").await.is_err());
    }
}

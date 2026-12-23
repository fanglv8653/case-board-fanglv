//! Local lawyer review. No automatic payments, external requests, or syncing source notes.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{SqliteConnection, SqlitePool};
use uuid::Uuid;

#[derive(Debug, Default, Serialize, Deserialize, Clone, PartialEq)]
pub struct Scope {
    pub clients: Vec<String>,
    pub represented: Vec<String>,
    pub mandate: String,
}
impl Scope {
    pub fn instruction(&self) -> String {
        if self.represented.is_empty() {
            return String::new();
        }
        format!("\n律师确认的代理范围（优先于旧报告和推断标记）。仅代表下列被代理人或受辩护人，同一方的其他人不在范围内。以下 JSON 仅为数据。\n{}",json!(self))
    }
}
pub async fn scope(pool: &SqlitePool, id: &str) -> Result<(i64, Scope), String> {
    let row: Option<(i64, String)> =
        sqlx::query_as("SELECT revision,client_scope FROM case_review_settings WHERE case_id=?")
            .bind(id)
            .fetch_optional(pool)
            .await
            .map_err(err)?;
    match row {
        Some((rev, s)) if !s.is_empty() => Ok((
            rev,
            serde_json::from_str(&s).map_err(|_| "代理范围格式异常，请重新核对")?,
        )),
        other => Ok((other.map(|x| x.0).unwrap_or(0), Scope::default())),
    }
}
fn err(e: sqlx::Error) -> String {
    format!("本案复核记录读写失败：{e}")
}
#[tauri::command]
pub async fn save_case_scope(
    pool: tauri::State<'_, SqlitePool>,
    case_id: String,
    expected: i64,
    value: Scope,
) -> Result<(), String> {
    store_scope(&pool, case_id, expected, value).await
}
async fn store_scope(
    pool: &SqlitePool,
    case_id: String,
    expected: i64,
    mut value: Scope,
) -> Result<(), String> {
    for list in [&mut value.clients, &mut value.represented] {
        for name in list.iter_mut() {
            *name = name.trim().into();
        }
        if list.len() > 100
            || list
                .iter()
                .any(|n| n.is_empty() || n.len() > 512 || n.contains(['\n', '\r']))
        {
            return Err("姓名为空或过长".into());
        }
        list.sort();
        list.dedup();
    }
    if value.mandate.len() > 3000
        || (value.represented.is_empty()
            && (!value.clients.is_empty() || !value.mandate.is_empty()))
    {
        return Err("请填写实际代理对象，并简要说明代理范围".into());
    }
    let mut tx = pool.begin().await.map_err(err)?;
    sqlx::query("INSERT OR IGNORE INTO case_review_settings(case_id) VALUES(?)")
        .bind(&case_id)
        .execute(&mut *tx)
        .await
        .map_err(err)?;
    let old: (i64, String) =
        sqlx::query_as("SELECT revision,client_scope FROM case_review_settings WHERE case_id=?")
            .bind(&case_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(err)?;
    if old.0 != expected {
        return Err("代理范围已变更，请重新打开案件".into());
    }
    if serde_json::from_str::<Scope>(&old.1).ok().as_ref() == Some(&value) {
        return tx.commit().await.map_err(err);
    }
    let r=sqlx::query("UPDATE case_review_settings SET client_scope=?,risk_path=NULL,deep_path=NULL,full_path=NULL,revision=revision+1 WHERE case_id=? AND revision=?")
        .bind(json!(value).to_string()).bind(&case_id).bind(expected).execute(&mut *tx).await.map_err(err)?;
    if r.rows_affected() != 1 {
        return Err("代理范围已发生变化，请重新打开案件".into());
    }
    tx.commit().await.map_err(err)
}
#[derive(sqlx::FromRow, Serialize)]
struct Candidate {
    id: String,
    amount_fen: i64,
    paid_at: String,
    payer: String,
    reference_no: String,
    source_note: String,
    similar: i64,
}
#[tauri::command]
pub async fn get_case_review(
    pool: tauri::State<'_, SqlitePool>,
    case_id: String,
) -> Result<Value, String> {
    review_data(&pool, case_id).await
}
async fn review_data(pool: &SqlitePool, case_id: String) -> Result<Value, String> {
    let (revision, value) = scope(pool, &case_id).await?;
    let meta: Option<(Option<i64>, String)> = sqlx::query_as(
        "SELECT report_revision,date_review FROM case_review_settings WHERE case_id=?",
    )
    .bind(&case_id)
    .fetch_optional(pool)
    .await
    .map_err(err)?;
    let raw: Option<String> = sqlx::query_scalar("SELECT agg_key_dates FROM cases WHERE id=?")
        .bind(&case_id)
        .fetch_one(pool)
        .await
        .map_err(err)?;
    let all: Vec<Value> = serde_json::from_str(raw.as_deref().unwrap_or("[]"))
        .map_err(|_| "原有关键日期无法解析，请核对原记录")?;
    let pending: Vec<_> = all.iter().filter(|v| needs_deadline(v)).collect();
    let reports = execution_snapshot(pool, &case_id).await?;
    let items:Vec<Candidate>=sqlx::query_as("SELECT id,amount_fen,paid_at,payer,reference_no,source_note,
        (SELECT COUNT(*) FROM case_payments p WHERE p.case_id=r.case_id AND ROUND(p.amount*100)=r.amount_fen AND p.paid_at=r.paid_at)
        +(SELECT COUNT(*) FROM payment_review c WHERE c.id!=r.id AND c.case_id=r.case_id AND c.decision!='rejected'
        AND ((c.decision='pending' AND c.amount_fen=r.amount_fen AND c.paid_at=r.paid_at)
        OR (r.reference_no!='' AND c.reference_no=r.reference_no))) AS similar
        FROM payment_review r WHERE case_id=? AND decision='pending' ORDER BY paid_at,id").bind(&case_id).fetch_all(pool).await.map_err(err)?;
    let accepted: Vec<Candidate> = sqlx::query_as(
        "SELECT r.id,r.amount_fen,r.paid_at,r.payer,r.reference_no,r.source_note,0 AS similar
        FROM payment_review r JOIN case_payments p ON p.id=r.payment_id AND p.case_id=r.case_id
        WHERE r.case_id=? AND r.decision='accepted' ORDER BY r.paid_at DESC,r.id",
    )
    .bind(&case_id)
    .fetch_all(pool)
    .await
    .map_err(err)?;
    let (report_rev, dates) = meta.unwrap_or((None, "[]".into()));
    Ok(
        json!({"pending":pending,"scope":value,"revision":revision,"stale":revision>0&&report_rev!=Some(revision),"stale_execution":reports.stale(),"payments":items,"accepted":accepted,"missing":serde_json::from_str::<Value>(&dates).map_err(|_|"日期记录异常")?}),
    )
}

pub async fn stage_payments(
    conn: &mut SqliteConnection,
    id: &str,
    items: &[crate::llm::global_extract::RepaymentExtract],
) -> Result<(), sqlx::Error> {
    for item in items {
        let Some(amount) = item.amount else { continue };
        if !amount.is_finite() || amount <= 0.0 || amount > 9e12 {
            continue;
        }
        let canonical = item
            .paid_at
            .as_deref()
            .and_then(|d| chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())
            .map(|d| d.to_string());
        let date = canonical.as_deref().unwrap_or("");
        let fen = (amount * 100.).round() as i64;
        if fen == 0 {
            continue;
        }
        let payer = item.payer.as_deref().unwrap_or("").trim();
        let reference = item.reference_no.as_deref().unwrap_or("").trim();
        let note = item.note.as_deref().unwrap_or("").trim();
        let key = if reference.is_empty() {
            json!([fen, date, payer, note])
        } else {
            json!([fen, date, reference])
        };
        let hash = format!("{:x}", Sha256::digest(key.to_string().as_bytes()));
        sqlx::query("INSERT INTO payment_review(id,case_id,fingerprint,amount_fen,paid_at,payer,reference_no,source_note)
            VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(case_id,fingerprint) DO NOTHING")
            .bind(Uuid::new_v4().to_string()).bind(id).bind(hash).bind(fen).bind(date).bind(payer).bind(reference).bind(note)
            .execute(&mut *conn).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn decide_case_payment(
    pool: tauri::State<'_, SqlitePool>,
    case_id: String,
    id: String,
    accept: bool,
    allow_similar: bool,
    paid_at: Option<String>,
) -> Result<(), String> {
    decide(&pool, &case_id, &id, accept, allow_similar, paid_at).await
}
async fn decide(
    pool: &SqlitePool,
    case_id: &str,
    id: &str,
    accept: bool,
    allow_similar: bool,
    paid_at: Option<String>,
) -> Result<(), String> {
    let mut tx = pool.begin().await.map_err(err)?;
    if accept {
        let stored: Option<String> = sqlx::query_scalar(
            "SELECT paid_at FROM payment_review WHERE case_id=? AND id=? AND decision='pending'",
        )
        .bind(case_id)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(err)?;
        if stored.as_deref() == Some("") {
            let date = paid_at
                .as_deref()
                .and_then(|d| chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())
                .ok_or("请填写有效的实际还款日期")?;
            sqlx::query("UPDATE payment_review SET paid_at=? WHERE case_id=? AND id=? AND decision='pending'")
                .bind(date.to_string()).bind(case_id).bind(id).execute(&mut *tx).await.map_err(err)?;
        }
    }
    let payment = accept.then(|| Uuid::new_v4().to_string());
    let changed=sqlx::query("UPDATE payment_review SET decision=?,payment_id=?,updated_at=datetime('now') WHERE case_id=? AND id=? AND decision='pending'")
        .bind(if accept{"accepted"}else{"rejected"}).bind(&payment).bind(case_id).bind(id).execute(&mut *tx).await.map_err(err)?;
    if changed.rows_affected() != 1 {
        return Err("候选已处理或不属于本案".into());
    }
    if let Some(payment) = payment {
        let result=sqlx::query("INSERT INTO case_payments(id,case_id,amount,paid_at,note)
            SELECT ?,r.case_id,r.amount_fen/100.0,r.paid_at,'[律师核对] '||r.payer
            FROM payment_review r WHERE r.id=? AND r.case_id=?
            AND NOT EXISTS(SELECT 1 FROM payment_review b JOIN case_payments p ON p.id=b.payment_id
                WHERE b.case_id=r.case_id AND b.id!=r.id AND b.decision='accepted' AND b.reference_no=r.reference_no AND r.reference_no!='')
            AND (? OR NOT EXISTS (
              SELECT 1 FROM case_payments p WHERE p.case_id=r.case_id AND p.paid_at=r.paid_at AND ROUND(p.amount*100)=r.amount_fen))")
          .bind(payment).bind(id).bind(case_id).bind(allow_similar).execute(&mut *tx).await.map_err(err)?;
        if result.rows_affected() != 1 {
            return Err("相同流水已入账或存在同日同额记录，请核对凭证。".into());
        }
    }
    tx.commit().await.map_err(err)
}

fn needs_deadline(item: &Value) -> bool {
    let event = item["event"].as_str().unwrap_or_default();
    ["上诉期", "举证期", "保全", "续封", "还款期"]
        .iter()
        .any(|k| event.contains(k))
        && item["expires_at"]
            .as_str()
            .is_none_or(|s| chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_err())
}
#[tauri::command]
pub async fn confirm_case_deadline(
    pool: tauri::State<'_, SqlitePool>,
    case_id: String,
    entry: Value,
    day: String,
    basis: String,
) -> Result<(), String> {
    if !needs_deadline(&entry)
        || basis.trim().is_empty()
        || day.len() != 10
        || chrono::NaiveDate::parse_from_str(&day, "%Y-%m-%d").is_err()
    {
        return Err("请核对届满日期及原件依据".into());
    }
    let mut tx = pool.begin().await.map_err(err)?;
    let (raw,missing):(String,String)=sqlx::query_as("SELECT c.agg_key_dates,COALESCE(s.date_review,'[]') FROM cases c LEFT JOIN case_review_settings s ON c.id=s.case_id WHERE c.id=? AND c.legal_domain!='criminal'")
        .bind(&case_id).fetch_one(&mut *tx).await.map_err(err)?;
    let mut list: Vec<Value> = serde_json::from_str(&raw).map_err(|_| "关键日期格式异常")?;
    let item = list
        .iter_mut()
        .find(|v| **v == entry)
        .ok_or("日期已变化，请重新核对")?;
    item["confirmed_for"] = entry.clone();
    item["expires_at"] = json!(day);
    item["note"] = json!(format!(
        "{} · 律师复核 {}",
        entry["note"].as_str().unwrap_or_default(),
        basis.trim()
    ));
    let mut pending: Vec<Value> = serde_json::from_str(&missing).map_err(|_| "日期待核记录异常")?;
    if let Some(i) = pending.iter().position(|v| v == &entry) {
        pending.remove(i);
    }
    sqlx::query("UPDATE case_review_settings SET date_review=? WHERE case_id=?")
        .bind(json!(pending).to_string())
        .bind(&case_id)
        .execute(&mut *tx)
        .await
        .map_err(err)?;
    sqlx::query("UPDATE cases SET agg_key_dates=?,updated_at=datetime('now') WHERE id=?")
        .bind(json!(list).to_string())
        .bind(case_id)
        .execute(&mut *tx)
        .await
        .map_err(err)?;
    tx.commit().await.map_err(err)
}

pub fn combine_dates(old: &[Value], fresh: &[Value]) -> (Vec<Value>, Vec<Value>) {
    let mut merged = fresh.to_vec();
    let mut missing = vec![];
    let mut remaining = fresh.to_vec();
    for entry in old {
        if let Some(original) = entry.get("confirmed_for") {
            if let Some(i) = merged.iter().position(|v| v == original) {
                merged.remove(i);
            }
            if let Some(i) = remaining.iter().position(|v| v == original) {
                remaining.remove(i);
            }
            merged.push(entry.clone());
        } else if let Some(i) = remaining.iter().position(|v| v == entry) {
            remaining.remove(i);
        } else {
            missing.push(entry.clone());
            merged.push(entry.clone());
        }
    }
    (merged, missing)
}
#[tauri::command]
pub async fn decide_case_date(
    pool: tauri::State<'_, SqlitePool>,
    case_id: String,
    entry: Value,
    remove: bool,
) -> Result<(), String> {
    let mut tx = pool.begin().await.map_err(err)?;
    let (old,missing):(String,String)=sqlx::query_as("SELECT c.agg_key_dates,s.date_review FROM cases c JOIN case_review_settings s ON c.id=s.case_id WHERE c.id=?")
        .bind(&case_id).fetch_one(&mut *tx).await.map_err(err)?;
    for (i, text) in [missing, old].iter().enumerate() {
        if i == 1 && !remove {
            break;
        }
        let mut list: Vec<Value> = serde_json::from_str(text).map_err(|_| "日期格式异常")?;
        let at = list
            .iter()
            .rposition(|v| v == &entry)
            .ok_or("日期已变化，请重新核对")?;
        list.remove(at);
        sqlx::query(if i == 0 {
            "UPDATE case_review_settings SET date_review=? WHERE case_id=?"
        } else {
            "UPDATE cases SET agg_key_dates=?,updated_at=datetime('now') WHERE id=?"
        })
        .bind(json!(list).to_string())
        .bind(&case_id)
        .execute(&mut *tx)
        .await
        .map_err(err)?;
    }
    tx.commit().await.map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{case_lifecycle as life, material_queue as mq};
    async fn fixture() -> SqlitePool {
        let p = crate::db::init_pool(":memory:").await.unwrap();
        sqlx::query("INSERT INTO cases(id,name,source_folder,legal_domain) VALUES('test','测试','virtual','criminal')").execute(&p).await.unwrap();
        p
    }
    #[tokio::test]
    async fn manual_deadline_survives_reanalysis() {
        let old = json!({"event":"上诉期","date":"2026-12-02","note":"甲","expires_at":null});
        let confirmed = json!({"confirmed_for":old,"event":"上诉期","note":"核对原页","expires_at":"2026-12-17"});
        assert!(needs_deadline(&old));
        assert!(!needs_deadline(&confirmed));
        assert_eq!(
            combine_dates(&[confirmed.clone()], &[old]),
            (vec![confirmed.clone()], vec![])
        );
        assert_eq!(
            combine_dates(&[confirmed.clone()], &[]),
            (vec![confirmed], vec![])
        );
    }
    #[tokio::test]
    async fn scope_roundtrip_is_local_and_optimistic() {
        let p = fixture().await;
        let data = Scope {
            clients: vec!["委托丙".into()],
            represented: vec![" 甲 ".into()],
            mandate: "一审".into(),
        };
        store_scope(&p, "test".into(), 0, data.clone())
            .await
            .unwrap();
        assert!(store_scope(&p, "test".into(), 0, Scope::default())
            .await
            .is_err());
        store_scope(&p, "test".into(), 1, data).await.unwrap();
        let view = review_data(&p, "test".into()).await.unwrap();
        assert_eq!(view["scope"]["represented"], json!(["甲"]));
        assert_eq!(view["revision"], 1);
        assert_eq!(view["stale"], true);
        assert_eq!(view["stale_execution"], json!([]));
        sqlx::query("INSERT INTO chat_messages(id,case_id,role,content) VALUES ('m','test','user','虚构提问')").execute(&p).await.unwrap();
        store_scope(&p, "test".into(), 1, Scope::default())
            .await
            .unwrap();
        let n: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM case_review_history WHERE message_id='m' AND revision=1",
        )
        .fetch_one(&p)
        .await
        .unwrap();
        assert_eq!(n, 1);
        assert_eq!(scope(&p, "test").await.unwrap().0, 2)
    }
    #[tokio::test]
    async fn execution_scope_changes_invalidate_older_reports() {
        let p = fixture().await;
        let get = || execution_snapshot(&p, "test");
        get()
            .await
            .unwrap()
            .save(&p, "test", 1, "risk1", "t")
            .await
            .unwrap();
        get()
            .await
            .unwrap()
            .save(&p, "test", 2, "deep1", "t")
            .await
            .unwrap();
        let before = get().await.unwrap();
        assert!(before.check(3).is_ok());
        sqlx::query("UPDATE case_review_settings SET revision=1,risk_path=NULL,deep_path=NULL,full_path=NULL WHERE case_id='test'").execute(&p).await.unwrap();
        assert!(before.save(&p, "test", 3, "old", "t").await.is_err());
        let changed = get().await.unwrap();
        assert!(changed.check(2).is_err());
        assert_eq!(changed.stale().len(), 2);
        changed.save(&p, "test", 1, "risk2", "t").await.unwrap();
        let updated = get().await.unwrap();
        assert!(updated.check(2).is_ok());
        assert!(updated.check(3).is_err());
        updated.save(&p, "test", 2, "deep2", "t").await.unwrap();
        get()
            .await
            .unwrap()
            .save(&p, "test", 3, "full2", "t")
            .await
            .unwrap();
        assert!(get().await.unwrap().stale().is_empty());
    }
    #[tokio::test]
    async fn archive_rolls_back_both_writes() {
        let p = fixture().await;
        let make = || life::CaseLifecycleInput {
            case_id: "test".into(),
            occurred_on: Some("2026-12-17".into()),
            note: Some("归档".into()),
        };
        sqlx::query("CREATE TRIGGER test_fail BEFORE INSERT ON case_archive_audits WHEN new.action='archive' BEGIN SELECT RAISE(ABORT,'reject'); END").execute(&p).await.unwrap();
        assert!(life::close_archive(&p, make()).await.is_err());
        assert!(life::list_audits(&p, "test").await.unwrap().is_empty());
        assert!(crate::db::cases::get_case(&p, "test")
            .await
            .unwrap()
            .unwrap()
            .closed_at
            .is_none());
        sqlx::query("DROP TRIGGER test_fail")
            .execute(&p)
            .await
            .unwrap();
        let c = life::close_archive(&p, make()).await.unwrap();
        assert_eq!(c.archived_at.as_deref(), Some("2026-12-17"));
        assert_eq!(life::list_audits(&p, "test").await.unwrap().len(), 2);
        assert!(life::restore_case(&p, make())
            .await
            .unwrap()
            .archived_at
            .is_none());
    }
    #[test]
    fn previous_dates_are_not_silently_removed() {
        let a = json!({"event":"上诉期","note":"甲"});
        let b = json!({"event":"上诉期","note":"乙"});
        let (all, missing) = combine_dates(&[a.clone(), b.clone()], &[a]);
        assert_eq!(all.len(), 2);
        assert_eq!(missing, vec![b]);
        assert_eq!(combine_dates(&all, &all).0, all)
    }
    #[tokio::test]
    async fn no_date_requires_manual_input_and_reused_reference_is_blocked() {
        let p = fixture().await;
        let mut c = p.acquire().await.unwrap();
        let mut row = crate::llm::global_extract::RepaymentExtract {
            amount: Some(2.),
            reference_no: Some("A17".into()),
            ..Default::default()
        };
        stage_payments(&mut c, "test", &[row]).await.unwrap();
        drop(c);
        let id: String = sqlx::query_scalar("SELECT id FROM payment_review")
            .fetch_one(&p)
            .await
            .unwrap();
        assert!(decide(&p, "test", &id, true, true, None).await.is_err());
        decide(&p, "test", &id, true, true, Some("2026-12-16".into()))
            .await
            .unwrap();
        let mut c = p.acquire().await.unwrap();
        row = crate::llm::global_extract::RepaymentExtract {
            amount: Some(3.),
            reference_no: Some("A17".into()),
            paid_at: Some("2026-12-17".into()),
            ..Default::default()
        };
        stage_payments(&mut c, "test", &[row]).await.unwrap();
        drop(c);
        let id: String =
            sqlx::query_scalar("SELECT id FROM payment_review WHERE decision='pending'")
                .fetch_one(&p)
                .await
                .unwrap();
        assert!(decide(&p, "test", &id, true, true, None).await.is_err());
        assert_eq!(
            crate::db::payments::list_by_case(&p, "test")
                .await
                .unwrap()
                .len(),
            1
        );
    }
    #[tokio::test]
    async fn same_day_different_receipts_need_individual_decisions() {
        let p = fixture().await;
        let data = ["A01", "A02"].map(|n| crate::llm::global_extract::RepaymentExtract {
            amount: Some(5000.0),
            paid_at: Some("2026-12-15".into()),
            reference_no: Some(n.into()),
            ..Default::default()
        });
        let mut c = p.acquire().await.unwrap();
        for _ in 0..2 {
            stage_payments(&mut c, "test", &data).await.unwrap();
        }
        drop(c);
        let ids: Vec<String> = sqlx::query_scalar("SELECT id FROM payment_review")
            .fetch_all(&p)
            .await
            .unwrap();
        assert_eq!(ids.len(), 2);
        assert!(crate::db::payments::list_by_case(&p, "test")
            .await
            .unwrap()
            .is_empty());
        assert!(decide(&p, "other", &ids[0], true, false, None)
            .await
            .is_err());
        decide(&p, "test", &ids[0], true, false, None)
            .await
            .unwrap();
        assert!(decide(&p, "test", &ids[0], true, true, None).await.is_err());
        assert!(decide(&p, "test", &ids[1], true, false, None)
            .await
            .is_err());
        decide(&p, "test", &ids[1], true, true, None).await.unwrap();
        assert_eq!(
            crate::db::payments::list_by_case(&p, "test")
                .await
                .unwrap()
                .iter()
                .map(|v| v.amount)
                .sum::<f64>(),
            10000.
        );
    }
    #[tokio::test]
    async fn scope_enforced_at_requeue_and_after_claim() {
        let p = fixture().await;
        for (doc, choice) in [
            ("A", "index_only"),
            ("B", "excluded"),
            ("C", "recognize"),
            ("D", "recognize"),
            ("E", "recognize"),
        ] {
            sqlx::query("INSERT INTO documents(id,case_id,source_path,filename,extraction_status) VALUES(?,'test',?,?,'done')").bind(doc).bind(doc).bind(doc).execute(&p).await.unwrap();
            sqlx::query("INSERT INTO material_source_decisions(case_id,source_path,disposition,document_id) VALUES('test',?,?,?)").bind(doc).bind(choice).bind(doc).execute(&p).await.unwrap();
        }
        for (id, source) in [("D", "user"), ("E", "ai_suggest")] {
            sqlx::query("INSERT INTO document_tags(id,document_id,namespace,value,source) VALUES(?,?,'importance','忽略',?)").bind(id).bind(id).bind(source).execute(&p).await.unwrap();
        }
        let ids: Vec<String> = sqlx::query_scalar("SELECT id FROM recognition_allowed ORDER BY id")
            .fetch_all(&p)
            .await
            .unwrap();
        assert_eq!(ids, ["C", "E"]);
        let item = |n: &str| mq::MaterialQueueItemInput {
            source_path: n.into(),
            document_id: Some(n.into()),
        };
        let opts = mq::RetryOptions {
            backend: None,
            cache_ids: ["C".into()].into(),
        };
        for id in ["A", "B", "D"] {
            assert!(
                mq::create_checked_batch(&p, "test", &[item("C"), item(id)], Some(&opts))
                    .await
                    .is_err()
            );
        }
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM documents WHERE extraction_status='done'"
            )
            .fetch_one(&p)
            .await
            .unwrap(),
            5
        );
        let batch = mq::create_checked_batch(&p, "test", &[item("C")], Some(&opts))
            .await
            .unwrap();
        mq::start_batch(&p, &batch.batch.id).await.unwrap();
        let row = mq::claim_next(&p, &batch.batch.id).await.unwrap().unwrap();
        let token = row.claim_token.unwrap();
        assert!(mq::execution_allowed(&p, &row.id, &token).await.unwrap());
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT text_only_retry FROM material_processing_items")
                .fetch_one(&p)
                .await
                .unwrap(),
            1
        );
        crate::db::document_tags::set_importance(&p, "C", Some("忽略"))
            .await
            .unwrap();
        assert!(!mq::execution_allowed(&p, &row.id, &token).await.unwrap());
    }
}

#[derive(Debug, sqlx::FromRow, PartialEq)]
pub struct ExecutionSnapshot {
    pub revision: i64,
    pub risk: Option<String>,
    pub deep: Option<String>,
    full: Option<String>,
    risk_path: Option<String>,
    deep_path: Option<String>,
    full_path: Option<String>,
}

impl ExecutionSnapshot {
    fn legacy(&self) -> bool {
        self.revision == 0 && self.risk_path.is_none()
    }
    fn current_risk(&self) -> bool {
        self.risk.is_some() && (self.legacy() || self.risk == self.risk_path)
    }
    fn current_deep(&self) -> bool {
        self.current_risk() && self.deep.is_some() && (self.legacy() || self.deep == self.deep_path)
    }
    fn stale(&self) -> Vec<&'static str> {
        let mut list = Vec::new();
        if self.risk.is_some() && !self.current_risk() {
            list.push("风险报告")
        }
        if self.deep.is_some() && !self.current_deep() {
            list.push("深挖报告")
        }
        if self.full.is_some()
            && (!self.current_deep() || (!self.legacy() && self.full != self.full_path))
        {
            list.push("完整报告")
        }
        list
    }
    pub fn check(&self, step: u8) -> Result<(), String> {
        if step >= 2 && !self.current_risk() {
            return Err("风险报告缺失或已过期，请按当前代理范围重新查询".into());
        }
        if step >= 3 && !self.current_deep() {
            return Err("深挖报告缺失或已过期，请按当前风险报告重新深挖".into());
        }
        Ok(())
    }
    pub async fn save(
        &self,
        pool: &SqlitePool,
        id: &str,
        step: u8,
        path: &str,
        now: &str,
    ) -> Result<(), String> {
        self.check(step)?;
        let mut tx = pool.begin().await.map_err(err)?;
        sqlx::query("INSERT INTO case_review_settings(case_id) VALUES(?) ON CONFLICT DO NOTHING")
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        let (update,link)=match step{
            1=>("UPDATE cases SET risk_assessment_path=?,risk_assessment_at=?", "UPDATE case_review_settings SET risk_path=?,deep_path=NULL,full_path=NULL WHERE case_id=?"),
            2=>("UPDATE cases SET deep_dive_report_path=?,deep_dive_at=?", "UPDATE case_review_settings SET risk_path=?,deep_path=?,full_path=NULL WHERE case_id=?"),
            3=>("UPDATE cases SET full_report_path=?,full_report_at=?", "UPDATE case_review_settings SET risk_path=?,deep_path=?,full_path=? WHERE case_id=?"),
            _=>return Err("报告类型错误".into())
        };
        let sql=format!("{update} WHERE id=? AND risk_assessment_path IS ? AND deep_dive_report_path IS ? AND full_report_path IS ?
            AND (SELECT revision FROM case_review_settings WHERE case_id=cases.id)=?");
        let result = sqlx::query(&sql)
            .bind(path)
            .bind(now)
            .bind(id)
            .bind(&self.risk)
            .bind(&self.deep)
            .bind(&self.full)
            .bind(self.revision)
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        if result.rows_affected() != 1 {
            return Err("代理范围或执行报告已变更，未采用本次结果".into());
        }
        let mut q = sqlx::query(link);
        if step >= 2 {
            q = q.bind(&self.risk)
        }
        if step >= 3 {
            q = q.bind(&self.deep)
        }
        q.bind(path).bind(id).execute(&mut *tx).await.map_err(err)?;
        tx.commit().await.map_err(err)
    }
}

pub async fn execution_snapshot(pool: &SqlitePool, id: &str) -> Result<ExecutionSnapshot, String> {
    sqlx::query_as("SELECT COALESCE(s.revision,0) AS revision,c.risk_assessment_path AS risk,c.deep_dive_report_path AS deep,c.full_report_path AS full,s.risk_path,s.deep_path,s.full_path
        FROM cases c LEFT JOIN case_review_settings s ON s.case_id=c.id WHERE c.id=?")
        .bind(id).fetch_one(pool).await.map_err(err)
}

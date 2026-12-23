//! 只读原始 PDF，编页从 1 起算。不写入案件目录，不合并或修改 PDF。
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use std::{
    collections::HashSet,
    io::Write,
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub struct Row {
    id: String,
    filename: String,
    category: String,
    first: u32,
    last: u32,
    sha256: String,
}
#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub struct Preview {
    rows: Vec<Row>,
    gaps: Vec<String>,
}

pub(crate) fn page_info(path: &Path) -> Result<(u32, String), String> {
    let file = std::fs::File::open(path).map_err(|_| "无法打开原文件")?;
    use std::io::Read;
    let mut bytes = Vec::new();
    const LIMIT: u64 = 256 * 1024 * 1024;
    file.take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "文件读取失败")?;
    if bytes.len() as u64 > LIMIT {
        return Err("超过 256 MB，请人工编页".into());
    }
    let n = pdf_inspector::process_pdf_mem(&bytes)
        .map_err(|_| "PDF 页数读取失败，请核对加密或损坏情况")?
        .page_count;
    if n == 0 {
        return Err("没有可读取页".into());
    }
    Ok((n, format!("{:x}", Sha256::digest(&bytes))))
}

async fn preview(pool: &SqlitePool, case_id: &str, ids: &[String]) -> Result<Preview, String> {
    let mut seen = HashSet::new();
    let mut result = Preview {
        rows: vec![],
        gaps: vec![],
    };
    let mut start = 1u32;
    if ids.is_empty() {
        return Err("请选择本案原件".into());
    }
    for id in ids {
        if !seen.insert(id) {
            return Err("材料重复，请核对目录".into());
        }
        let doc = crate::db::documents::get_document_by_id(pool, id)
            .await
            .map_err(|e| e.to_string())?
            .filter(|d| d.case_id == case_id && !d.is_ai_artifact && d.deleted_at.is_none())
            .ok_or("材料已失效或不属于本案")?;
        let path = PathBuf::from(&doc.source_path);
        if doc.missing {
            result.gaps.push(format!("{} · 原件缺失", doc.filename));
            continue;
        }
        if !path
            .extension()
            .is_some_and(|x| x.eq_ignore_ascii_case("pdf"))
        {
            result
                .gaps
                .push(format!("{} · 请先另存为 PDF 或取消选入", doc.filename));
            continue;
        }
        let check = tokio::task::spawn_blocking(move || page_info(&path))
            .await
            .map_err(|_| "读取 PDF 失败")?;
        match check {
            Err(e) => result.gaps.push(format!("{} · {}", doc.filename, e)),
            Ok((pages, sha256)) => {
                let next = start.checked_add(pages).ok_or("页码超出范围")?;
                result.rows.push(Row {
                    id: id.clone(),
                    category: doc.category.unwrap_or_default(),
                    filename: doc.filename,
                    first: start,
                    last: next - 1,
                    sha256,
                });
                start = next;
            }
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn preview_case_volume(
    pool: tauri::State<'_, SqlitePool>,
    case_id: String,
    ids: Vec<String>,
) -> Result<Preview, String> {
    preview(&pool, &case_id, &ids).await
}

fn save_index(path: &Path, plan: &Preview) -> Result<(), String> {
    if plan.rows.is_empty() || !plan.gaps.is_empty() {
        return Err("请先处理缺件".into());
    }
    if !path
        .extension()
        .is_some_and(|x| x.eq_ignore_ascii_case("txt"))
    {
        return Err("请指定新的 .txt 文件".into());
    }
    let mut text=String::from("\u{feff}卷内目录（按所选 PDF 顺序编页，目录本身不计入页码）\r\n序号\t起止页\t分类\t文件名\tSHA-256\r\n");
    for (i, r) in plan.rows.iter().enumerate() {
        let clean = |s: &str| s.replace(['\t', '\r', '\n'], " ");
        text.push_str(&format!(
            "{}\t{}–{}\t{}\t{}\t{}\r\n",
            i + 1,
            r.first,
            r.last,
            clean(&r.category),
            clean(&r.filename),
            r.sha256
        ));
    }
    let mut f = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path)
        .map_err(|e| format!("目录创建失败，请选择未占用的新文件名。{e}"))?;
    f.write_all(text.as_bytes())
        .and_then(|_| f.sync_all())
        .map_err(|e| format!("目录未完整保存。{e}"))
}

#[tauri::command]
pub async fn export_case_volume(
    pool: tauri::State<'_, SqlitePool>,
    case_id: String,
    plan: Preview,
    path: String,
) -> Result<(), String> {
    let path = PathBuf::from(path);
    let parent = path
        .parent()
        .and_then(|p| p.canonicalize().ok())
        .ok_or("请选择已存在的独立目录")?;
    let folders: Vec<String> =
        sqlx::query_scalar("SELECT source_folder FROM cases WHERE source_folder IS NOT NULL")
            .fetch_all(&*pool)
            .await
            .map_err(|e| e.to_string())?;
    if folders
        .iter()
        .filter(|p| !p.is_empty())
        .filter_map(|p| Path::new(p).canonicalize().ok())
        .any(|p| parent.starts_with(p))
    {
        return Err("请选择案件来源文件夹以外的位置".into());
    }
    let ids = plan.rows.iter().map(|r| r.id.clone()).collect::<Vec<_>>();
    if preview(&pool, &case_id, &ids).await? != plan {
        return Err("材料或顺序已变化，请重新预览".into());
    }
    save_index(&path, &plan)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn pdf(n: usize) -> Vec<u8> {
        let kids = (0..n)
            .map(|i| format!("{} 0 R", i + 3))
            .collect::<Vec<_>>()
            .join(" ");
        let mut parts = vec![
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            format!("<< /Type /Pages /Kids [{kids}] /Count {n} >>"),
        ];
        for _ in 0..n {
            parts.push(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << >> >>"
                    .to_string(),
            );
        }
        let mut s = "%PDF-1.4\n".to_string();
        let mut xref = format!("xref\n0 {}\n0000000000 65535 f \n", n + 3);
        for (i, item) in parts.iter().enumerate() {
            xref.push_str(&format!("{:010} 00000 n \n", s.len()));
            s.push_str(&format!("{} 0 obj\n{}\nendobj\n", i + 1, item));
        }
        format!(
            "{s}{xref}trailer\n<< /Root 1 0 R /Size {} >>\nstartxref\n{}\n%%EOF\n",
            n + 3,
            s.len()
        )
        .into_bytes()
    }
    #[tokio::test]
    async fn ordered_index_and_unchanged_sources() {
        let p = crate::db::init_pool(":memory:").await.unwrap();
        let temp = tempfile::tempdir().unwrap();
        sqlx::query("INSERT INTO cases(id,name,source_folder) VALUES('c','test','fake')")
            .execute(&p)
            .await
            .unwrap();
        for (id, n) in [("A", 2), ("B", 3)] {
            let file = temp.path().join(format!("{id}.pdf"));
            std::fs::write(&file, pdf(n)).unwrap();
            sqlx::query("INSERT INTO documents(id,case_id,source_path,filename) VALUES(?,'c',?,?)")
                .bind(id)
                .bind(file.to_str())
                .bind(id)
                .execute(&p)
                .await
                .unwrap();
        }
        let ids = ["B".into(), "A".into()];
        let plan = preview(&p, "c", &ids).await.unwrap();
        assert!(plan.gaps.is_empty(), "{plan:?}");
        let dest = temp.path().join("卷内目录.txt");
        save_index(&dest, &plan).unwrap();
        let text = std::fs::read_to_string(&dest).unwrap();
        assert!(text.contains("1–3\t\tB") && text.contains("4–5\t\tA"));
        assert!(save_index(&dest, &plan).is_err());
        assert_eq!(std::fs::read(temp.path().join("A.pdf")).unwrap(), pdf(2));
        assert_eq!(std::fs::read(temp.path().join("B.pdf")).unwrap(), pdf(3));
        assert!(preview(&p, "other", &ids).await.is_err());
        std::fs::write(temp.path().join("A.pdf"), pdf(3)).unwrap();
        assert_ne!(plan, preview(&p, "c", &ids).await.unwrap());
    }
}

//! 合同审查模块(2026-06-17 · 非诉 tab「合同审查」功能)。
//!
//! 数据流:上传 .docx → `parse` 单次解析(段落编号文本 + run 结构)→ `analyze` LLM 审查
//! (结构化 JSON)→ `report` 出审查意见书 docx + `redline` 出修订批注版 docx(P2 整段批注 +
//! P3 行内修订痕迹 w:ins/w:del)。
//!
//! **Clean-room**:方法论参考杨卫薪律师 contract-copilot(CC BY-NC),prompt / schema / 引擎全自建,
//! 零照搬其知识 md 与 Python 代码。详见 `docs/提案-合同审查-2026-06-17.md`。

pub mod amounts;
pub mod analyze;
use std::sync::{LazyLock, Mutex};
use tokio::sync::oneshot;
type Registry = std::collections::HashMap<String, oneshot::Sender<()>>;
static ACTIVE: LazyLock<Mutex<Registry>> = LazyLock::new(|| Mutex::new(Registry::new()));

struct Ticket(String);
impl Drop for Ticket {
    fn drop(&mut self) {
        if let Ok(mut m) = ACTIVE.lock() {
            m.remove(&self.0);
        }
    }
}
fn register(id: String) -> Result<(Ticket, oneshot::Receiver<()>), String> {
    let mut m = ACTIVE.lock().map_err(|_| "任务状态异常")?;
    if m.contains_key(&id) {
        return Err("重复审查任务".into());
    }
    let (tx, rx) = oneshot::channel();
    m.insert(id.clone(), tx);
    Ok((Ticket(id), rx))
}
#[tauri::command]
pub fn stop_contract_review(job_id: String) -> Result<bool, String> {
    Ok(ACTIVE
        .lock()
        .map_err(|_| "任务状态异常")?
        .remove(&job_id)
        .is_some_and(|s| s.send(()).is_ok()))
}
#[cfg(test)]
mod cancel_tests {
    #[tokio::test]
    async fn stops_only_selected_job() {
        let (_a, rx) = super::register("contract-a".into()).unwrap();
        let (_b, mut other) = super::register("contract-b".into()).unwrap();
        assert!(super::stop_contract_review("contract-a".into()).unwrap());
        assert!(rx.await.is_ok());
        assert!(matches!(
            other.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ));
    }
}
pub mod parse;
pub mod redline;
pub mod report;

use serde::Serialize;

use analyze::{ContractReviewResult, Stance, Strictness};

/// 从 docx 路径推合同名(去扩展名)。
fn contract_name_from_path(path: &str) -> String {
    std::path::Path::new(path)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| "合同".to_string())
}

/// 审查命令返回给前端的载荷。
#[derive(Debug, Serialize)]
pub struct ContractReviewResponse {
    /// 从文件名推出的合同名(前端展示 + 导出时回传)
    pub contract_name: String,
    /// 非空段落数(给前端看体量)
    pub paragraph_count: usize,
    /// 结构化审查结果(风险清单 + 结论)
    pub result: ContractReviewResult,
    /// 审查意见书 Markdown(前端预览用)
    pub opinion_md: String,
}

/// P1 主命令:审查一份合同 .docx,返回风险清单 + 结论 + 意见书 MD。
///
/// 不落库、不依赖 pool —— 纯工具形态(合同未必属于某个案件)。失败透传真错(坑 #8)。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn review_contract_docx(
    docx_path: String,
    stance: String,
    strictness: String,
    contract_type_hint: String,
    transaction_goal: String,
    transaction_stage: String,
    negotiability: String,
    attachment_note: String,
    job_id: Option<String>,
) -> Result<ContractReviewResponse, String> {
    let (_ticket, cancel) = register(job_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()))?;
    let parsed = parse::parse_contract_docx(&docx_path)?;
    let numbered = parsed.numbered_text();
    if numbered.trim().is_empty() {
        return Err("合同正文为空,未解析到可审查的文字(可能是扫描件图片?请先 OCR)".to_string());
    }

    let settings = crate::settings::read_settings().unwrap_or_default();
    let config = crate::llm::LlmConfig::from_settings(&settings);
    let st = Stance::from_label(&stance);
    let strict = Strictness::from_label(&strictness);

    let review = analyze::review_contract(
        &config,
        &numbered,
        st,
        strict,
        &contract_type_hint,
        &transaction_goal,
        &transaction_stage,
        &negotiability,
        &attachment_note,
    );
    let result = tokio::select! {
        biased;
        _=cancel=>return Err("已停止本地审查，已发出的请求可能仍由服务方处理。".into()),
        response=review=>response.map_err(|e|format!("合同审查失败:{}",e))?,
    };

    let contract_name = contract_name_from_path(&docx_path);
    let opinion_md = report::build_opinion_md(
        &result,
        st.cn_short(),
        strict.cn_short(),
        &[],
        "工作稿（待律师复核）",
    );

    Ok(ContractReviewResponse {
        contract_name,
        paragraph_count: parsed.non_empty_count(),
        result,
        opinion_md,
    })
}

/// 导出审查意见书 Word。前端把 `review_contract_docx` 拿到的 `result` 原样回传。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_contract_opinion_docx(
    mut result: ContractReviewResult,
    contract_name: String,
    stance: String,
    strictness: String,
    document_status: String,
    facts_confirmed: bool,
    sources_verified: bool,
    lawyer_confirmed: bool,
    save_path: String,
) -> Result<String, String> {
    require_formal_gate(
        &document_status,
        facts_confirmed,
        sources_verified,
        lawyer_confirmed,
    )?;
    if document_status.trim() == "final" {
        for risk in &mut result.risks {
            risk.fact_status = "律师已核对".into();
            risk.legal_source_status = "律师已核验".into();
            risk.lawyer_review_status = "律师已确认".into();
        }
    }
    let st = Stance::from_label(&stance);
    let strict = Strictness::from_label(&strictness);
    let bytes = report::build_opinion_docx(
        &result,
        &contract_name,
        st.cn_short(),
        strict.cn_short(),
        &[],
        if document_status.trim() == "final" {
            "正式稿（律师已确认）"
        } else {
            "工作稿（待律师复核）"
        },
    )?;
    std::fs::write(&save_path, &bytes).map_err(|e| format!("写审查意见书 docx 失败:{}", e))?;
    Ok(save_path)
}

/// 导出修订批注版 docx 的结果摘要(给前端展示落痕情况)。
#[derive(Debug, Serialize)]
pub struct RedlineSummary {
    /// 落了行内修订痕迹(w:ins/w:del)的条数
    pub applied_inline: usize,
    /// 落了整段批注的条数
    pub applied_comment: usize,
    /// 未能落入正文、只在审查意见书提示的条目
    pub skipped: Vec<String>,
    /// 写盘路径
    pub saved_path: String,
}

/// 导出修订批注版 Word:在**原合同 docx** 上落 P2 整段批注 + P3 行内修订痕迹。
/// `src_docx_path` 是审查时上传的原合同;`result` 由前端从 review 结果原样回传。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_contract_redline_docx(
    src_docx_path: String,
    result: ContractReviewResult,
    author: String,
    document_status: String,
    facts_confirmed: bool,
    sources_verified: bool,
    lawyer_confirmed: bool,
    save_path: String,
) -> Result<RedlineSummary, String> {
    require_formal_gate(
        &document_status,
        facts_confirmed,
        sources_verified,
        lawyer_confirmed,
    )?;
    let settings = crate::settings::read_settings().unwrap_or_default();
    let author = resolve_comment_author(&author, &settings);
    let outcome = redline::build_redlined_docx(
        &src_docx_path,
        &result,
        &author,
        document_status.trim() != "final",
    )?;
    std::fs::write(&save_path, &outcome.docx)
        .map_err(|e| format!("写修订批注版 docx 失败:{}", e))?;
    Ok(RedlineSummary {
        applied_inline: outcome.applied_inline,
        applied_comment: outcome.applied_comment,
        skipped: outcome.skipped,
        saved_path: save_path,
    })
}

fn require_formal_gate(
    document_status: &str,
    facts_confirmed: bool,
    sources_verified: bool,
    lawyer_confirmed: bool,
) -> Result<(), String> {
    if document_status.trim() == "final"
        && !(facts_confirmed && sources_verified && lawyer_confirmed)
    {
        return Err("正式稿导出被拦截：请先完成材料事实、法源有效性和执业律师三项复核。".into());
    }
    Ok(())
}

fn resolve_comment_author(author_override: &str, settings: &crate::settings::Settings) -> String {
    [
        Some(author_override),
        settings.contract_review_comment_author.as_deref(),
        settings.user_display_name.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(str::trim)
    .find(|value| !value.is_empty())
    .unwrap_or("合同审查（CaseBoard）")
    .to_string()
}

#[cfg(test)]
mod author_tests {
    use super::{require_formal_gate, resolve_comment_author};

    #[test]
    fn comment_author_uses_documented_priority() {
        let mut settings = crate::settings::Settings {
            user_display_name: Some("显示姓名".into()),
            contract_review_comment_author: Some("默认批注人".into()),
            ..Default::default()
        };
        assert_eq!(resolve_comment_author("本次作者", &settings), "本次作者");
        assert_eq!(resolve_comment_author("", &settings), "默认批注人");
        settings.contract_review_comment_author = Some(" ".into());
        assert_eq!(resolve_comment_author("", &settings), "显示姓名");
        settings.user_display_name = None;
        assert_eq!(
            resolve_comment_author("", &settings),
            "合同审查（CaseBoard）"
        );
    }

    #[test]
    fn formal_export_requires_all_three_checks() {
        assert!(require_formal_gate("draft", false, false, false).is_ok());
        assert!(require_formal_gate("final", true, true, false).is_err());
        assert!(require_formal_gate("final", true, true, true).is_ok());
    }
}

/// 把旧版 `.doc` / `.rtf` / `.odt` 合同转成 `.docx`,返回转换后文件路径(临时目录)。
///
/// 合同审查引擎(parse/redline)只吃 `.docx` 结构;拖入旧 `.doc` 时前端先调本命令转换再审查。
/// macOS 用系统 `textutil`(自带);Windows/Linux 尝试 LibreOffice(`soffice`),没装则透传
/// 清晰错误引导用户在 Word 里「另存为 .docx」。失败真错透传(坑 #8)。
#[tauri::command]
pub async fn convert_doc_to_docx(src_path: String) -> Result<String, String> {
    let src = std::path::Path::new(&src_path);
    if !src.exists() {
        return Err(format!("文件不存在:{}", src_path));
    }
    let stem = src
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("合同")
        .to_string();
    let out_dir = std::env::temp_dir().join("caseboard_contract_convert");
    std::fs::create_dir_all(&out_dir).map_err(|e| format!("创建临时目录失败:{}", e))?;
    let out_path = out_dir.join(format!("{}.docx", stem));

    #[cfg(target_os = "macos")]
    {
        let out = std::process::Command::new("textutil")
            .arg("-convert")
            .arg("docx")
            .arg(&src_path)
            .arg("-output")
            .arg(&out_path)
            .output()
            .map_err(|e| format!("调 textutil 失败:{}", e))?;
        if !out.status.success() {
            return Err(format!(
                "textutil 转换失败:{}",
                String::from_utf8_lossy(&out.stderr)
            ));
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Windows/Linux:尝试 LibreOffice(soffice --headless --convert-to docx),
        // 输出 <outdir>/<stem>.docx。裸名 spawn 不经 shell,挨个候选试(坑 #21 外部命令名跨平台)。
        let candidates: &[&str] = if cfg!(windows) {
            &["soffice.exe", "soffice", "soffice.com"]
        } else {
            &["libreoffice", "soffice"]
        };
        let mut ok = false;
        let mut last_err = String::new();
        for bin in candidates {
            let mut cmd = std::process::Command::new(bin);
            cmd.arg("--headless")
                .arg("--convert-to")
                .arg("docx")
                .arg("--outdir")
                .arg(&out_dir)
                .arg(&src_path);
            // Windows 下隐藏 LibreOffice 控制台窗口,避免转换时闪黑框。
            crate::proc_util::hide_console_window_std(&mut cmd);
            match cmd.output() {
                Ok(o) if o.status.success() => {
                    ok = true;
                    break;
                }
                Ok(o) => last_err = String::from_utf8_lossy(&o.stderr).to_string(),
                Err(e) => last_err = e.to_string(),
            }
        }
        if !ok {
            return Err(format!(
                "本机未找到可用的转换工具(LibreOffice / soffice),无法把旧 .doc 自动转 .docx。\
                 请在 Word 里把合同「另存为 .docx」后再拖入。详情:{}",
                last_err
            ));
        }
    }

    if !out_path.exists() {
        return Err(format!("转换后未生成 docx:{}", out_path.display()));
    }
    out_path
        .to_str()
        .map(|s| s.to_string())
        .ok_or_else(|| "转换后路径含非法 UTF-8".to_string())
}

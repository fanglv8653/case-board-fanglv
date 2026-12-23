//! 文档内「关键词搜索 → 定位到页」(2026-06-20 · 源文件看板)。
//!
//! 在已抽取的 .md 文本里按页搜索关键词,返回命中页码 + 摘要,前端点一下跳那一页。
//! 页码来源:抽取时写入的 `--- 第 N 页 ---` 标记(paddle_vl / 本机 vision 多页件带)
//! 或换页符 `\f`(部分文本 PDF)。都没有 → 页码 None(旧文档,提示重抽后可定位)。
//!
//! ⚠️ 纯增量、原生方案:不依赖 pdf.js,大扫描件无副作用(advisor 定:搜索与渲染器解耦)。

use serde::Serialize;

/// 一条命中(按页聚合:一页一条,带该页命中次数 + 一段摘要)。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SearchHit {
    /// 命中所在页码(1-based);None = 文本无页码标记,无法定位(旧文档)。
    pub page: Option<i64>,
    /// 含关键词的一小段上下文摘要。
    pub snippet: String,
    /// 该页命中次数。
    pub count: usize,
    pub mode: &'static str,
}

/// 摘要左右各取的字符数。
const SNIPPET_HALF: usize = 40;

/// 把抽取文本按页切分:`Vec<(页码, 该页文本)>`。
/// 优先认 `--- 第 N 页 ---` 标记;否则认换页符 `\f`;都没有 → 整篇一段、页码 None。
fn split_pages(text: &str) -> Vec<(Option<i64>, String)> {
    let re = regex::Regex::new(r"(?m)^---\s*第\s*(\d+)\s*页\s*---\s*$").unwrap();
    let marks: Vec<(usize, usize, i64)> = re
        .captures_iter(text)
        .filter_map(|c| {
            let m = c.get(0)?;
            let n = c.get(1)?.as_str().parse::<i64>().ok()?;
            Some((m.start(), m.end(), n))
        })
        .collect();
    if !marks.is_empty() {
        let mut out = Vec::with_capacity(marks.len());
        for (i, &(_, end, page)) in marks.iter().enumerate() {
            let content_end = marks.get(i + 1).map(|m| m.0).unwrap_or(text.len());
            out.push((Some(page), text[end..content_end].to_string()));
        }
        return out;
    }
    if text.contains('\u{000C}') {
        return text
            .split('\u{000C}')
            .enumerate()
            .map(|(i, s)| (Some(i as i64 + 1), s.to_string()))
            .collect();
    }
    vec![(None, text.to_string())]
}

// 仅忽略相邻汉字间的空白，不拼接被空白隔开的数字、拉丁字母或不同页。
fn pattern(term: &str) -> Option<regex::Regex> {
    let mut expr = String::from("(?i)");
    let mut last_han = false;
    for c in term.chars() {
        let han = matches!(c,'㐀'..='鿿'|'𠀀'..='𲎯');
        if han && last_han {
            expr.push_str(r"\s*");
        }
        expr.push_str(&regex::escape(&c.to_string()));
        last_han = han;
    }
    regex::Regex::new(&expr).ok()
}

pub fn search_pages(text: &str, query: &str, max_pages: usize) -> Vec<SearchHit> {
    if query.trim().is_empty() || max_pages == 0 {
        return vec![];
    }
    let terms: Vec<_> = query.split_whitespace().collect();
    let Some(patterns) = terms
        .iter()
        .map(|term| pattern(term))
        .collect::<Option<Vec<_>>>()
    else {
        return vec![];
    };
    let mut hits = vec![];
    for (page, content) in split_pages(text) {
        // 无分页的整篇文本无法证明多个词同页。
        if page.is_none() && terms.len() > 1 {
            continue;
        }
        let Some(first) = patterns[0].find(&content) else {
            continue;
        };
        if !patterns.iter().skip(1).all(|p| p.is_match(&content)) {
            continue;
        }
        let before = content[..first.start()]
            .chars()
            .rev()
            .take(SNIPPET_HALF)
            .collect::<Vec<_>>();
        let after = content[first.end()..].chars().take(SNIPPET_HALF);
        let snippet = before
            .into_iter()
            .rev()
            .chain(first.as_str().chars())
            .chain(after)
            .collect::<String>();
        let (mode, count) = if terms.len() > 1 {
            ("同页多词", 1)
        } else {
            let mode = if patterns[0]
                .find_iter(&content)
                .any(|m| m.as_str().chars().any(char::is_whitespace))
            {
                "含断行或空格"
            } else {
                "连续命中"
            };
            (mode, patterns[0].find_iter(&content).count())
        };
        hits.push(SearchHit {
            page,
            snippet,
            count,
            mode,
        });
        if hits.len() == max_pages {
            break;
        }
    }
    hits
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn same_page_only() {
        let s = "--- 第 3 页 ---\n借\n款凭证 A1\n--- 第 8 页 ---\n借款 B2";
        let hits = search_pages(s, "借款 a1", 50);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].page, Some(3));
        assert!(hits[0].snippet.contains("借\n款"));
        assert!(search_pages(s, "A1 B2", 50).is_empty());
        assert!(search_pages("12 34", "1234", 1).is_empty());
        assert_eq!(search_pages("借 款", "借款", 2)[0].page, None);
        assert!(search_pages("借款 A1", "借款 A1", 2).is_empty());
        assert_eq!(search_pages("a\u{000c}a A", "a", 2)[1].count, 2);
    }
}

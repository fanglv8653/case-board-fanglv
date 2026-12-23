//! 确定性核算。只接受可明确解析的人民币金额和简单表格，跳过行单独报告。
use super::parse::{self, ParsedContract};
use serde::Serialize;

#[derive(Serialize, Debug)]
pub struct Check {
    at: String,
    source: String,
    result: String,
    delta_fen: Option<i64>,
}

fn decimal(s: &str) -> Option<i64> {
    let s = s
        .trim()
        .trim_start_matches(['¥', '￥'])
        .trim_end_matches('元')
        .trim();
    let (int, frac) = s.split_once('.').unwrap_or((s, ""));
    if int.is_empty() || frac.len() > 2 || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut num = 0i64;
    for (i, part) in int.split([',', '，']).enumerate() {
        if (i > 0 && part.len() != 3)
            || (i == 0 && part.len() > 3 && int.contains([',', '，']))
            || part.is_empty()
        {
            return None;
        }
        for b in part.bytes() {
            if !b.is_ascii_digit() {
                return None;
            }
            num = num.checked_mul(10)?.checked_add((b - b'0') as i64)?;
        }
    }
    num.checked_mul(100)?
        .checked_add(format!("{:0<2}", frac).parse().ok()?)
}

fn upper(s: &str) -> Option<i64> {
    let s = s
        .replace(['圆', '圓'], "元")
        .replace('萬', "万")
        .replace('億', "亿")
        .replace('陸', "陆")
        .replace('貳', "贰");
    let (int, frac) = s.trim_end_matches(['整', '正']).split_once('元')?;
    if int.is_empty() {
        return None;
    }
    let digit = |c| {
        "零壹贰叁肆伍陆柒捌玖"
            .chars()
            .position(|n| n == c)
            .map(|d| d as i64)
    };
    let (mut total, mut group, mut number, mut last, mut prev) =
        (0i64, 0i64, None, 10000, i64::MAX);
    for ch in int.chars() {
        if ch == '零' {
            if number.is_some() {
                return None;
            }
            continue;
        }
        if let Some(d) = digit(ch) {
            if number.replace(d).is_some() {
                return None;
            }
            continue;
        }
        match ch {
            '拾' | '佰' | '仟' => {
                let unit = match ch {
                    '拾' => 10,
                    '佰' => 100,
                    _ => 1000,
                };
                if unit >= last {
                    return None;
                }
                group += number.take()? * unit;
                last = unit;
            }
            '万' | '亿' => {
                let unit = if ch == '万' { 10_000 } else { 100_000_000 };
                group += number.take().unwrap_or(0);
                if unit >= prev || group == 0 {
                    return None;
                }
                total += group * unit;
                group = 0;
                last = 10000;
                prev = unit;
            }
            _ => return None,
        }
    }
    let mut sum = (total + group + number.take().unwrap_or(0)) * 100;
    let mut last = 100;
    for c in frac.chars() {
        if c == '零' && number.is_none() {
            continue;
        }
        if let Some(n) = digit(c) {
            if number.replace(n).is_some() {
                return None;
            }
            continue;
        }
        let u = match c {
            '角' => 10,
            '分' => 1,
            _ => return None,
        };
        if u >= last {
            return None;
        }
        sum += number.take()? * u;
        last = u
    }
    if number.is_some() {
        None
    } else {
        Some(sum)
    }
}

fn compare(at: String, source: String, observed: Option<i64>, calculated: Option<i64>) -> Check {
    let delta = observed.zip(calculated).map(|(a, b)| a - b);
    let fmt = |n: i64| {
        format!(
            "{}{}.{:02}",
            if n < 0 { "-" } else { "" },
            n.abs() / 100,
            n.abs() % 100
        )
    };
    let result = match (delta, calculated) {
        (Some(d), Some(b)) => format!("核算值 {} 元，原列金额减核算值为 {} 元", fmt(b), fmt(d)),
        _ => "格式或分项不完整，请人工复核".into(),
    };
    Check {
        at,
        source,
        result,
        delta_fen: delta,
    }
}

fn spans(xml: &str, tag: &str) -> Vec<(usize, usize)> {
    let mut out = vec![];
    let mut from = 0;
    while let Some((a, b)) = parse::next_element_span(xml, tag, from) {
        out.push((a, b));
        from = b;
    }
    out
}
fn check(doc: &ParsedContract) -> Vec<Check> {
    let mut out = vec![];
    let re=regex::Regex::new(r"(?:^|[^0-9.,，负\-])([0-9][0-9,，]*(?:\.[0-9]+)?)元?[（(]?(?:人民币)?大写[:：]?[）)]?(?:人民币)?([零壹贰貳叁肆伍陆陸柒捌玖拾佰仟万萬亿億元圆圓角分整正]+)").unwrap();
    for p in &doc.paragraphs {
        let source = p.text();
        let s = source.split_whitespace().collect::<String>();
        for cap in re.captures_iter(&s) {
            out.push(compare(
                format!("正文第 {} 段 · 大小写", p.index + 1),
                source.clone(),
                decimal(&cap[1]),
                upper(&cap[2]),
            ));
        }
    }
    let xml = &doc.raw_document_xml;
    for (idx, (a, b)) in spans(xml, "w:tbl").into_iter().enumerate() {
        let tbl = &xml[a..b];
        let mut cols = None;
        let mut sum = Some(0i64);
        let mut count = 0;
        let mut seen_total = false;
        if tbl.matches("<w:tbl>").count() > 1
            || tbl.contains("<w:gridSpan")
            || tbl.contains("<w:vMerge")
        {
            out.push(compare(
                format!("表 {}", idx + 1),
                "含嵌套或合并单元格，未自动核算".into(),
                None,
                None,
            ));
            continue;
        }
        for (i, (c, d)) in spans(tbl, "w:tr").into_iter().enumerate() {
            let row = &tbl[c..d];
            let cells = spans(row, "w:tc")
                .into_iter()
                .map(|(u, v)| {
                    parse::parse_paragraphs(&row[u..v])
                        .iter()
                        .map(|p| p.text())
                        .collect::<Vec<_>>()
                        .join(" ")
                        .trim()
                        .to_string()
                })
                .collect::<Vec<_>>();
            let find = |keys: &[&str]| cells.iter().position(|s| keys.contains(&s.as_str()));
            let at = format!("表 {} 第 {} 行", idx + 1, i + 1);
            let source = cells.join(" ｜ ");
            if let (Some(q), Some(p), Some(m)) = (
                find(&["数量"]),
                find(&["单价", "单价（元）", "单价(元)"]),
                find(&["金额", "金额（元）", "金额(元)", "总价", "小计"]),
            ) {
                cols = Some((q, p, m));
                continue;
            }
            let Some((q, p, m)) = cols else { continue };
            if cells.iter().all(|s| s.is_empty()) {
                continue;
            }
            let amount = cells.get(m).and_then(|s| decimal(s));
            if find(&["合计", "总计", "合计金额"]).is_some() {
                out.push(compare(
                    at + " · 分项合计",
                    source,
                    amount,
                    sum.filter(|_| count > 0 && !seen_total),
                ));
                seen_total = true;
                continue;
            }
            let quantity = cells
                .get(q)
                .and_then(|s| s.parse::<i64>().ok())
                .filter(|n| *n >= 0);
            let calc = cells
                .get(p)
                .and_then(|s| decimal(s))
                .and_then(|price| price.checked_mul(quantity?));
            out.push(compare(at + " · 数量 × 单价", source, amount, calc));
            count += 1;
            sum = sum.and_then(|n| n.checked_add(amount?));
        }
        if cols.is_none() {
            out.push(compare(
                format!("表 {}", idx + 1),
                "未识别数量、单价和金额表头".into(),
                None,
                None,
            ))
        }
    }
    out
}
#[tauri::command]
pub async fn check_contract_amounts(docx_path: String) -> Result<Vec<Check>, String> {
    tokio::task::spawn_blocking(move || {
        let doc = parse::parse_contract_docx(&docx_path)?;
        Ok(check(&doc))
    })
    .await
    .map_err(|_| "金额核算未完成")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compares_original_rows() {
        let mut xml =
            "<w:p><w:r><w:t>金额 1,000.00 元（大写：人民币壹仟零壹元整）</w:t></w:r></w:p><w:tbl>"
                .to_string();
        for row in [
            ["名称", "数量", "单价", "金额"],
            ["甲", "3", "80.01", "250"],
            ["乙", "2", "0.10", "0.20"],
            ["合计", "", "", "251.20"],
        ] {
            xml.push_str("<w:tr>");
            for s in row {
                xml.push_str(&format!(
                    "<w:tc><w:p><w:r><w:t>{s}</w:t></w:r></w:p></w:tc>"
                ))
            }
            xml.push_str("</w:tr>");
        }
        xml.push_str("</w:tbl>");
        let doc = ParsedContract {
            paragraphs: parse::parse_paragraphs(&xml),
            raw_document_xml: xml,
        };
        let rows = check(&doc);
        assert_eq!(
            rows.iter().map(|r| r.delta_fen).collect::<Vec<_>>(),
            vec![Some(-100), Some(997), Some(0), Some(100)]
        );
        assert!(rows[1].at.contains("表 1 第 2 行"));
        assert_eq!(upper("壹亿零叁万贰仟元零伍分"), Some(10003200005));
        assert_eq!(upper("壹元贰角叁分"), Some(123));
        assert_eq!(decimal("3.456"), None);
        assert_eq!(decimal("5,19"), None);
        assert_eq!(upper("伍元陆"), None)
    }
}

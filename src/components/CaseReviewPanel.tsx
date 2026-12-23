import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { ClipboardCheck, ChevronDown } from "lucide-react";

type Scope = { clients: string[]; represented: string[]; mandate: string };
type Candidate = { id: string; amount_fen: number; paid_at: string; payer: string; reference_no: string; source_note: string; similar: number };
type Entry = { event: string; date?: string; expires_at?: string; note?: string };
export type Review = { revision: number; scope: Scope; stale: boolean; stale_execution: string[]; payments: Candidate[]; accepted?: Candidate[]; pending: Entry[]; missing: Entry[] };
export const readReview = (caseId: string) => invoke<Review>("get_case_review", { caseId });
const names = (s: string) => s.split("\n").map(n => n.trim()).filter(Boolean);
const button = "rounded-md border border-border bg-background px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-50";
const input = "mt-1 block w-full rounded-md border border-border bg-background p-2 text-sm";
export function CaseReviewPanel({ caseId, onReload, refresh, execution = false }: { caseId: string; onReload: () => void; refresh?: string | null; execution?: boolean }) {
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  useEffect(() => { let canceled = false; readReview(caseId).then(r => { if (!canceled) setReview(r) }).catch(e => { if (!canceled) setError(String(e)) }); return () => { canceled = true } }, [caseId, refresh]);
  async function act(name: string, params: Record<string, unknown>) {
    if (busy) return;
    setBusy(true); setError("");
    try {
      await invoke(name, { caseId, ...params });
      setEditing(false); setReview(await readReview(caseId)); onReload();
    } catch (e) { setError(String(e)) } finally { setBusy(false) }
  }
  if (!review) return error ? <p role="alert" className="text-sm text-red-700">复核信息读取失败。{error}</p> : null;
  const { scope, revision, payments, missing, pending, stale } = review;
  const count = payments.length + (execution ? 0 : pending.length + missing.filter(e => !pending.some(p => JSON.stringify(p) === JSON.stringify(e))).length);
  return <section className="mb-4 rounded-xl border border-border bg-card p-4 text-sm">
    <div className="flex flex-wrap items-center gap-2">
      <ClipboardCheck className="size-4 text-teal-700" />
      <strong>本案复核</strong>
      <span className="text-muted-foreground">{scope.represented.length ? "实际代理 · " + scope.represented.join("、") : "尚未指定具体代理对象"}</span>
      {count > 0 && <span className="rounded bg-amber-100 px-2 py-1 text-xs text-amber-900">{count} 项待核</span>}
      <button className={button + " ml-auto"} disabled={busy} onClick={() => setEditing(!editing)}>{editing ? "取消编辑" : "设置代理范围"}</button>
    </div>
    {scope.mandate && !editing && <p className="mt-2 break-words text-xs text-muted-foreground">{scope.mandate}</p>}
    {stale && <p role="status" className="mt-2 text-amber-700 dark:text-amber-300">代理范围已变更，既有报告及历史对话需按新范围复核。</p>}
    {!!review.stale_execution?.length && <p className="mt-2 text-amber-700">已过期，仅供回顾 · {review.stale_execution.join("、")}</p>}
    {error && <p role="alert" className="mt-2 text-red-700">{error}</p>}
    {editing && <form onSubmit={e => {
      e.preventDefault(); const fields = new FormData(e.currentTarget);
      const value = { clients: names(String(fields.get("clients"))), represented: names(String(fields.get("represented"))), mandate: String(fields.get("mandate")).trim() };
      if (!value.represented.length && !window.confirm("确认清除具体代理范围并恢复案件级立场判断？")) return;
      void act("save_case_scope", { expected: revision, value });
    }} className="mt-3 space-y-2 border-t pt-3">
      <div className="grid gap-3 md:grid-cols-2">
        <label>委托人（每行一人）<textarea className={input} name="clients" defaultValue={scope.clients.join("\n")} /></label>
        <label>被代理人或受辩护人（全名，每行一人）<textarea className={input} name="represented" defaultValue={scope.represented.join("\n")} /></label>
      </div>
      <label className="block">代理事项及阶段<input className={input} name="mandate" defaultValue={scope.mandate} /></label>
      <p className="text-xs text-muted-foreground">本机本案生效。请同时在案件概览核对我方立场。同名当事人须先人工区分。</p>
      <button className={button} disabled={busy}>确认并保存</button>
    </form>}
    {payments.length > 0 && <div className="mt-3 divide-y border-t">
      <h4 className="py-2 font-medium">还款待核 · 确认后计入执行余额</h4>
      {payments.map(p => <div key={p.id} className="space-y-1.5 py-3">
        <div className="flex flex-wrap items-center gap-2"><span>{p.paid_at || "还款日期待核"}</span><strong>{(p.amount_fen / 100).toFixed(2)} 元</strong>
          <span>{p.payer || "付款人待核"} · {p.reference_no || "流水号待核"}</span>
          {(p.similar > 0 || !p.reference_no) && <span className="text-amber-700">请核对是否重复</span>}</div>
        <p className="break-words text-xs text-muted-foreground">{p.source_note || "无来源说明，请先核对原始凭证"}</p>
        {[true, false].map(accept => <button key={String(accept)} disabled={busy} className={button + " mr-2"} onClick={() => {
          const day = accept && !p.paid_at ? window.prompt("核对原始凭证后填写实际还款日（YYYY-MM-DD）") : p.paid_at;
          if (accept && !day) return;
          if (!window.confirm(accept ? ((p.similar ? "存在同日同额或相同流水的记录。" : "") + "已核对原件且确认是独立的实际还款，计入余额？") : "忽略这条候选，后续相同凭证将不再提示？")) return;
          void act("decide_case_payment", { id: p.id, accept, allowSimilar: p.similar > 0, paidAt: day })
        }}>{accept ? "核对后入账" : "忽略候选"}</button>)}
      </div>)}
    </div>}
    {!!review.accepted?.length && <details className="mt-3 border-t pt-2">
      <summary className="cursor-pointer">本机已入账凭证（{review.accepted.length}）</summary>
      {review.accepted.map(p => <p key={p.id} className="mt-2 break-all">{p.paid_at} · {(p.amount_fen / 100).toFixed(2)} 元 · {p.payer} · {p.reference_no || "未记录流水号"} · {p.source_note || "未记录出处"}</p>)}
    </details>}
    {!execution && pending.length > 0 && <div className="mt-3 border-t pt-3">
      <h4 className="font-semibold text-amber-700">届满日期待核 · 尚无到期提醒</h4>
      {pending.map((entry, i) => <form className="mt-2 space-y-1" key={JSON.stringify(entry) + i} onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        if (!window.confirm("已核对期限依据、送达信息及节假日安排，按所填日期添加提醒？")) return;
        void act("confirm_case_deadline", { entry, day: data.get("day"), basis: data.get("basis") })
      }}>
        <p>{entry.event} · {entry.date || "日期未明"} · {entry.note || "请核对原件"}</p>
        <div className="flex flex-wrap items-center gap-2">
          <input required type="date" name="day" aria-label="核定届满日" className={button} />
          <input required name="basis" className={button + " min-w-60 flex-1"} aria-label="复核依据" placeholder="当事人、文书及页码、送达日期或其他依据" />
          <button disabled={busy} className={button}>确认到期提醒</button>
        </div>
      </form>)}
    </div>}
    {missing.length > 0 && !execution && <details className="mt-3 border-t pt-3">
      <summary className="flex cursor-pointer items-center gap-1"><ChevronDown className="size-4" />本次分析未识别的原有日期（{missing.length}），暂时保留</summary>
      {missing.map((entry, i) => <div key={i} className="mt-2 flex flex-wrap items-center gap-2">
        <span className="mr-auto">{entry.event} · {entry.date} {entry.expires_at} {entry.note}</span>
        {[false, true].map(remove => <button disabled={busy} key={String(remove)} className={button} onClick={() => {
          if (remove && !window.confirm("确认从关键日期中移除这条记录？该项将不再提醒。")) return;
          void act("decide_case_date", { entry, remove })
        }}>{remove ? "移除提醒" : "确认保留"}</button>)}
      </div>)}
    </details>}
  </section>
}

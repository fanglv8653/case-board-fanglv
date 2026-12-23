import { invoke } from "@tauri-apps/api/core";
import { TauriEvent } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { confirmDialog } from "@/lib/dialog";
import type { Document } from "@/lib/types";

type Hearing = { id: string; held_on: string; round_no: number; title: string };
type Board = {
  hearings: Hearing[];
  issues: [string, string][];
  evidence: {
    id: string; name: string; document_id: string | null;
    page_start: number | null; source_fingerprint: string | null;
  }[];
};
type Draft = {
  note_id: string; expected: number; phase: string; speaker: string;
  verbatim: string; summary: string; issue_id: string | null; evidence_id: string | null;
  document_id: string | null; page: number | null; expected_sha256: string | null;
};
type Entry = Omit<Draft, "expected" | "expected_sha256"> & {
  revision: number; recorded_at: string; saved_at: string; todo_id: string | null;
  issue_title: string | null; evidence_name: string | null;
  filename: string | null; sha256: string | null;
};

function fresh(phase = "法庭调查", speaker = "审判长"): Draft {
  return {
    note_id: crypto.randomUUID(), expected: 0, phase, speaker, verbatim: "", summary: "",
    issue_id: null, evidence_id: null, document_id: null, page: null, expected_sha256: null,
  };
}
function localDate() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
const field = "min-w-0 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm focus:ring-2 focus:ring-primary/30";
const button = "rounded-md border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-50";
const mainButton = "rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:opacity-90 disabled:opacity-50";
const hint = "text-xs text-muted-foreground";
const time = (value: string) => new Date(value).toLocaleTimeString("zh-CN", { hour12: false });
const label = (h: Hearing) => "第 " + h.round_no + " 次 · " + h.held_on + (h.title ? " · " + h.title : "");

type Props = {
  caseId: string; caseName: string; criminal: boolean; archived: boolean;
  documents: Document[]; onOpen: (doc: Document, page: number) => void; onClose: () => void;
};

export function HearingPanel({ caseId, caseName, criminal, archived, documents, onOpen, onClose }: Props) {
  const [board, setBoard] = useState<Board>();
  const [active, setActive] = useState("");
  const [creating, setCreating] = useState(false);
  const [date, setDate] = useState(localDate);
  const [round, setRound] = useState(1);
  const [title, setTitle] = useState("");
  const [rows, setRows] = useState<Entry[]>([]);
  const [draft, setDraft] = useState(() => fresh());
  const [task, setTask] = useState<{ row: Entry; title: string }>();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const writing = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const dirty = !!(draft.expected || draft.verbatim || draft.summary || task || (creating && title));
  const roles = criminal
    ? ["审判长", "公诉人", "被告人", "辩护人", "证人", "被害人"]
    : ["审判长", "原告", "原告代理人", "被告", "被告代理人", "第三人", "证人"];
  const pdfs = useMemo(() => documents.filter(d => d.case_id === caseId && !d.is_ai_artifact &&
    !d.deleted_at && !d.missing && /\.pdf$/i.test(d.filename)), [caseId, documents]);
  const groups = useMemo(() => {
    const byId = new Map<string, Entry[]>();
    for (const r of rows) {
      if (!byId.has(r.note_id)) byId.set(r.note_id, []);
      byId.get(r.note_id)!.push(r);
    }
    return [...byId.values()];
  }, [rows]);
  const shown = useMemo(() => groups.filter(([r]) => [r.phase, r.speaker, r.verbatim, r.summary,
    r.issue_title, r.evidence_name, r.filename].join(" ").includes(query.trim())), [groups, query]);

  useEffect(() => {
    let live = true;
    invoke<Board>("hearing_board", { caseId }).then(b => {
      if (!live) return;
      setBoard(b);
      setRound((b.hearings[0]?.round_no ?? 0) + 1);
      if (b.hearings.length) setActive(b.hearings[0].id);
      else { setCreating(!archived); setLoading(false); }
    }).catch(e => { if (live) { setError(String(e)); setLoading(false); } });
    return () => { live = false; };
  }, [caseId, archived]);

  useEffect(() => {
    if (!active) return;
    let live = true;
    setLoading(true);
    invoke<Entry[]>("hearing_entries", { caseId, hearingId: active })
      .then(data => { if (live) { setRows(data); setLoading(false); } })
      .catch(e => { if (live) { setError(String(e)); setLoading(false); setActive(""); } });
    return () => { live = false; };
  }, [caseId, active]);

  // 只在有未保存内容或正在写入时拦截系统关窗。正常关闭不需要额外窗口权限。
  const guardClose = dirty || busy;
  useEffect(() => {
    if (!guardClose) return;
    const stop = getCurrentWindow().listen(TauriEvent.WINDOW_CLOSE_REQUESTED, () => {
      setError("请先保存本条，或点“返回案件”确认放弃未保存的内容。");
    });
    return () => { void stop.then(unlisten => unlisten()); };
  }, [guardClose]);

  async function run(action: () => Promise<void>) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setError(""); setNotice("");
    try { await action(); }
    catch (e) { setError(String(e)); }
    finally { writing.current = false; setBusy(false); }
  }
  async function leave() {
    return !dirty || await confirmDialog("本页有未保存的内容。要放弃这些内容吗？",
      { title: "庭审辅助", okLabel: "放弃未保存内容", danger: true });
  }
  function change(id: string) {
    if (active === id && !creating) return;
    void run(async () => {
      if (!await leave()) return;
      setTask(undefined); setTitle(""); setQuery(""); setDraft(fresh());
      setRows([]); setCreating(!id); setLoading(!!id); setActive(id);
    });
  }
  function addCard() {
    void run(async () => {
      if (!board) return;
      const h = await invoke<Hearing>("create_hearing", { caseId, heldOn: date, roundNo: round, title });
      const hearings = [h, ...board.hearings].sort((a, b) => b.round_no - a.round_no);
      setBoard({ ...board, hearings }); setRound(hearings[0].round_no + 1);
      setTitle(""); setCreating(false); setLoading(true); setActive(h.id);
      setDraft(fresh()); setRows([]);
    });
  }
  function update(value: Partial<Draft>) {
    setDraft(prev => ({ ...prev, ...value }));
    setNotice(""); setError("");
  }
  function save() {
    if (!active || loading || archived || task) return;
    void run(async () => {
      const saved = await invoke<Entry>("save_hearing_note", { caseId, hearingId: active, note: draft });
      setRows(prev => {
        const list = [...prev];
        list.splice(Math.max(0, list.findIndex(r => r.note_id === saved.note_id)), 0, saved);
        return list;
      });
      setNotice(draft.expected ? "更正已保存，原话可在历史版本中查看。" : "已保存 · " + time(saved.recorded_at));
      setQuery("");
      setDraft(fresh(draft.phase, draft.speaker));
      requestAnimationFrame(() => {
        if (!draft.expected && log.current) log.current.scrollTop = 0;
        input.current?.focus();
      });
    });
  }
  function edit(row: Entry) {
    void run(async () => {
      if (!await leave()) return;
      setTask(undefined);
      setDraft({ ...row, expected: row.revision, expected_sha256: row.sha256 });
      requestAnimationFrame(() => input.current?.focus());
    });
  }
  function jump(row: Entry) {
    void run(async () => {
      const [id, page] = await invoke<[string, number]>("verify_hearing_page", {
        caseId, hearingId: active, noteId: row.note_id, revision: row.revision,
      });
      const doc = pdfs.find(d => d.id === id);
      if (!doc) throw new Error("原件已不可用，请返回案件核对。");
      onOpen(doc, page);
    });
  }
  function confirmTask() {
    if (!task) return;
    void run(async () => {
      const { row, title } = task;
      const todo_id = await invoke<string>("add_hearing_todo", {
        caseId, hearingId: active, noteId: row.note_id, revision: row.revision, title,
      });
      setRows(prev => prev.map(r => r.note_id === row.note_id ? { ...r, todo_id } : r));
      setTask(undefined); setNotice("已转入本案待办。");
    });
  }
  const evidence = board?.evidence ?? [];
  const selectedEvidence = evidence.findIndex(e => e.id === draft.evidence_id &&
    (!e.document_id || (e.document_id === draft.document_id && e.page_start === draft.page)));
  function chooseEvidence(index: number) {
    const item = evidence[index];
    update({ evidence_id: item?.id ?? null, document_id: item?.document_id ?? null,
      page: item?.page_start ?? null, expected_sha256: item?.source_fingerprint ?? null });
  }
  function body(row: Entry) {
    return <>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-medium">{row.speaker}</span>
        <span className={hint}>{row.phase} · {time(row.recorded_at)}</span>
        {row.revision > 1 && <span className={hint}>更正于 {new Date(row.saved_at).toLocaleString("zh-CN")}</span>}
      </div>
      {row.verbatim && <p className="mt-2 whitespace-pre-wrap border-l-2 border-primary/50 pl-3 leading-6">{row.verbatim}</p>}
      {row.summary && <p className="mt-2 whitespace-pre-wrap text-muted-foreground">律师归纳　{row.summary}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
        {row.issue_title && <span className="rounded bg-muted px-2 py-1">争点 · {row.issue_title}</span>}
        {row.evidence_name && <span className="rounded bg-muted px-2 py-1">证据 · {row.evidence_name}</span>}
        {row.document_id && <button className="text-primary underline underline-offset-4" disabled={busy}
          onClick={() => jump(row)}>{row.filename} · 第 {row.page} 页</button>}
      </div>
    </>;
  }

  return createPortal(
    <section role="dialog" aria-modal="true" aria-label="庭审辅助"
      className="fixed inset-0 z-[90] flex flex-col overflow-auto bg-background text-sm text-foreground"
      onKeyDown={e => {
        if (e.key === "Tab") {
          const nodes = e.currentTarget.querySelectorAll<HTMLElement>(
            "button:enabled, input:enabled, select:enabled, textarea:enabled, summary");
          const first = nodes[0], last = nodes[nodes.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
          if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
        }
      }}>
      <header className="flex flex-wrap items-center gap-3 border-b bg-card px-6 py-3">
        <button autoFocus className={button} disabled={busy}
          onClick={() => void run(async () => { if (await leave()) onClose(); })}>返回案件</button>
        <h2 className="text-base font-semibold">庭审辅助</h2>
        <span className="min-w-24 flex-1 truncate" title={caseName}>{caseName}</span>
        <span className={hint}>{archived ? "已归档 · 只读" : "本地记录 · 无需联网"}</span>
        {!!board?.hearings.length && <select aria-label="本案庭审" className={field + " max-w-xs"}
          disabled={busy || loading} value={active} onChange={e => change(e.target.value)}>
          {creating && <option value="">正在新建</option>}
          {board.hearings.map(h => <option key={h.id} value={h.id}>{label(h)}</option>)}
        </select>}
        {!archived && !creating && <button className={button} disabled={busy || loading || !board}
          onClick={() => change("")}>新建庭审</button>}
      </header>
      {error && <p role="alert" className="bg-destructive/10 px-6 py-2 text-destructive">{error}</p>}
      {loading && <p className="p-6">正在读取本案庭审…</p>}
      {archived && !loading && !active && <p className="p-6">本案暂无庭审记录。</p>}
      {creating && <fieldset disabled={busy} className="mx-auto mt-12 grid w-full max-w-lg gap-5 rounded-xl border bg-card p-6 shadow-sm">
        <h3 className="text-lg font-semibold">新建庭审</h3>
        <div className="grid grid-cols-2 gap-4">
          <label>开庭日期<input type="date" className={field + " mt-1"} aria-label="开庭日期"
            value={date} onChange={e => setDate(e.target.value)} /></label>
          <label>本案第几次开庭<input type="number" className={field + " mt-1"} aria-label="开庭轮次"
            min={1} max={9999} value={round || ""} onChange={e => setRound(Number(e.target.value))} /></label>
        </div>
        <label>庭审主题（选填）<input className={field + " mt-1"} aria-label="庭审主题" maxLength={120}
          value={title} placeholder="例如，补充质证" onChange={e => setTitle(e.target.value)} /></label>
        <p className={hint}>一次开庭一张卡。同一天可以按不同轮次分别记录。</p>
        <button className={mainButton} disabled={!date || !Number.isInteger(round) || round < 1 || round > 9999}
          onClick={addCard}>创建庭审卡</button>
      </fieldset>}
      {!loading && active && board && <div className="mx-auto grid w-full max-w-[1550px] flex-1 gap-5 px-6 py-4 md:min-h-0 md:grid-cols-[minmax(330px,0.9fr)_minmax(0,1.25fr)]">
        {!archived && <fieldset className="min-w-0 space-y-3 overflow-auto pr-2 pb-2" disabled={busy || !!task}
          onKeyDown={e => {
            if (e.ctrlKey && e.key === "Enter" && !e.nativeEvent.isComposing && !e.repeat) {
              e.preventDefault(); save();
            }
          }}>
          <div className="flex min-h-7 items-center gap-3">
            <h3 className="shrink-0 font-semibold">{draft.expected ? "更正记录" : "记录发言"}</h3>
            <span className={hint} role="status">{notice || (draft.expected ? "保留此前所有版本" : "可点选角色，再补充姓名")}</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {roles.map(role => <button key={role} className={button + (draft.speaker === role ? " bg-muted font-semibold" : "")}
              aria-pressed={draft.speaker === role} onClick={() => { update({ speaker: role }); input.current?.focus(); }}>{role}</button>)}
          </div>
          <div className="grid grid-cols-[2fr_3fr] gap-3">
            <label>阶段<select aria-label="庭审阶段" className={field + " mt-1"} value={draft.phase}
              onChange={e => update({ phase: e.target.value })}>
              {["开庭准备", "法庭调查", "举证质证", "法庭辩论", "最后陈述", "调解", "宣判", "其他"].map(s => <option key={s}>{s}</option>)}
            </select></label>
            <label>发言人<input className={field + " mt-1"} aria-label="发言人" maxLength={100}
              value={draft.speaker} onChange={e => update({ speaker: e.target.value })} /></label>
          </div>
          <label className="block">发言原话<textarea ref={input} aria-label="发言原话" className={field + " mt-1 block"}
            rows={3} value={draft.verbatim} placeholder="原话按录入内容保存" onChange={e => update({ verbatim: e.target.value })} /></label>
          <label className="block">律师归纳<textarea aria-label="律师归纳" className={field + " mt-1 block"}
            rows={2} value={draft.summary} placeholder="另记观点、疑问或需核对的事项" onChange={e => update({ summary: e.target.value })} /></label>
          {!!(board.issues.length || evidence.length) && <div className="grid grid-cols-2 gap-3">
            <select aria-label="关联争点" className={field} value={draft.issue_id ?? ""}
              onChange={e => update({ issue_id: e.target.value || null })}>
              <option value="">关联争点（选填）</option>
              {draft.issue_id && !board.issues.some(([id]) => id === draft.issue_id) && <option value={draft.issue_id}>原争点已失效，请重选</option>}
              {board.issues.map(([id, name]) => <option value={id} key={id}>{name}</option>)}
            </select>
            <select aria-label="关联证据" className={field} value={selectedEvidence}
              onChange={e => chooseEvidence(Number(e.target.value))}>
              <option value={-1}>关联证据（选填）</option>
              {evidence.map((item, i) => <option key={i} value={i}>{item.name}{item.page_start ? " · 第 " + item.page_start + " 页" : ""}</option>)}
            </select>
          </div>}
          <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-3">
            <select aria-label="原卷文件" className={field} value={draft.document_id ?? ""}
              onChange={e => update({ document_id: e.target.value || null, page: null, expected_sha256: null, evidence_id: null })}>
              <option value="">关联 PDF 原件（选填）</option>
              {draft.document_id && !pdfs.some(d => d.id === draft.document_id) && <option value={draft.document_id}>原件不可用，请重选</option>}
              {pdfs.map(d => <option key={d.id} value={d.id}>{d.filename}</option>)}
            </select>
            <input type="number" aria-label="原件页码" min={1} placeholder="原页码" className={field}
              disabled={!draft.document_id} value={draft.page ?? ""} onChange={e =>
                update({ page: e.target.value ? Number(e.target.value) : null, evidence_id: null })} />
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button className={mainButton} onClick={save} disabled={!draft.speaker.trim() || !(draft.verbatim.trim() || draft.summary.trim()) ||
                (!!draft.document_id && (!draft.page || draft.page < 1 || !Number.isInteger(draft.page)))}>
              {draft.expected ? "保存更正" : "保存本条"}</button>
            <span className={hint}>Ctrl + Enter</span>
            {!!draft.expected && <button className={button} onClick={() => void run(async () => {
              if (await leave()) setDraft(fresh());
            })}>取消更正</button>}
          </div>
        </fieldset>}
        <div className={"flex min-h-0 min-w-0 flex-col rounded-xl border bg-card " + (archived ? "md:col-span-2" : "")}>
          <div className="flex items-center justify-between gap-3 border-b px-4 py-3">
            <h3 className="shrink-0 font-semibold">本次记录 · {groups.length} 条</h3>
            <input className={field + " max-w-xs"} aria-label="检索本次记录" placeholder="搜发言人、原话、归纳或争点" value={query}
              onChange={e => setQuery(e.target.value)} />
          </div>
          {task && <fieldset disabled={busy} className="space-y-2 border-b bg-muted/40 p-4">
            <strong>转为庭后待办 · {task.row.speaker} {time(task.row.recorded_at)}</strong>
            <p className={hint}>只转入下方标题。待办沿用现有同步设置，请核对后确认。</p>
            <input aria-label="庭后待办标题" className={field} maxLength={160} value={task.title}
              onChange={e => setTask({ ...task, title: e.target.value })} />
            <div className="flex gap-2">
              <button className={button} onClick={() => setTask(undefined)}>取消转入</button>
              <button className={mainButton} disabled={!task.title.trim()} onClick={confirmTask}>确认转入待办</button>
            </div>
          </fieldset>}
          <div ref={log} className="divide-y overflow-auto">
            {!shown.length && <p className="p-6 text-muted-foreground">{groups.length ? "没有匹配的记录。" : "保存后按发言时间排列，最新一条在上方。"}</p>}
            {shown.map(([row, ...history]) => <article key={row.note_id} className="break-words p-4">
              {body(row)}
              {!!history.length && <details className="mt-2 rounded-md bg-muted/50 p-2 text-xs">
                <summary className="cursor-pointer">历史版本 · {history.length}（含首次原话）</summary>
                {history.map(r => <div className="mt-2 border-t pt-2" key={r.revision}>{body(r)}</div>)}
              </details>}
              {!archived && <div className="mt-2 flex items-center justify-end gap-2">
                <button disabled={busy || !!task} className={button} onClick={() => edit(row)}>更正</button>
                {row.todo_id ? <span className={hint}>已转待办</span> :
                  <button className={button} disabled={busy || !!task} onClick={() => setTask({ row,
                    title: "庭后核对 · 第 " + board.hearings.find(h => h.id === active)!.round_no + " 次开庭 · " + time(row.recorded_at),
                  })}>转庭后待办</button>}
              </div>}
            </article>)}
          </div>
        </div>
      </div>}
    </section>, document.body,
  );
}

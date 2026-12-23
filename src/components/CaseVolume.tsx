import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { useState } from "react";
import type { Document } from "@/lib/types";

type Preview = { rows: { id: string; filename: string; category: string; first: number; last: number; sha256: string }[]; gaps: string[] };
const cls = "rounded-md border px-2 py-1 text-xs disabled:opacity-40 hover:bg-muted";
export function CaseVolume({ caseId, documents, onOpen }: { caseId: string; documents: Document[]; onOpen: (doc: Document, page: number) => void }) {
  const [ids, setIds] = useState<string[]>([]);
  const [plan, setPlan] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const docs = new Map(documents.filter(d => !d.is_ai_artifact).map(d => [d.id, d]));
  function change(next: string[]) { setIds(next); setPlan(undefined); setMessage("") }
  function move(i: number, by: number) {
    const next = [...ids]; next.splice(i + by, 0, ...next.splice(i, 1)); change(next)
  }
  async function run(exporting: boolean) {
    setBusy(true); setMessage("");
    try {
      if (!exporting) {
        setPlan(undefined);
        setPlan(await invoke<Preview>("preview_case_volume", { caseId, ids }));
      } else {
        const path = await save({ defaultPath: "卷内目录.txt", filters: [{ name: "卷内目录", extensions: ["txt"] }] });
        if (path) {
          await invoke("export_case_volume", { caseId, plan, path });
          setMessage("目录已另存至 " + path)
        }
      }
    } catch (e) { setMessage(String(e)) } finally { setBusy(false) }
  }
  return <details className="rounded-lg border p-4 text-sm">
    <summary className="cursor-pointer font-semibold">编卷预览 · 已选 {ids.length} 份</summary>
    <p className="my-2 text-xs text-muted-foreground">按勾选顺序从第 1 页连续编页。只读取选中的原件，导出独立目录，不合并文件。缺件检查仅覆盖勾选项。</p>
    <fieldset disabled={busy} className="space-y-3">
      <div className="max-h-52 overflow-auto">{Array.from(docs.values()).map(d => <label key={d.id} className="flex items-center gap-2 py-1"><input type="checkbox" checked={ids.includes(d.id)} onChange={e => change(e.target.checked ? [...ids, d.id] : ids.filter(i => i !== d.id))} />{d.category || "未分类"} · {d.filename} {d.missing ? "（缺件）" : ""}</label>)}</div>
      <ol>{ids.map((id, i) => {
        const d = docs.get(id), row = plan?.rows.find(r => r.id === id);
        return <li key={id} className="flex gap-2 border-t py-1">
          <button className="mr-auto text-left hover:underline" disabled={!d || d.missing} onClick={() => d && onOpen(d, 1)}>{i + 1}. {d?.filename || "材料已失效"}</button>
          {row && <span>第 {row.first}–{row.last} 页</span>}
          <button className={cls} disabled={!i} onClick={() => move(i, -1)}>上移</button>
          <button className={cls} disabled={i === ids.length - 1} onClick={() => move(i, 1)}>下移</button>
          <button className={cls} onClick={() => change(ids.filter(x => x !== id))}>移出</button>
        </li>
      })}</ol>
      {!!plan?.gaps.length && <div className="text-amber-700">以下材料未计入页码，处理后请重新预览。{plan.gaps.map((s, i) => <p key={i}>{s}</p>)}</div>}
      <button className={cls} disabled={!ids.length} onClick={() => void run(false)}>{busy ? "正在核对…" : "检查缺件并预览"}</button>
      <button className={cls + " ml-2"} disabled={!plan || !!plan.gaps.length} onClick={() => void run(true)}>核对原件并另存目录</button>
    </fieldset>
    <p role="status" className="mt-2 break-all">{message}</p>
  </details>
}

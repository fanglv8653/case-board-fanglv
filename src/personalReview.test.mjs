import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const tested = ['src/components/HomeView.tsx', 'src/components/homeAgendaViewModel.ts', 'src/lib/caseIdentity.ts', 'src/modules/tools/lib/litigationFee.ts'];
const run = (s, vars = {}) => {
  const box = { exports: {}, ...vars };
  const js = ts.transpileModule(s, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  runInNewContext(js, box); return box.exports;
};
function calendar() {
  const home = source(tested[0]);
  const tree = ts.createSourceFile('HomeView.tsx', home, ts.ScriptTarget.Latest, true);
  const need = ['importantOrder', 'readKeyDates', 'parseDate', 'todayDate', 'diffDays', 'eventUrgency', 'buildUpcomingEvents', 'buildAllCalendarEvents'];
  const picked = tree.statements.filter(n => ts.isFunctionDeclaration(n) && need.includes(n.name?.text));
  assert.equal(picked.length, need.length);
  const time = new Date(2026, 11, 17, 12).getTime();
  class Frozen extends Date { constructor(...args) { super(...(args.length ? args : [time])) } static now() { return time } }
  const api = run(home.match(/^const PRESERVATION_RE = .*;$/m)[0] + '\n' + picked.map(n => n.getText(tree)).join('\n') +
    '\nexport {buildUpcomingEvents,buildAllCalendarEvents};', { Date: Frozen, getCaseDisplayName: run(source(tested[2])).getCaseDisplayName });
  const { dedupeAgendaEvents } = run(source(tested[1]));
  const data = [{
    id: 'demo', name: '虚构案件', agg_key_dates: JSON.stringify([
      { event: '上诉期', expires_at: '2026-12-18', note: '当事人甲' },
      { event: '上诉期', expires_at: '2026-12-18', note: '当事人乙' },
      { event: '举证期限', expires_at: '2026-12-19' },
      { event: '保全', expires_at: '2026-12-20' },
      { event: '开庭', date: '2026-12-21' }
    ])
  }];
  const list = api.buildAllCalendarEvents(data);
  const fmt = xs => Array.from(xs, x => [x.date, x.type, x.note]);
  const upcoming = fmt(api.buildUpcomingEvents(data)), after = fmt(dedupeAgendaEvents(list));
  assert.equal(list.length, 5); assert.equal(after.length, 5); assert.equal(upcoming.length, 5);
  const many = Array.from({ length: 13 }, (_, i) => ({
    id: String(i), name: '虚构案' + i, agg_key_dates: JSON.stringify([
      i < 12 ? { event: '保全', expires_at: '2026-12-16' } : { event: '开庭', date: '2026-12-17' }])
  }));
  const top = api.buildUpcomingEvents(many);
  assert.equal(top.length, 13); assert.equal(top[0].kind, 'hearing');
}
function fees() {
  const { calculatePropertyFee: calc } = run(source(tested[3]));
  // 使用上游 1e044f7 公开的 23 个输入值。以整数千分率分段累计，最后按本地整元估算约定舍入。
  const cases = [1, 10, 20, 50, 100, 200, 500, 1000, 2000, 15, 30, 3000, 1.5, 9.99, 10.01, 18, 37, 66, 150, 321, 777, 1500, 5000];
  const bands = [[100000, 25, -200], [200000, 20, 300], [500000, 15, 1300], [1000000, 10, 3800], [2000000, 9, 4800],
  [5000000, 8, 6800], [10000000, 7, 11800], [20000000, 6, 21800], [Infinity, 5, 41800]];
  function exact(y) {
    let total = 50000, last = 10000; for (const [limit, rate] of bands) {
      if (y <= last) break; total += (Math.min(y, limit) - last) * rate; last = limit;
    } return total
  }
  const round = y => Math.floor((exact(y) + 500) / 1000);
  for (const w of cases) assert.equal(calc(w), round(Math.round(w * 10000)));

  const { propertyFeeToCent } = run(source(tested[3]));
  assert.equal(propertyFeeToCent(1.13), 82.50);
  assert.equal(calc(1.13), 83);
  for (let y = 10001; y <= 1000000; y++)assert.equal(calc(y / 10000), round(y));
}
test("上诉期限分人保留，12 条逾期事项后今天开庭仍居首", calendar);
test("首页异步加载完成后沿用同一批在办案件，切换归档不重触发加载", () => {
  const text = source(tested[0]);
  const tree = ts.createSourceFile("HomeView.tsx", text, ts.ScriptTarget.Latest, true);
  const home = tree.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "HomeView");
  const declarations = home.body.statements.filter(n => ts.isVariableStatement(n)
    && ["overviewCases", "listedCases"].includes(n.declarationList.declarations[0].name.getText(tree)));
  const { select } = run(`export function select(cases, showArchived, useMemo) {
    ${declarations.map(n => n.getText(tree)).join("\n")}
    return { overviewCases, listedCases };
  }`);
  const memo = [];
  function render(rows, archived = false) {
    let i = 0;
    return select(rows, archived, (compute, deps) => {
      const slot = i++;
      if (!memo[slot] || deps.some((v, k) => v !== memo[slot].deps[k])) {
        memo[slot] = { deps, value: compute() };
      }
      return memo[slot].value;
    });
  }
  const empty = [];
  assert.equal(render(empty).overviewCases, render(empty).overviewCases);
  const rows = [{ id: "a" }, { id: "b", archived_at: "2026-12-01" }];
  const first = render(rows);
  assert.equal(first.overviewCases[0].id, "a");
  assert.equal(render(rows).overviewCases, first.overviewCases);
  const archived = render(rows, true);
  assert.equal(archived.overviewCases, first.overviewCases);
  assert.deepEqual(archived.listedCases, [rows[1]]);
  assert.equal(render([...rows, { id: "c" }]).overviewCases.length, 2);
});
test("23 个标准输入及连续 990000 个整元输入符合整元估算约定", fees);
test("办结日期在北京时间凌晨、交界和晚上都取本地日期", () => {
  const expr = source('src/App.tsx').match(/const localDay = (.*);/)[1];
  for (const t of ['00:00', '07:59', '08:00', '23:59']) {
    const now = new Date('2026-12-17T' + t + ':00');
    assert.equal(runInNewContext(expr, { now }), '2026-12-17');
  }
});

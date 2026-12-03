import { STARTERS, type Starter } from "../aggregate/daily.ts";
import type { SessionSource } from "../events.ts";
import { localDateHour } from "../time.ts";
import {
  type AutonomyEffect,
  CLEAR_CHANGE,
  type CurrentLimit,
  EFFECT_WEEKS,
  EXTRANEOUS_CATEGORIES,
  isClearChange,
  type Model,
  type MonthTokens,
  mondayOf,
  type NumberedInitiative,
  RANGE_CHOICES,
  type RangeChoice,
  type TrendPoint,
  type ViewChoice,
  type WeekPoint,
  type WeekSpan,
  WINDOW_DAYS,
  type WindowStats,
  weekdayMon0,
} from "./model.ts";

/** Japanese names of the categories and work types the bundled classifier returns. Others show as they are. */
const CATEGORY_LABEL: Record<string, string> = {
  request: "新規依頼・判断",
  operation: "操作",
  ack: "OK だけの返事",
  pushback: "差し戻し",
  status: "状況確認",
  unclassified: "未分類",
};
const WORK_TYPE_LABEL: Record<string, string> = {
  dev: "開発",
  docs: "資料",
  research: "調査",
  incident: "障害対応",
  discussion: "議論",
  question: "小さな質問",
  other: "その他",
};
/** In the order of the stack, bottom first. The sessions a tool started are in the accent, as the line of their share. */
const STARTER_LABEL: Record<Starter, string> = { human: "人が始めた", auto: "自動", bot: "bot" };
const STARTER_COLOR: Record<Starter, string> = { human: "var(--ink)", auto: "var(--accent)", bot: "var(--ink-3)" };
const WEEKDAYS = ["月", "火", "水", "木", "金", "土", "日"];

export interface PageOptions {
  /** How the chart of interventions by category shows a day. Shares by default. */
  view?: ViewChoice;
}

export function renderPage(model: Model, opts: PageOptions = {}): string {
  const view = opts.view ?? "share";
  const body =
    model.lastDataDate === null && model.problems.length === 0
      ? emptyState()
      : [
          problems(model.problems),
          weekly(model),
          categoryChart(model, view),
          trendChart(model),
          workTypes(model),
          heatmap(model),
          planUsage(model),
          outcomes(model),
        ].join("\n");
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>kanten</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(FAVICON)}">
<style>${CSS}</style>
</head>
<body>
<header class="top">
  <div>
    <h1>kanten</h1>
    <p class="sub">エージェントへの人の介入・待ち時間・トークン</p>
  </div>
  ${rangeNav(model.range.days, view)}
</header>
<p class="meta">期間 ${esc(model.range.from)} 〜 ${esc(model.range.to)}${
    model.lastDataDate ? `、最終データ ${esc(model.lastDataDate)}` : ""
  }${model.timezone ? `（${esc(model.timezone)}）` : ""}</p>
<main>
${body}
</main>
${model.lastDataDate === null && model.problems.length === 0 ? "" : howToRead(model)}
<footer>
  <p>この画面は手元の日ごとのデータだけを読み、外部のサーバーには何も送らない。</p>
</footer>
</body>
</html>
`;
}

/**
 * A section of the page: its heading in the left column, its content in the right one. On a narrow screen the
 * heading sits above the content. `aside` goes under the heading: the span of days, or the view switch.
 */
function sec(
  id: string,
  title: string,
  body: string,
  opts: { aside?: string; cls?: string; role?: string } = {},
): string {
  return `<section class="sec${opts.cls ? ` ${opts.cls}` : ""}"${opts.role ? ` role="${opts.role}"` : ""} aria-labelledby="${id}">
<div class="sec-head"><h2 id="${id}">${title}</h2>${opts.aside ?? ""}</div>
<div class="sec-body">
${body}
</div>
</section>`;
}

function emptyState(): string {
  return sec(
    "h-empty",
    "データがありません",
    `<p><code>kanten collect</code> を実行すると、日ごとのデータができてここに表示される。</p>`,
    { cls: "empty" },
  );
}

function problems(list: string[]): string {
  if (list.length === 0) return "";
  return sec(
    "h-problems",
    `読めなかったファイル（${list.length} 件）`,
    `<ul>${list
      .slice(0, 10)
      .map((p) => `<li><code>${esc(p)}</code></li>`)
      .join("")}</ul>${list.length > 10 ? `<p>ほか ${list.length - 10} 件</p>` : ""}`,
    { cls: "warn", role: "alert" },
  );
}

/** The query of a page, with the defaults left out so that the plain URL stays the default page. */
function href(days: RangeChoice, view: ViewChoice): string {
  return `?days=${days}${view === "share" ? "" : `&amp;view=${view}`}`;
}

function rangeNav(current: RangeChoice, view: ViewChoice): string {
  const label = (r: RangeChoice) => (r === "all" ? "全期間" : `${r} 日`);
  return `<nav class="range" aria-label="期間">${RANGE_CHOICES.map(
    (r) => `<a${r === current ? ` aria-current="page"` : ""} href="${href(r, view)}">${label(r)}</a>`,
  ).join("")}</nav>`;
}

function viewNav(days: RangeChoice, current: ViewChoice): string {
  const choices: [ViewChoice, string][] = [
    ["share", "割合"],
    ["count", "件数"],
  ];
  return `<nav class="range" aria-label="表示">${choices
    .map(([v, label]) => `<a${v === current ? ` aria-current="page"` : ""} href="${href(days, v)}">${label}</a>`)
    .join("")}</nav>`;
}

// ---- autonomy week by week ----

/**
 * The lead section: the answer to whether the initiatives made the agents run longer on their own, the numbers
 * the rest of the page is read against, and the weekly charts.
 */
function weekly(model: Model): string {
  const weeks = model.weeks;
  if (weeks.length === 0) return "";
  const hasPrs = weeks.some((w) => w.pr !== null);
  const per100 = (w: WeekPoint) => w.pr?.per100 ?? null;
  const fmtPer100 = (v: number | null) => (v === null ? "—" : fmtNum(v, 1));
  const fmtShare = (v: number | null | undefined) => (v === null || v === undefined ? "—" : fmtPct(v));
  const span = (w: WeekPoint) => `${shortDate(w.from)}〜${shortDate(w.to)}`;
  const weekLabel = (w: WeekPoint) => `${span(w)}の週${w.partial ? `（途中、${w.days} 日分）` : ""}`;

  const done = weeks.filter((w) => !w.partial);
  const last = done.at(-1);
  const before = done.at(-2);
  const now = weeks.at(-1)?.partial ? weeks.at(-1) : undefined;
  const facts: [string, string, string?][] = [];
  if (hasPrs) {
    if (last) facts.push([`介入 100 回あたりの PR、先週（${span(last)}）`, fmtPer100(per100(last))]);
    if (before) facts.push([`その前の週（${span(before)}）`, fmtPer100(per100(before))]);
    if (now) facts.push([`今週（途中、${now.days} 日分）`, fmtPer100(per100(now))]);
    if (last?.pr)
      facts.push([
        "先週の手動でないマージ",
        `${fmtShare(last.pr.autoShare)}（${last.pr.merged - last.pr.manual}/${last.pr.merged} 件）`,
      ]);
  }
  facts.push(waitFact(model));

  const prChart = hasPrs
    ? weekPlot(
        weeks,
        per100,
        niceScale(Math.max(0, ...weeks.map((w) => per100(w) ?? 0))),
        model.weekInitiatives,
        (w, v) =>
          `${weekLabel(w)} 介入 100 回あたりの PR ${fmtPer100(v)}（PR ${w.pr?.merged ?? 0} 件、介入 ${w.pr?.interventions ?? 0} 回）`,
      )
    : `<p class="note">GitHub の成果がまだ記録されていない。設定で <code>github.enabled</code> を有効にして <code>kanten collect</code> を実行すると、マージされた PR を数える。</p>`;

  const table = dataTable(
    [
      "週（月曜から）",
      "データのある日",
      "介入",
      "マージされた PR",
      "手動でないマージ",
      "介入 100 回あたりの PR",
      "手動でないマージの割合",
      "自走度",
      ...STARTERS.map((s) => `作業時間（${STARTER_LABEL[s]}）`),
      ...STARTERS.map((s) => `トークン（${STARTER_LABEL[s]}）`),
    ],
    weeks.map((w) => [
      `${w.from}${w.partial ? "（途中）" : ""}`,
      String(w.days),
      String(w.interventions),
      w.pr ? String(w.pr.merged) : "—",
      w.pr ? String(w.pr.merged - w.pr.manual) : "—",
      fmtPer100(per100(w)),
      fmtShare(w.pr?.autoShare),
      fmtShare(w.autonomy),
      ...STARTERS.map((s) => fmtDuration(w.workMs[s])),
      ...STARTERS.map((s) => String(w.newTokens[s])),
    ]),
  );
  const first = weeks[0] as WeekPoint;
  const answer = autonomyAnswer(model);
  return sec(
    "h-weekly-trend",
    "自動化の進み具合",
    `<p class="answer">${answer.main}</p>
${answer.sub ? `<p class="answer-sub">${answer.sub}</p>` : ""}
<dl class="facts">${facts
      .map(
        ([k, v, extra]) =>
          `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd>${extra ? `<dd class="delta">${extra}</dd>` : ""}</div>`,
      )
      .join("")}</dl>
<div class="charts">
<div><h3>介入 100 回あたりのマージされた PR</h3>
${prChart}</div>
<div><h3>${AUTONOMY_TITLE}</h3>
${weekPlot(
  weeks,
  (w) => w.autonomy,
  // Not below 20%, so that the ticks stay whole percents and a small share does not look large.
  niceScale(Math.max(0.2, ...weeks.map((w) => w.autonomy ?? 0))),
  model.weekInitiatives,
  (w, v) =>
    `${weekLabel(w)} 自走度 ${fmtPct(v)}（作業時間 自動 ${fmtDuration(w.workMs.auto)}、人が始めた ${fmtDuration(w.workMs.human)}）`,
  fmtPct,
)}
<h3>トークン（キャッシュの読み込みを除く）</h3>
<ul class="legend">${STARTERS.map((s) => `<li><span class="key" style="background:${STARTER_COLOR[s]}"></span>${STARTER_LABEL[s]}</li>`).join("")}</ul>
${weekTokenPlot(weeks, model.weekInitiatives, weekLabel)}</div>
</div>
${initiativeList(allInitiatives(model))}
${table}`,
    {
      aside: `<p class="span">週ごと（月曜から）、<span>${esc(first.from)} 〜 ${esc(model.today)}</span></p>`,
      cls: "lead",
    },
  );
}

/** Every initiative on the page once: the weekly charts may reach back before the range, the daily ones not. */
function allInitiatives(model: Model): NumberedInitiative[] {
  const byN = new Map<number, NumberedInitiative>();
  for (const i of [...model.weekInitiatives, ...model.initiatives]) byN.set(i.n, i);
  return [...byN.values()].sort((a, b) => a.n - b.n);
}

/**
 * One sentence that answers whether autonomy went up after an initiative, built from the weekly values, and one
 * that says what was compared. HTML.
 */
export function autonomyAnswer(model: Model): { main: string; sub: string } {
  const weeksText = (s: WeekSpan) => `${s.weeks} 週（${shortDate(s.from)}〜${shortDate(s.to)}）`;
  const effects = model.effects;
  const compared = effects.filter((e) => e.before !== null && e.after !== null);
  const latest = compared.at(-1);
  /** Why an initiative was not compared, as the end of a sentence. */
  const why = (e: AutonomyEffect) => {
    // Without a week before, waiting for the weeks after does not help, so that reason comes first.
    if (e.before === null && e.after === null && !e.afterPending)
      return "前にもあとにも作業時間のある終わった週が無いので";
    if (e.before === null) return "前に作業時間のある終わった週が無いので";
    if (e.afterPending) return "あとの週がまだ終わっていないので";
    const hasNext = effects.some((x) => x.initiative.n > e.initiative.n);
    return hasNext ? "次の施策までに、作業時間のある終わった週が無いので" : "あとに作業時間のある終わった週が無いので";
  };
  const pending = effects
    .filter((e) => e.initiative.n > (latest?.initiative.n ?? 0))
    .map((e) => `施策 ${e.initiative.n}（${shortDate(e.initiative.date)}）は、${why(e)}比べていない。`);
  if (latest?.before && latest.after) {
    const { initiative: ini, before, after } = latest;
    // Whole percents, or decimals when whole ones would show the same value on both sides of a change.
    let digits = 0;
    const show = (v: number) => `${fmtNum(v * 100, digits)}%`;
    while (digits < 4 && show(before.autonomy) === show(after.autonomy)) digits++;
    const b = show(before.autonomy);
    const a = show(after.autonomy);
    const moved = !isClearChange(before.autonomy, after.autonomy)
      ? `ほぼ変わらない（${b} から ${a}）`
      : ` ${b} から ${a} に${after.autonomy > before.autonomy ? "上がった" : "下がった"}`;
    return {
      main: esc(`施策 ${ini.n} のあと、自走度は${moved}。`),
      sub: esc(
        [
          `施策 ${ini.n} は ${shortDate(ini.date)} の「${ini.name}」。前の ${weeksText(before)}と、あとの ${weeksText(after)}を比べた。`,
          ...pending,
        ].join(""),
      ),
    };
  }
  if (pending.length > 0) {
    const e = effects.at(-1) as AutonomyEffect;
    return {
      main: esc(
        `施策 ${e.initiative.n}（${shortDate(e.initiative.date)}）は、${why(e)}自走度の前後を${e.before !== null && e.afterPending ? "まだ" : ""}比べられない。`,
      ),
      sub: esc(pending.slice(0, -1).join("")),
    };
  }
  const lastWeek = model.weeks.filter((w) => !w.partial && w.autonomy !== null).at(-1);
  const hint =
    model.initiativeCount > 0
      ? "設定にある施策は、表示している週より前か、今日より後の日付である。期間を長くすると、前の施策の前後を比べる。"
      : "設定の <code>initiatives</code> に施策の日付と名前を書くと、その前後の週の自走度を比べてここに書く。";
  const head = model.initiativeCount > 0 ? "表示している週には施策が無い。" : "施策が登録されていない。";
  if (!lastWeek || lastWeek.autonomy === null) {
    return { main: esc(`${head}終わった週のデータもまだ無い。`), sub: hint };
  }
  return {
    main: esc(
      `${head}直近の終わった週（${shortDate(lastWeek.from)}〜${shortDate(lastWeek.to)}）の自走度は ${fmtPct(lastWeek.autonomy)}。`,
    ),
    sub: hint,
  };
}

/**
 * Weekly values as a line with a point per week. The week still in progress gets a hollow point and a dashed
 * line into it, since its value will still move.
 */
function weekPlot(
  weeks: WeekPoint[],
  value: (w: WeekPoint) => number | null,
  scale: { max: number; ticks: number[] },
  initiatives: NumberedInitiative[],
  tip: (w: WeekPoint, v: number) => string,
  fmtTick = (v: number) => fmtNum(v, scale.max < 5 ? 1 : 0),
): string {
  const n = weeks.length;
  const color = "var(--accent)";
  const y = (v: number) => round2(100 - (Math.min(v, scale.max) / scale.max) * 100);
  let solid = "";
  let dashed = "";
  let prev: { i: number; v: number } | null = null;
  weeks.forEach((w, i) => {
    const v = value(w);
    if (v === null) {
      prev = null;
      return;
    }
    if (w.partial && prev !== null) dashed += `M${prev.i + 0.5} ${y(prev.v)}L${i + 0.5} ${y(v)}`;
    else if (!w.partial) solid += `${prev === null ? "M" : "L"}${i + 0.5} ${y(v)}`;
    prev = { i, v };
  });
  const paths = `${solid ? `<path d="${solid}" style="stroke:${color}"/>` : ""}${dashed ? `<path class="dash" d="${dashed}" style="stroke:${color}"/>` : ""}`;
  const points = weeks
    .map((w, i) => {
      const v = value(w);
      if (v === null) return "";
      return `<span class="pt${w.partial ? " open" : ""}" style="left:${pct((i + 0.5) / n)};bottom:${pct(1 - y(v) / 100)};${w.partial ? `border-color:${color}` : `background:${color}`}" title="${esc(tip(w, v))}"></span>`;
    })
    .join("");
  const inner = `<svg class="lines" viewBox="0 0 ${n} 100" preserveAspectRatio="none" aria-hidden="true">${paths}</svg><div class="pts">${points}</div>`;
  return weekFrame(weeks, scale, inner, initiatives, fmtTick);
}

/** Tokens of each week without cache reads, stacked by who started the session. The week in progress is faded. */
function weekTokenPlot(
  weeks: WeekPoint[],
  initiatives: NumberedInitiative[],
  weekLabel: (w: WeekPoint) => string,
): string {
  const total = (w: WeekPoint) => STARTERS.reduce((sum, s) => sum + w.newTokens[s], 0);
  const scale = niceScale(Math.max(0, ...weeks.map(total)));
  const cols = weeks
    .map((w) => {
      const tip = [
        `${weekLabel(w)} ${fmtTokens(total(w))} トークン`,
        ...STARTERS.map((s) => `${STARTER_LABEL[s]} ${fmtTokens(w.newTokens[s])}`),
      ].join("\n");
      const segs = STARTERS.filter((s) => w.newTokens[s] > 0)
        .map(
          (s) =>
            `<span class="seg" style="height:${pct(w.newTokens[s] / scale.max)};background:${STARTER_COLOR[s]}"></span>`,
        )
        .join("");
      return `<div class="col${w.partial ? " part" : ""}" title="${esc(tip)}">${segs}</div>`;
    })
    .join("");
  const inner = `<div class="bars" style="--n:${weeks.length}">${cols}</div>`;
  return weekFrame(weeks, scale, inner, initiatives, fmtTokens);
}

/** The frame of a weekly chart: the weeks and the initiatives are at the same places on each. */
function weekFrame(
  weeks: WeekPoint[],
  scale: { max: number; ticks: number[] },
  inner: string,
  initiatives: NumberedInitiative[],
  fmtTick: (v: number) => string,
): string {
  return plotFrame(
    weeks.map((w) => w.from),
    scale,
    inner,
    initiatives,
    fmtTick,
    // An initiative is drawn at the start of its day within its week, as on the daily charts.
    (date) => {
      const i = weeks.findIndex((w) => w.from === mondayOf(date));
      return i === -1 ? null : i + weekdayMon0(date) / 7;
    },
  );
}

/**
 * The wait time of the last 7 days as a fact of the lead row. A change gets an arrow and the accent only when it is
 * a clear one (`isClearChange`); otherwise the line says the value stayed about the same.
 */
function waitFact(model: Model): [string, string, string] {
  const h = model.headline;
  const d = h.waitMedianMs;
  const label = `待ち時間の中央値、直近 ${WINDOW_DAYS} 日（${shortDate(h.week.from)}〜${shortDate(h.week.to)}）`;
  const value = d.current === null ? "—" : fmtDuration(d.current);
  if (d.previous === null) return [label, value, `前の ${WINDOW_DAYS} 日のデータなし`];
  const was = `前の ${WINDOW_DAYS} 日 ${esc(fmtDuration(d.previous))}`;
  if (d.current === null) return [label, value, was];
  const diff = d.current - d.previous;
  if (!isClearChange(d.previous, d.current)) return [label, value, `${was}、ほぼ同じ`];
  // A clear change of a very short wait can round to 0 seconds.
  const shown = Math.abs(diff) < 500 ? "1 秒足らず" : fmtDuration(Math.abs(diff));
  const longer = diff > 0;
  return [
    label,
    value,
    `<span class="moved"><span aria-hidden="true">${longer ? "↑" : "↓"}</span> ${esc(shown)}${longer ? "長い" : "短い"}</span>（${was}）`,
  ];
}

/** `22 時〜翌 3 時` for a window that wraps past midnight, `0 時〜6 時` for one that does not. */
export function hoursLabel(w: { from: number; to: number }): string {
  return `${w.from} 時〜${w.from > w.to ? "翌 " : ""}${w.to} 時`;
}

// ---- interventions by category ----

function categoryChart(model: Model, view: ViewChoice): string {
  const cats = model.categories;
  const share = view === "share";
  const scale = share
    ? { max: 1, ticks: [0, 0.25, 0.5, 0.75, 1] }
    : niceScale(Math.max(0, ...model.bars.map((b) => b.interventions)));
  const max = scale.max;
  const cols = model.bars
    .map((b) => {
      const total = share ? b.interventions : max;
      const segs = cats
        .filter((c) => (b.byCategory[c] ?? 0) > 0)
        .map(
          (c) =>
            `<span class="seg" style="height:${pct((b.byCategory[c] ?? 0) / total)};background:${colorOf(c)}"></span>`,
        )
        .join("");
      const tip = [
        `${b.date}（${weekday(b.date)}） 介入 ${b.interventions}`,
        ...cats
          .filter((c) => b.byCategory[c])
          .map(
            (c) =>
              `${catLabel(c)} ${b.byCategory[c]}${share ? `（${fmtPct((b.byCategory[c] ?? 0) / b.interventions)}）` : ""}`,
          ),
      ].join("\n");
      return `<div class="col${share && b.low ? " low" : ""}" title="${esc(tip)}">${segs}</div>`;
    })
    .join("");
  const legend = `<ul class="legend">${cats
    .map((c) => `<li><span class="key" style="background:${colorOf(c)}"></span>${esc(catLabel(c))}</li>`)
    .join("")}</ul>`;
  const cell = (b: Model["bars"][number], n: number) =>
    share ? (b.interventions === 0 ? "—" : fmtPct(n / b.interventions)) : String(n);
  const table = dataTable(
    ["日付", ...cats.map(catLabel), "合計"],
    model.bars.map((b) => [b.date, ...cats.map((c) => cell(b, b.byCategory[c] ?? 0)), String(b.interventions)]),
  );
  return sec(
    "h-cat",
    `介入の内訳（日ごと、${share ? "区分ごとの割合" : "件数"}）`,
    `${legend}
${plotFrame(
  model.bars.map((b) => b.date),
  scale,
  `<div class="bars" style="--n:${model.bars.length}">${cols}</div>`,
  model.initiatives,
  share ? fmtPct : (v) => fmtNum(v, 0),
)}
${table}`,
    { aside: viewNav(model.range.days, view) },
  );
}

/** The frame shared by the charts: y grid, the chart itself, initiative lines and date labels. */
function plotFrame(
  dates: string[],
  scale: { max: number; ticks: number[] },
  inner: string,
  initiatives: NumberedInitiative[],
  fmtTick: (v: number) => string,
  /** Where an initiative's line goes, in columns from the left. By default the start of its date's column. */
  columnOf: (date: string) => number | null = (date) => {
    const i = dates.indexOf(date);
    return i === -1 ? null : i;
  },
): string {
  const n = dates.length;
  const ticks = scale.ticks
    .map((t) => `<div class="tick" style="bottom:${pct(t / scale.max)}"><span>${esc(fmtTick(t))}</span></div>`)
    .join("");
  const marks = initiatives
    .map((ini) => {
      const at = columnOf(ini.date);
      if (at === null) return "";
      return `<div class="mark" style="left:${pct(at / n)}" title="${esc(`${ini.date} ${ini.name}`)}"><span>${ini.n}</span></div>`;
    })
    .join("");
  const every = Math.max(1, Math.ceil(n / 6));
  const labels = dates.map((d, i) => `<span>${(n - 1 - i) % every === 0 ? esc(shortDate(d)) : ""}</span>`).join("");
  return `<div class="plot-wrap">
<div class="plot">${ticks}${inner}${marks}</div>
<div class="xaxis" style="--n:${n}" aria-hidden="true">${labels}</div>
</div>`;
}

// ---- ratios and autonomy over time ----

interface Series {
  key: keyof WindowStats;
  label: string;
  color: string;
}

const SHARE_SERIES: Series[] = [
  { key: "extraneousShare", label: "余計な介入の割合", color: "var(--x2)" },
  { key: "lateNightShare", label: "深夜の介入の割合", color: "var(--ink)" },
];
const AUTONOMY_TITLE = "自走度（作業時間のうち、自動で始まったセッションの割合）";
const AUTONOMY_SERIES: Series[] = [{ key: "autonomy", label: "自走度", color: "var(--ink)" }];

function trendChart(model: Model): string {
  const t = model.trend;
  const fmtRatio = (v: number | null) => (v === null ? "—" : fmtPct(v));
  const shareSeries = SHARE_SERIES.map((s) =>
    s.key === "lateNightShare" ? { ...s, label: `深夜（${hoursLabel(model.kpi.lateNightHours)}）の介入の割合` } : s,
  );
  const table = dataTable(
    [
      "日付",
      "介入",
      "余計な介入（日）",
      `余計な介入（${WINDOW_DAYS} 日）`,
      "深夜（日）",
      `深夜（${WINDOW_DAYS} 日）`,
      "自走度（日）",
      `自走度（${WINDOW_DAYS} 日）`,
    ],
    t.map((p) => [
      p.date,
      String(p.interventions),
      fmtRatio(p.day.extraneousShare),
      fmtRatio(p.avg.extraneousShare),
      fmtRatio(p.day.lateNightShare),
      fmtRatio(p.avg.lateNightShare),
      fmtRatio(p.day.autonomy),
      fmtRatio(p.avg.autonomy),
    ]),
  );
  return sec(
    "h-trend",
    "比率と自走度の推移",
    `<h3 class="flush">割合</h3>
${lineLegend(shareSeries)}
${linePlot(t, shareSeries, model.initiatives, fmtRatio)}
<h3>${AUTONOMY_TITLE}</h3>
${linePlot(t, AUTONOMY_SERIES, model.initiatives, fmtRatio)}
${table}`,
  );
}

function lineLegend(series: Series[]): string {
  return `<ul class="legend">${series
    .map((s) => `<li><span class="key line" style="background:${s.color}"></span>${esc(s.label)}</li>`)
    .join("")}</ul>`;
}

/**
 * Shares from 0 to 100%: the moving averages as lines and the days as points. The lines are an SVG stretched over the plot, with
 * strokes that keep their width; the points are boxes placed over it, so they stay round at any width.
 */
function linePlot(
  trend: TrendPoint[],
  series: Series[],
  initiatives: NumberedInitiative[],
  fmtValue: (v: number | null) => string,
): string {
  const n = trend.length;
  const y = (v: number) => 100 - v * 100;
  const paths = series
    .map((s) => {
      let d = "";
      let open = false;
      trend.forEach((p, i) => {
        const v = p.avg[s.key];
        if (v === null) {
          open = false;
          return;
        }
        d += `${open ? "L" : "M"}${i + 0.5} ${round2(y(v))}`;
        open = true;
      });
      return d === "" ? "" : `<path d="${d}" style="stroke:${s.color}"/>`;
    })
    .join("");
  const points = series
    .flatMap((s) =>
      trend.map((p, i) => {
        const v = p.day[s.key];
        if (v === null) return "";
        const tip = `${p.date}（${weekday(p.date)}） ${s.label} ${fmtValue(v)}（${WINDOW_DAYS} 日の平均 ${fmtValue(p.avg[s.key])}） 介入 ${p.interventions}`;
        return `<span class="pt${p.low ? " low" : ""}" style="left:${pct((i + 0.5) / n)};bottom:${pct(1 - y(v) / 100)};background:${s.color}" title="${esc(tip)}"></span>`;
      }),
    )
    .join("");
  const inner = `<svg class="lines" viewBox="0 0 ${n} 100" preserveAspectRatio="none" aria-hidden="true">${paths}</svg><div class="pts">${points}</div>`;
  return plotFrame(
    trend.map((p) => p.date),
    { max: 1, ticks: [0, 0.25, 0.5, 0.75, 1] },
    inner,
    initiatives,
    fmtPct,
  );
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function initiativeList(initiatives: NumberedInitiative[]): string {
  if (initiatives.length === 0) return "";
  return `<ol class="initiatives" aria-label="施策">${initiatives
    .map((i) => `<li><span class="num">${i.n}</span>${esc(i.date)} ${esc(i.name)}</li>`)
    .join("")}</ol>`;
}

// ---- how to read the page ----

/**
 * How to read the charts, in one place at the end of the page. The sections keep only what is true of them alone,
 * such as how to start recording data they do not have yet.
 */
function howToRead(model: Model): string {
  const hasPrs = model.weeks.some((w) => w.pr !== null);
  const items: [string, string][] = [
    [
      "自動化の進み具合",
      `週は月曜から日曜までで、点はその週の介入をまとめた値である（移動平均ではない）。白抜きの点と破線、薄い棒は、まだ終わっていない今週の値である。施策の前後は、施策の日が週の途中ならその週を除き、前とあとの終わった週を ${EFFECT_WEEKS} 週まで比べる。施策の日が月曜なら、その週はあとに入れる。前とあとの週は、隣の施策の日で区切る。`,
    ],
    [
      "自走度",
      "自走度は、エージェントの作業時間のうち、自動で始まったセッションの割合である。セッションの最初の指示を人が打っていれば「人が始めた」、自動化ツールが差し込んでいれば「自動」とする。bot のセッションは作業ディレクトリで見分け、自走度の分子にも分母にも入れない。自走度には、Claude Code と Codex が作業時間を記録した分だけが入る。",
    ],
    [
      "増減の書き方",
      `前の値との差が前の値の ${Math.round(CLEAR_CHANGE * 100)}% に届いたときだけ「上がった」「下がった」と書き、矢印と色を付ける。それより小さい動きは「ほぼ変わらない」「ほぼ同じ」と書く。判定は丸める前の値でする。`,
    ],
    ...(hasPrs
      ? ([
          [
            "マージされた PR",
            "PR は GitHub でマージされた自分の PR だけを数える。資料作りや調査のように PR にならない仕事は入らない。GitHub の成果が記録されていない日は、分母の介入にも入れない。成果が 1 日も記録されていない週は「—」にして線を切る。PR が 0 件の週は 0 とし、手動でないマージ（自動マージやマージキューによるもの）の割合は「—」にする。",
          ],
        ] as [string, string][])
      : []),
    [
      "待ち時間",
      "待ち時間は、エージェントの返事の終わりから人の次のメッセージまでの時間である。日ごとのデータには日ごとの中央値しか無いので、複数の日をまとめた値は、日ごとの中央値を件数で重み付けした平均にしている。",
    ],
    [
      "日ごとのグラフ",
      `線は ${WINDOW_DAYS} 日の移動平均（${WINDOW_DAYS} 日の分子と分母をそれぞれ足してから割った割合）、点はその日の値である。介入が ${model.kpi.lowDayInterventions} 件未満の日は、その日の点と、割合で見るときの棒を薄く表示する。丸の中の数字は施策の日で、施策の名前は上段の一覧にある。`,
    ],
    [
      "利用上限の使用率",
      "使用率は、プランの利用上限に対する割合である。上限はトークン数では公開されていない。Codex の値は <code>kanten collect</code> を実行したときに取り込む。週の枠の線は記録した使用率をつないだもので、週の枠がリセットされると 0 から始まる。別のアカウントでも使っていると、リセットの時刻が違う枠の線が並ぶ。枠の中では使用率は下がらないので、古い値の記録では線を下げない。表はその日の最後の値で、枠が複数ある日はリセットの早い枠から「/」で区切る。",
    ],
    [
      "トークン",
      "上段のグラフは、キャッシュの読み込みを除いた、入力・出力・キャッシュへの書き込みの合計である。「プランの利用状況」のキャッシュは、キャッシュへの書き込みと読み込みの合計である。",
    ],
  ];
  return `<section class="howto" aria-labelledby="h-howto">
<h2 id="h-howto">読み方</h2>
<dl>${items.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>
</section>`;
}

// ---- work types ----

function workTypes(model: Model): string {
  const rows = model.workTypes;
  if (rows.length === 0) return "";
  const total = rows.reduce((s, r) => s + r.interventions, 0);
  const cats = model.categories;
  const body = rows
    .map((r) => {
      const bar = cats
        .filter((c) => (r.byCategory[c] ?? 0) > 0)
        .map(
          (c) =>
            `<span style="width:${pct((r.byCategory[c] ?? 0) / r.interventions)};background:${colorOf(c)}" title="${esc(`${catLabel(c)} ${r.byCategory[c]}`)}"></span>`,
        )
        .join("");
      return `<tr><th scope="row">${esc(WORK_TYPE_LABEL[r.workType] ?? r.workType)}</th><td class="n">${r.interventions}</td><td class="n">${fmtPct(r.interventions / total)}</td><td class="n">${r.pushback}</td><td class="n">${fmtPct(r.pushback / r.interventions)}</td><td class="mini-cell"><div class="mini">${bar}</div></td></tr>`;
    })
    .join("");
  return sec(
    "h-work",
    "仕事の種類ごとの介入と差し戻し",
    `<div class="table-wrap"><table>
<thead><tr><th scope="col">種類</th><th scope="col" class="n">介入</th><th scope="col" class="n">割合</th><th scope="col" class="n">差し戻し</th><th scope="col" class="n">差し戻しの割合</th><th scope="col" class="mini-cell">内訳</th></tr></thead>
<tbody>${body}</tbody>
</table></div>`,
  );
}

// ---- heatmap ----

function heatmap(model: Model): string {
  const max = Math.max(0, ...model.heatmap.flat());
  const level = (v: number) => (v === 0 || max === 0 ? 0 : Math.min(5, Math.ceil((v / max) * 5)));
  const hours = Array.from({ length: 24 }, (_, h) => `<span class="hh">${h % 3 === 0 ? h : ""}</span>`).join("");
  const rows = model.heatmap
    .map(
      (row, wd) =>
        `<span class="wd">${WEEKDAYS[wd]}</span>${row
          .map(
            (v, h) => `<span class="cell l${level(v)}" title="${esc(`${WEEKDAYS[wd]}曜 ${h} 時台 介入 ${v}`)}"></span>`,
          )
          .join("")}`,
    )
    .join("");
  const table = dataTable(
    ["曜日", ...Array.from({ length: 24 }, (_, h) => `${h}`)],
    model.heatmap.map((row, wd) => [WEEKDAYS[wd] as string, ...row.map(String)]),
  );
  return sec(
    "h-heat",
    "曜日 × 時刻の介入",
    `<div class="heat" role="img" aria-label="曜日と時刻ごとの介入の数。数字は下の表にある">
<span></span>${hours}
${rows}
</div>
<div class="heat-legend" aria-hidden="true"><span>0</span>${[1, 2, 3, 4, 5].map((l) => `<span class="cell l${l}"></span>`).join("")}<span>${max}</span></div>
${table}`,
  );
}

// ---- plan usage ----

const SOURCE_LABEL: Record<SessionSource, string> = { "claude-code": "Claude Code", codex: "Codex" };
const SOURCE_COLOR: Record<SessionSource, string> = { "claude-code": "var(--claude-code)", codex: "var(--codex)" };

/** The plans' usage limits and the tokens, for people on a flat-rate plan rather than paying per token. */
function planUsage(model: Model): string {
  return sec(
    "h-plan",
    "プランの利用状況",
    `<div class="stack">
${limitTiles(model)}
${weeklyChart(model)}
${tokenChart(model)}
</div>`,
  );
}

function limitTiles(model: Model): string {
  const sources = model.plan.sources;
  if (sources.length === 0) {
    return `<div><h3 class="flush">利用上限の使用率</h3><p class="note">使用率の記録がまだ無い。Claude Code は statusLine から <code>kanten statusline-record</code> を呼ぶと、Codex は設定で <code>codex.enabled</code> を有効にして <code>kanten collect</code> を実行すると記録される。</p></div>`;
  }
  const tz = model.timezone ?? "UTC";
  const rows = sources.flatMap((s) =>
    (
      [
        ["の週の枠", s.sevenDay],
        ["の 5 時間の枠", s.fiveHour],
      ] as const
    ).flatMap(([label, list]) => {
      const name = `${SOURCE_LABEL[s.source]} ${label}`;
      if (list.length === 0) return [limitRow(name, null, tz)];
      return list.map((w, i) => limitRow(list.length > 1 ? `${name} ${i + 1}` : name, w, tz));
    }),
  );
  const several = sources.some((s) => s.sevenDay.length > 1 || s.fiveHour.length > 1);
  return `<div><h3 class="flush">利用上限の使用率</h3><ul class="limits">${rows.join("")}</ul>
${several ? `<p class="note">リセットの時刻が違う枠が同時にあるので、リセットの早い枠から番号を付けた。2 つのアカウントで使っていると、こうなる。</p>` : ""}</div>`;
}

/** `Claude Code の週の枠 48%、12/5（土）09:36 にリセット` and when it was read. */
function limitRow(label: string, w: CurrentLimit | null, tz: string): string {
  const name = `<span class="lim-name">${esc(label)}</span>`;
  if (w === null) return `<li>${name}<span class="lim-text">記録なし</span></li>`;
  const text = w.reset
    ? `<strong>リセット済み</strong>、${esc(fmtDateTime(w.resetsAt, tz))} にリセットした。その前の値は ${esc(fmtNum(w.usedPercent, 0))}%<span class="at">（${esc(fmtDateTime(w.at, tz))} 時点）</span>`
    : `<strong>${esc(fmtNum(w.usedPercent, 0))}%</strong>、${esc(fmtDateTime(w.resetsAt, tz))} にリセット<span class="at">（${esc(fmtDateTime(w.at, tz))} 時点）</span>`;
  return `<li>${name}<span class="lim-text">${text}</span></li>`;
}

/** The weekly window's use over the range: a line per window, rising from 0 at its start and dropping at its reset. */
function weeklyChart(model: Model): string {
  const sources = model.plan.sources.filter((s) => s.weekly.length > 0);
  if (sources.length === 0) return "";
  const n = model.bars.length;
  const y = (v: number) => round2(100 - Math.min(100, Math.max(0, v)));
  const paths = sources
    .flatMap((s) =>
      s.weekly.map((seg) => {
        const d = seg.points.map((p, i) => `${i === 0 ? "M" : "L"}${round2(p.x)} ${y(p.usedPercent)}`).join("");
        return `<path d="${d}" style="stroke:${SOURCE_COLOR[s.source]}"/>`;
      }),
    )
    .join("");
  // The last value of each window that has not reset; when all have, of the last line.
  const last = sources
    .flatMap((s) => {
      const live = s.weekly.filter((seg) => !seg.reset);
      return (live.length > 0 ? live : s.weekly.slice(-1)).map((seg) => {
        const p = seg.points.at(-1);
        if (!p) return "";
        return `<span class="pt" style="left:${pct(p.x / n)};bottom:${pct(p.usedPercent / 100)};background:${SOURCE_COLOR[s.source]}" title="${esc(`${SOURCE_LABEL[s.source]} 最後の値 ${fmtNum(p.usedPercent, 0)}%`)}"></span>`;
      });
    })
    .join("");
  const inner = `<svg class="lines" viewBox="0 0 ${n} 100" preserveAspectRatio="none" aria-hidden="true">${paths}</svg><div class="pts">${last}</div>`;
  const shown = sources.map((s) => s.source);
  const table = dataTable(
    ["日付", ...shown.map((src) => SOURCE_LABEL[src])],
    model.plan.weeklyByDay.map((d) => [
      d.date,
      ...shown.map((src) => {
        const v = d.bySource[src];
        return v === undefined ? "—" : v.map((x) => `${fmtNum(x, 0)}%`).join(" / ");
      }),
    ]),
  );
  return `<section aria-labelledby="h-weekly">
<h3 id="h-weekly" class="flush">週の枠の使用率の推移</h3>
<ul class="legend">${shown.map((src) => `<li><span class="key line" style="background:${SOURCE_COLOR[src]}"></span>${esc(SOURCE_LABEL[src])}</li>`).join("")}</ul>
${plotFrame(
  model.bars.map((b) => b.date),
  { max: 100, ticks: [0, 25, 50, 75, 100] },
  inner,
  model.initiatives,
  (v) => `${v}%`,
)}
${table}
</section>`;
}

const TOKEN_KINDS = [
  ["input", "入力", "var(--ink)"],
  ["output", "出力", "var(--ink-2)"],
  ["cache", "キャッシュ", "var(--ink-3)"],
] as const;

function tokenChart(model: Model): string {
  const scale = niceScale(Math.max(0, ...model.bars.map((b) => b.tokens)));
  const max = scale.max;
  const cols = model.bars
    .map((b) => {
      const tip = [
        `${b.date}（${weekday(b.date)}） ${fmtTokens(b.tokens)} トークン${model.cost ? `、${fmtUsd(b.costUsd)}` : ""}`,
        ...TOKEN_KINDS.map(([k, label]) => `${label} ${fmtTokens(b.tokenKinds[k])}`),
      ].join("\n");
      const segs = TOKEN_KINDS.filter(([k]) => b.tokenKinds[k] > 0)
        .map(
          ([k, , color]) =>
            `<span class="seg" style="height:${pct(b.tokenKinds[k] / max)};background:${color}"></span>`,
        )
        .join("");
      return `<div class="col" title="${esc(tip)}">${segs}</div>`;
    })
    .join("");
  const t = model.totals;
  const facts = [["期間の合計", `${fmtTokens(t.tokens)} トークン`]];
  if (model.cost)
    facts.push(["費用の見積もり", t.unpricedResponses > 0 ? `${fmtUsd(t.costUsd)} 以上` : fmtUsd(t.costUsd)]);
  facts.push(["介入 1 回あたり", t.interventions === 0 ? "—" : `${fmtTokens(t.tokens / t.interventions)} トークン`]);
  if (t.outcomes !== null) {
    facts.push([
      model.outcomes?.unit === "mergedPrs" ? "マージされた PR 1 件あたり" : "完了した項目 1 件あたり",
      t.outcomes === 0 ? "—" : `${fmtTokens(t.tokens / t.outcomes)} トークン`,
    ]);
  }
  const table = dataTable(
    ["日付", ...TOKEN_KINDS.map(([, label]) => label), "合計", ...(model.cost ? ["費用（米ドル）"] : [])],
    model.bars.map((b) => [
      b.date,
      ...TOKEN_KINDS.map(([k]) => String(b.tokenKinds[k])),
      String(b.tokens),
      ...(model.cost ? [b.costUsd.toFixed(2)] : []),
    ]),
  );
  return `<section aria-labelledby="h-tok">
<h3 id="h-tok" class="flush">トークンの推移（日ごと）</h3>
${monthTable(model.plan.month)}
<dl class="facts">${facts.map(([k, v]) => `<div><dt>${esc(k as string)}</dt><dd>${esc(v as string)}</dd></div>`).join("")}</dl>
${
  model.cost && t.unpricedResponses > 0
    ? `<p class="note">価格表に無いモデルの応答が ${t.unpricedResponses} 件あり、その分は費用の見積もりに入っていない。</p>`
    : ""
}
<ul class="legend">${TOKEN_KINDS.map(([, label, color]) => `<li><span class="key" style="background:${color}"></span>${label}</li>`).join("")}</ul>
${plotFrame(
  model.bars.map((b) => b.date),
  scale,
  `<div class="bars" style="--n:${model.bars.length}">${cols}</div>`,
  model.initiatives,
  fmtTokens,
)}
${table}
</section>`;
}

/** This month so far next to the month before up to the same day, as a guide for the month. */
function monthTable(m: { current: MonthTokens; previous: MonthTokens }): string {
  const span = (x: MonthTokens) => `${shortDate(x.from)}〜${shortDate(x.to)}`;
  const row = (label: string, x: MonthTokens) =>
    `<tr><th scope="row">${esc(label)}<span class="dir">${esc(span(x))}${x.daysWithData === 0 ? "、データなし" : ""}</span></th>${[
      x.tokens.input,
      x.tokens.output,
      x.tokens.cache,
      x.tokens.total,
    ]
      .map((v) => `<td class="n">${x.daysWithData === 0 ? "—" : esc(fmtTokens(v))}</td>`)
      .join("")}</tr>`;
  const { current, previous } = m;
  const ratio =
    current.daysWithData > 0 && previous.daysWithData > 0 && previous.tokens.total > 0
      ? `<p class="note spaced">今月の合計は、前の月の同じ日までの ${fmtPct(current.tokens.total / previous.tokens.total)} である。</p>`
      : "";
  return `<div class="table-wrap"><table>
<thead><tr><th scope="col">今月の合計</th><th scope="col" class="n">入力</th><th scope="col" class="n">出力</th><th scope="col" class="n">キャッシュ</th><th scope="col" class="n">合計</th></tr></thead>
<tbody>${row("今月", current)}${row("前の月の同じ日まで", previous)}</tbody>
</table></div>
${ratio}`;
}

// ---- outcomes ----

function outcomes(model: Model): string {
  const o = model.outcomes;
  if (!o) return "";
  const facts: [string, number | null][] = [
    ["マージされた PR", o.mergedPrs],
    ["そのうち手でマージ", o.manualMerges],
    ["完了した項目", o.itemsCompleted],
    ["完了した自動実行", o.automationRunsCompleted],
  ];
  const shown = facts.filter(([, v]) => v !== null);
  if (shown.length === 0) return "";
  return sec(
    "h-out",
    "成果（期間の合計）",
    `<dl class="facts">${shown.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>`,
  );
}

// ---- pieces ----

function dataTable(head: string[], rows: string[][]): string {
  return `<details><summary>数字で見る</summary><div class="table-wrap"><table class="data">
<thead><tr>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c, i) => (i === 0 ? `<th scope="row">${esc(c)}</th>` : `<td class="n">${esc(c)}</td>`)).join("")}</tr>`).join("")}</tbody>
</table></div></details>`;
}

/**
 * Colors follow the category, not its rank. New requests and decisions are the ink; the four kinds of extraneous
 * interventions are steps of one hue, so that how much of a bar is in that hue reads as how much was extraneous.
 * Unclassified interventions and categories the bundled classifier does not return are a neutral gray, apart
 * from both.
 */
function colorOf(c: string): string {
  const step = EXTRANEOUS_CATEGORIES.indexOf(c as (typeof EXTRANEOUS_CATEGORIES)[number]);
  if (c === "request") return "var(--ink)";
  return step === -1 ? "var(--neutral)" : `var(--x${step + 1})`;
}

function catLabel(c: string): string {
  return CATEGORY_LABEL[c] ?? c;
}

/** An axis from 0 with 3 to 5 steps of 1, 2 or 5 times a power of ten, reaching at least `v`. */
export function niceScale(v: number): { max: number; ticks: number[] } {
  if (!(v > 0)) return { max: 1, ticks: [0, 1] };
  const raw = v / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 5, 10].find((m) => m * p >= raw) ?? 10) * p;
  const max = Math.ceil(v / step) * step;
  const ticks: number[] = [];
  for (let i = 0; i * step <= max + step / 1e9; i++) ticks.push(i * step);
  return { max, ticks };
}

export function fmtDuration(ms: number): string {
  const min = ms / 60_000;
  if (min < 1) return `${Math.round(ms / 1000)} 秒`;
  if (min < 60) return `${fmtNum(min, min < 10 ? 1 : 0)} 分`;
  return `${fmtNum(min / 60, 1)} 時間`;
}

export function fmtTokens(n: number): string {
  if (n >= 1e9) return `${fmtNum(n / 1e9, 1)}B`;
  if (n >= 1e6) return `${fmtNum(n / 1e6, 1)}M`;
  if (n >= 1e3) return `${fmtNum(n / 1e3, 1)}k`;
  return fmtNum(n, 0);
}

function fmtUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}

function fmtPct(v: number): string {
  return `${Math.round(v * 100)}%`;
}

function fmtNum(v: number, digits: number): string {
  return v.toFixed(digits).replace(/\.0+$/, "");
}

function pct(f: number): string {
  return `${Math.round(f * 10000) / 100}%`;
}

/** `12/4（木）01:07` in the given time zone. */
function fmtDateTime(ts: string, tz: string): string {
  const l = localDateHour(ts, tz);
  return `${shortDate(l.date)}（${weekday(l.date)}）${String(l.hour).padStart(2, "0")}:${String(l.minute).padStart(2, "0")}`;
}

function shortDate(date: string): string {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
}

function weekday(date: string): string {
  return WEEKDAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7] as string;
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * The two color schemes the owner chooses between. Both share the ink and the surfaces; they differ in the one
 * accent, used only in the lead section, and in the hue whose four steps are the extraneous
 * interventions. Each was checked with the dataviz validator in light and dark: the accent and the middle step as
 * categorical colors, the steps as an ordinal ramp.
 *
 * - `ai`（墨と藍）: an indigo accent; the extraneous interventions in a red-brown ochre.
 * - `shu`（墨と朱）: a vermilion accent; the extraneous interventions in a grey-blue.
 */
const SCHEMES = {
  ai: {
    light: { accent: "#2750a2", accentText: "#2750a2", x: ["#80430c", "#9d5c2c", "#ba7747", "#d79263"] },
    dark: { accent: "#699ce8", accentText: "#699ce8", x: ["#de9969", "#c07d4d", "#a36232", "#874814"] },
  },
  shu: {
    light: { accent: "#da4528", accentText: "#c4391e", x: ["#015d82", "#1c77a3", "#3e93bf", "#5cafdd"] },
    dark: { accent: "#ee6a4a", accentText: "#ee6a4a", x: ["#62b5e4", "#4599c6", "#257da9", "#02628a"] },
  },
} as const;

/** The scheme in use. 墨と藍 until the owner picks one; see the pull request that added the two. */
const SCHEME: keyof typeof SCHEMES = "ai";

function schemeVars(mode: "light" | "dark"): string {
  const s = SCHEMES[SCHEME][mode];
  return `--accent:${s.accent};--accent-text:${s.accentText};${s.x.map((c, i) => `--x${i + 1}:${c}`).join(";")}`;
}

const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect x="1" y="9" width="3" height="6" rx="1" fill="#23272c"/><rect x="6.5" y="5" width="3" height="10" rx="1" fill="#23272c"/><rect x="12" y="1" width="3" height="14" rx="1" fill="${SCHEMES[SCHEME].light.accent}"/></svg>`;

/*
 * The page is drawn in one ink, as on paper. The ink also draws the data that needs no attention; one hue in four
 * steps carries the extraneous interventions, and the accent is kept for the weekly charts at the top. The heatmap
 * is the ink in five steps. Claude Code and Codex are the one pair told apart by hue, as their lines cross; the two
 * colors were checked with the dataviz validator as categorical colors in light and dark. The logo and the section headings are set in a Mincho face, the rest in a Gothic one,
 * both from the fonts on the machine: the page loads no web font.
 *
 * Every section has its heading in a left column. The lead section is set larger, with taller charts; the sections
 * below it are for reference.
 */
const CSS = `
:root{color-scheme:light;--bg:#ffffff;--surface:#ffffff;--surface-2:#edeef1;--text:#23272c;--text-2:#5e646c;--line:#dcdee2;
--ink:#23272c;--ink-2:#626975;--ink-3:#a4abb8;--neutral:#cfd1d4;
--h1:#a4abb8;--h2:#828a96;--h3:#626975;--h4:#444b56;--h5:#282e38;--claude-code:#8a4fbf;--codex:#0b8a74;${schemeVars("light")};
--serif:"Hiragino Mincho ProN","Yu Mincho","YuMincho","BIZ UDPMincho","Noto Serif JP","Noto Serif CJK JP",serif}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#151a21;--surface:#151a21;--surface-2:#21262d;--text:#dadee5;--text-2:#9fa5ae;--line:#2d3137;
--ink:#dadee5;--ink-2:#8b939f;--ink-3:#4c535e;--neutral:#3b3d40;
--h1:#4c535e;--h2:#6b727e;--h3:#8b939f;--h4:#adb5c1;--h5:#d0d8e5;--claude-code:#a97be0;--codex:#2aa88e;${schemeVars("dark")}}}
*{box-sizing:border-box}
body{margin:0 auto;background:var(--bg);color:var(--text);font:15px/1.7 "BIZ UDPGothic","Hiragino Sans","Noto Sans JP","Noto Sans CJK JP",system-ui,sans-serif;padding:28px 28px 32px;max-width:1200px}
@media (max-width:540px){body{padding:16px}}
h1{font-family:var(--serif);font-size:2.4rem;line-height:1;margin:0;font-weight:700;letter-spacing:.02em}
h2{font-family:var(--serif);font-size:1rem;line-height:1.5;margin:0;font-weight:700}
h3{font-size:.85rem;margin:1rem 0 .4rem;font-weight:700}
.sub,.meta,.note,footer{color:var(--text-2);font-size:.85rem;margin:0}
.sub{margin-top:.4rem}
.note{max-width:46em}
.note + .note{margin-top:.5rem}
.top{display:flex;flex-wrap:wrap;gap:.75rem;justify-content:space-between;align-items:flex-end}
.meta{margin:.6rem 0 1.5rem}
a:focus-visible,summary:focus-visible{outline:2px solid var(--text);outline-offset:2px}
.sec{display:grid;grid-template-columns:11rem minmax(0,1fr);gap:.5rem 2.5rem;padding:1.1rem 0;border-top:1px solid var(--line);min-width:0;font-size:.93rem}
.sec-head{display:flex;flex-direction:column;gap:.5rem;align-items:flex-start}
.sec-body{min-width:0}
.span{margin:0;color:var(--text-2);font-size:.8rem;font-variant-numeric:tabular-nums}
.span span{white-space:nowrap}
@media (max-width:860px){.sec{grid-template-columns:minmax(0,1fr)}.sec-head{flex-direction:row;flex-wrap:wrap;justify-content:space-between;align-items:baseline}}
.sec.lead{border-top:2px solid var(--text);padding:1.25rem 0 2.25rem;font-size:1rem}
.sec.lead h2{font-size:1.3rem;line-height:1.4}
.sec.warn{border-top:2px solid var(--text)}
.answer{font-size:1.15rem;line-height:1.6;font-weight:700;margin:0 0 .35rem}
.answer-sub{color:var(--text-2);font-size:.85rem;margin:0 0 1.25rem}
@media (max-width:540px){h1{font-size:2rem}.answer{font-size:1.05rem}}
.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,26rem),1fr));gap:.5rem 2.5rem}
.range{display:flex;border:1px solid var(--line);border-radius:6px;overflow:hidden}
.range a{padding:.25rem .7rem;color:var(--text);text-decoration:none;font-size:.85rem;border-left:1px solid var(--line)}
.range a:first-child{border-left:0}
.range a[aria-current]{background:var(--text);color:var(--bg)}
.facts{display:flex;flex-wrap:wrap;gap:.75rem 2.25rem;margin:0 0 .5rem}
.facts div{min-width:7rem;max-width:20rem}
.facts dt{font-size:.8rem;color:var(--text-2);line-height:1.5}
.facts dd{margin:0;font-weight:600;font-size:1.1rem}
.lead .facts dd{font-size:1.6rem;line-height:1.35}
.facts dd.delta,.lead .facts dd.delta{font-size:.8rem;font-weight:400;color:var(--text-2);line-height:1.5}
.moved{color:var(--accent-text);font-weight:600}
.legend{display:flex;flex-wrap:wrap;gap:.25rem 1rem;list-style:none;padding:0;margin:0 0 .5rem;font-size:.8rem}
.key{display:inline-block;width:.75rem;height:.75rem;border-radius:2px;margin-right:.35rem;vertical-align:-1px}
.plot-wrap{padding-left:2.75rem}
.plot{position:relative;height:150px;border-bottom:1px solid var(--text-2);margin-top:1.15rem}
.lead .plot{height:220px}
.tick{position:absolute;left:0;right:0;border-top:1px solid var(--line)}
.tick span{position:absolute;right:100%;transform:translateY(-50%);padding-right:.4rem;font-size:.75rem;color:var(--text-2);white-space:nowrap;font-variant-numeric:tabular-nums}
.bars{position:absolute;inset:0;display:grid;grid-template-columns:repeat(var(--n),1fr);column-gap:2px;align-items:stretch}
.col{display:flex;flex-direction:column-reverse;min-width:0;width:100%;max-width:24px;justify-self:center}
.col:hover{background:var(--surface-2)}
.col.low{opacity:.35}
.col.part{opacity:.55}
.key.line{height:2px;width:1rem;vertical-align:4px;border-radius:1px}
.lines{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.lines path{fill:none;stroke-width:2;vector-effect:non-scaling-stroke;stroke-linejoin:round;stroke-linecap:round}
.lead .lines path{stroke-width:2.5}
.pts{position:absolute;inset:0}
.pt{position:absolute;width:10px;height:10px;margin:0 0 -5px -5px;border-radius:50%;border:2px solid var(--surface)}
.lead .pt{width:12px;height:12px;margin:0 0 -6px -6px}
.pt.low{opacity:.3}
.pt.open{background:var(--surface)}
.lines path.dash{stroke-dasharray:4 4}
.seg{display:block;border-top:2px solid var(--surface)}
.col .seg:last-child{border-radius:4px 4px 0 0}
.mark{position:absolute;top:-6px;bottom:0;border-left:1px solid var(--text-2);pointer-events:auto}
.mark span{position:absolute;top:-.6rem;left:-.6rem;width:1.2rem;height:1.2rem;border-radius:50%;background:var(--text);color:var(--bg);font-size:.7rem;display:grid;place-items:center}
.xaxis{display:grid;grid-template-columns:repeat(var(--n),1fr);font-size:.75rem;color:var(--text-2);height:1.4rem;font-variant-numeric:tabular-nums}
.xaxis span{white-space:nowrap;overflow:visible;text-align:center;width:0;justify-self:center;display:flex;justify-content:center}
.initiatives{list-style:none;padding:0;margin:.75rem 0 0;font-size:.85rem;display:grid;gap:.25rem}
.num{display:inline-grid;place-items:center;width:1.2rem;height:1.2rem;border-radius:50%;background:var(--text);color:var(--bg);font-size:.7rem;margin-right:.4rem}
details{margin-top:.6rem;font-size:.85rem}
summary{cursor:pointer;color:var(--text-2)}
.table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch}
table{border-collapse:collapse;width:100%;font-size:.85rem;font-variant-numeric:tabular-nums}
th,td{padding:.35rem .5rem;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
thead th{color:var(--text-2);font-weight:400;border-bottom-color:var(--text-2)}
tbody th{font-weight:400}
.n{text-align:right}
.dir{display:block;font-size:.75rem;color:var(--text-2);overflow-wrap:anywhere;font-weight:400}
@media (max-width:540px){.mini-cell{display:none}th,td{padding:.35rem .3rem}}
.data th,.data td{padding:.2rem .5rem}
.mini-cell{width:30%;min-width:8rem}
.mini{display:flex;height:8px;border-radius:4px;overflow:hidden;gap:2px}
.mini span{display:block;min-width:2px}
.heat{display:grid;grid-template-columns:1.6rem repeat(24,minmax(0,1fr));gap:2px;font-size:.7rem;color:var(--text-2);max-width:44rem}
.hh{text-align:left}
.wd{align-self:center}
.cell{aspect-ratio:1;max-height:20px;border-radius:2px;background:var(--surface-2);min-height:9px}
.l1{background:var(--h1)}.l2{background:var(--h2)}.l3{background:var(--h3)}.l4{background:var(--h4)}.l5{background:var(--h5)}
.heat-legend{display:flex;align-items:center;gap:3px;justify-content:flex-start;font-size:.75rem;color:var(--text-2);margin-top:.5rem}
.heat-legend .cell{width:12px;min-height:12px}
.limits{list-style:none;padding:0;margin:0;display:grid;gap:.3rem}
.limits li{display:grid;grid-template-columns:13rem minmax(0,1fr);gap:0 1rem;padding:.3rem 0;border-bottom:1px solid var(--line)}
.lim-name{color:var(--text-2)}
.limits strong{font-weight:700;font-size:1.05rem}
.at{color:var(--text-2);font-size:.8rem}
@media (max-width:540px){.limits li{grid-template-columns:minmax(0,1fr)}}
.stack{display:grid;gap:1.5rem}
.flush{margin-top:0}
.note.spaced{margin:.5rem 0 1rem}
code{background:var(--surface-2);padding:0 .3rem;border-radius:4px}
.howto{border-top:1px solid var(--line);padding:1.1rem 0}
.howto h2{margin-bottom:.6rem}
.howto dl{margin:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,22rem),1fr));gap:.75rem 2.5rem;font-size:.85rem}
.howto dt{font-weight:700}
.howto dd{margin:0;color:var(--text-2)}
footer{padding-top:1rem;border-top:1px solid var(--line)}
`;

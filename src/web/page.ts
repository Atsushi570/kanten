import type { SessionSource } from "../events.ts";
import { localDateHour } from "../time.ts";
import {
  type CurrentLimit,
  type Delta,
  type Model,
  type MonthTokens,
  mondayOf,
  type NumberedInitiative,
  RANGE_CHOICES,
  type RangeChoice,
  type TrendPoint,
  type ViewChoice,
  type WeekPoint,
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
const WEEKDAYS = ["月", "火", "水", "木", "金", "土", "日"];
/** Categorical slots, in the fixed order of the palette. Extra categories take the slots after the known five. */
const SLOTS = 8;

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
          waitTiles(model),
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
<footer>
  <p>待ち時間は、エージェントの返事の終わりから人の次のメッセージまでの時間である。日ごとのデータには日ごとの中央値しか無いので、複数の日をまとめた値は、日ごとの中央値を件数で重み付けした平均にしている。</p>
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

function weekly(model: Model): string {
  const weeks = model.weeks;
  if (weeks.length === 0) return "";
  const hasPrs = weeks.some((w) => w.pr !== null);
  const per100 = (w: WeekPoint) => w.pr?.per100 ?? null;
  const fmtPer100 = (v: number | null) => (v === null ? "—" : fmtNum(v, 1));
  const fmtAuto = (v: number | null) => (v === null ? "—" : fmtNum(v, 1));
  const fmtShare = (v: number | null | undefined) => (v === null || v === undefined ? "—" : fmtPct(v));
  const span = (w: WeekPoint) => `${shortDate(w.from)}〜${shortDate(w.to)}`;
  const weekLabel = (w: WeekPoint) => `${span(w)}の週${w.partial ? `（途中、${w.days} 日分）` : ""}`;

  const done = weeks.filter((w) => !w.partial);
  const last = done.at(-1);
  const before = done.at(-2);
  const now = weeks.at(-1)?.partial ? weeks.at(-1) : undefined;
  const facts: [string, string][] = [];
  if (hasPrs) {
    if (last) facts.push([`先週（${span(last)}）`, fmtPer100(per100(last))]);
    if (before) facts.push([`その前の週（${span(before)}）`, fmtPer100(per100(before))]);
    if (now) facts.push([`今週（途中、${now.days} 日分）`, fmtPer100(per100(now))]);
    if (last?.pr)
      facts.push([
        "先週の手動でないマージ",
        `${fmtShare(last.pr.autoShare)}（${last.pr.merged - last.pr.manual}/${last.pr.merged} 件）`,
      ]);
  }

  const prChart = hasPrs
    ? `<h3 class="flush">介入 100 回あたりのマージされた PR</h3>
<dl class="facts">${facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
${weekPlot(weeks, per100, "var(--s1)", niceScale(Math.max(0, ...weeks.map((w) => per100(w) ?? 0))), model.weekInitiatives, (w, v) => `${weekLabel(w)} 介入 100 回あたりの PR ${fmtPer100(v)}（PR ${w.pr?.merged ?? 0} 件、介入 ${w.pr?.interventions ?? 0} 回）`, "")}`
    : `<h3 class="flush">介入 100 回あたりのマージされた PR</h3>
<p class="note">GitHub の成果がまだ記録されていない。設定で <code>github.enabled</code> を有効にして <code>kanten collect</code> を実行すると、マージされた PR を数える。</p>`;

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
    ],
    weeks.map((w) => [
      `${w.from}${w.partial ? "（途中）" : ""}`,
      String(w.days),
      String(w.interventions),
      w.pr ? String(w.pr.merged) : "—",
      w.pr ? String(w.pr.merged - w.pr.manual) : "—",
      fmtPer100(per100(w)),
      fmtShare(w.pr?.autoShare),
      fmtAuto(w.autonomy),
    ]),
  );
  const first = weeks[0] as WeekPoint;
  return sec(
    "h-weekly-trend",
    "自動化の進み具合",
    `${prChart}
<h3>自走度（介入 1 回あたりのエージェントのターン）</h3>
${weekPlot(
  weeks,
  (w) => w.autonomy,
  "var(--s1)",
  niceScale(Math.max(0, ...weeks.map((w) => w.autonomy ?? 0))),
  model.weekInitiatives,
  (w, v) => `${weekLabel(w)} 自走度 ${fmtAuto(v)}（介入 ${w.interventions} 回）`,
  " short",
)}
<p class="note">週は月曜から日曜までで、点はその週の介入をまとめた値である（移動平均ではない）。白抜きの点と破線は、まだ終わっていない今週の値である。</p>
${
  hasPrs
    ? `<p class="note">PR は GitHub でマージされた自分の PR だけを数える。資料作りや調査のように PR にならない仕事は入らない。GitHub の成果が記録されていない日は、分母の介入にも入れない。成果が 1 日も記録されていない週は「—」にして線を切る。PR が 0 件の週は 0 とし、手動でないマージ（自動マージやマージキューによるもの）の割合は「—」にする。</p>`
    : ""
}
${initiativeList(model.weekInitiatives)}
${table}`,
    {
      aside: `<p class="span">週ごと（月曜から）</p><p class="span">${esc(first.from)} 〜 ${esc(model.today)}</p>`,
      cls: "lead",
    },
  );
}

/**
 * Weekly values as a line with a point per week. The week still in progress gets a hollow point and a dashed
 * line into it, since its value will still move.
 */
function weekPlot(
  weeks: WeekPoint[],
  value: (w: WeekPoint) => number | null,
  color: string,
  scale: { max: number; ticks: number[] },
  initiatives: NumberedInitiative[],
  tip: (w: WeekPoint, v: number) => string,
  cls: string,
): string {
  const n = weeks.length;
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
  return plotFrame(
    weeks.map((w) => w.from),
    scale,
    inner,
    initiatives,
    (v) => fmtNum(v, scale.max < 5 ? 1 : 0),
    cls,
    // An initiative is drawn at the start of its day within its week, as on the daily charts.
    (date) => {
      const i = weeks.findIndex((w) => w.from === mondayOf(date));
      return i === -1 ? null : i + weekdayMon0(date) / 7;
    },
  );
}

/** The wait times, compared week on week. */
function waitTiles(model: Model): string {
  const h = model.headline;
  return sec(
    "h-more",
    "待ち時間",
    `<div class="tiles">${tile(
      "待ち時間（中央値）",
      h.waitMedianMs,
      fmtDuration,
      (d) => signedWith(d, fmtDuration(Math.abs(d)), fmtDuration(0)),
      "down",
    )}</div>`,
    {
      aside: `<p class="span">直近 ${WINDOW_DAYS} 日と前の ${WINDOW_DAYS} 日</p><p class="span">${esc(h.week.from)} 〜 ${esc(h.week.to)}</p>`,
    },
  );
}

/** `22 時〜翌 3 時` for a window that wraps past midnight, `0 時〜6 時` for one that does not. */
export function hoursLabel(w: { from: number; to: number }): string {
  return `${w.from} 時〜${w.from > w.to ? "翌 " : ""}${w.to} 時`;
}

function tile(
  label: string,
  d: Delta,
  fmt: (v: number) => string,
  fmtDelta: (d: number) => string,
  better: "up" | "down",
): string {
  const value = d.current === null ? "—" : fmt(d.current);
  let delta = `<span class="delta">前の週のデータなし</span>`;
  if (d.current !== null && d.previous !== null) {
    const diff = d.current - d.previous;
    // A change too small to show in the shown digits is no change.
    const shown = fmtDelta(diff);
    const flat = shown.startsWith("±");
    const tone = flat ? "flat" : diff < 0 === (better === "down") ? "good" : "bad";
    // `±` already says there is no change; only a rise or a fall gets an arrow.
    const arrow = flat ? "" : `<span aria-hidden="true">${diff > 0 ? "↑" : "↓"}</span> `;
    delta = `<span class="delta ${tone}">${arrow}${esc(shown)}<span class="was">（前の週 ${esc(fmt(d.previous))}）</span></span>`;
  } else if (d.previous !== null) {
    delta = `<span class="delta">前の週 ${esc(fmt(d.previous))}</span>`;
  }
  return `<div class="tile"><div class="tile-label">${esc(label)}</div><div class="tile-value">${esc(value)}</div>${delta}</div>`;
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
            `<span class="seg" style="height:${pct((b.byCategory[c] ?? 0) / total)};background:${colorOf(cats, c)}"></span>`,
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
    .map((c) => `<li><span class="key" style="background:${colorOf(cats, c)}"></span>${esc(catLabel(c))}</li>`)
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
${share ? `<p class="note">介入が ${model.kpi.lowDayInterventions} 件未満の日は薄く表示する。</p>` : ""}
${initiativeList(model.initiatives)}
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
  cls = "",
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
<div class="plot${cls}">${ticks}${inner}${marks}</div>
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
  { key: "extraneousShare", label: "余計な介入の割合", color: "var(--s2)" },
  { key: "lateNightShare", label: "深夜の介入の割合", color: "var(--s7)" },
];
const AUTONOMY_SERIES: Series[] = [{ key: "autonomy", label: "自走度", color: "var(--s1)" }];

function trendChart(model: Model): string {
  const t = model.trend;
  const fmtRatio = (v: number | null) => (v === null ? "—" : fmtPct(v));
  const fmtAuto = (v: number | null) => (v === null ? "—" : fmtNum(v, 1));
  // Faded days may jump far above the rest; the axis follows the averages and the days that are not faded,
  // and the points above it are drawn as arrows at the top.
  const autoMax = Math.max(0, ...t.flatMap((p) => [p.avg.autonomy ?? 0, p.low ? 0 : (p.day.autonomy ?? 0)]));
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
      fmtAuto(p.day.autonomy),
      fmtAuto(p.avg.autonomy),
    ]),
  );
  return sec(
    "h-trend",
    "比率と自走度の推移",
    `<p class="note">線は ${WINDOW_DAYS} 日の移動平均（${WINDOW_DAYS} 日の介入をまとめた割合）、点はその日の値である。介入が ${model.kpi.lowDayInterventions} 件未満の日の点は薄く表示する。軸の上端を超える点は、上端に ▲ で示す。</p>
<h3>割合</h3>
${lineLegend(shareSeries)}
${linePlot(t, shareSeries, { max: 1, ticks: [0, 0.25, 0.5, 0.75, 1] }, model.initiatives, fmtPct, fmtRatio)}
<h3>自走度（介入 1 回あたりのエージェントのターン）</h3>
${linePlot(t, AUTONOMY_SERIES, niceScale(autoMax), model.initiatives, (v) => fmtNum(v, 1), fmtAuto)}
${initiativeList(model.initiatives)}
${table}`,
  );
}

function lineLegend(series: Series[]): string {
  return `<ul class="legend">${series
    .map((s) => `<li><span class="key line" style="background:${s.color}"></span>${esc(s.label)}</li>`)
    .join("")}</ul>`;
}

/**
 * The moving averages as lines and the days as points. The lines are an SVG stretched over the plot, with
 * strokes that keep their width; the points are boxes placed over it, so they stay round at any width.
 */
function linePlot(
  trend: TrendPoint[],
  series: Series[],
  scale: { max: number; ticks: number[] },
  initiatives: NumberedInitiative[],
  fmtTick: (v: number) => string,
  fmtValue: (v: number | null) => string,
): string {
  const n = trend.length;
  const y = (v: number) => Math.max(0, 100 - (Math.min(v, scale.max) / scale.max) * 100);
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
        // A value above the axis is drawn as an arrow at the top, so it does not read as the top value.
        const over = v > scale.max;
        return `<span class="pt${p.low ? " low" : ""}${over ? " over" : ""}" style="left:${pct((i + 0.5) / n)};bottom:${pct(1 - y(v) / 100)};background:${s.color}" title="${esc(tip)}"></span>`;
      }),
    )
    .join("");
  const inner = `<svg class="lines" viewBox="0 0 ${n} 100" preserveAspectRatio="none" aria-hidden="true">${paths}</svg><div class="pts">${points}</div>`;
  return plotFrame(
    trend.map((p) => p.date),
    scale,
    inner,
    initiatives,
    fmtTick,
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
            `<span style="width:${pct((r.byCategory[c] ?? 0) / r.interventions)};background:${colorOf(cats, c)}" title="${esc(`${catLabel(c)} ${r.byCategory[c]}`)}"></span>`,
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
const SOURCE_COLOR: Record<SessionSource, string> = { "claude-code": "var(--s1)", codex: "var(--s2)" };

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
  const tiles = sources.flatMap((s) =>
    (
      [
        ["の週の枠", s.sevenDay],
        ["の 5 時間の枠", s.fiveHour],
      ] as const
    ).flatMap(([label, list]) => {
      const name = `${SOURCE_LABEL[s.source]} ${label}`;
      if (list.length === 0) return [limitTile(name, null, SOURCE_COLOR[s.source], tz)];
      return list.map((w, i) => limitTile(list.length > 1 ? `${name} ${i + 1}` : name, w, SOURCE_COLOR[s.source], tz));
    }),
  );
  const several = sources.some((s) => s.sevenDay.length > 1 || s.fiveHour.length > 1);
  return `<div><h3 class="flush">利用上限の使用率</h3><div class="tiles">${tiles.join("")}</div>
<p class="note">使用率は、プランの利用上限に対する割合である。上限はトークン数では公開されていない。${several ? "リセットの時刻が違う枠が同時にあるときは、リセットの早い枠から番号を付けた。2 つのアカウントで使っていると、こうなる。" : ""}Codex の値は <code>kanten collect</code> を実行したときに取り込む。</p></div>`;
}

function limitTile(label: string, w: CurrentLimit | null, color: string, tz: string): string {
  if (w === null) {
    return `<div class="tile"><div class="tile-label">${esc(label)}</div><div class="tile-value">—</div><span class="delta">記録なし</span></div>`;
  }
  const value = w.reset ? "リセット済み" : `${fmtNum(w.usedPercent, 0)}%`;
  const detail = w.reset
    ? `${fmtDateTime(w.resetsAt, tz)} にリセット。その前の値 ${fmtNum(w.usedPercent, 0)}%（${fmtDateTime(w.at, tz)} 時点）`
    : `リセット ${fmtDateTime(w.resetsAt, tz)}（${fmtDateTime(w.at, tz)} 時点）`;
  const meter = w.reset
    ? ""
    : `<div class="meter" role="img" aria-label="${esc(`${fmtNum(w.usedPercent, 0)}%`)}" style="--c:${color}"><span style="width:${pct(w.usedPercent / 100)}"></span></div>`;
  return `<div class="tile"><div class="tile-label">${esc(label)}</div><div class="tile-value${w.reset ? " small" : ""}">${esc(value)}</div>${meter}<span class="delta">${esc(detail)}</span></div>`;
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
<p class="note">線は記録した使用率をつないだもので、週の枠がリセットされると 0 から始まる。別のアカウントでも使っていると、リセットの時刻が違う枠の線が並ぶ。枠の中では使用率は下がらないので、古い値の記録では線を下げない。表はその日の最後の値で、枠が 2 つ以上ある日はリセットの早い枠から「/」で区切る。</p>
${table}
</section>`;
}

const TOKEN_KINDS = [
  ["input", "入力", "var(--s1)"],
  ["output", "出力", "var(--s2)"],
  ["cache", "キャッシュ", "var(--s3)"],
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
<p class="note">キャッシュは、キャッシュへの書き込みと読み込みの合計である。</p>
${initiativeList(model.initiatives)}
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

/** Colors follow the category, not its rank: the known five keep their slots whatever else is shown. */
function colorOf(categories: string[], c: string): string {
  if (c === "unclassified") return "var(--neutral)";
  const known = ["request", "operation", "ack", "pushback", "status"].indexOf(c);
  if (known !== -1) return `var(--s${known + 1})`;
  const extra = categories.filter(
    (x) => !["request", "operation", "ack", "pushback", "status", "unclassified"].includes(x),
  );
  const slot = 6 + extra.indexOf(c);
  return slot <= SLOTS ? `var(--s${slot})` : "var(--neutral)";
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

/** `±` when the shown size reads as zero, so that a rounded-away change does not look like a rise or a fall. */
function signedWith(v: number, size: string, zero: string): string {
  return `${size === zero ? "±" : v < 0 ? "−" : "+"}${size}`;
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

const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect x="1" y="9" width="3" height="6" rx="1" fill="#257de0"/><rect x="6.5" y="5" width="3" height="10" rx="1" fill="#257de0"/><rect x="12" y="1" width="3" height="14" rx="1" fill="#257de0"/></svg>`;

/*
 * The page is an instrument's readout: only the data has color, and everything around it is drawn in one ink.
 * Data colors are the categorical and sequential steps of the dataviz reference palette, validated against these
 * surfaces in light and dark. Sections are not boxed: a heading column on the left, the content on the right, one
 * rule between them.
 */
const CSS = `
:root{color-scheme:light;--bg:#ffffff;--surface:#ffffff;--surface-2:#eef0f3;--text:#1f2633;--text-2:#5b6472;--line:#dde1e6;
--s1:#257de0;--s2:#f47230;--s3:#00b894;--s4:#f2a600;--s5:#ee7fac;--s6:#008a17;--s7:#6a4ce2;--s8:#ec4647;--neutral:#a3a3a3;
--seq:#257de0;--h1:#84b9f3;--h2:#519ced;--h3:#2370cd;--h4:#1757ac;--h5:#0e3d7e;--good:#006c10;--bad:#b42324}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#151a21;--surface:#151a21;--surface-2:#222a33;--text:#e6e9ee;--text-2:#9aa3b0;--line:#2c333d;
--s1:#338ced;--s2:#e76624;--s3:#00a888;--s4:#d28e05;--s5:#e24d8b;--s6:#0aac23;--s7:#9887ef;--s8:#eb6263;--neutral:#6b6b6b;
--seq:#338ced;--h1:#1757ac;--h2:#2370cd;--h3:#519ced;--h4:#84b9f3;--h5:#cce3fd;--good:#4cc45f;--bad:#f07a7b}}
*{box-sizing:border-box}
body{margin:0 auto;background:var(--bg);color:var(--text);font:15px/1.7 "BIZ UDPGothic","Hiragino Sans","Noto Sans JP","Noto Sans CJK JP",system-ui,sans-serif;padding:24px 24px 32px;max-width:1200px}
@media (max-width:540px){body{padding:16px}}
h1{font-size:1.6rem;line-height:1.2;margin:0;font-weight:700;letter-spacing:.01em}
h2{font-size:1rem;line-height:1.5;margin:0;font-weight:700}
h3{font-size:.9rem;margin:1.25rem 0 .5rem;font-weight:700}
.sub,.meta,.note,footer{color:var(--text-2);font-size:.85rem;margin:0}
.note,footer p{max-width:46em}
.note + .note{margin-top:.5rem}
.top{display:flex;flex-wrap:wrap;gap:.75rem;justify-content:space-between;align-items:flex-end}
.meta{margin:.5rem 0 1.25rem}
a:focus-visible,summary:focus-visible{outline:2px solid var(--text);outline-offset:2px}
.sec{display:grid;grid-template-columns:12rem minmax(0,1fr);gap:.75rem 2.5rem;padding:1.75rem 0;border-top:1px solid var(--line);min-width:0}
.sec-head{display:flex;flex-direction:column;gap:.5rem;align-items:flex-start}
.sec-body{min-width:0}
.span{margin:0;color:var(--text-2);font-size:.8rem;font-variant-numeric:tabular-nums}
@media (max-width:860px){.sec{grid-template-columns:minmax(0,1fr);padding:1.25rem 0}.sec-head{flex-direction:row;flex-wrap:wrap;justify-content:space-between;align-items:baseline}}
.sec.lead{border-top:2px solid var(--text)}
.sec.warn{border-top:2px solid var(--bad)}
.range{display:flex;border:1px solid var(--line);border-radius:6px;overflow:hidden}
.range a{padding:.25rem .7rem;color:var(--text);text-decoration:none;font-size:.85rem;border-left:1px solid var(--line)}
.range a:first-child{border-left:0}
.range a[aria-current]{background:var(--text);color:var(--bg)}
.tiles + .note{margin-top:.75rem}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr));gap:1rem 0}
.tile{border-left:1px solid var(--line);padding:0 1.25rem;min-width:0}
@media (max-width:540px){.tiles{grid-template-columns:1fr 1fr}.tile{padding:0 .75rem}.tile-value{font-size:1.6rem!important}}
.tile-label{font-size:.85rem;color:var(--text-2);line-height:1.5}
.tile-value{font-size:2.4rem;font-weight:600;line-height:1.25;margin:.15rem 0 .1rem;letter-spacing:-.01em}
.lead .tile-value{font-size:2.8rem}
.delta{font-size:.8rem;color:var(--text-2);display:block}
.delta.good{color:var(--good)}.delta.bad{color:var(--bad)}
.was{color:var(--text-2)}
.legend{display:flex;flex-wrap:wrap;gap:.25rem 1rem;list-style:none;padding:0;margin:0 0 .75rem;font-size:.85rem}
.key{display:inline-block;width:.75rem;height:.75rem;border-radius:2px;margin-right:.35rem;vertical-align:-1px}
.plot-wrap{padding-left:2.75rem}
.plot{position:relative;height:220px;border-bottom:1px solid var(--text-2)}
.tick{position:absolute;left:0;right:0;border-top:1px solid var(--line)}
.tick span{position:absolute;right:100%;transform:translateY(-50%);padding-right:.4rem;font-size:.75rem;color:var(--text-2);white-space:nowrap;font-variant-numeric:tabular-nums}
.bars{position:absolute;inset:0;display:grid;grid-template-columns:repeat(var(--n),1fr);column-gap:2px;align-items:stretch}
.col{display:flex;flex-direction:column-reverse;min-width:0;width:100%;max-width:24px;justify-self:center}
.col:hover{background:var(--surface-2)}
.col.low{opacity:.35}
.key.line{height:2px;width:1rem;vertical-align:4px;border-radius:1px}
.lines{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.lines path{fill:none;stroke-width:2;vector-effect:non-scaling-stroke;stroke-linejoin:round;stroke-linecap:round}
.pts{position:absolute;inset:0}
.pt{position:absolute;width:12px;height:12px;margin:0 0 -6px -6px;border-radius:50%;border:2px solid var(--surface)}
.pt.low{opacity:.3}
.pt.open{background:var(--surface)}
.plot.short{height:140px}
.lines path.dash{stroke-dasharray:4 4}
.pt.over{width:0;height:0;border-radius:0;background:none!important;border:5px solid transparent;border-top:0;border-bottom:9px solid var(--text-2);margin:0 0 -2px -5px}
.seg{display:block;border-top:2px solid var(--surface)}
.col .seg:last-child{border-radius:4px 4px 0 0}
.mark{position:absolute;top:-6px;bottom:0;border-left:1px solid var(--text);pointer-events:auto}
.mark span{position:absolute;top:-.6rem;left:-.6rem;width:1.2rem;height:1.2rem;border-radius:50%;background:var(--text);color:var(--bg);font-size:.7rem;display:grid;place-items:center}
.xaxis{display:grid;grid-template-columns:repeat(var(--n),1fr);font-size:.75rem;color:var(--text-2);height:1.4rem;font-variant-numeric:tabular-nums}
.xaxis span{white-space:nowrap;overflow:visible;text-align:center;width:0;justify-self:center;display:flex;justify-content:center}
.initiatives{list-style:none;padding:0;margin:.75rem 0 0;font-size:.85rem;display:grid;gap:.25rem}
.num{display:inline-grid;place-items:center;width:1.2rem;height:1.2rem;border-radius:50%;background:var(--text);color:var(--bg);font-size:.7rem;margin-right:.4rem}
details{margin-top:.75rem;font-size:.85rem}
summary{cursor:pointer;color:var(--text-2)}
.table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch}
table{border-collapse:collapse;width:100%;font-size:.85rem;font-variant-numeric:tabular-nums}
th,td{padding:.4rem .5rem;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
thead th{color:var(--text-2);font-weight:400;border-bottom-color:var(--text-2)}
tbody th{font-weight:400}
.n{text-align:right}
.dir{display:block;font-size:.75rem;color:var(--text-2);overflow-wrap:anywhere;font-weight:400}
@media (max-width:540px){.mini-cell{display:none}th,td{padding:.4rem .3rem}}
.data th,.data td{padding:.2rem .5rem}
.mini-cell{width:30%;min-width:8rem}
.mini{display:flex;height:8px;border-radius:4px;overflow:hidden;gap:2px}
.mini span{display:block;min-width:2px}
.heat{display:grid;grid-template-columns:1.6rem repeat(24,minmax(0,1fr));gap:2px;font-size:.7rem;color:var(--text-2)}
.hh{text-align:left}
.wd{align-self:center}
.cell{aspect-ratio:1;max-height:26px;border-radius:2px;background:var(--surface-2);min-height:9px}
.l1{background:var(--h1)}.l2{background:var(--h2)}.l3{background:var(--h3)}.l4{background:var(--h4)}.l5{background:var(--h5)}
.heat-legend{display:flex;align-items:center;gap:3px;justify-content:flex-end;font-size:.75rem;color:var(--text-2);margin-top:.5rem}
.heat-legend .cell{width:12px;min-height:12px}
.facts{display:flex;flex-wrap:wrap;gap:.5rem 2rem;margin:0 0 .75rem}
.facts div{min-width:7rem}
.facts dt{font-size:.8rem;color:var(--text-2)}
.facts dd{margin:0;font-weight:600;font-size:1.1rem}
.stack{display:grid;gap:2rem}
.flush{margin-top:0}
.note.spaced{margin:.5rem 0 1rem}
.tile-value.small{font-size:1.25rem;line-height:1.9}
.meter{height:8px;border-radius:4px;background:color-mix(in srgb,var(--c) 18%,var(--surface));overflow:hidden;margin:.25rem 0 .35rem}
.meter span{display:block;height:100%;background:var(--c);border-radius:4px}
code{background:var(--surface-2);padding:0 .3rem;border-radius:4px}
footer{margin-top:.5rem;padding-top:1.25rem;border-top:1px solid var(--line);display:grid;gap:.25rem}
`;

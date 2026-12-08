/**
 * 网页版试卷工坊 —— 应用外壳：状态、存储、路由、各个页面。
 *
 * 与 App 的对应关系：
 *   出卷页   ↔ feature/Screens.kt 的 CreateScreen
 *   预览页   ↔ PreviewScreen
 *   错题本   ↔ 批改记错题
 *   试卷库   ↔ 本地历史卷
 *   课本     ↔ TextbookScreen（课标单元 / 教材链接）
 *   打印纸   ↔ ReferenceData + PracticeData（内置速查表与格纸）
 *   更多     ↔ 数据统计 / 打印帮助 / 关于
 */

import {
  DEFAULT_SPEC, SUBJECT_ALL, SUBJECT_LABEL, QUESTION_TYPES, TYPE, TILTS, PAPER_KINDS, KIND,
  kindOf, kindFits, ANSWER_MODES, ORIENTATIONS, LINE_GAPS, FOOTER_SIZES, TERM, Term, GradeProfiles,
  MARGINS, BODY_SIZES, DENSITIES, densityOf, defaultFooter,
  MATH_POINTS, POINT_COUNTS, pointsOf, pointTotal,
  EXAM_FAMILIES, DEFAULT_EXAM_FAMILIES, examFamilyOf,
  subjectAvailableFor, effectiveSubjects, stableHash, Rng,
} from './core/models.js';
import {
  compose, defaultSpec, templatesFor, customValidCount, buildCustomSheet,
  CUSTOM_MODES, newCustomSheet, tiltFits, sectionTitle, titleFor, autoTitleFor, rerollOne,
} from './core/composer.js';
import { availableTypes, generatorOf, runGenerator, generatorCount } from './core/registry.js';
import { applyRefWords, wordBankSize } from './gen/language.js';
import { SudokuGenerator, Game24Generator, RiddleGenerator } from './gen/logic.js';
import { renderPaper, assemble, repaintQuestion, repaintAnswer, questionWidths } from './core/renderer.js';
import { renderPages, applyZoom, printPaper, describe, printNodes } from './ui/paper.js';
import { exportPdf, exportPngs } from './ui/export.js';
import { exportBatchPdfs, downloadText, bankHealth, zipStore, examPackInfo } from './ui/workbench.js';
import { referenceSheet, practiceSheet } from './ui/sheets.js';
import { DATA, loadCoreData, loadCurriculumFor, loadExamBank, useExamBankPack, curricUnits, CURRIC_META } from './data/store.js';
import {
  openModal, closeModal, toast, confirmDialog, field, select, input, textarea, chips,
  stepper, slider,
} from './ui/dialogs.js';

const STORE_KEY = 'papermill.web.v2';

const state = {
  tab: 'create',
  spec: null,
  students: [],
  customSheets: [],
  history: [],
  mistakes: [],
  zoom: 1,
  // 默认「按宽度铺满」；用户点过 ＋/－ 之后就按他设的来
  zoomAuto: true,
  // 当前预览
  paper: null,
  result: null,
  previewKind: 'paper',   // paper | sheet
  sheetNode: null,
  sheetTab: 'ref',
  studentFilter: '',
  // 预览排版：一行几页。'auto' 按窗口宽度自动，1/2/3 是用户点名要的固定栏数
  pageCols: 'auto',
  // 编辑排版（电脑端独占）：只影响这一张卷，不改出卷设置
  editor: false,
  editSel: null,
  editOpt: null,
  // 是否在纸面上原地改（点一道题就弹出输入框，改完只重画这一题，别处不动）
  editInline: false,
  // 打开原地编辑时的原文：按 Esc / 点「还原」要能回到这一版
  editOrigin: null,
  editOriginAnswer: '',
  // 这张卷被手动动过（原地改题 / 上下移 / 换一题）就不许再按种子重配题量 ——
  // 重组会把用户刚改的那几句抹掉。见 retuneRandomPaper()。
  paperTouched: false,
  // 右侧面板里哪些大题展开了「版式」卡（下标 → true）。纯界面状态，不存盘
  openLayout: {},
  // v0.31.0 工作台增强：常用出卷设置、打印预设、题目反馈、题库包
  presets: [],
  printPresets: [],
  feedback: [],
  bankPack: null,
  // 最近一次「换一题」的前后对照；只留一条，避免 localStorage 越积越大
  lastReroll: null,
  // v0.32.0：批改摘要与每日一练记录，分别喂「学习报告」和「日历」
  practiceLog: [],
  dailyLog: [],
  // v0.34.0 随机一张纸：空数组 = 不限科目；每次点「换一张」都换一颗新种子
  randomSubjects: [],
  randomMode: false,
  lastRandomSeed: 0,
  // v0.32.0 简洁模式：哪些折叠区展开过。纯界面状态，但跨刷新记住，免得每改一个参数都要重新展开
  ui: {
    templatesAll: false, preset: false, custom: false,
    advanced: false, layout: false, stats: false, health: false,
    workbench: false, bankPack: false, feedback: false, help: false, about: false,
  },
};

// ------------------------------------------------------------------ 存储

function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      spec: state.spec,
      students: state.students,
      customSheets: state.customSheets,
      history: state.history,
      mistakes: state.mistakes,
      zoom: state.zoom,
      zoomAuto: state.zoomAuto,
      pageCols: state.pageCols,
      tab: state.tab,
      presets: state.presets,
      printPresets: state.printPresets,
      feedback: state.feedback,
      bankPack: state.bankPack,
      lastReroll: state.lastReroll,
      practiceLog: state.practiceLog,
      dailyLog: state.dailyLog,
      randomSubjects: state.randomSubjects,
      randomMode: state.randomMode,
      lastRandomSeed: state.lastRandomSeed,
      ui: state.ui,
    }));
  } catch (err) {
    console.warn('保存失败（可能超配额）', err);
  }
}

function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return false;
    const data = JSON.parse(raw);
    state.spec = data.spec ?? null;
    state.students = data.students ?? [];
    state.customSheets = data.customSheets ?? [];
    state.history = data.history ?? [];
    state.mistakes = data.mistakes ?? [];
    state.zoom = data.zoom ?? 1;
    state.zoomAuto = data.zoomAuto ?? true;
    state.pageCols = data.pageCols ?? 'auto';
    state.presets = data.presets ?? [];
    state.printPresets = data.printPresets ?? [];
    state.feedback = data.feedback ?? [];
    state.bankPack = data.bankPack ?? null;
    state.lastReroll = data.lastReroll ?? null;
    state.practiceLog = data.practiceLog ?? [];
    state.dailyLog = data.dailyLog ?? [];
    state.randomSubjects = Array.isArray(data.randomSubjects) ? data.randomSubjects : [];
    state.randomMode = !!data.randomMode;
    state.lastRandomSeed = data.lastRandomSeed ?? 0;
    state.ui = { ...state.ui, ...(data.ui ?? {}) };
    return true;
  } catch (err) {
    console.warn('读取本地数据失败', err);
    return false;
  }
}

// ------------------------------------------------------------------ 小工具

const $ = (sel) => document.querySelector(sel);

function h(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  Object.entries(attrs).forEach(([k, v]) => {
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== false && v != null) node.setAttribute(k, v);
  });
  // flat() 不是多余：children 里常写成 list.map(...)，不摊平就会 appendChild(数组) 直接抛错
  (Array.isArray(children) ? children : [children]).flat().forEach((c) => {
    if (c == null) return;
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  });
  return node;
}

const card = (title, ...children) => h('section', { class: 'card' }, [
  title ? h('h2', { text: title }) : null,
  ...children,
]);

/**
 * 折叠区。v0.32.0 界面简化用：内容还留在页面里（自检、搜索、键盘都能找到），
 * 但首屏只露出一行标题。展开状态存 state.ui，改一个参数后 render() 不会把它又合上。
 */
function fold(label, children, key) {
  const box = h('details', { class: 'fold' }, [
    h('summary', { text: label }),
    ...children,
  ]);
  box.open = !!state.ui[key];
  box.addEventListener('toggle', () => {
    state.ui[key] = box.open;
    save();
  });
  return box;
}

const row = (...children) => h('div', { class: 'row' }, children);

function button(label, kind, onClick) {
  return h('button', { class: `btn ${kind ?? ''}`, text: label, onclick: onClick });
}

/**
 * 年级下拉的选项。学前（0）排在最前，但课本页不列它 ——
 * 幼儿园没有课标单元，列出来只会点进去看到一句「这个年级没有单元」。
 */
function gradeSelectOptions(includePreschool = true) {
  const list = Array.from({ length: 9 }, (_, i) => ({
    value: i + 1, label: GradeProfiles.gradeLabel(i + 1),
  }));
  return includePreschool ? [{ value: 0, label: GradeProfiles.gradeLabel(0) }, ...list] : list;
}

function primarySubjects() {
  return effectiveSubjects(state.spec);
}

/**
 * 年级/科目/学期/卷型变了才重算题量 —— 不要把用户手动调的题量冲掉。
 *
 * v0.30.0：加了「配比锁定」。用户一旦手动改过某个题型几道，
 * spec.countsLocked 置 true，之后点倾向 / 卷型 / 学期只改标题，不再整份重排配比 ——
 * 这是用户点名要的自由：他说「选择 10 + 填空 5 + 判断 5」，就不该被一次点击洗掉。
 * 但年级 / 科目变了，原题型可能已经不存在，那几个要剔掉（否则纸上少一整道大题）。
 * 想回到推荐配比：题型与题量卡片里的「恢复推荐配比」按钮。
 */
function recomputeCounts() {
  const spec = state.spec;
  const auto = defaultSpec(spec.grade, primarySubjects(), spec.tilt, spec.kind, spec.term);
  if (spec.countsLocked && Object.keys(spec.counts ?? {}).length) {
    const ok = new Set(availableTypes(spec.grade, primarySubjects()));
    const kept = {};
    Object.entries(spec.counts).forEach(([k, v]) => { if (ok.has(k) && v > 0) kept[k] = v; });
    spec.counts = kept;
  } else {
    spec.counts = auto.counts;
  }
  if (!spec.title || /^(学前|小学|初中) · /.test(spec.title)) spec.title = auto.title;
  spec.subtitle = auto.subtitle;
}

/**
 * 卷型复核：年级换了、科目换了之后，原来那个卷型可能已经不成立 ——
 * 拼音只到六年级、小升初只在五六年级；拼音卷认语文、奥数卷认数学。
 * 不成立就退回「全部」：留着一个名不副实的卷型，比没选更误导。
 */
function normalizeKind(spec) {
  const k = KIND[spec.kind] ?? KIND.ALL;
  let next = k.key;
  if (!kindFits(spec.grade, next)) next = 'ALL';
  if (k.only && !(spec.subjects ?? []).includes(k.only)) next = 'ALL';
  spec.kind = next;
}

function ensureSpec() {
  if (!state.spec) {
    state.spec = defaultSpec(3, ['MATH'], 'BALANCED', 'ALL', TERM.FIRST);
  }
  if (!state.spec.counts) state.spec.counts = {};
  if (!state.spec.subjects) state.spec.subjects = [state.spec.subject];
  if (state.spec.customSheets === undefined) state.spec.customSheets = [];
  // 知识点专项是 v0.23.0 才有的字段：老存档没有，补上空数组（空 = 常规卷）
  if (!Array.isArray(state.spec.points)) state.spec.points = [];
  if (!state.spec.pointCount) state.spec.pointCount = 20;
  // 真题库是 v0.25.0 才有的字段，老存档同样要补
  if (state.spec.exam === undefined) state.spec.exam = false;
  if (!Array.isArray(state.spec.examFamilies)) state.spec.examFamilies = [...DEFAULT_EXAM_FAMILIES];
  if (!state.spec.examPer) state.spec.examPer = 5;
  // 难度是 v0.30.0 暴露到界面的（字段早就在 spec 里，只是没有入口），老存档补 2
  if (!state.spec.difficulty) state.spec.difficulty = 2;
  if (state.spec.countsLocked === undefined) state.spec.countsLocked = false;
  // 老存档（v2 之前）存的是 purpose: DAILY / UNIT / REVIEW，kindOf 里做了映射，
  // 这里顺手把字段换成 kind，免得下次再读还走兼容分支
  if (!state.spec.kind) {
    state.spec.kind = kindOf(state.spec.purpose).key;
    delete state.spec.purpose;
  }
  normalizeKind(state.spec);
  return state.spec;
}

const totalCount = (counts) => Object.values(counts ?? {}).reduce((a, b) => a + (b || 0), 0);

/** 这张卷子到底出几题：专项卷看知识点，常规卷看题型配比 */
const specTotal = (spec) => (pointsOf(spec).length ? pointTotal(spec) : totalCount(spec.counts));

// ------------------------------------------------------------------ 常用设置 / 打印预设

const cloneSpec = (spec) => JSON.parse(JSON.stringify(spec));

const PRESET_KEYS = ['grade', 'subjects', 'subject', 'term', 'kind', 'tilt', 'difficulty', 'counts',
  'countsLocked', 'points', 'pointCount', 'exam', 'examFamilies', 'examPer', 'columns', 'targetPages',
  'autoFill', 'answerMode', 'margin', 'bodySize', 'lineGap', 'lineGapCustom', 'headerOneLine',
  'showNameRow', 'footerText', 'footerSize', 'orientation'];

const PRINT_KEYS = ['margin', 'bodySize', 'lineGap', 'lineGapCustom', 'columns', 'orientation',
  'headerOneLine', 'showNameRow', 'footerText', 'footerSize', 'targetPages'];

function pickKeys(obj, keys) {
  const out = {};
  keys.forEach((k) => { if (obj[k] !== undefined) out[k] = cloneSpec(obj[k]); });
  return out;
}

function presetSummary(p) {
  const s = p.spec ?? {};
  return `${GradeProfiles.gradeLabel(s.grade ?? 3)} · ${(s.subjects ?? [s.subject] ?? []).map((x) => SUBJECT_LABEL[x]).filter(Boolean).join('+') || '全部'} · ${specTotal(s)} 题`;
}

function saveCurrentPreset() {
  const spec = ensureSpec();
  const name = (spec.title || presetSummary({ spec })).replace(/\s+/g, ' ').trim().slice(0, 32);
  const preset = {
    id: `u_${Date.now().toString(36)}`,
    name,
    summary: presetSummary({ spec }),
    spec: pickKeys(spec, PRESET_KEYS),
    createdAt: new Date().toISOString().slice(0, 10),
  };
  state.presets.unshift(preset);
  state.presets = state.presets.slice(0, 12);
  save();
  render();
  toast(`已存常用设置「${name}」`);
}

function applyPreset(preset) {
  const spec = ensureSpec();
  Object.assign(spec, pickKeys(preset.spec, PRESET_KEYS));
  normalizeKind(spec);
  save();
  render();
  toast(`已套用「${preset.name}」`);
}

function saveCurrentPrintPreset() {
  const spec = ensureSpec();
  const name = `${spec.orientation === 'LANDSCAPE' ? '横版' : '竖版'} ${spec.margin}pt · ${spec.bodySize}pt`;
  state.printPresets.unshift({
    id: `pr_${Date.now().toString(36)}`,
    name,
    values: pickKeys(spec, PRINT_KEYS),
  });
  state.printPresets = state.printPresets.slice(0, 8);
  save();
  render();
  toast(`已存打印预设「${name}」`);
}

function applyPrintPreset(preset) {
  const spec = ensureSpec();
  Object.assign(spec, pickKeys(preset.values, PRINT_KEYS));
  save();
  render();
  toast(`已套用打印预设「${preset.name}」`);
}

// ------------------------------------------------------------------ 出卷

/**
 * 错题优先：把错题本里的两个指纹递给 compose ——
 * 题干 hash（同一道题再做错）和大题名（同一类题老错）。
 * 没有错题时返回 null，compose 就按原样抽，不会平白改变既有出卷手感。
 *
 * 只认同年级同科目的错题：三年级的错题不该影响六年级的卷子。
 * 老记录（还没有 grade/subject 字段）一律放行 —— 宁可多偏一点，也别让用户
 * 存了几十道错题却一道都不生效。
 */
function mistakePreference() {
  if (!state.mistakes?.length) return null;
  const { grade, subject } = state.spec ?? {};
  const mine = state.mistakes.filter((m) => (m.grade == null || m.grade === grade)
    && (m.subject == null || m.subject === subject));
  if (!mine.length) return null;
  const hashes = new Set(mine.map((m) => m.hash).filter((h) => h != null));
  const topics = new Set(mine.map((m) => m.topic).filter(Boolean));
  if (!hashes.size && !topics.size) return null;
  return { hashes, topics };
}

/** 最后一页正文纸的填充率（0~1）；没有 fillRatios 就当作排满了，别乱补 */
const lastFill = (r) => {
  const n = r?.contentPageCount ?? r?.pageCount ?? 0;
  if (!n || !r.fillRatios?.length) return 1;
  return r.fillRatios[Math.min(n, r.fillRatios.length) - 1] ?? 1;
};

/**
 * 补题补哪个题型：优先挑「不要答题线」的（口算、填空、选择、判断）里题量最多的那个。
 *
 * 为什么不能随便挑：应用题每题留三行横线，加两道就顶到下一页，
 * 「不许增页」的约束会立刻把这一轮整轮否掉 —— 试了五轮等于没试。
 * 密排题一道只占一行，补三五行才明显移动页边界，才补得进最后一页的空白。
 */
function biggestType(counts) {
  let dense = null;
  let denseMost = 0;
  let any = null;
  let anyMost = 0;
  Object.entries(counts ?? {}).forEach(([k, v]) => {
    if (v > anyMost) { anyMost = v; any = k; }
    const lines = TYPE[k]?.answerLines ?? 0;
    if (lines === 0 && v > denseMost) { denseMost = v; dense = k; }
  });
  return dense ?? any;
}

const FILL_THRESHOLD = 0.4;
const FILL_ROUNDS = 3;

/**
 * 末页补满（v0.28.0）—— App 侧「自动补满整页」的网页版。
 *
 * 只处理一种情况：最后一张正文纸用了不到 40%。正常卷子（60% 以上）一个字都不动，
 * 所以既有的出卷手感不会变。三条约束照抄 App：
 *  1. **不许增页** —— 补完比原来多一张纸就整轮回退，宁可少补；
 *  2. **不许空转** —— 加了两道题但题数没涨（题源抽干）就停；
 *  3. **每轮只 +2 道** —— 一次补太多容易越过页边界，反而被判「增页」整轮回退。
 */
function fillPageOnce(spec, pref) {
  let paper = compose(spec, new Set(), pref);
  if (!paper.questions.length) return paper;

  // 试排不改 state：把临时卷塞进去量一下再拿出来，调用方拿到的仍是最终卷
  const measure = (p) => {
    const prev = state.paper;
    state.paper = p;
    try { return renderPaper(assemble(spec, p)); } finally { state.paper = prev; }
  };

  let best = paper;
  const first = measure(paper);
  let bestRatio = lastFill(first);
  const basePages = first.contentPageCount;
  if (bestRatio >= FILL_THRESHOLD) return best;

  let counts = { ...spec.counts };
  for (let round = 0; round < FILL_ROUNDS; round++) {
    const type = biggestType(counts);
    if (!type) break;
    counts = { ...counts, [type]: (counts[type] ?? 0) + 4 };
    const next = compose({ ...spec, counts }, new Set(), pref);
    if (next.questions.length <= paper.questions.length) break; // 题源见底
    paper = next;
    const r = measure(next);
    if (r.contentPageCount > basePages) break;                  // 多一张纸就不补
    const ratio = lastFill(r);
    if (ratio <= bestRatio + 0.005) break;                      // 加了不到半成，停
    best = next;
    bestRatio = ratio;
  }
  return best;
}

async function generatePaper(spec = ensureSpec()) {
  // 出卷链路上的任何一步抛错都不能「安静地什么都不做」——
  // 以前科学卷在 file:// 下会在这里抛异常（没有 science.json），
  // 按钮点下去页面上一点变化都没有，用户只能以为按钮坏了。
  const prev = { paper: state.paper, result: state.result, kind: state.previewKind };
  try {
    const subs = effectiveSubjects(spec);
    // 课标题库是按科目分文件懒加载的：要用到哪些科目就先读进来
    const needCurric = Object.keys(spec.counts).some((k) => k.startsWith('CURRIC_'));
    if (needCurric) await loadCurriculumFor(subs);
    const pref = mistakePreference();
    // 设了「页数上限」就不补满：用户已经明确说了「最多印两页」，
    // 这时候还要加题，等于一边加一边压字号，两个开关互相打架。
    const canFill = spec.autoFill !== false && !(spec.targetPages > 0);
    const paper = canFill ? fillPageOnce(spec, pref) : compose(spec, new Set(), pref);
    if (!paper.questions.length) {
      toast('这个组合一道题都没出出来，换个题型试试');
      return null;
    }
    ensureUids(paper);
    state.paper = paper;
    state.paperTouched = false;
    state.result = renderPaper(buildDoc());
    state.previewKind = 'paper';
    state.randomMode = false;
    // 换了一张卷：上一张卷里展开的是哪个大题跟这一张没关系
    state.openLayout = {};
    history.lastSpec = spec;
    return { paper, result: state.result };
  } catch (e) {
    // 回滚到出卷前的状态：半成品 paper 配上旧 result，预览页会显得错乱
    state.paper = prev.paper;
    state.result = prev.result;
    state.previewKind = prev.kind;
    console.error('出卷失败', e);
    toast(`出卷失败：${e?.message ?? e}。换个科目或题型再试一次`);
    return null;
  }
}

// ------------------------------------------------------------------ 随机一张纸（v0.35.0）
//
// 用户要的五件事：正文只印一张纸、纸上不留空白、答案另附一张纸、连点连换、科目可限可不限。
// 「正文一张纸」靠 targetPages=1；「答案一张纸」靠 answerMode=LAST_PAGE + 试排时校验答案页数。
// 「不留空白」交给排版器原有的自动撑满（答题线 → 行距，目标 96%），
// 这里只负责把题量试到「正文一页 + 答案一页 + 不缩字」，避免在排版器里再开一条分叉。
const RANDOM_FILL_OK = 0.9;
const RANDOM_SCALE_OK = 0.94;

/**
 * 随机卷只该换「题目」，不该换「人和版式」。
 *
 * 这些字段一律从当前 spec 继承：用户点了学生、调过页边距 / 字号 / 栏数 / 页脚，
 * 随机出来那张纸当然要是这个学生的、这个版式。以前这里从 defaultSpec 重新长了一份
 * spec，名字被清空、版式被拉回出厂值 —— 用户看到的就是「选了学生却没名字」。
 * 页数目标（targetPages=1）与答案模式不在此列，那是随机卷自己的规矩。
 */
const RANDOM_KEEP_KEYS = ['studentName', 'difficulty', 'margin', 'bodySize', 'lineGap',
  'lineGapCustom', 'columns', 'headerOneLine', 'showNameRow', 'footerText', 'footerSize',
  'orientation', 'showCreatedAt', 'showPageNo'];

function randomSubjectList() {
  const grade = ensureSpec().grade;
  const available = SUBJECT_ALL.filter((s) => subjectAvailableFor(s, grade));
  const picked = (state.randomSubjects ?? []).filter((s) => available.includes(s));
  return picked.length ? picked : available;
}

function nextRandomSeed() {
  let seed = Math.floor(Math.random() * 2147483646) + 1;
  if (seed === state.lastRandomSeed) seed = (seed % 2147483646) + 1;
  state.lastRandomSeed = seed;
  return seed;
}

function randomBaseSpec(seed, subjects) {
  const spec = ensureSpec();
  const base = defaultSpec(spec.grade, subjects, 'BALANCED', 'ALL', spec.term ?? TERM.FIRST);
  return {
    ...base,
    // 身份与卷面沿用当前设置（见 RANDOM_KEEP_KEYS 的注释）
    ...pickKeys(spec, RANDOM_KEEP_KEYS),
    seed,
    points: [],
    pointCount: 20,
    exam: false,
    examFamilies: [],
    examPer: 0,
    countsLocked: false,
    answerMode: 'LAST_PAGE',
    targetPages: 1,
    autoFill: false,
    title: '随机一张纸',
    subtitle: `${subjects.map((s) => SUBJECT_LABEL[s]).join(' + ')} · 正文一页 + 答案一页`,
  };
}

function randomTrial(spec) {
  const paper = compose(spec, new Set(), null);
  if (!paper.questions.length) return null;
  const result = renderPaper(assemble(spec, paper));
  return {
    spec, paper, result,
    fill: lastFill(result),
    pages: result.contentPageCount,
    answerPages: result.pageCount - result.contentPageCount,
  };
}

/**
 * 挑「最好那一版」的判据：**先看字能不能读，再看铺得满不满**。
 *
 * 以前是 `crisp && fill > best.fill`，也就是只要第一轮那个缩字号版本铺得最满，
 * 它就永远压着后面那些「字正常、只铺 88%」的候选不放。实测 11pt 也会回一张
 * typeScale 0.76（等于 8.4pt）的卷子 —— 用户要的是能读的纸，不是满到边的字。
 */
const randomScore = (trial, crisp) => (crisp ? 1000 : 0) + Math.round(trial.fill * 100);

/** 题量试排：多页 / 答案跨页 / 缩字就减，空白就加；最多 18 轮，绝不把界面卡在这里 */
function fitRandomOnePage(seed, subjects) {
  let spec = randomBaseSpec(seed, subjects);
  let best = null;   // 正文 1 页 + 答案 1 页
  let loose = null;  // 正文 1 页（答案可能 2 页）—— 兜底，总比给一张 2 页正文好
  for (let round = 0; round < 18; round += 1) {
    const trial = randomTrial(spec);
    if (!trial) break;
    const single = trial.pages === 1;
    const answerSingle = trial.answerPages === 1;
    const crisp = trial.result.typeScale >= RANDOM_SCALE_OK;
    if (single && answerSingle && (!best || randomScore(trial, crisp) > randomScore(best, best.crisp))) {
      best = { ...trial, crisp };
    }
    if (single && (!loose || randomScore(trial, crisp) > randomScore(loose, loose.crisp))) {
      loose = { ...trial, crisp };
    }
    if (single && answerSingle && crisp && trial.fill >= RANDOM_FILL_OK) return best;

    const entries = Object.entries(spec.counts).sort((a, b) => b[1] - a[1]);
    if (!entries.length) break;
    if (!single || !answerSingle || !crisp) {
      // 装不下：**所有大题一起按比例缩**。
      // 以前每轮只缩最大的那一个 —— 七个大题轮流缩一轮才动一圈，
      // 12pt 字号下 12 轮根本压不回一页，界面直接回一句「凑不出来」。
      // 缩到每类 1 题还放不下，才删掉题量最少的那一类，把整段让出来。
      const next = {};
      let shrunk = false;
      entries.forEach(([k, v]) => {
        const nv = Math.max(1, Math.round(v * 0.82));
        if (nv !== v) shrunk = true;
        next[k] = nv;
      });
      if (!shrunk) {
        if (entries.length <= 1) break;
        delete next[entries[entries.length - 1][0]];
      }
      spec = { ...spec, counts: next };
    } else {
      // 已经一页却还有空白 → 只往短答题型里加，长题一加就顶到第二页
      const dense = entries.find(([k, v]) => v > 0 && (TYPE[k]?.answerLines ?? 0) === 0) ?? entries[0];
      spec = { ...spec, counts: { ...spec.counts, [dense[0]]: dense[1] + 4 } };
    }
  }
  return best ?? loose;
}

async function generateRandomOnePage(subjects = randomSubjectList()) {
  try {
    const subs = subjects.length ? subjects : SUBJECT_ALL.filter((s) => subjectAvailableFor(s, ensureSpec().grade));
    const base = randomBaseSpec(1, subs);
    if (Object.keys(base.counts).some((k) => k.startsWith('CURRIC_'))) await loadCurriculumFor(subs);
    const seed = nextRandomSeed();
    const chosen = fitRandomOnePage(seed, subs);
    if (!chosen || !chosen.paper.questions.length) {
      toast('这个年级暂时凑不出满页的随机卷，换个年级或科目再试');
      return null;
    }
    ensureUids(chosen.paper);
    state.spec = chosen.spec;
    state.paper = chosen.paper;
    state.paperTouched = false;
    state.result = chosen.result;
    state.previewKind = 'paper';
    state.randomMode = true;
    state.openLayout = {};
    state.editor = false;
    state.editInline = false;
    save();
    openPreview();
    toast(`换好了：${chosen.paper.questions.length} 题 · 正文一页 + 答案一页 · 铺满 ${Math.round(chosen.fill * 100)}%`);
    return chosen;
  } catch (e) {
    console.error('随机出卷失败', e);
    toast(`随机出卷失败：${e?.message ?? e}`);
    return null;
  }
}

function randomCard() {
  const grade = ensureSpec().grade;
  const available = SUBJECT_ALL.filter((s) => subjectAvailableFor(s, grade));
  const picked = (state.randomSubjects ?? []).filter((s) => available.includes(s));
  const chipsRow = h('div', { class: 'chips' }, [
    h('button', {
      class: `chip${picked.length ? '' : ' on'}`,
      text: '不限科目',
      onclick: () => { state.randomSubjects = []; save(); render(); },
    }),
    ...available.map((s) => h('button', {
      class: `chip${picked.includes(s) ? ' on' : ''}`,
      text: SUBJECT_LABEL[s],
      onclick: () => {
        state.randomSubjects = picked.includes(s)
          ? picked.filter((x) => x !== s)
          : available.filter((x) => picked.includes(x) || x === s);
        save();
        render();
      },
    })),
  ]);
  const label = picked.length
    ? `换一张 · ${picked.map((s) => SUBJECT_LABEL[s]).join('+')}`
    : '换一张 · 不限科目';
  const who = ensureSpec().studentName;
  return card('随机一张纸',
    h('p', { class: 'hint', text: '一点一张、张张不同：正文一页铺满，答案另附一页，排版会把答题线和行距撑开，不留半页空白。' }),
    h('p', { class: 'hint', text: who
      ? `会印上「${who}」的名字：卷头姓名栏、页脚都跟着这个学生走。`
      : '当前是「全班」：卷头姓名栏留白。点上方学生名，这张纸就会印上名字。' }),
    chipsRow,
    h('div', { class: 'row' }, [
      button('卷面参数…', 'ghost', () => paperOptionsDialog({ live: false })),
      button(label, 'primary', () => generateRandomOnePage()),
    ]),
  );
}

/**
 * 卷面参数控件：随机卡片的折叠区与预览页的「卷面参数」弹窗共用一套。
 *
 * 随机卷直接跳预览，没有「回参数页调版式」这一步 —— 所以这套控件必须能在
 * 出卷前（卡片里）和出卷后（预览弹窗里）都够得着，否则用户只能接受出厂版式。
 *
 * [rebuild] 在改完需要重画面板时调用（卡片里就是 render 一次）。
 */
function paperOptionsControls(rebuild) {
  const spec = ensureSpec();
  const density = densityOf(spec);
  const footerMode = spec.footerText === '' ? 'off' : spec.footerText == null ? 'default' : 'custom';
  const commit = (fn) => { fn(); save(); rebuild(); };
  return [
    h('p', { class: 'hint', text: spec.studentName
      ? `当前学生：${spec.studentName}（卷头姓名栏与页脚都印这个名字）`
      : '当前是「全班」：卷头姓名栏留白。要印名字，回出卷页点一下学生名。' }),
    field('排版密度', chips(
      [...DENSITIES.map((d) => ({ value: d.key, label: d.label })), { value: 'CUSTOM', label: '自定义' }],
      density,
      (v) => {
        const d = DENSITIES.find((x) => x.key === v);
        commit(() => {
          if (!d) return;
          spec.margin = d.margin;
          spec.bodySize = d.bodySize;
          spec.lineGap = d.lineGap;
        });
      },
    )),
    h('p', { class: 'hint', text: DENSITIES.find((d) => d.key === density)?.hint
      ?? '你自己调的参数。想回到某一档预设，点上面任意一档即可。' }),
    field('页边距', chips(MARGINS.map((m) => ({ value: m.key, label: `${m.label} ${m.key}pt` })), spec.margin ?? 40,
      (v) => commit(() => { spec.margin = Number(v); }))),
    field('正文字号', chips(BODY_SIZES.map((n) => ({ value: n, label: `${n}pt` })), spec.bodySize ?? 11,
      (v) => commit(() => { spec.bodySize = Number(v); }))),
    field('栏数', chips([1, 2, 3, 4].map((n) => ({ value: n, label: `${n} 栏` })), spec.columns,
      (v) => commit(() => { spec.columns = Number(v); }))),
    field('姓名栏', chips([{ value: 'on', label: '印姓名/班级/日期' }, { value: 'off', label: '不印' }],
      spec.showNameRow ? 'on' : 'off', (v) => commit(() => { spec.showNameRow = v === 'on'; }))),
    field('页脚', chips([
      { value: 'default', label: '默认（学生名 · 每日一练）' },
      { value: 'custom', label: '自定义' },
      { value: 'off', label: '整条不印' },
    ], footerMode, (v) => commit(() => {
      spec.footerText = v === 'off' ? '' : v === 'default' ? null : (spec.footerText || '卷子 · 家里自己出的练习');
    }))),
    footerMode === 'custom'
      ? field('页脚文字', input('text', spec.footerText ?? '', (v) => { spec.footerText = v; save(); }))
      : null,
    field('标题', input('text', spec.title ?? '', (v) => { spec.title = v; save(); })),
  ];
}

/** 只重排纸面，一道题都不换。随机卷改字号后要保证「正文仍一页」，走 retuneRandomPaper()。 */
function restylePaper() {
  if (!state.paper) { render(); return; }
  if (state.randomMode) { retuneRandomPaper(); return; }
  state.result = renderPaper(buildDoc());
  render();
}

/**
 * 随机卷改完版式后的收尾：**同一颗种子，只动题量，绝不换题**。
 *
 * 上一版这里直接调 generateRandomOnePage()，而那里面是 nextRandomSeed()。
 * 结果：用户把字号从 10.5pt 调到 12pt、正文顶到两页，点一下「完成」——
 * 整张卷的题全换了，他只想把字调大一点。现在沿用当前 seed：
 * 超页就从**最后一个大题的末尾**拿掉几道，空得太多就往最后那个大题尾部补几道。
 * 生成是「大题按顺序、题按顺序」往下消耗随机流的，所以只动末尾那一段时，
 * 前面几个大题的题**逐字不变** —— 早期版本减「题量最大的那类」，
 * 只要碰到的不是最后一段，后面所有大题的随机流就整体错位，题全换了一遍。
 */
function retuneRandomPaper() {
  const prevCount = state.paper?.questions?.length ?? 0;
  const fitOf = (r) => r.contentPageCount === 1 && r.pageCount - r.contentPageCount === 1;
  const now = renderPaper(buildDoc());

  // 手动动过的卷子不能按种子重配：那等于把用户改的字抹掉
  if (state.paperTouched) {
    state.result = now;
    render();
    if (!fitOf(now)) {
      toast('这张卷你手动改过题，字号放大后压不回一页了；点「换一张」会按新版式重新配题');
    }
    return;
  }

  // 当前这套题在新版式下已经够用：直接用，连 compose 都不用跑
  if (fitOf(now) && lastFill(now) >= 0.86) {
    state.result = now;
    render();
    return;
  }

  let spec = state.spec;
  let best = null;
  for (let round = 0; round < 18; round += 1) {
    const trial = randomTrial(spec);
    if (!trial) break;
    const fit = trial.pages === 1 && trial.answerPages === 1;
    if (fit && (!best || randomScore(trial, trial.result.typeScale >= RANDOM_SCALE_OK) > randomScore(best, best.crisp))) {
      best = { ...trial, crisp: trial.result.typeScale >= RANDOM_SCALE_OK };
    }
    if (fit && trial.fill >= 0.86) break;

    // 只动**排版顺序上最后一个**大题：它前面的随机流与素材账本都不受影响，那些题原样保留。
    //
    // 注意不能按 counts 的插入顺序取「最后一个」：compose 是按 TYPE[k].order 重新排序后
    // 逐段生成的，插入顺序的最后一个常常落在大题中间；一旦动到中间那一段，后面所有
    // 大题共用的「已用素材」账本就变了，它们的题会成片换掉（实测只有前 4 道没变）。
    const keys = Object.keys(spec.counts)
      .filter((k) => spec.counts[k] > 0 && TYPE[k])
      .sort((a, b) => TYPE[a].order - TYPE[b].order);
    const tail = keys[keys.length - 1];
    if (!tail) break;
    const count = spec.counts[tail];
    if (!fit) {
      if (count <= 1) {
        if (keys.length <= 1) break;
        const next = { ...spec.counts };
        delete next[tail];
        spec = { ...spec, counts: next };
      } else {
        spec = { ...spec, counts: { ...spec.counts, [tail]: count - 1 } };
      }
    } else {
      spec = { ...spec, counts: { ...spec.counts, [tail]: count + 2 } };
    }
  }

  if (!best) {
    state.result = now;
    render();
    toast('这个字号下正文压不进一页，题量已经减到最少；把字号调小一档再试');
    return;
  }

  ensureUids(best.paper);
  state.spec = best.spec;
  state.paper = best.paper;
  state.result = best.result;
  syncPaper();
  save();
  render();
  const delta = best.paper.questions.length - prevCount;
  if (delta !== 0) {
    toast(`版式变了，题还是原来那些：${delta > 0 ? '补' : '减'}了 ${Math.abs(delta)} 道，正文仍是一页`);
  } else {
    toast('版式已更新，题目一道没变 · 正文一页 + 答案一页');
  }
}

/**
 * 预览页的卷面参数：随机卷跳过参数页时，这里是唯一能调版式的入口。
 *
 * [live] 为真时改一项就重排当前这张纸（预览页用）；为假时只存进参数、
 * 等下一次点「换一张」再生效（出卷页用 —— 那里还没有对应这组参数的卷子）。
 */
function paperOptionsDialog({ live = true } = {}) {
  const apply = () => { if (live) restylePaper(); else render(); };
  const body = h('div', {});
  const paint = () => {
    body.innerHTML = '';
    body.append(...paperOptionsControls(() => { apply(); paint(); }));
  };
  paint();
  openModal({
    title: '卷面参数',
    wide: true,
    body,
    actions: [{ label: '完成', kind: 'primary', onClick: apply }],
  });
}

/** 每道题一个稳定编号：编辑器靠它把「纸上点的那块」和「数据里那道题」对上。
 *
 * 编号必须**全卷唯一**：热区是按 uid 对到题上的，两道题共用一个 uid 就会出现
 * 「点 A 弹出 B」。所以先收集已有的，新编号跳过被占用的号 ——
 * 以前是简单的 `n += 1`，一旦出现「部分题已有 uid」的情况（加题、打开旧卷库）
 * 就会从 q1 重新发号，把前面的题覆盖掉。
 */
function ensureUids(paper) {
  const all = (paper?.sections ?? []).flatMap((s) => s.questions);
  const used = new Set(all.map((q) => q.uid).filter(Boolean));
  let n = 0;
  all.forEach((q) => {
    if (q.uid) return;
    do { n += 1; } while (used.has(`q${n}`));
    q.uid = `q${n}`;
    used.add(q.uid);
  });
}

async function openPreview() {
  state.tab = 'preview';
  render();
}

// ------------------------------------------------------------------ 页面：出卷

function studentStrip() {
  const wrap = h('div', { class: 'student-strip' });
  const all = h('button', {
    class: `student-pill${state.spec.studentName ? '' : ' on'}`,
    text: '全班',
    onclick: () => {
      state.spec.studentName = '';
      save();
      render();
    },
  });
  wrap.appendChild(all);
  state.students.forEach((s) => {
    const on = state.spec.studentName === s.name;
    const pill = h('button', {
      class: `student-pill${on ? ' on' : ''}`,
      onclick: () => applyStudent(s),
    }, [
      h('b', { text: s.name }),
      h('span', { text: `${Term.short(s.grade, s.term)}` }),
    ]);
    wrap.appendChild(pill);
  });
  wrap.appendChild(h('button', {
    class: 'student-pill ghost', text: '＋ 学生', onclick: () => editStudent(null),
  }));
  wrap.appendChild(h('button', {
    class: 'student-pill ghost', text: '每日一练', onclick: () => generateDaily(),
  }));
  return wrap;
}

/**
 * 切到这个学生的档案。
 *
 * [build] 只在用户**明确点了「出卷」按钮**时才为真（学生档案页那个按钮）。
 * 学生条上点名字只切档案 —— 点错人名、或者还想改题数，不该被直接带去预览页。
 */
async function applyStudent(student, { build = false } = {}) {
  const spec = ensureSpec();
  const changed = spec.grade !== student.grade
    || (spec.subjects ?? []).join() !== (student.subjects ?? []).join()
    || spec.term !== student.term;
  spec.studentName = student.name;
  spec.grade = student.grade;
  spec.term = student.term;
  if (student.subjects?.length) {
    spec.subjects = student.subjects;
    spec.subject = student.subjects[0];
  }
  normalizeKind(spec);
  if (changed) recomputeCounts();
  save();
  if (!build) {
    render();
    toast(`已切到「${student.name}」${Term.short(student.grade, student.term)} 的档案，确认后点「生成卷子」`);
    return;
  }
  const built = await generatePaper(spec);
  if (built) {
    toast(`已按 ${student.name} 的档案出卷：${Term.short(student.grade, student.term)}`);
    openPreview();
  } else {
    render();
  }
}

function templateRow() {
  const tpls = templatesFor(state.spec.grade, primarySubjects());
  const wrap = h('div', { class: 'template-row' });
  // v0.32.0：首屏只摆 3 个高频模板，其余收进「更多模板」。
  // 不是删功能 —— 老用例和键盘搜索仍能按名字找到全部模板。
  const shown = state.ui.templatesAll ? tpls : tpls.slice(0, 3);
  shown.forEach((t) => {
    wrap.appendChild(h('button', {
      class: 'template-chip',
      onclick: () => {
        state.spec.counts = { ...t.wanted };
        state.spec.subtitle = `共 ${totalCount(t.wanted)} 题　满分 ${totalCount(t.wanted) * 2} 分`;
        save();
        render();
        toast(`已套用「${t.label}」`);
      },
    }, [h('b', { text: t.label }), h('span', { text: t.desc })]));
  });
  if (tpls.length > 3) {
    wrap.appendChild(h('button', {
      class: 'template-more',
      text: state.ui.templatesAll ? '收起模板' : `更多模板（${tpls.length - 3}）`,
      onclick: () => {
        state.ui.templatesAll = !state.ui.templatesAll;
        save();
        render();
      },
    }));
  }
  return wrap;
}

/** 常用设置：保存整套出卷参数；下次打开点一下就回到这套，不用从头勾。 */
function presetCard() {
  const wrap = h('div', { class: 'template-row' });
  if (!state.presets.length) {
    wrap.appendChild(h('p', { class: 'hint', text: '调好年级、科目、难度和题量后点「保存当前设置」，下次一点就回来。' }));
  }
  state.presets.forEach((p) => {
    wrap.appendChild(h('button', {
      class: 'template-chip',
      title: `保存于 ${p.createdAt ?? '早期版本'}`,
      onclick: () => applyPreset(p),
    }, [h('b', { text: p.name }), h('span', { text: p.summary })]));
  });
  return card('常用设置', fold(
    state.presets.length ? `${state.presets.length} 套常用设置` : '还没有保存过',
    [wrap, h('div', { class: 'row' }, [button('保存当前设置', 'ghost', saveCurrentPreset)])],
    'preset',
  ));
}

/** 这门课从几年级开始有 —— 科目置灰时用来解释「现在为什么选不了」 */
function firstGradeOf(subject) {
  for (let g = 0; g <= 9; g += 1) if (subjectAvailableFor(subject, g)) return GradeProfiles.gradeLabel(g);
  return '高年级';
}

/**
 * 「题型倾向」里某一项为什么出不了 —— 要说清「换什么就能出」。
 *
 * 以前置灰只是把按钮 disabled 掉：点了连个响都没有，用户会以为坏了。
 * 这里按「最省事的改法」排序给答案：
 *   ① 现在这个年级，换一门有这类题的科目就行（换科目最轻）
 *   ② 现在这门课，到某个年级才有（往后找最近的一档）
 *   ③ 两个都不行，那就照实说「出了也不会变」
 */
function tiltWhy(key) {
  const spec = state.spec;
  const label = TILTS.find((t) => t.key === key)?.label ?? '这一项';
  const have = effectiveSubjects(spec);

  const altSubject = SUBJECT_ALL.find((s) => !have.includes(s)
    && subjectAvailableFor(s, spec.grade)
    && tiltFits(spec.grade, [s], key));
  if (altSubject) {
    return `「${label}」这一卷没有这类题：把科目换成${SUBJECT_LABEL[altSubject]}就能出`;
  }

  for (let g = spec.grade + 1; g <= 9; g += 1) {
    const sub = SUBJECT_ALL.find((s) => subjectAvailableFor(s, g) && tiltFits(g, [s], key));
    if (sub) {
      const suffix = have.length === 1 && have[0] === sub ? '' : `、勾上${SUBJECT_LABEL[sub]}`;
      return `「${label}」要到${GradeProfiles.gradeLabel(g)}${suffix}才有这类题`;
    }
  }

  return `「${label}」这个年级 + 科目没有这类题，选了也不会变`;
}

function paramCard() {
  const spec = state.spec;
  const gradeOpts = gradeSelectOptions(true);

  const subjectChips = h('div', { class: 'chips' });
  SUBJECT_ALL.forEach((s) => {
    const usable = subjectAvailableFor(s, spec.grade);
    const on = (spec.subjects ?? []).includes(s);
    subjectChips.appendChild(h('button', {
      class: `chip${on ? ' on' : ''}${usable ? '' : ' off'}`,
      text: SUBJECT_LABEL[s],
      // 同上：置灰不 disabled，点了要说清「几年级才开这门课」
      'aria-disabled': usable ? null : 'true',
      title: usable ? '' : `${SUBJECT_LABEL[s]}要到${firstGradeOf(s)}才有`,
      onclick: () => {
        if (!usable) {
          toast(`${SUBJECT_LABEL[s]}要到${firstGradeOf(s)}才有，现在选不了`);
          return;
        }
        let list = [...(spec.subjects ?? [])];
        list = list.includes(s) ? list.filter((x) => x !== s) : [...list, s];
        if (!list.length) return;
        spec.subjects = list;
        spec.subject = list[0];
        // 卷型认科目（拼音 / 奥数）时，科目一改就退回「全部」，别留一个名不副实的卷型
        normalizeKind(spec);
        recomputeCounts();
        save();
        render();
      },
    }));
  });

  const termChips = h('div', { class: 'chips' });
  [[TERM.FIRST, '上册'], [TERM.SECOND, '下册'], [TERM.BOTH, '全学年']].forEach(([v, label]) => {
    termChips.appendChild(h('button', {
      class: `chip${spec.term === v ? ' on' : ''}`,
      text: label,
      onclick: () => {
        spec.term = v;
        recomputeCounts();
        save();
        render();
        toast(v === TERM.BOTH ? '已切到全学年' : `已切到${GradeProfiles.gradeLabel(spec.grade)}${Term.suffix(spec.grade, v)}`);
      },
    }));
  });

  // 卷型：11 个档位对着常见试卷库的栏目来。点一下要同时做三件事 ——
  // 换配比、必要时切科目、把卷头标题改掉，缺一样就成了「点了没反应」的假开关。
  const kindChips = h('div', { class: 'chips' });
  PAPER_KINDS.forEach((k) => {
    const fits = kindFits(spec.grade, k.key);
    // 置灰原因说一遍就够：title 与点击提示共用同一句，别两处各写一套。
    // 上下界都有的卷型（拼音 1~6）要按「越的是哪一头」说，不能一律说「X 起才有」
    const why = k.maxGrade != null && spec.grade > k.maxGrade
      ? `「${k.label}」只到${GradeProfiles.gradeLabel(k.maxGrade)}`
      : `「${k.label}」要到${GradeProfiles.gradeLabel(k.minGrade ?? 0)}才有`;
    kindChips.appendChild(h('button', {
      class: `chip${spec.kind === k.key ? ' on' : ''}${fits ? '' : ' off'}`,
      text: k.label,
      title: fits ? k.hint : why,
      'aria-disabled': fits ? null : 'true',
      onclick: () => {
        if (!fits) {
          toast(why);
          return;
        }
        spec.kind = k.key;
        // 卷型带科目（拼音 = 语文、奥数 = 数学）就跟着切：勾着英语再点拼音，
        // 出来会是一张一道拼音题都没有的「拼音卷」
        if (k.only && !(spec.subjects ?? []).includes(k.only) && subjectAvailableFor(k.only, spec.grade)) {
          spec.subjects = [k.only];
          spec.subject = k.only;
        }
        recomputeCounts();
        save();
        render();
        toast(`${k.label}：${k.hint}`);
      },
    }));
  });

  const tiltChips = h('div', { class: 'chips' });
  const tiltOff = [];
  TILTS.forEach((t) => {
    const fits = tiltFits(spec.grade, primarySubjects(), t.key);
    if (!fits) tiltOff.push(t);
    // 置灰项**不设 disabled**：disabled 的按钮连 click 都不派发，点了彻底没反馈，
    // 用户只会以为坏了。改成 aria-disabled + 点击给一句话说清「换什么就能出」。
    tiltChips.appendChild(h('button', {
      class: `chip${spec.tilt === t.key ? ' on' : ''}${fits ? '' : ' off'}`,
      text: t.label,
      title: fits ? t.hint : tiltWhy(t.key),
      'aria-disabled': fits ? null : 'true',
      onclick: () => {
        if (!fits) {
          toast(tiltWhy(t.key));
          return;
        }
        spec.tilt = t.key;
        recomputeCounts();
        save();
        render();
      },
    }));
  });

  // v0.32.0：首屏只留年级 / 科目；学期、卷型、难度、倾向收进「高级设置」。
  // 这些控件仍在 DOM 里（自检按文字点击、用户展开后照常用），只是不抢首屏。
  const basic = [
    field('年级', select(gradeOpts, spec.grade, (v) => {
      spec.grade = Number(v);
      const keep = (spec.subjects ?? []).filter((s) => subjectAvailableFor(s, spec.grade));
      spec.subjects = keep.length ? keep : ['MATH'];
      spec.subject = spec.subjects[0];
      // 拼音只到六年级、小升初从五年级起：年级跨出去了就把卷型退回「全部」
      normalizeKind(spec);
      recomputeCounts();
      save();
      render();
    })),
    h('div', { class: 'field' }, [h('span', { text: '科目（可多选）' }), subjectChips]),
  ];
  const advanced = [
    // 学前没有课本、也没有课标单元，学期这一格点了不会改变任何东西 —— 不摆假开关
    spec.grade > 0 ? h('div', { class: 'field' }, [h('span', { text: '学期' }), termChips]) : null,
    h('div', { class: 'field' }, [h('span', { text: '卷型' }), kindChips]),
    h('p', { class: 'hint', text: kindOf(spec.kind).hint + (
      kindOf(spec.kind).only ? `（已按${SUBJECT_LABEL[kindOf(spec.kind).only]}出题）` : ''
    ) }),
    h('div', { class: 'field' }, [h('span', { text: '难度' }), chips(
      [{ value: 1, label: '基础' }, { value: 2, label: '标准' }, { value: 3, label: '提高' }],
      spec.difficulty,
      (v) => {
        spec.difficulty = Number(v);
        save();
        render();
        toast(v === 2 ? '标准：各档混着出，由易到难' : `已选${v === 1 ? '基础' : '提高'}：真题优先抽这一档，生成题按年级算`);
      },
    )]),
    h('p', { class: 'hint', text: '难度只影响带难度标注的题（真题、科学、课标单元）；口算这类按年级算数的题不受影响。选「基础/提高」时该档不够会补相邻档，不会凑数。' }),
    h('div', { class: 'field' }, [h('span', { text: '题型倾向' }), tiltChips]),
    // 置灰的原因就写在这儿，不用去猜：App 端一直有这行，网页端漏了
    tiltOff.length
      ? h('p', {
        class: 'hint',
        text: `当前科目没有【${tiltOff.map((t) => t.label.replace(/偏多$/, '')).join('、')}】这类题，已置灰 —— 点它会说要换什么。`,
      })
      : null,
    spec.grade > 0
      ? h('p', { class: 'hint', text: '学期只影响真带上下册数据的课标单元；口算、字词这些按年级分段，选上/下册不会变少。' })
      : null,
  ].filter(Boolean);
  return card('出什么卷',
    ...basic,
    fold('高级设置（学期 / 卷型 / 难度 / 倾向）', advanced, 'advanced'),
  );
}

/**
 * 知识点专项：照 shijuan.on2on.cn「知识点导航」搬来的 15 个知识点。
 *
 * 为什么值得单独做一个卡片：常规卷是「按题型配比拼一张纸」，专项卷是
 * 「只练这一课，20 道全是它」。家长真正会买的教辅就是后者（口算天天练、
 * 有余数除法专项），而题型配比里没法表达「只出 20以内退位减法」。
 *
 * 勾了知识点之后题型配比整块失效 —— 这一点必须显式告诉用户，
 * 否则他勾着「期末测试 5 种题型」再点知识点，会以为配比还在起作用。
 */
// ------------------------------------------------------------------ 真题库

/** 当前条件下真题库能抽到多少题（跟 composer 的池子规则保持一致，别各算一套） */
function examPoolSize(familyKey) {
  const spec = state.spec;
  const def = EXAM_FAMILIES.find((f) => f.key === familyKey);
  if (!def) return 0;
  const subjects = effectiveSubjects(spec);
  const bank = DATA.examBank ?? [];
  // 只算同年级：题库出卷严格按年级取题，这里报的数要和实际能抽到的一致
  return bank.filter((q) => q.q && q.q.length >= 6 && def.types.includes(q.t)
    && subjects.includes(q.s) && q.g === spec.grade).length;
}

function toggleExamFamily(key) {
  const spec = ensureSpec();
  const set = new Set(spec.examFamilies ?? []);
  if (set.has(key)) set.delete(key);
  else set.add(key);
  // 按固定顺序存，卷面上的大题顺序就不受点击先后影响
  spec.examFamilies = EXAM_FAMILIES.filter((f) => set.has(f.key)).map((f) => f.key);
  save();
  render();
}

function examCard() {
  const spec = ensureSpec();
  const loaded = (DATA.examBank ?? []).length > 0;
  const on = !!spec.exam;
  const chosen = new Set(spec.examFamilies ?? []);

  const famChips = h('div', { class: 'chips' });
  EXAM_FAMILIES.forEach((f) => {
    const n = loaded ? examPoolSize(f.key) : 0;
    famChips.appendChild(h('button', {
      class: `chip${chosen.has(f.key) ? ' on' : ''}`,
      text: `${f.label}${loaded ? ` ${n}` : ''}`,
      title: !loaded ? '真题库还没载入'
        : n ? `${GradeProfiles.gradeLabel(spec.grade)}可抽 ${n} 道`
          : `${GradeProfiles.gradeLabel(spec.grade)}这一类没有带答案的真题`,
      // 题库里这一类在当前年级是 0 道时置灰 —— 勾了也排不出大题，只会让人以为坏了
      disabled: !loaded || n === 0,
      onclick: () => toggleExamFamily(f.key),
    }));
  });

  const countChips = h('div', { class: 'chips' });
  [3, 5, 8, 10, 15, 20].forEach((n) => {
    countChips.appendChild(h('button', {
      class: `chip${(spec.examPer ?? 5) === n ? ' on' : ''}`,
      text: `${n} 题`,
      onclick: () => {
        spec.examPer = n;
        save();
        render();
      },
    }));
  });

  // 当前年级 + 科目下到底能抽到几道（勾中的那几类相加）。
  // 题库是按 年级×科目 切的，某个年级某科一道题都没有是常态（三年级数学就是），
  // 不算出来就会让用户点了「用真题出卷」却什么都没发生。
  const pickable = loaded
    ? EXAM_FAMILIES.filter((f) => chosen.has(f.key)).reduce((a, f) => a + examPoolSize(f.key), 0)
    : 0;
  const nothing = loaded && chosen.size > 0 && pickable === 0;
  const onlyEnglish = effectiveSubjects(spec).length === 1 && effectiveSubjects(spec)[0] === 'ENGLISH';

  const head = h('div', { class: 'row' }, [
    h('p', {
      class: 'hint',
      text: !loaded
        ? '正在读取真题库…'
        : nothing
          ? (onlyEnglish
            // 英语卷大半是听力题（音频既没下载也印不到纸上），带答案的又太少。
            // 干巴巴一句「还没有真题」会让人以为是自己选错了。
            ? '英语真题大多是听力题（没有音频做不了），能用的带答案真题太少 —— 这门建议用自编题。'
            : `${GradeProfiles.gradeLabel(spec.grade)}${effectiveSubjects(spec).map((x) => SUBJECT_LABEL[x] ?? x).join('、')}还没有带答案的真题，换个年级或科目试试。`)
          : `库里 ${DATA.examBank.length} 道真题，按当前年级与科目：` + (chosen.size
            ? `能抽 ${pickable} 道，勾了 ${chosen.size} 类，每类 ${spec.examPer ?? 5} 题（同年级题不够就少给，不跨年级凑）`
            : '还没勾题型'),
    }),
  ]);

  const toggleBtn = button(on ? '关掉真题，回到自编' : '用真题出卷', on ? 'ghost' : 'primary', () => {
    if (!on && nothing) return;
    spec.exam = !on;
    if (spec.exam && !(spec.examFamilies ?? []).length) {
      spec.examFamilies = [...DEFAULT_EXAM_FAMILIES];
    }
    // 开真题时把知识点清掉：两种模式互斥，都留着会让人以为勾的知识点没生效
    if (spec.exam) spec.points = [];
    save();
    render();
  });

  return card(`真题库${loaded ? `（${DATA.examBank.length} 道）` : ''}`,
    h('p', { class: 'hint', text: '这些题是从公开分享的期末/期中/单元卷里切出来的原题，带答案。开了真题就只出真题，一个大类一个大题；关掉就回到按题型配比现场生成。' }),
    head,
    field('要哪几类题', famChips),
    field('每类出几题', countChips),
    h('div', { class: 'row' }, [toggleBtn]),
  );
}

function pointsCard() {
  const spec = state.spec;
  const chosen = new Set(spec.points ?? []);
  const total = pointTotal(spec);

  // 按年级分排：一年级一行、二年级一行……同一排里的知识点刚好是一册书的顺序
  const gradeRows = [...new Set(MATH_POINTS.map((p) => p.grade))].map((g) => {
    const wrap = h('div', { class: 'chips' });
    MATH_POINTS.filter((p) => p.grade === g).forEach((p) => {
      wrap.appendChild(h('button', {
        class: `chip${chosen.has(p.key) ? ' on' : ''}`,
        text: p.label,
        title: `${GradeProfiles.gradeLabel(g)} · ${p.hint}`,
        onclick: () => togglePoint(p.key),
      }));
    });
    return field(GradeProfiles.gradeLabel(g), wrap);
  });

  const countChips = h('div', { class: 'chips' });
  POINT_COUNTS.forEach((n) => {
    countChips.appendChild(h('button', {
      class: `chip${(spec.pointCount ?? 20) === n ? ' on' : ''}`,
      text: `${n} 题`,
      onclick: () => {
        spec.pointCount = n;
        if (chosen.size) {
          spec.subtitle = `共 ${pointTotal(spec)} 题　满分 ${pointTotal(spec) * 2} 分`;
        }
        save();
        render();
      },
    }));
  });

  return card(`知识点专项（数学 · ${MATH_POINTS.length} 个）`,
    h('p', { class: 'hint', text: '前 15 个是对着试卷库的「知识点导航」搬的，四~六年级那十几个是按同一套规则自己补的：勾一个就是一份只练这一课的专项卷，勾多个就一个知识点一道大题。不勾 = 按上面的题型配比出常规卷。题量选得比题池大时按实际能出的数量印，不拿重复题凑数。' }),
    ...gradeRows,
    field('每个知识点出几题', countChips),
    chosen.size
      ? h('div', { class: 'row' }, [
        h('p', { class: 'hint', text: `已选 ${chosen.size} 个知识点 · 共 ${total} 题　（题型配比在本卷不生效）` }),
        button('清空知识点', 'ghost', () => {
          spec.points = [];
          save();
          recomputeCounts();
          render();
        }),
      ])
      : null,
  );
}

/** 勾/取消一个知识点：顺手把科目切到数学、标题换成知识点名 */
function togglePoint(key) {
  const spec = ensureSpec();
  const set = new Set(spec.points ?? []);
  if (set.has(key)) set.delete(key);
  else set.add(key);
  // 按题库顺序存，界面与卷面顺序就永远一致，不受点击先后影响
  spec.points = MATH_POINTS.filter((p) => set.has(p.key)).map((p) => p.key);

  if (spec.points.length) {
    // 知识点全是数学的：勾着英语去点它，会出来一张一道数学题都没有的「专项卷」
    spec.subjects = ['MATH'];
    spec.subject = 'MATH';
    // 年级跟着知识点走：点「表内乘法」而卷头还写着三年级，家长会以为点错了
    spec.grade = Math.max(...pointsOf(spec).map((p) => p.grade));
    normalizeKind(spec);
    spec.title = autoTitleFor(spec.grade, ['MATH'], spec.kind, pointsOf(spec));
    spec.subtitle = `共 ${pointTotal(spec)} 题　满分 ${pointTotal(spec) * 2} 分`;
  } else {
    recomputeCounts();
  }
  save();
  render();
}

function typesCard() {
  const spec = state.spec;
  // 专项卷不出配比：这里换成一句说明 + 一键退回常规卷，避免两套设置互相打架
  if (pointsOf(spec).length) {
    return card('题型与题量',
      h('p', { class: 'hint', text: `当前是知识点专项：${pointsOf(spec).map((p) => p.label).join('、')}。` }),
      h('p', { class: 'hint', text: '专项卷一个知识点一道大题、题量按上面选的走，题型配比与这里无关。想要「几种题型混着来」就先清空知识点。' }),
      button('清空知识点，回到常规配比', 'ghost', () => {
        spec.points = [];
        save();
        recomputeCounts();
        render();
      }),
    );
  }
  const types = availableTypes(spec.grade, primarySubjects());
  const list = h('div', { class: 'type-list' });

  types.forEach((t) => {
    const def = TYPE[t];
    const n = spec.counts[t] ?? 0;
    const item = h('div', { class: `type-item${n > 0 ? ' on' : ''}` });
    item.appendChild(h('label', { class: 'type-name' }, [
      h('input', {
        type: 'checkbox',
        checked: n > 0,
        onchange: (e) => {
          spec.counts[t] = e.target.checked ? Math.max(1, defaultCountFor(t)) : 0;
          spec.countsLocked = true;
          save();
          render();
        },
      }),
      h('span', { text: def.label }),
      def.answerLines > 0 ? h('em', { text: `${def.columns} 栏` }) : null,
    ]));
    item.appendChild(stepper(n, (v) => {
      spec.counts[t] = v;
      spec.countsLocked = true;
      save();
      render();
    }, { min: 0, max: 200 }));
    list.appendChild(item);
  });

  return card(`题型与题量（已选 ${totalCount(spec.counts)} 题）`,
    h('div', { class: 'type-tools' }, [
      button('全选常用', 'ghost', () => {
        spec.counts = {};
        types.slice(0, 3).forEach((t) => { spec.counts[t] = defaultCountFor(t); });
        spec.countsLocked = true;
        save();
        render();
      }),
      button('恢复推荐配比', 'ghost', () => {
        spec.countsLocked = false;
        recomputeCounts();
        save();
        render();
        toast('已按当前年级/科目/卷型恢复推荐配比');
      }),
      button('清空', 'ghost', () => {
        spec.counts = {};
        spec.countsLocked = true;
        save();
        render();
      }),
    ]),
    spec.countsLocked
      ? h('p', { class: 'hint', text: '配比已按你手调的数字锁定：点上面的倾向 / 卷型 / 学期不会冲掉它。想换回推荐配比，点「恢复推荐配比」。' })
      : null,
    list,
  );
}

function defaultCountFor(t) {
  const al = TYPE[t].answerLines;
  return al >= 3 ? 6 : al === 2 ? 8 : al === 1 ? 10 : 20;
}

function layoutCard() {
  const spec = state.spec;
  const footerMode = spec.footerText === '' ? 'off' : spec.footerText == null ? 'default' : 'custom';
  const density = densityOf(spec);

  // 密度预设：一下把「页边距 / 字号 / 行距」三个数同时摆好。
  // 之后仍可单独改任何一项 —— 改到跟预设不匹配时这里自动显示「自定义」，
  // 不会让用户以为还停在「紧凑」上。
  const densityChips = chips(
    [...DENSITIES.map((d) => ({ value: d.key, label: d.label })), { value: 'CUSTOM', label: '自定义' }],
    density,
    (v) => {
      const d = DENSITIES.find((x) => x.key === v);
      if (d) {
        spec.margin = d.margin;
        spec.bodySize = d.bodySize;
        spec.lineGap = d.lineGap;
      }
      save();
      render();
      if (d) toast(`${d.label}：${d.hint}`);
    },
  );

  const printRow = h('div', { class: 'template-row' });
  if (!state.printPresets.length) {
    printRow.appendChild(h('p', { class: 'hint', text: '调好页边距 / 字号 / 栏数 / 纸张后可存成自己的打印预设。' }));
  }
  state.printPresets.forEach((p) => {
    printRow.appendChild(h('button', {
      class: 'template-chip', onclick: () => applyPrintPreset(p),
    }, [h('b', { text: p.name })]));
  });
  printRow.appendChild(h('button', {
    class: 'template-chip', onclick: saveCurrentPrintPreset,
  }, [h('b', { text: '＋ 存当前版式' })]));

  // v0.32.0：卷面参数一次收进折叠区。打印预设仍排在第一个，想存版式一点就到。
  return card('卷面定制', fold('卷面参数（密度 / 预设 / 页边距 / 字号 / 页脚）', [
    field('排版密度', densityChips),
    h('p', { class: 'hint', text: DENSITIES.find((d) => d.key === density)?.hint
      ?? '你自己调的参数。想回到某一档预设，点上面任意一档即可。' }),
    field('打印预设', printRow),
    field('页边距', chips(MARGINS.map((m) => ({ value: m.key, label: `${m.label} ${m.key}pt` })), spec.margin ?? 40, (v) => {
      spec.margin = Number(v); save(); render();
    })),
    field('正文字号', chips(BODY_SIZES.map((n) => ({ value: n, label: `${n}pt` })), spec.bodySize ?? 11, (v) => {
      spec.bodySize = Number(v); save(); render();
    })),
    field('标题', input('text', spec.title, (v) => { spec.title = v; save(); })),
    field('副标题', input('text', spec.subtitle, (v) => { spec.subtitle = v; save(); })),
    field('姓名栏', chips([{ value: 'on', label: '印姓名/班级/日期' }, { value: 'off', label: '不印' }],
      spec.showNameRow ? 'on' : 'off', (v) => { spec.showNameRow = v === 'on'; save(); render(); })),
    field('标题一行', chips([{ value: 'off', label: '两行' }, { value: 'on', label: '标题+题数一行' }],
      spec.headerOneLine ? 'on' : 'off', (v) => { spec.headerOneLine = v === 'on'; save(); render(); })),
    field('页脚', chips([
      { value: 'default', label: '默认（学生名 · 每日一练）' },
      { value: 'custom', label: '自定义' },
      { value: 'off', label: '整条不印' },
    ], footerMode, (v) => {
      spec.footerText = v === 'off' ? '' : v === 'default' ? null : (spec.footerText || '卷子 · 家里自己出的练习');
      save();
      render();
    })),
    h('p', { class: 'hint', text: footerMode === 'default'
      ? `现在会印「${defaultFooter(spec)}」；在「学生档案」里换个学生，这句自动跟着换。`
      : (footerMode === 'off' ? '页脚整条不印：文字、时间、页码、分隔线一起收掉。' : '印你写的这句。') }),
    footerMode === 'custom'
      ? field('页脚文字', input('text', spec.footerText ?? '', (v) => { spec.footerText = v; save(); }))
      : null,
    field('页脚高度', chips(FOOTER_SIZES.map((f) => ({ value: f.key, label: f.label })), spec.footerSize, (v) => {
      spec.footerSize = v; save(); render();
    })),
    field('题间行距', chips(LINE_GAPS.map((g) => ({ value: g.key, label: g.label })), spec.lineGap, (v) => {
      spec.lineGap = v; save(); render();
    })),
    spec.lineGap === 'CUSTOM'
      ? field('自定义行距(pt)', input('number', spec.lineGapCustom, (v) => { spec.lineGapCustom = Number(v) || 0; save(); }, { min: '0', max: '24', step: '0.5' }))
      : null,
    field('栏数', chips([1, 2, 3, 4].map((n) => ({ value: n, label: `${n} 栏` })), spec.columns, (v) => {
      spec.columns = Number(v); save(); render();
    })),
    field('页数上限', chips([0, 1, 2, 3, 4, 5, 6].map((n) => ({ value: n, label: n === 0 ? '不限' : `${n} 页` })), spec.targetPages, (v) => {
      spec.targetPages = Number(v); save(); render();
    })),
    // 末页补满：跟 App 的「自动补满整页」同一个功能（v0.28.0 网页版补齐）
    field('末页补满', chips([
      { value: true, label: '自动补满' },
      { value: false, label: '严格按题量' },
    ], spec.autoFill === true, (v) => {
      spec.autoFill = v === true; save(); render();
    })),
    h('p', { class: 'hint', text: '「自动补满」只在最后一张纸用了不到四成时才加几道同型题，而且不许因此多印一张纸；正常排满的卷子不会被动。' }),
    field('答案', chips(ANSWER_MODES.map((a) => ({ value: a.key, label: a.label })), spec.answerMode, (v) => {
      spec.answerMode = v; save(); render();
    })),
    field('纸张', chips(ORIENTATIONS.map((o) => ({ value: o.key, label: o.label })), spec.orientation, (v) => {
      spec.orientation = v; save(); render();
    })),
    h('p', { class: 'hint', text: '页数上限是「最多印几页」：题多会整体缩小正文字号压进去，压不下就老实多印一页（印一张看不清的卷子更糟）。' }),
  ], 'layout'));
}

function customCard() {
  const spec = state.spec;
  const list = h('div', { class: 'custom-list' });
  const mine = state.customSheets.filter((s) => !s.studentId || s.studentId === spec.studentName);
  if (!mine.length) list.appendChild(h('p', { class: 'hint', text: '还没有自编题。可以把自己的词表、算式、句子贴进来，让程序替你排版。' }));
  mine.forEach((sheet) => {
    const n = customValidCount(sheet);
    const on = (spec.customSheets ?? []).some((s) => s.id === sheet.id);
    list.appendChild(h('div', { class: `custom-item${on ? ' on' : ''}` }, [
      h('label', {}, [
        h('input', {
          type: 'checkbox', checked: on,
          onchange: (e) => {
            spec.customSheets = e.target.checked
              ? [...(spec.customSheets ?? []), sheet]
              : (spec.customSheets ?? []).filter((s) => s.id !== sheet.id);
            save();
            render();
          },
        }),
        h('b', { text: sheet.title || CUSTOM_MODES[sheet.mode].label }),
        h('span', { text: `${CUSTOM_MODES[sheet.mode].label} · 会印 ${n} 道` }),
      ]),
      h('div', { class: 'custom-actions' }, [
        button('编辑', 'ghost', () => editCustomSheet(sheet)),
        button('删', 'ghost danger', () => {
          state.customSheets = state.customSheets.filter((s) => s.id !== sheet.id);
          spec.customSheets = (spec.customSheets ?? []).filter((s) => s.id !== sheet.id);
          save();
          render();
        }),
      ]),
    ]));
  });
  return card('自编题', fold(
    mine.length ? `${mine.length} 组自编题` : '还没有自编题',
    [list, button('＋ 新建自编题', 'ghost', () => editCustomSheet(null))],
    'custom',
  ));
}

// ------------------------------------------------------------------ 页面：预览

/**
 * 纸面怎么摆：一行几页、每页多大。
 *
 * 以前只有「一张纸铺满宽度」一条路，电脑端宽屏上一张 A4 竖着占中间一条，
 * 左右空出两大片灰 —— 用户直接说「可以一行多列显示」。
 * 现在的规则：
 *   自动  → 先算最窄能排几栏（每页不低于 MIN），再按栏数均分宽度；
 *           单栏时最多拉到 135%，多栏时不超过 100%（不然像海报）。
 *   手动缩放过 → 栏数按「这个比例能塞下几张」倒推，用户想看清就自然变一栏。
 * @param {number} avail 容器可用宽度（px）
 * @param {number} pageW 页面宽度（pt）
 * @param {number} pageCount 总页数
 * @param {number|null} zoomPref 手动缩放（null = 自动）
 * @param {'auto'|number} colsPref 版面偏好
 */
function pageLayout(avail, pageW, pageCount, zoomPref, colsPref = 'auto') {
  const gap = 18;
  const w1 = pageW * (96 / 72);   // 100% 缩放时的像素宽（CSS pt → px 是 4/3）
  // 多栏时每页至少这么宽（px）：再窄字就糊了，宁可少排一栏。
  // 用绝对像素而不是百分比 —— 13 寸笔记本（内容区约 900px）也要能两页并排。
  const perMin = Math.max(400, w1 * 0.5);
  const count = Math.max(1, pageCount);

  if (zoomPref != null) {
    const w = w1 * zoomPref;
    const cols = Math.max(1, Math.min(count, Math.floor((avail + gap) / (w + gap))));
    return { cols, zoom: zoomPref };
  }

  let fit = 1;
  while (fit < 4 && (fit + 1) * perMin + fit * gap <= avail) fit += 1;
  const wanted = colsPref === 'auto' ? fit : Number(colsPref) || fit;
  const cols = Math.max(1, Math.min(fit, count, wanted));
  const zoom = cols === 1
    ? Math.min(1.35, Math.max(0.35, avail / w1))
    : Math.min(1, Math.max(0.35, (avail - gap * (cols - 1)) / (cols * w1)));
  return { cols, zoom };
}

function previewScreen() {
  if (!state.result) {
    return card('还没有卷子', h('p', { class: 'hint', text: '回到「出卷」页生成一张，或者从试卷库打开一张历史卷。' }));
  }
  // A4 一张纸 595pt ≈ 793px，手机屏幕装不下 —— 横版更宽。
  // 所以默认按「铺满可用宽度」显示，不然用户进来只看见左边一角，还以为卷子坏了。
  // 可用宽度从纸面容器实际量，不能拿 window.innerWidth 硬算（电脑端左侧还有 208px 导航栏）。
  const pageW = state.result.pages[0]?.pageW ?? 595;
  const pageCount = state.result.pages.length;
  const view = h('div', { class: 'preview-view' });
  const pages = h('div', { class: 'paper-stage' });
  // 留 32px 呼吸 —— 纸面顶到窗口边缘看着像被裁掉了
  const stageAvail = () => (pages.clientWidth || Math.max(320, window.innerWidth - 64)) - 32;
  const layoutNow = () => pageLayout(stageAvail(), pageW, pageCount, state.zoomAuto ? null : state.zoom, state.pageCols);
  const zoomNow = () => layoutNow().zoom;
  // 缩放百分比同时也是「回到自动」的按钮：点过 −/＋ 之后容易困在一个小比例里出不来
  const zoomLabel = h('button', {
    class: `zoom-label${state.zoomAuto ? '' : ' manual'}`,
    text: `${Math.round(zoomNow() * 100)}%`,
    title: state.zoomAuto ? '按可用宽度自动缩放' : '点一下回到自动缩放',
    onclick: () => { state.zoomAuto = true; save(); render(); },
  });
  const info = h('span', { class: 'grow', text: describe(state.result) });

  const editOn = state.editor;
  const panelHost = editOn ? h('aside', { class: 'edit-panel' }) : null;
  if (editOn) fillEditorPanel(panelHost);

  // 「正在原地改」的那一题：两种入口（编辑排版的单击、预览页的双击）共用同一套回调
  const inlineCfg = () => (state.editInline && state.editSel ? {
    qid: state.editSel,
    value: findQuestion(state.editSel)?.q.stem ?? '',
    answer: findQuestion(state.editSel)?.q.answer ?? '',
    // 答案框边打边记（不落纸，提交时一起处理），这样「手改过答案」这件事能被识别到
    onAnswerChange: (v) => {
      const hit = findQuestion(state.editSel);
      if (hit) hit.q.answer = v;
    },
    // 打字时只更新数据，**一次都不重排** —— 重排就是把整张卷子推乱，
    // 用户改一个字就得重新找自己刚改的题（这是他说「不要破坏原来的布局」的由来）
    onChange: (v) => {
      const hit = findQuestion(state.editSel);
      if (hit) hit.q.stem = v;
    },
    onCommit: (v, a) => commitInlineEdit(v, a),
    onCancel: () => cancelInlineEdit(),
  } : null);

  const openInline = (qid) => {
    const prevSi = findQuestion(state.editSel)?.si;
    state.editSel = qid;
    state.editInline = true;
    state.editOrigin = findQuestion(qid)?.q.stem ?? '';
    state.editOriginAnswer = findQuestion(qid)?.q.answer ?? '';
    // 换到另一个大题时，顺手展开那一段的版式卡（同一段内换题不打扰已收起的状态）
    const si = findQuestion(qid)?.si;
    if (si != null && si !== prevSi) {
      state.openLayout = {};
      state.openLayout[si] = true;
    }
    if (panelHost) fillEditorPanel(panelHost);   // 右侧面板要跟着换内容
    draw();
  };

  // 预览页（没进编辑模式）也盖一层热区，但只认双击：
  // 双击某一题 → 直接在那一行上改，**不**切「编辑排版」模式 ——
  // 切模式会插进右侧面板，纸面被挤窄、缩放比例跟着变，看着像布局被打乱了。
  const dblEdit = !editOn && window.innerWidth >= 1024;

  const draw = () => {
    const L = layoutNow();
    zoomLabel.textContent = `${Math.round(L.zoom * 100)}%${L.cols > 1 ? ` · ${L.cols} 栏` : ''}`;
    info.textContent = describe(state.result);
    const hitCfg = editOn
      ? { selected: state.editSel, inline: inlineCfg(), onHit: openInline }
      : dblEdit ? { mode: 'dbl', selected: null, inline: inlineCfg(), onHit: openInline } : null;
    renderPages(pages, state.result, L.zoom, hitCfg, L.cols);
    stageCtx = { pages, draw, zoom: zoomNow };
  };

  // 缩放只改 CSS：7 页的卷子有上千个 SVG 节点，重建一次手机上要卡半秒，
  // 而纸上的字一个都没变 —— 没有理由重画。
  const zoomStep = (delta) => {
    state.zoomAuto = false;
    state.zoom = Math.max(0.35, Math.min(2, Math.round((zoomNow() + delta) * 100) / 100));
    save();
    const L = layoutNow();
    applyZoom(pages, L.zoom);
    zoomLabel.textContent = `${Math.round(L.zoom * 100)}%${L.cols > 1 ? ` · ${L.cols} 栏` : ''}`;
    zoomLabel.classList.add('manual');
  };

  const narrow = window.innerWidth < 900;
  const actions = [
    { label: '打印', run: () => printPaper(state.result) },
    {
      label: '换一套',
      run: async () => {
        state.spec.seed = Math.floor(Math.random() * 2147483647);
        save();
        const built = await generatePaper(state.spec);
        if (built) render();
      },
    },
    { label: '加一题', run: () => addQuestionDialog() },
    // 随机卷直接跳到这里，参数页没经过 —— 版式得在预览页也能改
    ...(state.randomMode ? [{ label: '卷面参数', run: () => paperOptionsDialog() }] : []),
    { label: '批改', run: () => gradingDialog() },
    { label: '看换题对照', run: () => showLastReroll() },
    { label: '存进试卷库', run: () => saveToLibrary() },
  ];

  const toolButtons = [
    button('← 返回', 'ghost', () => { state.tab = 'create'; state.editor = false; render(); }),
    ...(state.randomMode ? [button('↻ 换一张', 'primary', () => generateRandomOnePage())] : []),
    info,
    button('－', 'ghost', () => zoomStep(-0.1)),
    zoomLabel,
    button('＋', 'ghost', () => zoomStep(0.1)),
    button('⬇ 导出', 'primary', () => exportDialog()),
  ];
  if (editOn || !narrow) {
    toolButtons.push(button(editOn ? '✓ 完成编辑' : '✎ 编辑排版', 'ghost', () => toggleEditor()));
  }
  // 电脑端：一行排几页可以自己定（自动 / 1 栏 / 2 栏 / 3 栏）
  if (!narrow) {
    toolButtons.push(button(
      state.pageCols === 'auto' ? '版面：自动' : `版面：${state.pageCols} 栏`,
      'ghost',
      () => {
        const seq = ['auto', 1, 2, 3];
        const i = seq.indexOf(state.pageCols);
        state.pageCols = seq[(i + 1) % seq.length];
        save();
        render();
      },
    ));
  }
  // 窄屏按钮一多就堆成三行，把次要操作收进「更多」
  if (narrow) {
    toolButtons.push(button('更多 ⋯', 'ghost', () => moreActionsDialog(actions)));
  } else {
    actions.forEach((a) => toolButtons.push(button(a.label, 'ghost', a.run)));
  }
  const toolbar = h('div', { class: 'preview-toolbar' }, toolButtons);
  view.appendChild(toolbar);
  if (editOn) {
    view.classList.add('editing');
    view.appendChild(h('div', { class: 'edit-body' }, [pages, panelHost]));
  } else {
    view.appendChild(pages);
  }
  // 挂进文档后才量得到真实宽度：量完再画，并把百分比刷成实际用的值
  setTimeout(draw, 0);
  return view;
}

// ------------------------------------------------------------------ 编辑排版（电脑端独占）

let stageCtx = null;
let stageTimer = null;

/** 带「手动覆盖」的文档：编辑器滑杆一动，就按手动值排，不再自动试排 */
function buildDoc() {
  const doc = assemble(state.spec, state.paper);
  const o = state.editOpt;
  if (state.editor && o) {
    doc.forceTypeScale = o.scale / 100;
    doc.forceItemGap = o.gap;
    doc.forceColumns = o.cols;
    doc.margin = o.margin;
  }
  return doc;
}

/** 只重排纸面，不动右侧面板 —— 不然用户正在打字，输入框会被重建、光标跑掉 */
function scheduleStage() {
  clearTimeout(stageTimer);
  stageTimer = setTimeout(() => {
    if (!stageCtx) return;
    state.result = renderPaper(buildDoc());
    stageCtx.draw();
    const info = document.querySelector('#view .preview-toolbar .grow');
    if (info) info.textContent = describe(state.result);
  }, 120);
}

/**
 * 原地改完一道题：只把这题重画回它原来的格子，**不重跑排版**。
 *
 * 位置、栏数、页数全都不动 —— 用户改的字变多了，就缩这一题的字号；
 * 缩到 70% 还塞不下就让它压进下面那点留白。总之不把后面的题推走。
 */
function commitInlineEdit(value, answerValue) {
  const hit = findQuestion(state.editSel);
  state.editInline = false;
  if (!hit) { stageCtx?.draw(); return; }
  const next = String(value ?? '');
  const stemChanged = next !== state.editOrigin;
  hit.q.stem = next;

  // 答案：优先用编辑框里的值；算式题在用户没手改答案时自己重算一遍
  const typed = answerValue == null ? hit.q.answer : String(answerValue);
  const answerTouched = typed !== (state.editOriginAnswer ?? typed);
  const auto = !answerTouched && stemChanged
    ? autoAnswer(next, state.paper.sections[hit.si]?.type)
    : null;
  const finalAnswer = auto != null ? auto : typed;
  const answerChanged = finalAnswer !== (state.editOriginAnswer ?? '');
  hit.q.answer = finalAnswer;
  if (stemChanged || answerChanged) {
    syncPaper();     // 批改 / 错题本 / 存库读的是 paper.questions 这份扁平副本
    state.paperTouched = true;
    save();
  }

  let overflow = false;
  if (stemChanged) {
    const res = repaintQuestion(state.result.pages, state.editSel, next);
    overflow = !!res?.overflow;
  }
  // 答案页只重画这一格：不重排，页数也不变
  if (answerChanged) repaintAnswer(state.result.pages, state.editSel, finalAnswer);
  stageCtx?.draw();
  if (auto != null) toast(`答案已按题干重算：${auto}`);
  else if (overflow) toast('这道题变长了：字号已经缩到 70%，再长就会压到下面的留白');
}

/** 放弃这一改：把原文写回去（输入过程中数据已经被实时改过了） */
function cancelInlineEdit() {
  const hit = findQuestion(state.editSel);
  if (hit) {
    if (state.editOrigin != null) hit.q.stem = state.editOrigin;
    if (state.editOriginAnswer != null) hit.q.answer = state.editOriginAnswer;
    syncPaper();
  }
  state.editInline = false;
  stageCtx?.draw();
}

/** 只有「纯算式」题型才敢自动算答案 —— 应用题/脱式这些答案不是算出来的一个数 */
const CALC_TYPES = new Set([
  'ORAL', 'ORAL_MISSING', 'VERTICAL', 'FILL_BLANK',
  'MAKE_TEN', 'CHAIN_CALC', 'MIXED_CALC', 'TENS_CALC', 'TWO_DIGIT',
]);

/**
 * 从题干里认出算式并把答案算出来，认不出就返回 null（不猜）。
 *
 * 用户的原话是「改完题目答案也要改，改不了的话你自己知道答案也行」。
 * 所以这里只管**能确定**的那一类：`275-97=` `8×3=（　）` 这种。
 * 带余数的除法（17÷5）答案形式是「3……2」，不是 3.4，宁可不改也不写错。
 */
function autoAnswer(stem, type) {
  if (!CALC_TYPES.has(String(type ?? ''))) return null;
  const s = String(stem)
    .replace(/[×✕xX]/g, '*')
    .replace(/[÷]/g, '/')
    .replace(/[−－—]/g, '-');
  const m = s.match(/(\d+(?:\.\d+)?(?:\s*[+\-*/]\s*\d+(?:\.\d+)?)+)\s*=/);
  if (!m) return null;
  const val = evalExpr(m[1]);
  if (val == null) return null;
  // 除不尽就不动（可能是「有余数除法」，答案要写余数）
  if (/\//.test(m[1]) && Math.abs(val - Math.round(val)) > 1e-9) return null;
  return String(Math.round(val * 10000) / 10000);
}

/** 极小的四则运算求值（先乘除后加减），不走 eval */
function evalExpr(src) {
  const tokens = String(src).match(/\d+(?:\.\d+)?|[+\-*/]/g) ?? [];
  const nums = [];
  const ops = [];
  const prec = { '+': 1, '-': 1, '*': 2, '/': 2 };
  const apply = () => {
    const b = nums.pop();
    const a = nums.pop();
    const op = ops.pop();
    if (a == null || b == null) return false;
    if (op === '+') nums.push(a + b);
    else if (op === '-') nums.push(a - b);
    else if (op === '*') nums.push(a * b);
    else if (op === '/') {
      if (b === 0) return false;
      nums.push(a / b);
    }
    return true;
  };
  let expectNum = true;
  for (const t of tokens) {
    if (/^\d/.test(t)) {
      nums.push(Number(t));
      expectNum = false;
    } else {
      if (expectNum) {
        if (t === '-') nums.push(0);   // 「-3+5」开头的负号
        else return null;
      }
      while (ops.length && prec[ops[ops.length - 1]] >= prec[t]) {
        if (!apply()) return null;
      }
      ops.push(t);
      expectNum = true;
    }
  }
  while (ops.length) if (!apply()) return null;
  if (nums.length !== 1 || !Number.isFinite(nums[0])) return null;
  return nums[0];
}

/**
 * 改的是「卷面结构」（标题要不要并成一行、页脚多高）—— 这类改动会改变卷头高度，
 * 必须真的重排一次；只重建 DOM 的话纸面还是旧的（编辑模式下排版是冻结的）。
 */
function relayout() {
  state.result = renderPaper(buildDoc());
  render();
}

function baselineOpt() {
  const r = renderPaper(assemble(state.spec, state.paper));
  return {
    scale: Math.round((r.typeScale ?? 1) * 100),
    gap: Math.round(r.itemGap ?? 6),
    cols: r.columns ?? 2,
    margin: r.geometry.margin,
  };
}

function toggleEditor() {
  if (!state.editor && window.innerWidth < 1024) {
    toast('编辑排版是电脑端功能，把窗口拉宽一点再用');
    return;
  }
  state.editor = !state.editor;
  state.editSel = null;
  state.editInline = false;
  if (state.editor) {
    state.editOpt = baselineOpt();
    // 冻结当前这一版排版：编辑期间只在它上面改字，绝不重跑 FlowLayout。
    // 这样用户点哪张纸、哪一栏，那一版就一直是那一版，不会因为改了一个字重新洗牌。
    state.result = renderPaper(buildDoc());
  }
  render();
}

function findQuestion(uid) {
  if (!uid || !state.paper) return null;
  for (let si = 0; si < state.paper.sections.length; si++) {
    const list = state.paper.sections[si].questions;
    const qi = list.findIndex((q) => q.uid === uid);
    if (qi >= 0) return { si, qi, q: list[qi] };
  }
  return null;
}

/** 改完题序后：重编号 + 同步扁平的 questions（答案页、题数、存库都读它） */
function syncPaper() {
  let n = 0;
  state.paper.sections.forEach((s) => {
    s.questions.forEach((q) => { n += 1; q.no = n; });
  });
  state.paper.questions = state.paper.sections.flatMap((s) => s.questions.map((q) => ({ ...q })));
}

function moveQuestion(hit, dir) {
  const list = state.paper.sections[hit.si].questions;
  const to = hit.qi + dir;
  if (to < 0 || to >= list.length) { toast('已经是这一大题的第一题 / 最后一题了'); return; }
  [list[hit.qi], list[to]] = [list[to], list[hit.qi]];
  syncPaper();
  state.paperTouched = true;
  scheduleStage();
  // 重排后纸面 DOM 会重建，选中态跟着走
  setTimeout(() => render(), 0);
}

/**
 * 换一题：只把这一题的题干 / 答案 / 配图换掉，位置、栏数、页数一律不动。
 * 换不出来（题型没有生成器、或题库里同大类只有这一道）就如实说，绝不拿原题假装换过。
 */
function rerollQuestion(hit) {
  const q = hit.q;
  if (q.locked) { toast('这道题已锁定：先点「解锁」才会参与换题'); return; }
  const old = { uid: q.uid, no: q.no, stem: q.stem, answer: q.answer ?? '' };
  const seed = ((Date.now() ^ Math.imul(q.no + 1, 0x9e3779b1)) >>> 0);
  const fresh = rerollOne(q, state.spec, state.paper.questions, seed);
  if (!fresh) {
    toast('这一题换不出新的：题型没有生成器，或同题库里没有别的题了');
    return;
  }
  if (fresh.stem === old.stem) {
    toast('换出来还是同一道，再点一次试试');
    return;
  }
  q.stem = fresh.stem;
  q.answer = fresh.answer ?? '';
  q.topic = fresh.topic ?? q.topic;
  if (fresh.figure !== undefined) q.figure = fresh.figure;
  if (fresh.srcType) q.srcType = fresh.srcType;
  state.lastReroll = {
    uid: q.uid,
    no: q.no,
    before: old,
    after: { stem: q.stem, answer: q.answer ?? '' },
    at: Date.now(),
  };
  syncPaper();
  state.paperTouched = true;
  save();
  const res = repaintQuestion(state.result.pages, q.uid, q.stem);
  repaintAnswer(state.result.pages, q.uid, q.answer);
  stageCtx?.draw();
  toast(res?.overflow
    ? '换好了：偏长，字号缩到 70%；可在「更多」看前后对照'
    : '换好了，其它题和页数都没动；可在「更多」看前后对照');
}

/** 换一题的前后对照：只展示最近一次，确认保留或一键还原 */
function showLastReroll() {
  const item = state.lastReroll;
  if (!item) { toast('还没有换过题'); return; }
  const body = h('div', { class: 'compare-list' }, [
    h('div', { class: 'compare-item' }, [h('b', { text: `第 ${item.no} 题 · 原题` }), h('p', { text: item.before.stem }), h('p', { class: 'hint', text: `答案：${item.before.answer}` })]),
    h('div', { class: 'compare-item on' }, [h('b', { text: `第 ${item.no} 题 · 新题` }), h('p', { text: item.after.stem }), h('p', { class: 'hint', text: `答案：${item.after.answer}` })]),
  ]);
  openModal({
    title: '换题前后对照',
    body,
    wide: true,
    actions: [
      { label: '关闭' },
      {
        label: '还原原题',
        kind: 'ghost',
        onClick: () => {
          const hit = findQuestion(item.uid);
          if (!hit) { toast('这道题已经不在当前卷子里了'); return; }
          hit.q.stem = item.before.stem;
          hit.q.answer = item.before.answer;
          syncPaper();
          save();
          repaintQuestion(state.result.pages, item.uid, hit.q.stem);
          repaintAnswer(state.result.pages, item.uid, hit.q.answer);
          stageCtx?.draw();
          toast('已还原成原题');
        },
      },
    ],
  });
}

/** 题目反馈：题号 + 题目 ID 都记下来，反馈时不用重新描述是哪道题 */
function feedbackDialog(hit) {
  const reasons = ['答案错', '有错字', '超纲', '题干不清', '其它'];
  let reason = reasons[0];
  let note = '';
  const body = h('div', {}, [
    h('p', { class: 'edit-quote', text: `${hit.q.no}. ${hit.q.stem}` }),
    field('原因', chips(reasons.map((r) => ({ value: r, label: r })), reason, (v) => { reason = v; })),
    field('备注', textarea('', (v) => { note = v; }, 3)),
  ]);
  openModal({
    title: '反馈这道题',
    body,
    actions: [
      { label: '取消', kind: 'ghost' },
      {
        label: '记下来',
        onClick: () => {
          state.feedback.unshift({
            id: `f_${Date.now().toString(36)}`,
            uid: hit.q.uid ?? null,
            no: hit.q.no,
            reason,
            note,
            stem: hit.q.stem,
            answer: hit.q.answer ?? '',
            at: new Date().toISOString().slice(0, 10),
          });
          state.feedback = state.feedback.slice(0, 200);
          save();
          toast('已记下反馈，可在「更多 → 题目反馈」导出');
        },
      },
    ],
  });
}


function removeQuestion(hit) {
  const list = state.paper.sections[hit.si].questions;
  if (list.length <= 1) { toast('这一大题只剩一道题了，删掉整段就空了'); return; }
  list.splice(hit.qi, 1);
  syncPaper();
  state.editSel = null;
  scheduleStage();
  setTimeout(() => render(), 0);
}

/**
 * 「这一大题的版式」—— 编辑排版里对大题做深度排版的那一组旋钮。
 *
 * 为什么按**大题**而不是按**整卷**做：
 *  一张卷里各个大题想要的样子根本不一样 —— 口算要 4 列排得密、应用题要 1 列留够写字的空、
 *  填空想让每格高一点好写字。整卷一个「栏数」滑杆管不了这些，只能把它拆到每个大题上。
 *
 * 五个旋钮各自对应排版里的一个量（缺省 = 跟随全卷，只有拖过才写进 layout）：
 *   · 每行几道  → 该大题排几列（等价于原来的「这一大题 N 栏」，但更直白）
 *   · 每格高    → 每题占的最低高度，同一大题等高，行才齐（「按行对齐」就是它）
 *   · 列间距    → 左右两列之间空多少
 *   · 题间距    → 上下两题之间空多少
 *   · 每题留白  → 每题下面额外留多少手写空间
 *
 * 改完必须**重排**（版式变了，不是改字），但只重排不动数据 —— 这是用户点名的例外：
 * 「改字绝不洗牌」管的是改题干；主动改版式本来就该重排。
 */
function sectionLayoutCard(section, si, line) {
  const L = section.layout ?? {};
  const count = section.questions.length || 0;
  const open = state.openLayout?.[si] === true;
  /**
   * 这一段**实际**排了几列。
   *
   * 不能拿 section.columns 顶替：那是「这一题型建议几栏」，自动试排时会被挪动
   * （口算建议 2 栏，实排 3 栏）。面板上写 2 列、纸上明明 3 列，用户会以为坏了。
   * 从纸面坐标反查最准 —— 同一列里各题的 x 是同一个值。
   */
  const actualCols = (() => {
    const nos = section.questions.map((q) => q.no);
    if (!nos.length) return 0;
    const lo = Math.min(...nos);
    const hi = Math.max(...nos);
    const hits = (state.result?.pages ?? []).flatMap((p) => p.hits ?? [])
      .filter((h) => h.no >= lo && h.no <= hi);
    return new Set(hits.map((h) => Math.round(h.x))).size;
  })();
  /**
   * 第一次动任何旋钮时，把当前生效值全部落实下来 ——
   * 否则「只改了列间距」的大题会连带把行距重置成全卷默认，看着像点一下全变了。
   */
  const initLayout = () => {
    if (section.layout) return section.layout;
    const base = TYPE[section.type];
    section.layout = {
      // 落实的是「现在实际排的列数」，不是题型建议值 ——
      // 否则拖一下列间距，口算会从实排的 3 栏退回建议的 2 栏
      cols: actualCols || section.columns || base?.columns || 2,
      cellH: 0,
      colGap: 20,
      rowGap: state.editOpt?.gap ?? 6,
      blank: 0,
    };
    return section.layout;
  };
  /**
   * 改一个旋钮。
   *
   * [rerender] 只有「换控件显示的值会跟着变」的情况才传 true（加减器改列数）。
   * 滑杆拖动时绝不能重建面板 —— 面板一重建，正在拖的那个 input 就被换成新的，
   * 手指还按着，滑杆已经跳走了。
   */
  const patch = (key, value, rerender = false) => {
    initLayout();
    if (value == null) delete section.layout[key];
    else section.layout[key] = value;
    if (key === 'cols' && value) section.columns = value;
    save();
    scheduleStage();
    if (rerender) setTimeout(() => render(), 80);
  };
  const cur = {
    // 用户亲手点过的列数优先；没点过就显示实际排出来的。
    // 这里用 || 不用 ??：actualCols 查不到时是 0，而 0 列没有意义
    cols: L.cols || actualCols || section.columns || 2,
    cellH: L.cellH ?? 0,
    colGap: L.colGap ?? 20,
    rowGap: L.rowGap ?? (state.editOpt?.gap ?? 6),
    blank: L.blank ?? 0,
  };
  const reset = () => {
    const base = TYPE[section.type];
    section.layout = null;
    section.columns = base
      ? (base.columns <= 1 ? 1 : base.answerLines > 0 ? base.columns : Math.max(base.columns, state.spec.columns ?? 2))
      : 2;
    save();
    scheduleStage();
    setTimeout(() => render(), 80);
  };

  // 这一大题的题有多宽 → 缩字号能缩到多少。
  // 只用来给一句实话（「字号缩到 92%」），不拿它去改用户点的列数 ——
  // 他说分 4 行，就是 4 行。
  const contentW = state.result?.geometry?.contentW ?? 515;
  const bodySize = state.result?.bodySize ?? 11;
  let widest = 0;
  try {
    widest = Math.max(0, ...questionWidths(section.questions, bodySize));
  } catch { widest = 0; }
  const shown = Math.max(1, Math.min(cur.cols || 2, 6));
  const rows = count ? Math.ceil(count / shown) : 0;
  // 题干本身多行的（科学选择题带 A/B/C 选项行）：按列宽折行，不缩字号
  const multiline = section.questions.some((q) => String(q.stem ?? '').includes('\n'));
  const fitNote = (() => {
    const base = `实际 ${shown} 列 × ${rows} 行`;
    if (!widest || !count) return base;
    const colW = shown > 1 ? (contentW - cur.colGap * (shown - 1)) / shown : contentW;
    if (!(colW > 0) || widest <= colW) return base;
    if (multiline) return `${base}；长题按列宽折行，整段按最高那题对齐`;
    const pct = Math.max(78, Math.round((colW / widest) * 97));
    return `${base}；这 ${shown} 列略紧，整段字号缩到 ${pct}%`;
  })();

  /**
   * 反过来设：直接说「我要几行」，列数按题数除回来。
   * 用户指着口算那一段说的是「分几行」，不是「分几列」——
   * 16 道题设 4 行，列数自然是 4。
   */
  /** 直接说「我要 N 行」：列数按题数除回来（16 道设 4 行 → 4 列） */
  const setRows = (r) => {
    const n = Math.min(20, Math.max(1, r));
    patch('cols', Math.max(1, Math.min(6, Math.ceil(count / n) || 1)), true);
  };

  const body = h('div', { class: 'sl-body' }, [
    h('p', { class: 'edit-tip', text: '只影响这一大题。每行几道 = 几列；每格高填了就按行对齐。' }),
    // 这两行的单位用 tight（不占整行）：加减器本身窄，硬把「列」挤到下一行会显得散
    h('div', { class: 'edit-line' }, [
      h('span', { class: 'edit-label', text: '每行几道' }),
      stepper(cur.cols, (v) => patch('cols', v, true), { min: 1, max: 6, step: 1 }),
      h('em', { class: 'edit-hint tight', text: '列' }),
    ]),
    h('div', { class: 'edit-line' }, [
      h('span', { class: 'edit-label', text: '共几行' }),
      stepper(rows, setRows, {
        min: 1,
        max: 20,
        step: 1,
        // 行数不能连续调：16 道题 2 列就是 8 行，往上只有「1 列 16 行」这一档。
        // 所以 ± 直接动列数，按一下必定有变化（不然 +1 到 9 行还是 2 列，看着像坏了）。
        onStep: (d) => {
          const next = Math.max(1, Math.min(6, shown - Math.sign(d)));
          if (next !== shown) patch('cols', next, true);
        },
      }),
      h('em', { class: 'edit-hint tight', text: `行 · 共 ${count} 道` }),
    ]),
    h('div', { class: 'edit-line' }, [
      h('span', { class: 'edit-label', text: '每格高' }),
      stepper(cur.cellH, (v) => patch('cellH', v || null, true), { min: 0, max: 80, step: 4 }),
      h('em', { class: 'edit-hint tight', text: 'pt · 0 为自动' }),
    ]),
    line('列间距', slider(cur.colGap, (v) => patch('colGap', v === 20 ? null : v), { min: 0, max: 60, step: 2, unit: 'pt' })),
    line('题间距', slider(cur.rowGap, (v) => patch('rowGap', v), { min: 0, max: 30, step: 1, unit: 'pt' })),
    line('每题留白', slider(cur.blank, (v) => patch('blank', v || null), { min: 0, max: 48, step: 2, unit: 'pt' }),
      '给手写留的空当，不印答题线'),
    h('p', { class: 'edit-tip', text: fitNote }),
    h('div', { class: 'edit-actions' }, [
      button('恢复全卷版式', 'ghost', reset),
    ]),
  ]);

  // 折叠头：面板里同时列出全卷每一个大题，点标题展开它的旋钮。
  // 只有「选中题所属的那一大题」默认展开 —— 七段全摊开面板会长得翻不到底。
  const toggle = () => {
    state.openLayout = state.openLayout ?? {};
    state.openLayout[si] = !open;
    repaintPanel();
  };
  return h('div', { class: `edit-card sl-card${open ? ' is-open' : ''}` }, [
    h('button', { class: `sl-head${open ? ' on' : ''}`, onclick: toggle }, [
      h('i', { class: 'dot' }),
      h('b', { text: section.name ?? section.title ?? `第 ${si + 1} 大题` }),
      h('span', { text: count ? `${count} 道 · ${shown} 列 × ${rows} 行` : '没有题' }),
      h('em', { class: 'sl-caret', text: open ? '收起' : '调版式' }),
    ]),
    open ? body : null,
  ].flat());
}

/**
 * 只重建右侧面板，不动纸面。
 * 展开/收起一个大题的版式卡属于界面动作，不该连带触发重排 —— 纸面一动，
 * 用户刚看清的位置就跑了。
 */
function repaintPanel() {
  const host = document.querySelector('.edit-panel');
  if (!host) return;
  const top = host.scrollTop;
  fillEditorPanel(host);
  host.scrollTop = top;
}

function fillEditorPanel(panel) {
  const o = state.editOpt;
  panel.innerHTML = '';
  panel.appendChild(h('div', { class: 'edit-head' }, [
    h('b', { text: '编辑排版' }),
    h('span', { text: '点纸面上的题，直接在原地改' }),
  ]));

  const line = (label, control, hint) => h('div', { class: 'edit-line' }, [
    h('span', { class: 'edit-label', text: label }),
    control,
    hint ? h('em', { class: 'edit-hint', text: hint }) : null,
  ].flat());
  const card = (title, children, extra = '') => h('div', { class: `edit-card${extra}` }, [
    h('h3', {}, [h('i', { class: 'dot' }), h('span', { text: title })]),
    ...children,
  ]);

  // ---- 整页
  panel.appendChild(card('整页', [
    line('正文字号', slider(o.scale, (v) => { o.scale = v; scheduleStage(); }, { min: 70, max: 130, unit: '%' })),
    line('题间行距', slider(o.gap, (v) => { o.gap = v; scheduleStage(); }, { min: 0, max: 20, unit: 'pt' })),
    line('每行栏数', chips([1, 2, 3, 4].map((n) => ({ value: n, label: `${n} 栏` })), o.cols, (v) => {
      o.cols = Number(v);
      render();
    })),
  ]));

  // ---- 顶部与底部：这一组就是「怎么在同一张纸上放下更多字」
  const spec = state.spec;
  panel.appendChild(card('顶部与底部', [
    line('页边距', slider(o.margin, (v) => { o.margin = v; scheduleStage(); }, { min: 10, max: 60, unit: 'pt' }),
      '压小＝正文区更大'),
    line('标题', chips([
      { value: 'on', label: '同一行' },
      { value: 'off', label: '分两行' },
    ], spec.headerOneLine ? 'on' : 'off', (v) => {
      spec.headerOneLine = v === 'on';
      save();
      relayout();
    }), '「同一行」把题数并到标题右边，省掉一整行'),
    line('页脚高度', chips(FOOTER_SIZES.map((f) => ({ value: f.key, label: f.label })), spec.footerSize, (v) => {
      spec.footerSize = v;
      save();
      relayout();
    })),
  ]));

  // ---- 选中的这一题
  const hit = findQuestion(state.editSel);
  if (hit) {
    const section = state.paper.sections[hit.si];
    panel.appendChild(card(`第 ${hit.q.no} 题 · ${section.name ?? section.title ?? ''}`, [
      h('p', { class: 'edit-quote', text: hit.q.stem }),
      h('p', { class: 'edit-tip', text: '想改字：直接点纸面上这一题，光标就落在原地（Esc 还原、⌘↵ 完成）。' }),
      line('答案', input('text', hit.q.answer ?? '', (v) => {
        // 改答案只重画答案页那一格，正文一个字都不动
        hit.q.answer = v;
        syncPaper();
        save();
        repaintAnswer(state.result.pages, hit.q.uid, v);
        stageCtx?.draw();
      }), '算式题改题干会自动重算'),
      h('div', { class: 'edit-actions' }, [
        button('↻ 换一题', 'ghost', () => rerollQuestion(hit)),
        button(hit.q.locked ? '🔒 已锁定' : '🔓 锁定', 'ghost', () => {
          hit.q.locked = !hit.q.locked;
          save();
          fillEditorPanel(panel);
          toast(hit.q.locked ? '已锁定：换题会跳过这道' : '已解锁');
        }),
        button('⚑ 反馈', 'ghost', () => feedbackDialog(hit)),
        button('↑ 上移', 'ghost', () => moveQuestion(hit, -1)),
        button('↓ 下移', 'ghost', () => moveQuestion(hit, 1)),
        button('删除', 'ghost danger', () => removeQuestion(hit)),
      ]),
    ], ' is-selected'));
  }

  // ---- 每个大题的版式
  //
  // 常驻列出全卷所有大题，而不是「先点中一道题」才冒出来 ——
  // 用户想调的是「口算这一段分几行」，眼睛盯着的是那一段，不该先在里面挑一道题。
  // 面板里每一行就是一段，点标题展开旋钮；选中的题所属那一段默认展开。
  const secs = state.paper.sections.filter((s) => !s.isAnswer);
  if (secs.length) {
    const box = h('div', { class: 'sl-list' });
    state.paper.sections.forEach((s, si) => {
      if (s.isAnswer) return;
      box.appendChild(sectionLayoutCard(s, si, line));
    });
    panel.appendChild(box);
  }

  if (!hit) {
    panel.appendChild(h('p', { class: 'panel-tip', text: '点纸面上的任意一道题：光标会在那道题的位置出现，改完点别处就落纸。' }));
  }

  panel.appendChild(h('div', { class: 'edit-foot' }, [
    button('重置排版', 'ghost', () => {
      state.editOpt = baselineOpt();
      state.editSel = null;
      state.editInline = false;
      render();
    }),
    button('完成', 'primary', () => {
      state.editor = false;
      state.editSel = null;
      state.editInline = false;
      render();
    }),
  ]));
}

// ------------------------------------------------------------------ 导出

/** 窄屏：把打印 / 换一套 / 加一题 / 批改 / 存库收进一个弹窗，工具栏别占掉半屏 */
function moreActionsDialog(actions) {
  const list = h('div', { class: 'action-list' });
  actions.forEach((a) => {
    list.appendChild(button(a.label, 'ghost', () => { closeModal(); a.run(); }));
  });
  openModal({
    title: '更多操作',
    body: h('div', {}, [
      list,
      h('p', { class: 'hint', text: '「编辑排版」是电脑端功能：把窗口拉宽到 1024px 以上，预览页就会出现。' }),
    ]),
  });
}

function fileNameOf(ext) {
  const base = (state.spec?.title || '试卷').replace(/[\\/:*?"<>|·\s]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${base || '试卷'}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.${ext}`;
}

function exportDialog() {
  const r = state.result;
  if (!r) { toast('先出一张卷子'); return; }
  const opt = { format: 'PDF', dpi: 200, range: 'ALL' };
  const body = h('div', {});
  const answerPages = r.pageCount - r.contentPageCount;

  const ranges = [{ value: 'ALL', label: `全部 ${r.pageCount} 页` }];
  if (answerPages > 0) {
    ranges.push({ value: 'BODY', label: `只要正文 ${r.contentPageCount} 页` });
    ranges.push({ value: 'ANSWER', label: `只要答案 ${answerPages} 页` });
  }

  const fill = () => {
    body.innerHTML = '';
    body.append(
      field('格式', chips([
        { value: 'PDF', label: 'PDF（直接打印）' },
        { value: 'PNG', label: '图片 PNG' },
      ], opt.format, (v) => { opt.format = v; fill(); })),
      field('清晰度', chips([
        { value: 150, label: '标准 150dpi' },
        { value: 200, label: '高清 200dpi' },
        { value: 300, label: '印刷 300dpi' },
      ], opt.dpi, (v) => { opt.dpi = Number(v); fill(); })),
      field('范围', chips(ranges, opt.range, (v) => { opt.range = v; fill(); })),
      h('p', {
        class: 'hint',
        text: opt.format === 'PDF'
          ? 'PDF 是「每页一张图」的版本：双击就能打开、打印时选实际大小 100% 即可。想要可选文字的矢量版，用工具栏的「打印 → 另存为 PDF」。'
          : 'PNG 一页一张，多页会逐页下载（浏览器一次只让存一个文件）。',
      }),
    );
  };
  fill();

  openModal({
    title: '导出',
    body,
    actions: [
      { label: '取消', kind: 'ghost' },
      {
        label: '开始导出',
        onClick: () => {
          closeModal();
          runExport(opt);
        },
      },
    ],
  });
}

async function runExport(opt) {
  const r = state.result;
  const from = opt.range === 'ANSWER' ? r.contentPageCount : 0;
  const to = opt.range === 'BODY' ? r.contentPageCount : r.pageCount;
  const name = fileNameOf(opt.format.toLowerCase()).replace(/\.(pdf|png)$/, '');

  const bar = h('div', { class: 'toast exporting', text: '正在导出…' });
  document.body.appendChild(bar);
  const onProgress = (i, n) => { bar.textContent = `正在导出 ${i}/${n} 页…`; };

  try {
    if (opt.format === 'PDF') {
      await exportPdf(r.pages, { dpi: opt.dpi, name, from, to, onProgress });
      toast(`已导出 ${to - from} 页 PDF`);
    } else {
      await exportPngs(r.pages, { dpi: opt.dpi, name, from, to, onProgress });
      toast(`已导出 ${to - from} 张图片`);
    }
  } catch (err) {
    console.error(err);
    toast(`导出失败：${err.message}`);
  } finally {
    bar.remove();
  }
}

function addQuestionDialog() {
  const spec = state.spec;
  const types = availableTypes(spec.grade, primarySubjects());
  let chosen = types[0];
  const count = { n: 5 };
  const body = h('div', {}, [
    field('题型', select(types.map((t) => ({ value: t, label: TYPE[t].label })), chosen, (v) => { chosen = v; })),
    field('题量', input('number', 5, (v) => { count.n = Number(v) || 1; }, { min: '1', max: '40' })),
  ]);
  openModal({
    title: '加一道大题',
    body,
    actions: [
      { label: '取消', kind: 'ghost' },
      {
        label: '加上去',
        onClick: async () => {
          await appendSection(chosen, count.n);
        },
      },
    ],
  });
}

async function appendSection(type, count) {
  const spec = state.spec;
  const gen = generatorOf(type, spec.grade);
  if (!gen) { toast('这个年级没有这个题型'); return; }
  const paper = state.paper;
  const ctx = {
    grade: spec.grade, count, difficulty: spec.difficulty,
    rng: new Rng(Date.now() % 2147483647), blocked: new Set(),
    subjects: new Set(effectiveSubjects(spec)), topicIds: new Set(spec.topicIds ?? []),
    term: spec.term ?? 0, allowReuse: true,
  };
  const drawn = runGenerator(gen, ctx);
  if (!drawn.length) { toast('这个题型没抽到题'); return; }
  const startNo = paper.questions.length + 1;
  const qs = drawn.map((q, i) => ({ ...q, no: startNo + i }));
  const ordinal = paper.sections.length + 1;
  const t = TYPE[type];
  paper.sections.push({
    index: ordinal,
    title: sectionTitle(type, qs.length, ordinal),
    name: t.label,
    points: 2,
    type,
    questions: qs,
    columns: t.columns <= 1 ? 1 : t.answerLines > 0 ? t.columns : Math.max(t.columns, spec.columns),
    answerLines: t.answerLines,
    instruction: t.instruction ?? '',
    padWithLines: t.padWithLines !== false,
  });
  // 新题的 uid 要补上，否则纸上没有它的热区 —— 加了题却双击改不了、点也选不中
  ensureUids(paper);
  paper.questions = paper.sections.flatMap((s) => s.questions);
  refreshPreview();
  toast(`已加：${t.label} ${qs.length} 道`);
}

/** 卷子改了（加题 / 删题）→ 重新装配 + 重新排版 */
function refreshPreview() {
  const spec = state.spec;
  const paper = state.paper;
  paper.sections.forEach((s, i) => {
    s.index = i + 1;
    s.title = titleFor(s.name ?? TYPE[s.type].label, s.points ?? 2, s.questions.length, i + 1);
    s.questions.forEach((q, j) => { q.no = paper.sections.slice(0, i).reduce((a, x) => a + x.questions.length, 0) + j + 1; });
  });
  state.paper.questions = paper.sections.flatMap((s) => s.questions);
  state.result = renderPaper(assemble(spec, paper));
  save();
  render();
}

function gradingDialog() {
  const paper = state.paper;
  if (!paper) return;
  const wrong = new Set();
  const body = h('div', { class: 'grading-list' });
  paper.questions.forEach((q) => {
    body.appendChild(h('label', { class: 'grading-row' }, [
      h('input', {
        type: 'checkbox',
        onchange: (e) => { if (e.target.checked) wrong.add(q); else wrong.delete(q); },
      }),
      h('div', {}, [
        h('b', { text: `${q.no}. ${q.stem}` }),
        h('span', { class: 'answer', text: `答案：${q.answer}` }),
      ]),
    ]));
  });
  openModal({
    title: `批改：勾出错题（共 ${paper.questions.length} 道）`,
    body,
    wide: true,
    actions: [
      { label: '取消', kind: 'ghost' },
      {
        label: '导出批改清单',
        kind: 'ghost',
        onClick: () => {
          const lines = [`批改清单 · ${state.spec.title ?? '试卷'}`, `生成时间：${new Date().toLocaleString('zh-CN')}`, ''];
          paper.questions.forEach((q) => {
            lines.push(`${wrong.has(q) ? '✗' : '✓'} ${q.no}. ${q.stem}\n    答案：${q.answer ?? ''}`);
          });
          downloadText(lines.join('\n'), `批改清单-${Date.now().toString(36)}.txt`);
          toast('已导出批改清单');
        },
      },
      {
        label: '记进错题本',
        onClick: () => {
          recordPractice(paper.questions.length, wrong.size);
          if (!wrong.size) {
            save();
            closeModal();
            toast('这份全对，已记进学习报告');
            return;
          }
          addMistakes([...wrong]);
          closeModal();
        },
      },
    ],
  });
}

/** 把一组题排成「错题重练」卷：错题本和复习计划共用这一条路，别各写一套 */
function openMistakePaper(list, title = '错题重练') {
  if (!list.length) { toast('这一类还没有错题'); return; }
  state.spec = defaultSpec(state.spec?.grade ?? 3, primarySubjects(), 'BALANCED', 'DAILY', state.spec?.term ?? 1);
  state.spec.isMistakePaper = true;
  const questions = list.slice(0, 30).map((m, i) => ({
    no: i + 1, type: m.type ?? 'CUSTOM', stem: m.stem, answer: m.answer, topic: m.topic, figure: null,
  }));
  const paper = {
    spec: state.spec,
    sections: [{
      index: 1, title: `一、${title}（每题 5 分）`, name: title, points: 5,
      type: 'CUSTOM', questions, columns: 1, answerLines: 2, instruction: '把上次做错的题再做一遍。', padWithLines: true,
    }],
    questions,
    createdAt: Date.now(),
  };
  state.paper = paper;
  state.paperTouched = false;
  ensureUids(paper);
  state.result = renderPaper(assemble(state.spec, paper));
  state.tab = 'preview';
  render();
}

/** 每次点「记进错题本」都留一条摘要，哪怕全对 —— 学习报告要的是趋势，不只是错题数 */
function recordPractice(total, wrong) {
  const { grade, subject, title } = state.spec ?? {};
  state.practiceLog.unshift({
    date: new Date().toISOString().slice(0, 10),
    total, wrong, grade, subject, title: title ?? '',
  });
  state.practiceLog = state.practiceLog.slice(0, 200);
}

/** 1/3/7 天复习：按错题距今的天数分桶，已标「会了」的不再排 */
function reviewBuckets() {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const buckets = { '1 天': [], '3 天': [], '7 天': [], '超过 7 天': [] };
  state.mistakes.filter((m) => !m.mastered).forEach((m) => {
    const d = new Date(m.date ?? '');
    const days = Number.isNaN(d.getTime()) ? 8 : Math.max(0, Math.floor((today - d) / 86400000));
    const key = days <= 1 ? '1 天' : days <= 3 ? '3 天' : days <= 7 ? '7 天' : '超过 7 天';
    buckets[key].push(m);
  });
  return buckets;
}

function addMistakes(list) {
  const seen = new Set(state.mistakes.map((m) => m.hash));
  // 记下这道题属于哪个年级哪一科：出下一张卷时只让同年级同科目的错题参与「错题优先」，
  // 三年级的错题不该影响六年级的卷子。老记录没有这两个字段，读的时候放行。
  const { grade, subject } = state.spec ?? {};
  let added = 0;
  list.forEach((q) => {
    const hash = stableHash(q.stem);
    if (seen.has(hash)) return;
    seen.add(hash);
    state.mistakes.unshift({
      hash, stem: q.stem, answer: q.answer, topic: q.topic ?? '', type: q.type,
      grade, subject,
      date: new Date().toISOString().slice(0, 10),
    });
    added++;
  });
  save();
  toast(added ? `已记 ${added} 道错题（重复的没重复记）` : '这些题之前就记过了');
}

function saveToLibrary() {
  const paper = state.paper;
  if (!paper) return;
  state.history.unshift({
    id: `p_${Date.now().toString(36)}`,
    title: state.spec.title,
    spec: { ...state.spec },
    createdAt: paper.createdAt,
    count: paper.questions.length,
    pages: state.result?.pageCount ?? 0,
    sections: paper.sections,
    questions: paper.questions,
  });
  state.history = state.history.slice(0, 40);
  save();
  toast('已存进试卷库');
}

// ------------------------------------------------------------------ 页面：错题本 / 试卷库 / 学生

function mistakesScreen() {
  const wrap = h('div', { class: 'page' });
  wrap.appendChild(h('div', { class: 'page-head' }, [
    h('h1', { text: '错题本' }),
    h('p', { class: 'hint', text: `共 ${state.mistakes.length} 道 · 同一个题干只记一次` }),
  ]));
  wrap.appendChild(h('div', { class: 'row' }, [
    button('用错题出卷', '', () => openMistakePaper(state.mistakes)),
    button('清空错题本', 'ghost danger', () => {
      confirmDialog('清空错题本', '所有错题记录都会被删除，无法恢复。', () => {
        state.mistakes = [];
        save();
        render();
      }, '清空');
    }),
  ]));
  const list = h('div', { class: 'mistake-list' });
  if (!state.mistakes.length) list.appendChild(h('p', { class: 'hint', text: '还没有错题。在预览页点「批改」，勾出错题就会记到这里。' }));
  state.mistakes.forEach((m) => {
    list.appendChild(h('div', { class: 'mistake-item' }, [
      h('b', { text: m.stem }),
      h('span', { class: 'answer', text: `答案：${m.answer}` }),
      h('span', { class: 'meta', text: `${m.date}　${m.topic || ''}${m.mastered ? '　已掌握' : ''}` }),
      button(m.mastered ? '再练' : '会了', 'ghost', () => {
        m.mastered = !m.mastered;
        save();
        render();
      }),
      button('删', 'ghost danger', () => {
        state.mistakes = state.mistakes.filter((x) => x.hash !== m.hash);
        save();
        render();
      }),
    ]));
  });
  wrap.appendChild(list);
  return wrap;
}

/** 批量导出：从试卷库里勾几套，打成一个 ZIP，每个文件是一套卷的 PDF。 */
function batchExportDialog() {
  if (!state.history.length) { toast('试卷库还是空的'); return; }
  const picked = new Set(state.history.slice(0, 20).map((x) => x.id));
  const opt = { dpi: 160 };
  const body = h('div', {}, [
    field('清晰度', chips([
      { value: 120, label: '省纸 120dpi' },
      { value: 160, label: '清晰 160dpi' },
      { value: 200, label: '印刷 200dpi' },
    ], opt.dpi, (v) => { opt.dpi = Number(v); })),
    h('p', { class: 'hint', text: '一次最多勾 20 套；打包用 ZIP，不额外下载单个 PDF。' }),
  ]);
  state.history.slice(0, 20).forEach((item) => {
    body.appendChild(h('label', { class: 'grading-row' }, [
      h('input', {
        type: 'checkbox', checked: picked.has(item.id),
        onchange: (e) => { if (e.target.checked) picked.add(item.id); else picked.delete(item.id); },
      }),
      h('div', {}, [h('b', { text: item.title }), h('span', { text: `${item.count} 题 · ${item.pages} 页` })]),
    ]));
  });
  openModal({
    title: '批量导出试卷库',
    body,
    wide: true,
    actions: [
      { label: '取消', kind: 'ghost' },
      {
        label: '打包下载',
        onClick: async () => {
          const list = state.history.filter((x) => picked.has(x.id));
          if (!list.length) { toast('一套都没勾'); return; }
          closeModal();
          const bar = h('div', { class: 'toast exporting', text: '正在打包…' });
          document.body.appendChild(bar);
          try {
            const items = list.map((item, i) => {
              bar.textContent = `正在准备 ${i + 1}/${list.length}：${item.title}`;
              const paper = { spec: item.spec, sections: item.sections, questions: item.questions, createdAt: item.createdAt };
              ensureUids(paper);
              const result = renderPaper(assemble(item.spec, paper));
              return { name: item.title || `试卷${i + 1}`, pages: result.pages };
            });
            // 让上面的进度文字先刷出来再开始重活
            await new Promise((r) => setTimeout(r, 30));
            await exportBatchPdfs(items, { dpi: opt.dpi });
            toast(`已打包 ${items.length} 套卷`);
          } catch (err) {
            console.error(err);
            toast(`批量导出失败：${err.message}`);
          } finally {
            bar.remove();
          }
        },
      },
    ],
  });
}

function libraryScreen() {
  const wrap = h('div', { class: 'page' });
  wrap.appendChild(h('div', { class: 'page-head' }, [
    h('h1', { text: '试卷库' }),
    h('p', { class: 'hint', text: `本地保存了 ${state.history.length} 张卷子（存在这台设备的浏览器里）` }),
  ]));
  if (state.history.length) {
    wrap.appendChild(h('div', { class: 'row' }, [
      button('批量导出 PDF（ZIP）', 'primary', () => batchExportDialog()),
    ]));
  }
  const list = h('div', { class: 'lib-list' });
  if (!state.history.length) list.appendChild(h('p', { class: 'hint', text: '还没有存过卷子。预览页点「存进试卷库」就会出现在这里。' }));
  state.history.forEach((item) => {
    list.appendChild(h('div', { class: 'lib-item' }, [
      h('div', {}, [
        h('b', { text: item.title }),
        h('span', { class: 'meta', text: `${new Date(item.createdAt).toLocaleString('zh-CN')} · ${item.count} 题 · ${item.pages} 页` }),
      ]),
      h('div', { class: 'custom-actions' }, [
        button('打开', 'ghost', () => {
          state.spec = item.spec;
          state.paper = { spec: item.spec, sections: item.sections, questions: item.questions, createdAt: item.createdAt };
          state.paperTouched = false;
          ensureUids(state.paper);
          state.editor = false;
          state.editSel = null;
          state.result = renderPaper(assemble(item.spec, state.paper));
          state.tab = 'preview';
          render();
        }),
        button('删', 'ghost danger', () => {
          state.history = state.history.filter((x) => x.id !== item.id);
          save();
          render();
        }),
      ]),
    ]));
  });
  wrap.appendChild(list);
  return wrap;
}

function studentsScreen() {
  const wrap = h('div', { class: 'page' });
  wrap.appendChild(h('div', { class: 'page-head' }, [
    h('h1', { text: '学生档案' }),
    h('p', { class: 'hint', text: '姓名 + 年级 + 学期 + 科目。点名字就按他的档案出卷，卷头直接印名字。' }),
  ]));
  wrap.appendChild(button('＋ 新建学生', '', () => editStudent(null)));
  const list = h('div', { class: 'student-list' });
  if (!state.students.length) list.appendChild(h('p', { class: 'hint', text: '还没有学生档案。' }));
  state.students.forEach((s) => {
    const sex = s.gender ? ` · ${s.gender}` : '';
    list.appendChild(h('div', { class: 'student-item' }, [
      h('div', {}, [
        h('b', { text: s.name }),
        h('span', { class: 'meta', text: `${GradeProfiles.gradeLabel(s.grade)}${Term.suffix(s.grade, s.term) ? ` · ${Term.label(s.term)}` : ''}${sex} · ${(s.subjects ?? []).map((x) => SUBJECT_LABEL[x]).join('/')}` }),
      ]),
      h('div', { class: 'custom-actions' }, [
        button('编辑', 'ghost', () => editStudent(s)),
        button('出卷', 'ghost', () => applyStudent(s, { build: true })),
        button('删', 'ghost danger', () => {
          confirmDialog('删除学生', `确定删除「${s.name}」的档案？`, () => {
            state.students = state.students.filter((x) => x.id !== s.id);
            save();
            render();
          }, '删除');
        }),
      ]),
    ]));
  });
  wrap.appendChild(list);
  return wrap;
}

function editStudent(student) {
  const isNew = !student;
  const draft = student
    ? { ...student, subjects: [...(student.subjects ?? [])] }
    : { id: `s_${Date.now().toString(36)}`, name: '', grade: 3, term: TERM.FIRST, gender: '', subjects: ['MATH'], note: '' };
  // 老存档可能没有 id（早期版本没写）：补一个，否则保存时对不上号会多出一条重复档案
  if (!draft.id) draft.id = `s_${Date.now().toString(36)}`;
  if (!draft.subjects.length) draft.subjects = ['MATH'];
  const oldName = student?.name ?? '';

  // 底部一行「实时档案摘要」：点哪个 chip 这里立刻变，证明这一下真的点上了
  const summary = h('p', { class: 'hint' });
  const paintSummary = () => {
    const name = draft.name.trim();
    summary.textContent = `${GradeProfiles.gradeLabel(draft.grade)}${Term.suffix(draft.grade, draft.term) ? ` · ${Term.label(draft.term)}` : ''}`
      + ` · ${draft.subjects.map((s) => SUBJECT_LABEL[s]).join('/')}`
      + (draft.gender ? ` · ${draft.gender}` : '')
      + (name ? `　卷头印「${name}」` : '　还没填姓名');
  };

  // 科目随年级变（英语三年级才有、物理八年级才有）：换年级就把这一格重画
  const subjectField = h('div', { class: 'field' });
  const paintSubjects = () => {
    const usable = SUBJECT_ALL.filter((s) => subjectAvailableFor(s, draft.grade));
    const kept = draft.subjects.filter((s) => usable.includes(s));
    draft.subjects = kept.length ? kept : [usable[0] ?? 'MATH'];
    subjectField.innerHTML = '';
    subjectField.append(
      h('span', { text: '科目' }),
      chips(usable.map((s) => ({ value: s, label: SUBJECT_LABEL[s] })), draft.subjects, (v) => {
        draft.subjects = Array.isArray(v) ? v : [v];
        paintSummary();
      }, { multi: true }),
    );
  };

  // 学期这一格跟着年级变：学前没有上下册，选中「学前」就整格不显示（点了不影响任何东西的假开关）
  const termField = h('div', {});
  const paintTerm = () => {
    termField.innerHTML = '';
    if (draft.grade > 0) {
      termField.append(field('学期', chips([
        { value: TERM.FIRST, label: '上册' },
        { value: TERM.SECOND, label: '下册' },
        { value: TERM.BOTH, label: '全学年' },
      ], draft.term, (v) => {
        draft.term = Number(v);
        paintSummary();
      })));
    }
  };

  const body = h('div', {}, [
    field('姓名', input('text', draft.name, (v) => { draft.name = v; paintSummary(); }, { maxlength: '12', placeholder: '例如 小明' })),
    field('年级', select(gradeSelectOptions(true), draft.grade, (v) => {
      draft.grade = Number(v);
      paintSubjects();
      paintTerm();
      paintSummary();
    })),
    termField,
    field('性别', chips([{ value: '', label: '不填' }, { value: '男', label: '男' }, { value: '女', label: '女' }], draft.gender, (v) => {
      draft.gender = v;
      paintSummary();
    })),
    subjectField,
    summary,
  ]);
  paintSubjects();
  paintTerm();
  paintSummary();

  openModal({
    title: isNew ? '新建学生' : `编辑「${oldName}」`,
    body,
    actions: [
      { label: '取消', kind: 'ghost' },
      {
        label: '保存',
        onClick: () => {
          const name = draft.name.trim();
          if (!name) { toast('姓名不能为空'); return; }
          draft.name = name;
          let i = state.students.findIndex((s) => s.id === draft.id);
          // id 对不上（手改过存档 / 老数据）就按原名找，别稀里糊涂 push 出一条重复档案
          if (i < 0 && oldName) i = state.students.findIndex((s) => s.name === oldName);
          if (i >= 0) state.students[i] = draft; else state.students.push(draft);
          // 改名要连坐：当前出卷学生、挂在他名下的自编题，都跟着改，不然对不上号
          if (oldName && oldName !== name) {
            if (state.spec?.studentName === oldName) state.spec.studentName = name;
            state.customSheets.forEach((sheet) => {
              if (sheet.studentId === oldName) sheet.studentId = name;
            });
          }
          save();
          render();
          toast(`${isNew ? '已加上' : '已保存'}「${name}」`);
        },
      },
    ],
  });
}

// ------------------------------------------------------------------ 页面：自编题编辑

function editCustomSheet(sheet) {
  const draft = sheet ? JSON.parse(JSON.stringify(sheet)) : newCustomSheet();
  const preview = h('p', { class: 'hint' });
  const updatePreview = () => {
    const built = buildCustomSheet(draft, new Rng(0));
    const dup = built.duplicates;
    preview.textContent = `会印 ${built.questions.length} 道`
      + (dup > 0 ? `（去掉 ${dup} 条重复）` : '')
      + (draft.count > 0 ? ` · 只用前 ${draft.count} 条` : '');
  };
  const modeChips = h('div', { class: 'chips' });
  Object.values(CUSTOM_MODES).forEach((m) => {
    modeChips.appendChild(h('button', {
      class: `chip${draft.mode === m.key ? ' on' : ''}`,
      text: m.label,
      onclick: (e) => {
        draft.mode = m.key;
        draft.answerLines = m.answerLines;
        [...modeChips.children].forEach((c) => c.classList.remove('on'));
        e.target.classList.add('on');
        updatePreview();
      },
    }));
  });

  const body = h('div', {}, [
    field('大题名', input('text', draft.title, (v) => { draft.title = v; })),
    h('div', { class: 'field' }, [h('span', { text: '模式' }), modeChips]),
    field('内容（一行一道）', textarea(draft.raw, (v) => { draft.raw = v; updatePreview(); }, 8)),
    h('p', { class: 'hint', text: CUSTOM_MODES[draft.mode].hint }),
    field('栏数', chips([1, 2, 3, 4].map((n) => ({ value: n, label: `${n} 栏` })), draft.columns, (v) => { draft.columns = Number(v); })),
    field('每题答题线', chips([0, 1, 2, 3].map((n) => ({ value: n, label: `${n} 条` })), draft.answerLines, (v) => { draft.answerLines = Number(v); })),
    field('每题分值', input('number', draft.points, (v) => { draft.points = Number(v) || 2; }, { min: '1', max: '20' })),
    field('打乱顺序', chips([{ value: 'on', label: '打乱' }, { value: 'off', label: '按原文顺序' }], draft.shuffle ? 'on' : 'off', (v) => { draft.shuffle = v === 'on'; })),
    field('只用前 N 条', input('number', draft.count, (v) => { draft.count = Number(v) || 0; updatePreview(); }, { min: '0' })),
    preview,
  ]);
  updatePreview();

  openModal({
    title: sheet ? '编辑自编题' : '新建自编题',
    body,
    wide: true,
    actions: [
      { label: '取消', kind: 'ghost' },
      {
        label: '保存',
        onClick: () => {
          if (!draft.raw.trim()) { toast('内容不能为空'); return; }
          const i = state.customSheets.findIndex((s) => s.id === draft.id);
          if (i >= 0) state.customSheets[i] = draft; else state.customSheets.push(draft);
          save();
          render();
        },
      },
    ],
  });
}

// ------------------------------------------------------------------ 页面：课本

function textbookScreen() {
  const spec = ensureSpec();
  const subject = primarySubjects()[0];
  const grade = spec.grade;
  const wrap = h('div', { class: 'page page-cards' });
  wrap.appendChild(h('div', { class: 'page-head' }, [
    h('h1', { text: '课本' }),
    h('p', { class: 'hint', text: '按课标单元出卷：点一个单元，只从这套知识点里抽题。教材原文不收录，只给链接。' }),
  ]));

  wrap.appendChild(h('div', { class: 'row' }, [
    select(SUBJECT_ALL.filter((s) => subjectAvailableFor(s, grade)).map((s) => ({ value: s, label: SUBJECT_LABEL[s] })), subject, (v) => {
      spec.subjects = [v];
      spec.subject = v;
      recomputeCounts();
      save();
      render();
    }),
    select(gradeSelectOptions(false), grade, (v) => {
      spec.grade = Number(v);
      recomputeCounts();
      save();
      render();
    }),
  ]));

  const unitsBox = h('div', { class: 'unit-list' }, [h('p', { class: 'hint', text: '正在读取课标单元…' })]);
  wrap.appendChild(card('教材单元（按课标知识点聚合）', unitsBox));

  if (!['MATH', 'CHINESE', 'ENGLISH', 'SCIENCE', 'PHYSICS', 'CHEMISTRY'].includes(subject)) {
    unitsBox.textContent = '这个科目没有课标单元';
  } else {
    loadCurriculumFor([subject]).then(() => {
      const units = curricUnits(subject, grade);
      unitsBox.innerHTML = '';
      if (!units.length) {
        unitsBox.appendChild(h('p', { class: 'hint', text: '这个年级在课标题库里没有单元（科学 / 语文低年级常见）。' }));
        return;
      }
      units.forEach((u) => {
        const blank = u.topics.length;
        unitsBox.appendChild(h('div', { class: 'unit-item' }, [
          h('div', {}, [
            h('b', { text: u.name }),
            h('span', { class: 'meta', text: `${u.semester || '全'}册 · ${blank} 个知识点` }),
          ]),
          button('按此单元出卷', 'ghost', async () => {
            const ids = u.topics.map((t) => t.id);
            spec.topicIds = ids;
            spec.subjects = [subject];
            spec.subject = subject;
            spec.counts = { CURRIC_BLANK: 10, CURRIC_CHOICE: 10 };
            await loadCurriculumFor([subject]);
            const built = await generatePaper(spec);
            if (built) openPreview();
          }),
        ]));
      });
    }).catch((err) => {
      unitsBox.textContent = `读取失败：${err.message}`;
    });
  }

  // 生字 / 单词清单：抽测用
  const tb = DATA.content?.textbook;
  if (tb) {
    const hanzi = tb.hanzi.filter((x) => x.grade === grade);
    const words = tb.words.filter((x) => x.grade === grade);
    wrap.appendChild(card('这个年级的字词清单',
      h('p', { class: 'hint', text: `生字 ${hanzi.length} 个 · 英语核心词 ${words.length} 个（抽测题型「课本生字注音 / 课本单词默写」用的就是它们）` }),
      h('div', { class: 'word-cloud' }, hanzi.slice(0, 40).map((x) => h('span', { class: 'word', text: `${x.hanzi} ${x.pinyin}` }))),
    ));
  }

  const books = DATA.catalog.filter((b) => b.g === grade);
  if (books.length) {
    wrap.appendChild(card('教材链接（只跳转，不分发内容）',
      h('div', { class: 'book-list' }, books.slice(0, 12).map((b) => h('a', {
        class: 'book', href: b.u, target: '_blank', rel: 'noreferrer', text: `${b.n}（${b.p}）`,
      }))),
    ));
  }
  return wrap;
}

// ------------------------------------------------------------------ 页面：打印纸

function sheetsScreen() {
  const wrap = h('div', { class: 'page' });
  wrap.appendChild(h('div', { class: 'page-head' }, [
    h('h1', { text: '打印纸' }),
    h('p', { class: 'hint', text: '速查表与练习格纸，点开就能打印。内容全在本机，不联网。' }),
  ]));
  const tabs = h('div', { class: 'chips' }, [
    h('button', {
      class: `chip${state.sheetTab === 'ref' ? ' on' : ''}`, text: '速查表',
      onclick: () => { state.sheetTab = 'ref'; render(); },
    }),
    h('button', {
      class: `chip${state.sheetTab === 'practice' ? ' on' : ''}`, text: '练习格纸',
      onclick: () => { state.sheetTab = 'practice'; render(); },
    }),
  ]);
  wrap.appendChild(tabs);

  const grid = h('div', { class: 'sheet-grid' });
  const refs = DATA.content?.references ?? [];
  const practical = DATA.content?.practice ?? [];
  const items = state.sheetTab === 'ref' ? refs : practical;
  items.forEach((item) => {
    grid.appendChild(h('button', {
      class: 'sheet-card',
      onclick: () => previewSheet(item, state.sheetTab),
    }, [
      h('b', { text: item.title }),
      h('span', { text: item.subtitle ?? '' }),
      h('em', { text: item.group ?? '' }),
    ]));
  });
  wrap.appendChild(grid);
  return wrap;
}

function previewSheet(item, kind) {
  const node = kind === 'ref' ? referenceSheet(item) : practiceSheet(item);
  const holder = h('div', { class: 'sheet-preview' });
  // 电脑端弹窗宽，纸面给它放大一点，别让一张 A4 缩成邮票
  const scale = window.innerWidth >= 900 ? 0.8 : 0.62;
  node.style.transform = `scale(${scale})`;
  node.style.transformOrigin = 'top left';
  holder.appendChild(node);
  holder.setAttribute('style', `width:${595 * scale}pt;height:${842 * scale}pt;overflow:hidden;position:relative;`);
  openModal({
    title: item.title,
    body: holder,
    wide: true,
    actions: [
      { label: '关闭', kind: 'ghost' },
      {
        label: '打印这一张',
        onClick: () => {
          printNodes([kind === 'ref' ? referenceSheet(item) : practiceSheet(item)], item.orientation ?? 'PORTRAIT');
        },
      },
    ],
  });
}

// ------------------------------------------------------------------ 页面：更多

function bankHealthCard() {
  const rows = bankHealth(DATA);
  const list = h('div', { class: 'health-list' });
  rows.forEach((r) => {
    list.appendChild(h('div', { class: `health-row ${r.level === '偏少' ? 'warn' : ''}` }, [
      h('b', { text: r.name }),
      h('span', { text: `${r.count.toLocaleString('zh-CN')} 道 · ${r.level}` }),
      h('small', { text: r.note }),
    ]));
  });
  return card('题库体检',
    h('p', { class: 'hint', text: '这里只统计设备上真实存在的数据。偏少不是 bug：没有可靠题源时，宁可少出，也不编题凑数。' }),
    fold(`${rows.length} 类题库明细`, [list], 'health'),
  );
}

function bankPackCard() {
  const file = h('input', {
    type: 'file', accept: '.json,application/json', style: 'display:none',
    onchange: async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      try {
        const data = JSON.parse(await f.text());
        const info = examPackInfo(data);
        confirmDialog('确认导入题库包',
          `来源：${info.source}\n版本：${info.version}\n可用题：${info.count} 道\n校验值：${info.checksum}\n\n确认后才会替换当前题库。`,
          () => {
            const pack = { name: f.name, count: info.count, at: new Date().toISOString().slice(0, 10), data };
            state.bankPack = pack;
            useExamBankPack(data);
            save();
            render();
            toast(`已载入题库包：${info.count} 道 · 校验值 ${info.checksum}`);
          }, '确认导入');
      } catch (err) {
        toast(`题库包读不了：${err.message}`);
      }
    },
  });
  return card('题库增量更新',
    h('p', { class: 'hint', text: state.bankPack
      ? `当前题库包：${state.bankPack.name} · ${state.bankPack.count} 道 · ${state.bankPack.at}`
      : '没有导入题库包时使用内置真题。导入后只影响这台设备的网页版；App 需要在「更多」里单独导入。' }),
    fold('导入 / 恢复', [
      h('div', { class: 'row' }, [
        button('选择题库包 JSON', 'ghost', () => file.click()),
        state.bankPack ? button('恢复内置题库', 'ghost danger', () => {
          confirmDialog('恢复内置题库', '会清掉导入的题库包，回到程序内置真题。', () => {
            state.bankPack = null;
            save();
            loadExamBank().then(() => render());
          }, '恢复');
        }) : null,
      ]),
      file,
    ], 'bankPack'),
  );
}

function workbenchCard() {
  const packFile = h('input', {
    type: 'file', accept: '.json,application/json', style: 'display:none',
    onchange: (e) => { importSettingsPack(e.target.files?.[0]); e.target.value = ''; },
  });
  const rows = h('div', { class: 'health-list' }, [
    h('div', { class: 'health-row' }, [
      h('b', { text: '常用设置' }),
      h('span', { text: `${state.presets.length} 套` }),
      h('small', { text: '出卷页 → 常用设置 → 保存当前设置' }),
    ]),
    h('div', { class: 'health-row' }, [
      h('b', { text: '打印预设' }),
      h('span', { text: `${state.printPresets.length} 套` }),
      h('small', { text: '出卷页 → 卷面定制 → 存当前版式' }),
    ]),
    h('div', { class: 'health-row' }, [
      h('b', { text: '换题对照' }),
      h('span', { text: state.lastReroll ? `第 ${state.lastReroll.no} 题` : '暂无' }),
      h('small', { text: '换一题后打开对照，可一键还原' }),
    ]),
  ]);
  return card('工作台增强',
    h('p', { class: 'hint', text: '把常用操作集中在这里。所有数据只存在这台设备，不联网。' }),
    fold('工作台工具 + 完整设置包', [
      rows,
      h('div', { class: 'row' }, [
        button('看换题对照', 'ghost', () => showLastReroll()),
        state.presets.length ? button('套用最近常用设置', 'ghost', () => applyPreset(state.presets[0])) : null,
      ]),
      h('p', { class: 'hint', text: '完整设置包含学生、预设、自编题、反馈和题库包信息；换手机或清浏览器前导出，到了新设备再导入。' }),
      h('div', { class: 'row' }, [
        button('导出完整设置包', 'ghost', () => {
          downloadText(JSON.stringify(settingsPack(), null, 2), `试卷工坊-设置包-${Date.now().toString(36)}.json`);
        }),
        button('导入完整设置包', 'ghost', () => packFile.click()),
      ]),
      packFile,
    ], 'workbench'),
  );
}

function feedbackCard() {
  const list = h('div', { class: 'health-list' });
  if (!state.feedback.length) {
    list.appendChild(h('p', { class: 'hint', text: '还没有反馈。编辑排版里选中一道题，点「⚑ 反馈」就能记下来。' }));
  }
  state.feedback.slice(0, 20).forEach((f) => {
    list.appendChild(h('div', { class: 'health-row' }, [
      h('b', { text: `${f.no}. ${f.reason}` }),
      h('span', { text: f.uid ?? '无题号 ID' }),
      h('small', { text: `${f.stem}${f.note ? ` · ${f.note}` : ''}` }),
    ]));
  });
  return card('题目反馈',
    h('p', { class: 'hint', text: `本地记了 ${state.feedback.length} 条；导出的是 JSON，不带任何联网上传。` }),
    fold(`反馈明细（${state.feedback.length} 条）`, [
      list,
      h('div', { class: 'row' }, [
        button('导出反馈', 'ghost', () => {
          downloadText(JSON.stringify(state.feedback, null, 2), `试卷工坊-题目反馈-${Date.now().toString(36)}.json`);
        }),
        button('清空反馈', 'ghost danger', () => {
          confirmDialog('清空反馈', '所有题目反馈都会被删除，无法恢复。', () => {
            state.feedback = [];
            save();
            render();
          }, '清空');
        }),
      ]),
    ], 'feedback'),
  );
}

/** v0.32.0 每日一练：同一个日期种子永远出同一张卷，记录只留日期不存整卷 */
function todayDateStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function dailySeed(dateStr) {
  let h = 2166136261;
  for (let i = 0; i < dateStr.length; i += 1) {
    h ^= dateStr.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 1;
}

async function generateDaily(dateStr = todayDateStr()) {
  const grade = state.spec?.grade ?? 3;
  const subs = state.spec?.subjects?.length ? state.spec.subjects : ['MATH'];
  const spec = defaultSpec(grade, subs, 'BALANCED', 'DAILY', state.spec?.term ?? 1);
  const tpl = templatesFor(grade, subs)[0];
  spec.counts = tpl ? { ...tpl.wanted } : { ORAL: 20 };
  spec.seed = dailySeed(dateStr);
  spec.title = '每日一练';
  spec.subtitle = `${dateStr} · 按当天日期自动换题`;
  state.spec = spec;
  const built = await generatePaper(spec);
  if (!built) return;
  state.dailyLog = [{ date: dateStr, seed: spec.seed }, ...state.dailyLog.filter((d) => d.date !== dateStr)].slice(0, 60);
  save();
  openPreview();
  toast(`已生成 ${dateStr} 的每日一练`);
}

function dailyStreak() {
  const have = new Set(state.dailyLog.map((d) => d.date));
  const d = new Date();
  const key = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  if (!have.has(key(d))) d.setDate(d.getDate() - 1);
  let n = 0;
  while (have.has(key(d))) { n += 1; d.setDate(d.getDate() - 1); }
  return n;
}

function dailyCard() {
  const days = [];
  const today = new Date();
  for (let i = 0; i < 14; i += 1) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    days.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
  }
  const have = new Set(state.dailyLog.map((d) => d.date));
  return card('每日一练日历',
    h('p', { class: 'hint', text: `同一个日期同一张卷；连续 ${dailyStreak()} 天。点任意一天补做那天的题。` }),
    h('div', { class: 'row wrap' }, days.map((day) => h('button', {
      class: `chip${have.has(day) ? ' on' : ''}`,
      text: day.slice(5),
      title: have.has(day) ? `${day} 已生成过` : `${day} 点一下生成`,
      onclick: () => generateDaily(day),
    }))),
  );
}

/** v0.32.0 学习报告：只统计本机真实批改记录，不画没有数据的趋势图 */
function learningReportCard() {
  const logs = state.practiceLog ?? [];
  const totalDone = logs.reduce((a, l) => a + (l.total || 0), 0);
  const totalWrong = logs.reduce((a, l) => a + (l.wrong || 0), 0);
  const acc = totalDone ? Math.round((1 - totalWrong / totalDone) * 100) : null;
  const recent = logs.slice(0, 5);
  const buckets = reviewBuckets();
  const dueCount = Object.values(buckets).reduce((a, list) => a + list.length, 0);

  const lines = h('div', { class: 'health-list' }, [
    h('div', { class: 'health-row' }, [
      h('b', { text: '累计批改' }),
      h('span', { text: `${logs.length} 次 · ${totalDone} 道` }),
      h('small', { text: acc == null ? '还没有批改记录' : `平均正确率 ${acc}%` }),
    ]),
    ...recent.map((l) => h('div', { class: 'health-row' }, [
      h('b', { text: l.date }),
      h('span', { text: `正确率 ${l.total ? Math.round((1 - l.wrong / l.total) * 100) : 0}%` }),
      h('small', { text: `${l.wrong}/${l.total} 错 · ${l.title || '未命名试卷'}` }),
    ])),
  ]);
  const review = h('div', { class: 'health-list' }, Object.entries(buckets).map(([label, list]) =>
    h('div', { class: 'health-row' }, [
      h('b', { text: label }),
      h('span', { text: `${list.length} 道` }),
      h('small', { text: list.length ? '点右边生成这一类复习卷' : '这一类没有待复习错题' }),
    ])));

  return card('学习报告与复习计划',
    h('p', { class: 'hint', text: '批改时点「记进错题本」就会留一条摘要；全对也会记。没有记录时不编造正确率。' }),
    fold('批改趋势', [lines], 'reportTrend'),
    fold(`1/3/7 天复习（${dueCount} 道待练）`, [
      review,
      h('div', { class: 'row' }, Object.entries(buckets).map(([label, list]) =>
        button(`${label}复习卷`, 'ghost', () => openMistakePaper(list, `${label}复习`)))),
    ], 'reportPlan'),
  );
}

/**
 * v0.32.0 完整设置包：网页端和 App 端同一个口径。
 * v0.31.0 的备份只带试卷 + 错题，学生 / 预设 / 打印预设 / 自编题 / 反馈一换设备就没了。
 * 这里整包导出 JSON；导入时只认认识的字段，坏文件不会把现有数据洗掉。
 */
function settingsPack() {
  return {
    app: '试卷工坊',
    version: 2,
    exportedAt: new Date().toISOString(),
    spec: state.spec,
    students: state.students,
    customSheets: state.customSheets,
    history: state.history,
    mistakes: state.mistakes,
    presets: state.presets,
    printPresets: state.printPresets,
    feedback: state.feedback,
    bankPack: state.bankPack,
    lastReroll: state.lastReroll,
    practiceLog: state.practiceLog,
    dailyLog: state.dailyLog,
    randomSubjects: state.randomSubjects,
    randomMode: state.randomMode,
    lastRandomSeed: state.lastRandomSeed,
    ui: state.ui,
  };
}

async function importSettingsPack(file) {
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!data || typeof data !== 'object' || !data.spec) throw new Error('不是试卷工坊设置包');
    ['students', 'customSheets', 'history', 'mistakes', 'presets', 'printPresets',
      'feedback', 'practiceLog', 'dailyLog', 'randomSubjects'].forEach((k) => {
      if (Array.isArray(data[k])) state[k] = data[k];
    });
    state.spec = data.spec;
    state.bankPack = data.bankPack ?? null;
    state.lastReroll = data.lastReroll ?? null;
    state.randomMode = !!data.randomMode;
    state.lastRandomSeed = data.lastRandomSeed ?? 0;
    state.ui = { ...state.ui, ...(data.ui ?? {}) };
    if (state.bankPack?.data) useExamBankPack(state.bankPack.data);
    else loadExamBank();
    save();
    render();
    toast('完整设置包已恢复');
  } catch (err) {
    toast(`设置包读不了：${err.message}`);
  }
}

function moreScreen() {
  const wrap = h('div', { class: 'page page-cards' });
  wrap.appendChild(h('div', { class: 'page-head' }, [
    h('h1', { text: '更多' }),
    h('p', { class: 'hint', text: '数据统计 · 打印帮助 · 关于' }),
  ]));

  const stats = DATA.stats?.subjects ?? {};
  const curricTotal = Object.values(stats).reduce((a, s) => a + (s.questions ?? 0), 0);
  const statList = [
    { v: generatorCount, l: '出卷题型' },
    { v: (DATA.bank?.length ?? 0), l: '自编题库（道）' },
    { v: curricTotal, l: '课标题目（道）' },
    { v: (DATA.science?.length ?? 0), l: '小学科学（道）' },
    { v: DATA.content?.phonics?.all?.length ?? 0, l: '英语音标（个）' },
    { v: DATA.content?.grammar?.points?.length ?? 0, l: '英语语法点' },
    { v: DATA.content?.idioms?.length ?? 0, l: '成语（条）' },
    { v: DATA.content?.poems?.length ?? 0, l: '古诗（首）' },
    { v: (DATA.content?.textbook?.hanzi?.length ?? 0), l: '课本生字' },
    { v: (DATA.content?.references?.length ?? 0) + (DATA.content?.practice?.length ?? 0), l: '可打印纸张' },
  ];
  const statNode = (s) => h('div', { class: 'stat' }, [h('b', { text: String(s.v) }), h('span', { text: s.l })]);
  // v0.32.0：首屏 3 个关键数字，剩下 7 个收进折叠区 —— 不再一屏 10 块数字。
  wrap.appendChild(card('内置内容',
    h('p', { class: 'hint', text: '数字实时统计，随数据文件自动更新，不是写死的。' }),
    h('div', { class: 'stat-grid' }, statList.slice(0, 3).map(statNode)),
    fold(`另有 ${statList.length - 3} 项统计`, [h('div', { class: 'stat-grid' }, statList.slice(3).map(statNode))], 'stats'),
  ));

  wrap.appendChild(bankHealthCard());
  wrap.appendChild(learningReportCard());
  wrap.appendChild(dailyCard());
  wrap.appendChild(workbenchCard());
  wrap.appendChild(bankPackCard());
  wrap.appendChild(feedbackCard());

  wrap.appendChild(card('打印帮助',
    fold('5 条打印要点', [
      h('ol', { class: 'help-list' }, [
        h('li', { text: '点「打印 / 存 PDF」→ 目标选「另存为 PDF」或直接选打印机。' }),
        h('li', { text: '缩放必须选「实际大小 / 100%」，不要用「适合页面」，否则 595pt 的纸会被再缩一次。' }),
        h('li', { text: '纸张选 A4；横版卷子记得在打印对话框里也切横版。' }),
        h('li', { text: '页边距选「无 / 默认」都行，本程序已经留了 40pt（约 14mm）的安全边距。' }),
        h('li', { text: '想给孩子反复用：打印后套进透明文件袋，用白板笔写，擦了能重写。' }),
      ]),
    ], 'help'),
  ));

  wrap.appendChild(card('关于',
    h('p', { class: 'hint', text: '网页版与安卓 App 同一套出题与排版逻辑，数据存在这台设备的浏览器里，不上传任何内容。' }),
    fold('来源、许可与数据管理', [
      h('p', { class: 'hint', html: `课标题库来自 <a href="${CURRIC_META.source}" target="_blank" rel="noreferrer">cn-math-taxonomy</a>，许可 ${CURRIC_META.license}（署名—非商业性使用）；一旦商业化必须下线该数据与相关题型。` }),
      h('p', { class: 'hint', text: '成语 / 古诗 / 音标 / 语法 / 生字词全部自编或取自语言事实，不收录任何教材原文。' }),
      h('p', { class: 'hint', text: `词表来自 zx-study（MIT）：中文 ${wordBankSize().cn} 词、英语 ${wordBankSize().en} 词；古诗 ${DATA.content?.poems?.length ?? 0} 首；量词搭配 ${DATA.refs?.classifiers?.length ?? 0} 条、反义词 ${DATA.refs?.antonyms?.length ?? 0} 对（逐条核过，只留答案唯一的）。` }),
      h('div', { class: 'row' }, [
        button('学生档案', 'ghost', () => { state.tab = 'students'; render(); }),
        button('清空本地数据', 'ghost danger', () => {
          confirmDialog('清空本地数据', '会删掉试卷库、错题本、学生档案、自编题和反馈；常用设置与打印预设会保留。', () => {
            state.history = [];
            state.mistakes = [];
            state.students = [];
            state.customSheets = [];
            state.feedback = [];
            state.bankPack = null;
            state.lastReroll = null;
            save();
            render();
          }, '清空');
        }),
      ]),
    ], 'about'),
  ));
  return wrap;
}

// ------------------------------------------------------------------ 路由与外壳

const TABS = [
  { key: 'create', label: '出卷' },
  { key: 'sheets', label: '打印纸' },
  { key: 'mistakes', label: '错题本' },
  { key: 'library', label: '试卷库' },
  { key: 'textbook', label: '课本' },
  { key: 'more', label: '更多' },
];

function navBar() {
  const nav = h('nav', { class: 'dock' });
  // 电脑端侧栏才显示的小标题（手机端隐藏）
  nav.appendChild(h('div', { class: 'dock-title', text: '工作台' }));
  TABS.forEach((t) => {
    nav.appendChild(h('button', {
      class: `dock-btn${state.tab === t.key || (t.key === 'create' && state.tab === 'preview') ? ' on' : ''}`,
      text: t.label,
      onclick: () => { state.tab = t.key; save(); render(); },
    }));
  });
  return nav;
}

function render() {
  const view = $('#view');
  view.innerHTML = '';
  view.className = state.tab === 'create' ? 'tab-create' : '';
  stageCtx = null;
  // 编辑排版只在预览页里存在，切走就收起来
  if (state.tab !== 'preview' && state.editor) {
    state.editor = false;
    state.editSel = null;
  }
  const spec = ensureSpec();

  switch (state.tab) {
    case 'preview':
      view.appendChild(previewScreen());
      break;
    case 'mistakes':
      view.appendChild(mistakesScreen());
      break;
    case 'library':
      view.appendChild(libraryScreen());
      break;
    case 'textbook':
      view.appendChild(textbookScreen());
      break;
    case 'sheets':
      view.appendChild(sheetsScreen());
      break;
    case 'more':
      view.appendChild(moreScreen());
      break;
    case 'students':
      view.appendChild(studentsScreen());
      break;
    default: {
      view.appendChild(h('div', { class: 'page-head' }, [
        h('h1', { text: '出卷' }),
        h('p', { class: 'hint', text: [GradeProfiles.gradeLabel(spec.grade), primarySubjects().map((s) => SUBJECT_LABEL[s]).join(' + '), Term.suffix(spec.grade, spec.term), `已选 ${specTotal(spec)} 题${pointsOf(spec).length ? ' · 知识点专项' : ''}`].filter(Boolean).join(' · ') }),
      ]));
      view.appendChild(studentStrip());
      view.appendChild(templateRow());
      // 电脑端两列并排：左「出什么卷 + 题型」，右「自编题 + 卷面定制」；
      // 手机端 .create-cols 退化成块级，还是原来那样竖着堆。
      view.appendChild(h('div', { class: 'create-cols' }, [
        h('div', { class: 'col' }, [randomCard(), presetCard(), paramCard(), examCard(), pointsCard(), typesCard()]),
        h('div', { class: 'col' }, [customCard(), layoutCard()]),
      ]));
      view.appendChild(h('div', { class: 'create-actions' }, [
        button(`生成卷子（${specTotal(spec)} 题）`, 'primary', async () => {
          if (!specTotal(spec)) { toast('先勾几个题型，或选一个知识点'); return; }
          const built = await generatePaper(spec);
          if (built) {
            toast(describe(built.result));
            openPreview();
          }
        }),
      ]));
    }
  }

  const dock = $('#dock-holder');
  dock.innerHTML = '';
  dock.appendChild(navBar());
}

// ------------------------------------------------------------------ 启动

async function boot() {
  try {
    await loadCoreData();
    // 参考资料库要在第一次出卷之前并进词表，否则这一卷只用手写的 80 个词
    applyRefWords(DATA.refs?.cnWords, DATA.refs?.enWords);
  } catch (err) {
    // 两种打开方式要分开说话：file:// 打开了开发目录 → 指去单文件版；http 打开却失败 → 才是真出错
    const byFile = location.protocol === 'file:';
    const hint = byFile
      ? '你打开的是开发目录里的 index.html，它要靠 http 才读得到 data/*.json。请改用单文件版「试卷工坊.html」（双击即开、不用起服务）。'
      : '请用一个本地 http 服务打开这个目录，例如在 web 目录执行 <code>python3 -m http.server 8778</code>，再访问 http://127.0.0.1:8778/';
    document.getElementById('view').innerHTML = `<div class="card"><h2>数据没加载上</h2>
      <p class="hint">${hint}</p>
      <p class="hint">${err.message}</p></div>`;
    return;
  }
  load();
  ensureSpec();
  if (state.bankPack) useExamBankPack(state.bankPack);
  if (state.tab === 'preview') state.tab = 'create';
  // 支持 #preview / #sheets 这类深链：刷新后还停在原来的页面
  const hash = (location.hash || '').replace('#', '');
  if (['preview', 'sheets', 'mistakes', 'library', 'textbook', 'more', 'students'].includes(hash)) {
    state.tab = hash;
  }
  render();

  // 真题库几 MB，不挡首屏：先画完界面再后台读，读到了重画一次出卷页
  loadExamBank().then((list) => {
    if (list.length && state.tab === 'create') render();
  });

  // 首次进来先给一张默认卷子垫着，免得点了「保存/打印」发现是空的
  if (!state.result) {
    const built = await generatePaper(state.spec);
    if (built) render();
  }
}

// 自检页 / 控制台调试用：拿到当前状态与渲染结果
window.__papermill = state;
window.__papermillTools = {
  zipStore, bankHealth, examPackInfo, settingsPack, importSettingsPack, dailySeed,
  randomOnePage: { generate: generateRandomOnePage, fit: fitRandomOnePage, subjects: randomSubjectList },
  // 版式改完的重排入口（自检用：验证「改字号不换题」）
  restyle: () => restylePaper(),
  // v0.33.0 思维类自检入口：两端同算法，网页这边直接裸调生成器验证
  logicGenerators: { SudokuGenerator, Game24Generator, RiddleGenerator, Rng },
};

// 窗口尺寸变了（拖动窗口 / 转屏 / 收起侧栏）：预览页重新按宽度铺满纸面
let resizeTimer = null;
window.addEventListener('resize', () => {
  if (state.tab !== 'preview') return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (state.tab === 'preview') render(); }, 180);
});

boot();

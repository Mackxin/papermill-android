/**
 * 出卷编排 —— 对应 App 的 PaperComposer + CustomSheet。
 *
 * 种子三层，保证可复现：
 *   卷子 seed → 每个大题 seed = paperSeed xor 常数×序号 → 每题顺序推进同一个 Rng。
 * 同 spec + 同 seed 出同一张卷；「换一套」只换 seed。
 */

import {
  DEFAULT_SPEC, TYPE, QUESTION_TYPES, Subject, SUBJECT_LABEL, Term,
  GradeProfiles, effectiveSubjects, makeContext, kindOf,
  pointsOf, pointTotal, POINT_BY_KEY, EXAM_FAMILIES, examFamilyOf,
} from './models.js';
import { Rng, sectionSeed, stableHash } from './models.js';
// data 层不反向依赖 core，这里单向引用不会成环
import { DATA } from '../data/store.js';
import { availableTypes, generatorOf, isCrossSubject, runGenerator, subjectOf, generatorCount } from './registry.js';
import { makePointItems } from '../gen/points.js';

const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const POINTS_PER_QUESTION = 2;

/** 大题标题的统一格式：「一、口算（每题 2 分，共 60 分）」 */
export function titleFor(name, points, count, ordinal) {
  const cn = CN_NUM[ordinal - 1] ?? String(ordinal);
  return `${cn}、${name}（每题 ${points} 分，共 ${count * points} 分）`;
}

export function sectionTitle(type, count, ordinal, prefix = '') {
  return titleFor(`${prefix}${TYPE[type].label}`, POINTS_PER_QUESTION, count, ordinal);
}

/**
 * 用一组现成题目拼出一道大题：序号、标题、栏数、答题线、说明全按题型规则来。
 * 「加一题」也要走这里 —— 两处各写一遍就会出现「每题 2 分共 6 分」底下印 4 道题。
 */
export function sectionOf(spec, type, questions, ordinal, instruction = TYPE[type].instruction, prefix = '', titleNote = '') {
  const t = TYPE[type];
  return {
    index: ordinal,
    title: sectionTitle(type, questions.length, ordinal, prefix),
    name: `${prefix}${t.label}`,
    points: POINTS_PER_QUESTION,
    type,
    questions,
    // 栏数：题型推荐栏数与用户选的全局栏数取较大者；
    // 带答题线的题型不跟全局走（线是给人写的，栏越窄越没法用）
    columns: t.columns <= 1 ? 1 : t.answerLines > 0 ? t.columns : Math.max(t.columns, spec.columns),
    answerLines: t.answerLines,
    instruction,
    // 跟大题标题排在同一行的短提示（低年级科学：家长读题、孩子口头作答）
    titleNote,
    padWithLines: t.padWithLines !== false,
  };
}

export function subjectPrefixFor(spec, type) {
  if (effectiveSubjects(spec).length <= 1) return '';
  if (isCrossSubject(type)) return '';
  const s = subjectOf(type);
  return s ? `${SUBJECT_LABEL[s]}·` : '';
}

/**
 * 知识点专项的一个大题。
 *
 * 跟常规大题的唯一区别是大题名字用**知识点名**（「一、20以内退位减法」），
 * 而不是题型名（「一、口算」）—— 专项卷要让人一眼看出这张纸在练哪一课。
 * 栏数、答题线、竖式说明全部沿用该题型的规则，所以纸面风格和常规卷一致。
 */
function pointSection(spec, point, questions, ordinal) {
  const t = TYPE[point.render] ?? TYPE.ORAL;
  return {
    index: ordinal,
    title: titleFor(point.label, POINTS_PER_QUESTION, questions.length, ordinal),
    name: point.label,
    points: POINTS_PER_QUESTION,
    type: point.render,
    questions,
    columns: t.columns <= 1 ? 1 : t.answerLines > 0 ? t.columns : Math.max(t.columns, spec.columns),
    answerLines: t.answerLines,
    // 竖式那三个知识点需要「用竖式计算」这句说明；口算、比大小本来就没有说明
    instruction: t.instruction,
    // 「π 取 3.14」这类常量说明印在标题行，题干就不必每题重复（v0.24.0）
    titleNote: point.note ?? '',
    padWithLines: t.padWithLines !== false,
  };
}

/**
 * 把「每道题都重复一遍的做题指令」抽出来，作为大题说明只印一次。
 * 判据是最长公共前缀里最后一个冒号；三条保守限制见 Kotlin 注释。
 */
function commonPrefix(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return a.slice(0, i);
}

function hoistInstruction(questions) {
  if (questions.length < 3) return [null, questions];
  let prefix = questions[0].stem;
  questions.forEach((q) => { prefix = commonPrefix(prefix, q.stem); });
  const colon = Math.max(prefix.lastIndexOf('：'), prefix.lastIndexOf(':'));
  if (colon < 3) return [null, questions];
  const head = prefix.slice(0, colon + 1);
  const letters = [...head].filter((c) => /\p{L}/u.test(c)).length;
  if (letters < 3) return [null, questions];
  const rest = questions.map((q) => q.stem.slice(head.length).trim());
  if (rest.some((r) => r === '')) return [null, questions];
  return [head, questions.map((q, i) => ({ ...q, stem: rest[i] }))];
}

/**
 * 按来源轮转抽题。
 *
 * 题库里各份卷的出题量极不均（最多的切出 34 道），直接 shuffle 取前 N 道，
 * 「一大半来自同一张卷」是常态 —— 卷子看着像只考了一份卷的某一块。
 * 这里先按来源分组、组间打乱、组内打乱，再每组轮流各取 1 道。
 */
function pickSpread(pool, per, rng) {
  if (per >= pool.length) return rng.shuffle(pool);
  const groups = new Map();
  pool.forEach((q) => {
    const key = q.src || q.q;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(q);
  });
  const queues = rng.shuffle([...groups.values()].map((g) => rng.shuffle(g)));
  const out = [];
  while (out.length < per && queues.some((q) => q.length)) {
    queues.forEach((q) => { if (out.length < per && q.length) out.push(q.shift()); });
  }
  return out;
}

/**
 * 真题库的「坏题闸门」。
 *
 * 为什么要在出卷时再筛一遍，而不是只靠导入脚本：
 *  · 题库换数据源时导入脚本不一定跟着更新，闸门放在这里等于最后一道关；
 *  · 判断依据是「答案长得像评分标准，题干却没有要人写字」——
 *    这类题的成因是切卷时答案整体错位一位（答案是下一题的「示例…酌情给分」），
 *    印到纸上就是「这软件出错了」，宁可少一道也不能上纸。
 */
const SUBJECTIVE_ANS = /(示例|评分标准|酌情|答案不唯一|合理即可|言之有理|每空|每小?题|得分)/;
const ASK_WRITE = /(写|说|画|连|仿照|补充|读一读|口语|看图|观察|扩写|缩写|改写|解释|举|谈谈|想一想|理解|体会)/;

/**
 * 题干里还剩着「版面残渣」吗？
 *
 * 这类题的共同点是：原卷靠**表格线 / 横线**定位答题位置，docx 提取成制表符或空白后，
 * 分组信息就没了。最典型的是「在横线里填上＞＜＝」：原卷是格子，每格两个数，
 * 提取后印成「6　9　4+3　5　8+4　1220　12」——「12」「20」黏成一串，
 * 孩子根本不知道要填什么。宁可这道题不出，也不能印到纸上。
 *
 * 三道判据（与 tools/scrub_bank.py 同口径，那边管存量、这边管兜底）：
 *   · 制表符 —— PDF/docx 的单元格分隔符，正常题干里不会有；
 *   · 括号外的连续空格 —— 括号里的（　　）是合法答题位，不算；
 *   · LaTeX 命令 —— `\uline`、`\frac` 这类不该出现在小学卷面上。
 */
const SPACE_RUN_RE = /[\u3000 ]{2,}/g;
const LATEX_RE = /\\[a-zA-Z]+/;
// ①②③…⑳：横排选项的序号
const CIRCLED_RE = /[\u2460-\u2473]/;

function hasFlattenedLayout(stem) {
  if (stem.includes('\t')) return true;
  if (LATEX_RE.test(stem)) return true;
  let depth = 0;
  const open = new Set(['（', '(', '【', '[']);
  const close = new Set(['）', ')', '】', ']']);
  // 逐字符记括号层数：`逮捕(dǎi　　dài)` 里的空白两头都是字母，
  // 只看紧邻是不是括号会漏，得看它在不在括号里面
  const inside = [];
  for (const ch of stem) {
    if (open.has(ch)) { inside.push(depth); depth += 1; } else if (close.has(ch)) { depth = Math.max(0, depth - 1); inside.push(depth); } else inside.push(depth);
  }
  SPACE_RUN_RE.lastIndex = 0;
  let m = SPACE_RUN_RE.exec(stem);
  while (m) {
    const before = stem[m.index - 1] ?? '';
    const after = stem[m.index + m[0].length] ?? '';
    const inParen = inside[m.index] > 0 || open.has(before) || close.has(after);
    // 下划线旁的长空白是它自己排出来的横线，不算残渣
    const nearRule = before === '＿' || before === '_' || after === '＿' || after === '_';
    // 横排选项的统一写法是「①…　　②…」—— 空白后面紧跟圈号就是选项间隔，
    // 不是表格压扁的残渣。scrub_bank.py 正是按这个形态改写选项的，
    // 这里不放行的话，清洗过的 21 道题会被闸门永久拦死（白洗一遍）。
    const beforeOption = CIRCLED_RE.test(after);
    if (!inParen && !nearRule && !beforeOption) return true;
    m = SPACE_RUN_RE.exec(stem);
  }
  return false;
}

export function isBadExam(q) {
  const a = String(q?.a ?? '').trim();
  if (!a) return true;
  const stem = String(q?.q ?? '');
  // 版面残渣：题干已经读不明白了，有答案也不能用
  if (hasFlattenedLayout(stem)) return true;
  const writing = ASK_WRITE.test(stem);
  if (!writing && SUBJECTIVE_ANS.test(a)) return true;
  // 答案比题干长一倍半以上、题干又不要求写字 —— 十有八九是答案串到了别处
  if (!writing && a.length > Math.max(40, stem.length * 1.5)) return true;
  return false;
}

/**
 * 难度阶梯：同一个大题里由易到难。
 *
 * 以前真题卷是纯随机的，一道卷可能前面全是两步应用题、后面全是直接写得数，
 * 家长看着就像「乱七八糟」。题库带 d（1~3）就排一下；没有 d 的老题一律算 2。
 * 稳定排序 —— 同难度之间保留抽到的先后，同 seed 仍然出同一张卷。
 */
function stagedByDifficulty(list) {
  return [...list].sort((a, b) => (a.d ?? 2) - (b.d ?? 2));
}

/**
 * 难度优先的池子收窄（v0.30.0）。
 *
 * 用户选「基础 / 提高」时，真题要真的按那一档抽，而不是抽完再排个序 ——
 * 排序只决定前后的次序，池子里还是简单中等难全都有，用户看不出区别。
 * 规则：
 *  · 标准（2）不筛：各档混搭、由易到难，保持 v0.29 的默认手感；
 *  · 基础 / 提高：先取该档全部；不够才按 |d - target| 由近及远补，
 *    宁可少一道也不拿完全不搭的题凑数。
 * 每层内部仍交 pickSpread 按来源轮转，不会被单一试卷垄断。
 */
function poolForDifficulty(pool, target, per) {
  if (!pool.length || !target || target === 2) return pool;
  const d = (q) => q.d ?? 2;
  const exact = pool.filter((q) => d(q) === target);
  if (exact.length >= per) return exact;
  const rest = pool.filter((q) => d(q) !== target)
    .sort((a, b) => Math.abs(d(a) - target) - Math.abs(d(b) - target));
  return [...exact, ...rest].slice(0, Math.max(per, exact.length));
}

/**
 * 错题优先（v0.28.0）。
 *
 * 三级抽取，逐级放宽：
 *  1. 题干 hash 命中的（**同一道题**做错过）—— 先占 40% 名额，基本保证抽回来；
 *  2. 大类名命中的（同一类题老错，比如「应用题」）—— 再占一部分；
 *  3. 剩下的名额留给没做过的新题。
 *
 * 只用 ② 不用 ① 的话，命中的是「同一大类」几十道，随机抽三道很难正好抽回那道错题 ——
 * 用户会觉得「我明明记了错题，怎么没考到」。
 */
function pickWithPreference(pool, per, rng, isHash, isTopic) {
  if (!isHash && !isTopic) return pickSpread(pool, per, rng);
  const byHash = isHash ? pool.filter(isHash) : [];
  const byTopic = isTopic ? pool.filter((q) => !isHash?.(q) && isTopic(q)) : [];
  if (!byHash.length && !byTopic.length) return pickSpread(pool, per, rng);

  const took = [];
  if (byHash.length) {
    took.push(...pickSpread(byHash, Math.min(byHash.length, Math.max(1, Math.ceil(per * 0.4))), rng));
  }
  const leftForTopic = per - took.length;
  if (byTopic.length && leftForTopic > 0) {
    took.push(...pickSpread(byTopic, Math.min(byTopic.length, Math.ceil(leftForTopic * 0.7)), rng));
  }
  const rest = per - took.length;
  if (rest <= 0) return took;
  const taken = new Set(took.map((q) => q.q));
  return [...took, ...pickSpread(pool.filter((q) => !taken.has(q.q)), rest, rng)];
}

/**
 * 出卷主流程：spec → 带题号与分值的卷子
 *
 * @param {object} spec
 * @param {Set<number>} historyHashes 最近几张卷用过的题干 hash（同卷不重出旧题）
 * @param {{hashes?: Set<number>, topics?: Set<string>}|null} pref 错题优先：命中的题干 hash
 *        与大题名（真题库的「sec」）。不传就等于不启用。
 */
export function compose(spec, historyHashes = new Set(), pref = null) {
  const blocked = new Set(historyHashes);
  // 整卷共用一份「已用过的素材」：同一个词不能既考看拼音写词、又考组词。
  // 以前每个大题各建一份，跨大题就拦不住了。
  const usedKeys = new Set();
  const sections = [];
  let nextNo = 1;

  // 知识点专项：选了知识点就只出这些知识点，一个知识点一道大题。
  // 这时候 spec.counts 不参与 —— 专项卷的意义就是把「考什么」锁死，
  // 再掺进阅读、应用题就成了普通练习卷，用户会以为专项没生效。
  const points = pointsOf(spec);
  const usePoints = points.length > 0;

  if (usePoints) {
    points.forEach((point, i) => {
      const per = Math.min(Math.max(spec.pointCount ?? point.count ?? 20, 5), 50);
      // 每个知识点独立种子：改动其中一个的题量，不会把别的知识点洗牌
      const rng = new Rng(sectionSeed(spec.seed, 700 + i));
      const items = makePointItems(point, per, rng).map((q, k) => ({ ...q, no: nextNo + k }));
      nextNo += items.length;
      if (!items.length) return;
      sections.push(pointSection(spec, point, items, sections.length + 1));
    });
  }

  // 真题卷：从真题库（下载的公开试卷切出来的题）抽题，一个大类一个大题。
  // 开了真题就只出真题 —— 跟知识点专项同一个道理：混着出，用户会以为开关没生效。
  //
  // 但「这个年级有没有真题」要先问一句：学前 / 初中在库里一道题都没有，
  // 照旧走真题分支就会排出一张空卷。这里直接回退到自编题，别让人对着空白发愣。
  const examSubjects = usePoints ? [] : effectiveSubjects(spec);
  const examFams = (spec.examFamilies ?? []).filter((k) => EXAM_FAMILIES.some((f) => f.key === k));
  const examAllowed = new Set(examFams);
  const examPool = !usePoints && spec.exam && examAllowed.size
    ? (DATA.examBank ?? []).filter((q) => q.q && q.q.length >= 6 && q.t
      && examSubjects.includes(q.s) && examAllowed.has(examFamilyOf(q.t)) && q.g === spec.grade
      && !isBadExam(q))
    : [];
  const useExam = examPool.length > 0;
  if (useExam) {
    const per = Math.min(Math.max(spec.examPer ?? 5, 1), 30);
    const usable = examPool;

    examFams.forEach((fam, i) => {
      const def = EXAM_FAMILIES.find((f) => f.key === fam);
      const rng = new Rng(sectionSeed(spec.seed, 900 + i));
      // 严格同年级。以前试过「不够就往邻年级借一年」，结果三年级卷里冒出
      // 「四年级同学去植树」—— 难度对不上年级，家长一眼就看出来了。
      // 题库不够就如实少给：宁可一张卷少几道，也不能年级错配。
      const pool = poolForDifficulty(
        usable.filter((q) => def.types.includes(q.t) && q.g === spec.grade),
        spec.difficulty ?? 2, per,
      );
      if (!pool.length) return;

      const prefHashes = pref?.hashes ?? null;
      const prefTopics = pref?.topics ?? null;
      // 错题本存的是「卷面上那一刻的题干」：选择题已经把选项并进去了，
      // 这里要按同样的拼法算 hash，不然选择题永远匹配不上。
      const fullStem = (q) => (q.o && q.o.length ? `${q.q}　${q.o.join('　')}` : q.q);
      const isHash = prefHashes ? (q) => prefHashes.has(stableHash(fullStem(q))) : null;
      const isTopic = prefTopics ? (q) => !!q.sec && prefTopics.has(q.sec) : null;
      const picked = stagedByDifficulty(pickWithPreference(pool, per, rng, isHash, isTopic)).map((q, k) => ({
        no: nextNo + k,
        type: 'EXAM',
        // 记住题库里的原始题型（FILL/CHOICE/…）：「换一题」要靠它找同一大类的题
        srcType: q.t,
        // 选择题的选项直接并进题干，跟自编题库生成器的做法一致（渲染层不认独立选项字段）
        stem: q.o && q.o.length ? `${q.q}　${q.o.join('　')}` : q.q,
        answer: q.a ?? '',
        topic: q.sec ?? '',
      }));
      nextNo += picked.length;

      const sec = sectionOf(spec, 'KNOWLEDGE', picked, sections.length + 1, '', '', '');
      sec.title = titleFor(def.label, POINTS_PER_QUESTION, picked.length, sections.length + 1);
      sec.name = def.label;
      // 应用题 / 其他题都是要写字的（简答、修改病句、解答过程），留三行横线、单栏；
      // 填空选择判断计算都是短答，走双栏省纸。
      const prose = fam === 'APPLY' || fam === 'OTHER';
      sec.answerLines = prose ? 3 : 0;
      sec.columns = prose ? 1 : Math.max(2, spec.columns);
      sections.push(sec);
    });
  }

  const ordered = Object.entries(spec.counts)
    .filter(([k, v]) => v > 0 && TYPE[k])
    .sort((a, b) => TYPE[a[0]].order - TYPE[b[0]].order);

  (usePoints || useExam ? [] : ordered).forEach(([type, rawCount], index) => {
    const count = Math.min(Math.max(rawCount, 1), 200);
    const gen = generatorOf(type, spec.grade);
    if (!gen) return;
    const rng = new Rng(sectionSeed(spec.seed, index));
    const ctx = makeContext({
      grade: spec.grade,
      count,
      difficulty: kindDifficulty(spec),
      rng,
      blocked,
      subjects: effectiveSubjects(spec),
      topicIds: spec.topicIds ?? [],
      term: spec.term ?? 0,
    });
    // 整卷共用素材账本：上一大题考过的词，这一大题不再考
    ctx.usedKeys = usedKeys;
    const drawn = runGenerator(gen, ctx).map((q, i) => ({ ...q, no: nextNo + i }));
    nextNo += drawn.length;
    if (!drawn.length) return;

    const prefix = subjectPrefixFor(spec, type);
    const [hoisted, trimmed] = hoistInstruction(drawn);
    // 一年级 / 二年级的科学题，题干里的字（植物、观察、舌头…）大多超出识字量。
    // 卷子照出，但在大题标题后面明说一句：让家长读题、孩子口头答，别让孩子干瞪着。
    // 刻意压到 11 个字并挂在标题同一行 —— 单独占一行的说明会把整张卷子撑长一截。
    const lowGradeScience = spec.grade <= 2 && String(type).startsWith('SCIENCE')
      ? '请家长读题，孩子口头作答'
      : '';
    const instruction = [TYPE[type].instruction, hoisted]
      .filter((x) => x && x.trim()).join('　');
    sections.push(sectionOf(spec, type, trimmed, sections.length + 1, instruction, prefix, lowGradeScience));
  });

  // 自编题：用户自己写的内容，原样接在常规大题后面（不走随机出题，但排版规则一模一样）
  (spec.customSheets ?? []).forEach((sheet) => {
    if (!sheet.raw || !sheet.raw.trim()) return;
    const rng = new Rng(sectionSeed(spec.seed, 900 + sections.length));
    const built = buildCustomSheet(sheet, rng);
    if (!built.questions.length) return;
    const qs = built.questions.map((q, i) => ({ ...q, no: nextNo + i }));
    nextNo += qs.length;
    const ordinal = sections.length + 1;
    const name = sheet.title?.trim() || CUSTOM_MODES[sheet.mode]?.label || TYPE.CUSTOM.label;
    sections.push({
      index: ordinal,
      title: titleFor(name, sheet.points ?? 2, qs.length, ordinal),
      name,
      points: sheet.points ?? 2,
      type: 'CUSTOM',
      questions: qs,
      columns: Math.min(Math.max(sheet.columns ?? 2, 1), 4),
      answerLines: Math.min(Math.max(sheet.answerLines ?? 1, 0), 6),
      instruction: '',
      padWithLines: true,
    });
  });

  return {
    spec,
    sections,
    questions: sections.flatMap((s) => s.questions),
    createdAt: Date.now(),
  };
}

/** 卷型自带的难度加成（竞赛 / 奥数 / 小升初 +1）：和用户选的难度相加，1~3 封顶 */
export function kindDifficulty(spec) {
  const boost = kindOf(spec.kind).boost ?? 0;
  return Math.min(Math.max((spec.difficulty ?? 2) + boost, 1), 3);
}

/**
 * 卷型在卷头上印的那几个字。
 *
 * 用户点一下「期末测试」，卷头立刻变成「小学 · 三年级 · 数学期末测试」——
 * 这是最快的反馈：不用回头看配比也知道点上了。
 */
const KIND_WORD = {
  ALL: '综合练习',
  UNIT: '单元测试',
  MIDTERM: '期中测试',
  FINAL: '期末测试',
  PRACTICE: '练习',
  PINYIN: '拼音专项',
  REVIEW: '复习卷',
  COMPREHENSIVE: '综合测试',
  CONTEST: '竞赛卷',
  OLYMPIAD: '奥数卷',
  GRADUATION: '小升初冲刺',
};

export function autoTitleFor(grade, subjects, kind, points = []) {
  // 学前的阶段名和年级名都是「学前」，直接拼会印出「学前 · 学前」
  const stage = GradeProfiles.stageLabel(grade);
  const name = GradeProfiles.gradeLabel(grade);
  const head = stage === name ? name : `${stage} · ${name}`;
  // 专项卷的标题直接写知识点：家长拿到一张纸，第一眼看的就是「练的哪一课」
  if (points.length === 1) return `${head} · ${points[0].label}专项`;
  if (points.length > 1) return `${head} · 数学专项（${points.length} 个知识点）`;
  const word = KIND_WORD[kindOf(kind).key] ?? '练习';
  const list = Array.isArray(subjects) ? subjects : [subjects];
  return list.length > 1 ? `${head} · ${word}` : `${head} · ${SUBJECT_LABEL[list[0]] || ''}${word}`;
}

// ------------------------------------------------------------------ 默认规格

/** 每种卷型铺几种题型、第一种出多少题，全在 PAPER_KINDS 表里；这里只负责按答题线兜上限 */
function countFor(t, index, kind) {
  const sizes = kindOf(kind).sizes ?? [16, 10, 8, 6];
  const want = sizes[Math.min(Math.max(index, 0), sizes.length - 1)];
  const al = TYPE[t].answerLines;
  const cap = al >= 3 ? 8 : al === 2 ? 10 : al === 1 ? 16 : Number.MAX_SAFE_INTEGER;
  return Math.min(want, cap);
}

const TILT_LABEL = { CHOICE: '选择', BLANK: '填空', JUDGE: '判断', CALC: '计算', APPLY: '应用', READING: '阅读' };

/**
 * 按「卷型 + 题型倾向」排序。
 *
 * 卷型自带的偏好题型（拼音卷的看拼音写词语、竞赛卷的找规律…）排在**最前**，
 * 其次才是题型倾向偏好的大类。两层都只排序不过滤 —— 这一年级没有那类题时，
 * 卷子总得能出，退化成原顺序即可。
 */
function orderByTilt(types, tilt, kind) {
  const prefer = TILTS_PREFER[tilt];
  const label = prefer ? TILT_LABEL[prefer] : '';
  const picked = kindOf(kind).prefer ?? [];
  return types
    .map((t) => {
      const i = picked.indexOf(t);
      let score = i >= 0 ? 100 - i : 0;
      if (prefer) score += TYPE[t].label.includes(label) ? 2 : TYPE[t].family === prefer ? 1 : 0;
      return { t, score };
    })
    .sort((a, b) => b.score - a.score)
    .map((x) => x.t);
}

const TILTS_PREFER = {
  BALANCED: null, CHOICE: 'CHOICE', BLANK: 'BLANK', JUDGE: 'JUDGE',
  CALC: 'CALC', APPLY: 'APPLY', READING: 'READING',
};

/** 科学卷的三块配比：题库每级每型只有 12 道，上限就是 12；卷型只决定铺两块还是三块 */
function scienceCounts(tilt, kind) {
  const k = kindOf(kind);
  const prefer = TILTS_PREFER[tilt];
  const main = prefer === 'CHOICE' ? 'SCIENCE_CHOICE'
    : prefer === 'BLANK' ? 'SCIENCE_BLANK' : 'SCIENCE_JUDGE';
  const others = ['SCIENCE_CHOICE', 'SCIENCE_JUDGE', 'SCIENCE_BLANK'].filter((t) => t !== main);
  const out = {};
  if (k.kinds <= 2) {
    // 练习题 / 单元测试：主型刷满 + 一个陪衬，一页刚好
    out[main] = 12;
    out[others[0]] = 8;
  } else if (k.kinds === 3) {
    out[main] = 12;
    others.forEach((t) => { out[t] = 8; });
  } else {
    // 期中 / 期末 / 综合：三块都按题库上限压满
    out[main] = 12;
    others.forEach((t) => { out[t] = 10; });
  }
  return out;
}

/** 这个「年级 + 科目」能不能真做出该倾向的题（不能就把倾向置灰，别做假开关） */
export function tiltFits(grade, subjects, tilt) {
  const prefer = TILTS_PREFER[tilt];
  if (!prefer) return true;
  const label = TILT_LABEL[prefer];
  return availableTypes(grade, subjects).some((t) => TYPE[t].family === prefer || TYPE[t].label.includes(label));
}

function pickForSubjects(types, subjects, tilt, kind) {
  const out = [];
  const target = kindOf(kind).kinds + Math.max(subjects.length - 1, 0);
  subjects.forEach((s) => {
    const mine = orderByTilt(types.filter((t) => subjectOf(t) === s), tilt, kind);
    if (mine[0] && !out.includes(mine[0])) out.push(mine[0]);
  });
  let round = 0;
  while (out.length < target && round < 8) {
    let added = false;
    for (const s of subjects) {
      if (out.length >= target) break;
      const mine = orderByTilt(types.filter((t) => subjectOf(t) === s), tilt, kind);
      const next = mine.find((t) => !out.includes(t));
      if (next) { out.push(next); added = true; }
    }
    if (!added) break;
    round++;
  }
  return out;
}

export function specWith({ grade, subject, counts, seed, title, isMistakePaper = false, subjects = [], tilt = 'BALANCED', kind = 'ALL', term, points = [], pointCount = 20 }) {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const list = subjects.length ? subjects : [subject];
  return {
    ...DEFAULT_SPEC,
    grade,
    subject,
    title: title ?? autoTitleFor(grade, list, kind, points.map((k) => POINT_BY_KEY[k]).filter(Boolean)),
    subtitle: `共 ${total} 题　满分 ${total * 2} 分`,
    counts,
    seed: seed ?? (Date.now() % 2147483647),
    isMistakePaper,
    subjects,
    tilt,
    kind: kindOf(kind).key,
    term: term ?? Term.FIRST,
    points,
    pointCount,
  };
}

/** 默认规格：打开就能直接出一份 */
export function defaultSpec(grade, subjects, tilt = 'BALANCED', kind = 'ALL', term = Term.FIRST) {
  const list = Array.isArray(subjects) ? subjects : [subjects];
  const primary = list[0] ?? Subject.MATH;
  const types = availableTypes(grade, list);
  const counts = {};
  if (list.length === 1 && primary === Subject.SCIENCE) {
    Object.assign(counts, scienceCounts(tilt, kind));
  } else if (list.length > 1) {
    pickForSubjects(types, list, tilt, kind).forEach((t, i) => { counts[t] = countFor(t, i, kind); });
  } else {
    orderByTilt(types, tilt, kind).slice(0, kindOf(kind).kinds).forEach((t, i) => { counts[t] = countFor(t, i, kind); });
  }
  // 学前（grade 0）：40 道题的卷子对 5 岁孩子没有意义，整卷题量折半，每型至少留 4 道
  if (grade === 0) {
    Object.keys(counts).forEach((k) => { counts[k] = Math.max(4, Math.round(counts[k] / 2)); });
  }
  return specWith({ grade, subject: primary, counts, subjects: list, tilt, kind, term });
}

/**
 * 换一题（v0.30.0）：只重出这一道题，别的题一个不动。
 *
 * 做法：同一个题型、同一个年级、同一批参数，换一颗种子跑一次生成器；
 * blocked 里塞进全卷其它题的 hash + 这道题自己原来的 hash —— 这样既不会
 * 跟别的题撞，也不会「换一题」换出同一道。
 *
 * 真题（EXAM）不走生成器：它来自真题库，单独从同一年级 / 科目 / 大类里换一道。
 * 自编题（CUSTOM）没有生成器，返回 null 让调用方提示。
 */
export function rerollOne(q, spec, allQuestions, seed) {
  if (!q || !spec) return null;
  const blocked = new Set(
    (allQuestions ?? [])
      .filter((x) => x !== q)
      .map((x) => stableHash(String(x.stem ?? ''))),
  );
  if (q.type === 'EXAM') {
    const fam = examFamilyOf(q.srcType ?? q.type) ?? (spec.examFamilies ?? [])[0];
    const def = EXAM_FAMILIES.find((f) => f.key === fam);
    const subs = spec.subjects ?? [spec.subject];
    const pool = (DATA.examBank ?? []).filter((x) => x.q && !isBadExam(x)
      && x.g === spec.grade && subs.includes(x.s)
      && (!def || def.types.includes(x.t)));
    const rng = new Rng(seed >>> 0);
    const candidates = rng.shuffle(pool).filter((x) => {
      const full = x.o && x.o.length ? `${x.q}　${x.o.join('　')}` : x.q;
      return !blocked.has(stableHash(full)) && full !== q.stem;
    });
    if (!candidates.length) return null;
    const pick = candidates[0];
    return {
      stem: pick.o && pick.o.length ? `${pick.q}　${pick.o.join('　')}` : pick.q,
      answer: pick.a ?? '', topic: pick.sec ?? '', figure: null,
    };
  }
  const gen = generatorOf(q.type, spec.grade);
  if (!gen || typeof gen.make !== 'function' && typeof gen.generate !== 'function') return null;
  const ctx = makeContext({
    grade: spec.grade, count: 1,
    difficulty: q.difficulty ?? spec.difficulty ?? 2,
    rng: new Rng(seed >>> 0), blocked,
    subjects: spec.subjects ?? [spec.subject],
    topicIds: spec.topicIds ?? [], term: spec.term ?? 0,
  });
  const list = runGenerator(gen, ctx);
  if (!list.length) return null;
  return list[0];
}

// ------------------------------------------------------------------ 自编题

export const CUSTOM_MODES = {
  CALC: {
    key: 'CALC', label: '算式', answerLines: 0,
    hint: '每行一个算式，自动算答案；除不尽会印成「商……余数」',
    sample: '24+18\n7×8\n96÷4\n7÷2',
  },
  BLANK: {
    key: 'BLANK', label: '挖空填空', answerLines: 1,
    hint: '用 [ ] 圈出要挖掉的词，其余照原样印',
    sample: '太阳从[东方]升起\n[春天]来了，燕子飞回来了',
  },
  WORD_EN: {
    key: 'WORD_EN', label: '单词默写', answerLines: 1,
    hint: '每行「英文 中文」，纸上印中文、孩子写英文',
    sample: 'apple 苹果\nbanana 香蕉\norange 橙子',
  },
  COPY: {
    key: 'COPY', label: '看词抄写', answerLines: 1,
    hint: '每行一个词，印出来并留一条书写线',
    sample: '春天\n柳树\n燕子\n小溪',
  },
  PLAIN: {
    key: 'PLAIN', label: '直接成题', answerLines: 1,
    hint: '每行一道完整题干；想附答案就写「题干 | 答案」',
    sample: '3 个苹果吃掉 1 个，还剩几个？|2 个',
  },
};

export function newCustomSheet() {
  return {
    id: `cs_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    studentId: '',
    title: '自编题',
    mode: 'PLAIN',
    raw: '',
    columns: 2,
    answerLines: 1,
    shuffle: true,
    count: 0,
    points: 2,
  };
}

function rawLines(sheet) {
  return String(sheet.raw ?? '').split(/[\n\r]/).map((s) => s.trim()).filter(Boolean);
}

/** 去重（英文不区分大小写），按出现顺序保留第一条 */
function dedupe(lines) {
  const seen = new Set();
  const out = [];
  lines.forEach((line) => {
    const key = line.toLowerCase().replace(/\s+/g, ' ');
    if (!seen.has(key)) { seen.add(key); out.push(line); }
  });
  return out;
}

const CALC_RE = /^(-?\d+(?:\.\d+)?)\s*([+\-×xX*÷/])\s*(-?\d+(?:\.\d+)?)$/;
const HOLE_RE = /[[【]([^\]】]+)[\]】]/g;

const isInt = (v) => Number.isInteger(v);

function fmtNum(v) {
  if (!Number.isFinite(v)) return String(v);
  if (isInt(v)) return String(v);
  return String(Math.round(v * 100) / 100);
}

/** 算式：支持 + - × ÷（x、*、/ 都认），末尾多写一个等号也不影响 */
function parseCalc(line) {
  const text = line.replace(/[=＝]$/, '').replace(/＝/g, '=').trim();
  const m = CALC_RE.exec(text.replace(/\s/g, ''));
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[3]);
  const op = m[2];
  const shown = ['*', 'x', 'X', '×'].includes(op) ? '×' : ['/', '÷'].includes(op) ? '÷' : op;
  const stem = `${fmtNum(a)} ${shown} ${fmtNum(b)} = （　　）`;
  if (op === '+') return [stem, fmtNum(a + b)];
  if (op === '-') return [stem, fmtNum(a - b)];
  if (['×', '*', 'x', 'X'].includes(op)) return [stem, fmtNum(a * b)];
  if (b === 0) return null;
  const q = a / b;
  if (isInt(q)) return [stem, fmtNum(q)];
  // 除不尽：整数除法按小学写法印「商……余数」；操作数带小数就给小数
  if (isInt(a) && isInt(b)) {
    const qi = Math.floor(q);
    return [stem, `${qi}……${a - qi * b}`];
  }
  return [stem, fmtNum(Math.round(q * 100) / 100)];
}

function parseBlank(line) {
  const holes = [...line.matchAll(HOLE_RE)];
  if (!holes.length) return null;
  return [line.replace(HOLE_RE, '＿＿＿'), holes.map((h) => h[1]).join('、')];
}

function parseWordEn(line) {
  const parts = line.split(/\s*[|｜=＝:：]\s*|\s+/).map((s) => s.trim()).filter(Boolean);
  const en = parts[0];
  if (!en) return null;
  // 只认字母开头的英文，避免把一整句中文当单词
  if (!/^[A-Za-z]/.test(en) || [...en].some((c) => c.charCodeAt(0) > 127)) return null;
  const zh = parts[1];
  const stem = zh ? `${zh}　＿＿＿＿＿＿` : `＿＿＿＿＿＿（首字母 ${en[0].toUpperCase()}）`;
  return [stem, en];
}

function parsePlain(line) {
  const idx = Math.max(line.lastIndexOf('|'), line.lastIndexOf('｜'));
  if (idx > 0 && idx < line.length - 1) {
    return [line.slice(0, idx).trim(), line.slice(idx + 1).trim()];
  }
  // 没写答案：题照样印，答案页标「见题面」——空着更像漏印
  return [line, '见题面'];
}

function toQuestion(mode, line) {
  switch (mode) {
    case 'CALC': return parseCalc(line);
    case 'BLANK': return parseBlank(line);
    case 'WORD_EN': return parseWordEn(line);
    case 'COPY': return [line, line];
    default: return parsePlain(line);
  }
}

/** 把原文变成题目。无效行（算式写错、挖空没标记）跳过，并如实回传去重了几条 */
export function buildCustomSheet(sheet, rng = new Rng(1)) {
  const all = rawLines(sheet);
  const lines = dedupe(all);
  const duplicates = all.length - lines.length;
  const parsed = lines.map((line) => toQuestion(sheet.mode, line)).filter(Boolean);
  const ordered = sheet.shuffle === false ? parsed : rng.shuffle(parsed);
  const capped = sheet.count > 0 ? ordered.slice(0, sheet.count) : ordered;
  return {
    duplicates,
    questions: capped.map(([stem, answer]) => ({
      no: 0, type: 'CUSTOM', stem, answer, topic: sheet.title ?? '', figure: null,
    })),
  };
}

/** 界面预览用：这批内容最终能出几道题 */
export function customValidCount(sheet) {
  return buildCustomSheet(sheet, new Rng(0)).questions.length;
}

// ------------------------------------------------------------------ 快捷模板

const TPL = {
  englishFun: { WORD_SCRAMBLE: 10, SENTENCE_ORDER: 5, CLOZE: 6 },
  themeLiteracy: { THEME_PINYIN: 12, THEME_SORT: 6, THEME_GROUP: 6 },
  ipaGrammar: { PHONETIC_PICK: 8, PHONETIC_WRITE: 6, GRAMMAR: 10 },
  textbook: { TEXTBOOK_HANZI: 14, TEXTBOOK_WORD: 14 },
};

export function templatesFor(grade, subjects) {
  const list = Array.isArray(subjects) ? subjects : [subjects];
  const available = new Set(availableTypes(grade, list));
  const raw = [
    { key: 'daily', label: '口算天天练', desc: '一页 30 题，5 分钟', wanted: { ORAL: 30 } },
    {
      key: 'variety', label: '计算题大全', desc: '填括号 + 凑十 + 连加连减 + 换算',
      wanted: { FILL_BLANK: 8, MAKE_TEN: 5, CHAIN_CALC: 6, TENS_CALC: 5, TWO_DIGIT: 5, UNIT_CONVERT: 5 },
    },
    {
      key: 'thinking', label: '思维小练', desc: '比大小 + 找规律 + 填括号',
      wanted: { COMPARE: 8, NUMBER_PATTERN: 6, FILL_BLANK: 6, COUNTING: 5 },
    },
    {
      key: 'calc', label: '计算专项', desc: '口算 + 竖式 + 脱式',
      wanted: { ORAL: 20, VERTICAL: 6, EXPRESSION: 6, RATIONAL: 20, ALGEBRA: 10 },
    },
    { key: 'unit', label: '单元综合', desc: '各题型混合，附答案页', wanted: {} },
    { key: 'english_fun', label: '英语趣味练', desc: '单词拼装 + 连词成句 + 选词填空', wanted: TPL.englishFun },
    { key: 'theme_literacy', label: '主题识字卷', desc: '超市 / 学校 / 交通…6 大生活场景', wanted: TPL.themeLiteracy },
    { key: 'ipa_grammar', label: '音标语法卷', desc: '音标辨认 + 看音标写单词 + 语法选择', wanted: TPL.ipaGrammar },
    { key: 'textbook', label: '课本同步卷', desc: '课本生字注音 + 课本单词默写', wanted: TPL.textbook },
    {
      key: 'words', label: '字词默写', desc: '看拼音写词语 + 补全',
      wanted: { PINYIN: 16, DICTATION: 12, HANZI: 8, ENGLISH_WORD: 24 },
    },
    { key: 'knowledge', label: '知识点题库', desc: '内置自编选择题，按所选科目抽题', wanted: { KNOWLEDGE: 20 } },
    { key: 'curric', label: '知识点闯关', desc: '课标知识点：填空 + 选择', wanted: { CURRIC_BLANK: 10, CURRIC_CHOICE: 10 } },
  ];
  return raw.map((p) => {
    let wanted = p.wanted;
    if (p.key === 'unit') {
      wanted = {};
      [...available].slice(0, 4).forEach((t, i) => {
        wanted[t] = TYPE[t].answerLines > 0 ? 3 : i === 0 ? 20 : 8;
      });
    }
    const usable = {};
    // 学前（grade 0）的预设卡同样折半：一张卡 30 道题，5 岁孩子写不完也坐不住
    Object.entries(wanted).forEach(([k, v]) => {
      if (available.has(k)) usable[k] = grade === 0 ? Math.max(3, Math.round(v / 2)) : v;
    });
    return Object.keys(usable).length ? { ...p, wanted: usable } : null;
  }).filter(Boolean);
}

export { generatorCount };

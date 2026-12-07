/**
 * 思维类题型 —— 对应 App 的 LogicGenerators.kt。
 *
 * 三类都是「答案能说清」的发散/逻辑内容：
 *  - SUDOKU：4×4（低年级）/ 9×9（高年级），挖空后校验唯一解；
 *  - GAME24：4 个数凑 24，要求写 3 种算法，答案为多种解法，不按唯一答案判错；
 *  - RIDDLE：自编逻辑脑筋急转弯，答案唯一且能说清，数据从 content.json 读。
 *
 * 两端同名、同 Rng 调用顺序：同一份 spec + 同一个 seed，出同一张卷。
 */

import { Subject } from '../core/models.js';
import { DATA } from '../data/store.js';

function r(rng, from, to) {
  return rng.nextInt(from, to);
}

// ------------------------------------------------------------------ 数独

/** 标准数独：base=2 → 4×4（2×2 宫），base=3 → 9×9（3×3 宫） */
function candidates(grid, idx, size, base) {
  const used = new Set();
  const row = Math.floor(idx / size);
  const col = idx % size;
  for (let j = 0; j < size; j++) used.add(grid[row * size + j]);
  for (let i = 0; i < size; i++) used.add(grid[i * size + col]);
  const br = Math.floor(row / base) * base;
  const bc = Math.floor(col / base) * base;
  for (let i = br; i < br + base; i++) {
    for (let j = bc; j < bc + base; j++) used.add(grid[i * size + j]);
  }
  const out = [];
  for (let v = 1; v <= size; v++) if (!used.has(v)) out.push(v);
  return out;
}

/** 填一个完整合法解；候选顺序用 rng，保证同 seed 可复现 */
function fillBoard(grid, size, base, rng) {
  let best = -1;
  let bestCand = null;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] !== 0) continue;
    const c = candidates(grid, i, size, base);
    if (!c.length) return false;
    if (bestCand === null || c.length < bestCand.length) {
      best = i;
      bestCand = c;
      if (c.length === 1) break;
    }
  }
  if (best < 0) return true;
  for (const v of rng.shuffle(bestCand)) {
    grid[best] = v;
    if (fillBoard(grid, size, base, rng)) return true;
    grid[best] = 0;
  }
  return false;
}

/** 数解的个数，最多数到 limit 就停（挖空时只关心「是不是 1」） */
function countSolutions(grid, size, base, limit) {
  let count = 0;
  const p = grid.slice();
  function walk() {
    if (count >= limit) return;
    let best = -1;
    let bestCand = null;
    for (let i = 0; i < p.length; i++) {
      if (p[i] !== 0) continue;
      const c = candidates(p, i, size, base);
      if (!c.length) return;
      if (bestCand === null || c.length < bestCand.length) {
        best = i;
        bestCand = c;
        if (c.length === 1) break;
      }
    }
    if (best < 0) { count++; return; }
    for (const v of bestCand) {
      p[best] = v;
      walk();
      p[best] = 0;
      if (count >= limit) return;
    }
  }
  walk();
  return count;
}

/** 保留多少提示数：难度 1/2/3 = 简单/中等/困难 */
function givenCount(size, difficulty) {
  if (size === 4) return difficulty === 1 ? 10 : difficulty === 2 ? 8 : 6;
  return difficulty === 1 ? 45 : difficulty === 2 ? 36 : 28;
}

function sudokuPuzzle(rng, grade, difficulty) {
  const size = grade <= 2 ? 4 : 9;
  const base = size === 4 ? 2 : 3;
  const full = new Array(size * size).fill(0);
  if (!fillBoard(full, size, base, rng)) return null;

  const grid = full.slice();
  const target = givenCount(size, difficulty);
  let kept = grid.length;
  for (const i of rng.shuffle(grid.map((_, k) => k))) {
    if (kept <= target) break;
    const old = grid[i];
    grid[i] = 0;
    if (countSolutions(grid, size, base, 2) === 1) kept--;
    else grid[i] = old;
  }

  const lines = [];
  for (let row = 0; row < size; row++) {
    const cells = [];
    for (let col = 0; col < size; col++) cells.push(grid[row * size + col] || '·');
    lines.push(cells.join(' '));
  }
  const answer = [];
  for (let row = 0; row < size; row++) {
    answer.push(full.slice(row * size, (row + 1) * size).join(''));
  }
  return { stem: lines.join('\n'), answer: answer.join(' '), size };
}

export const SudokuGenerator = {
  type: 'SUDOKU',
  subject: Subject.MATH,
  minGrade: 1,
  maxGrade: 6,
  topic: '数独',

  make(ctx) {
    const p = sudokuPuzzle(ctx.rng, ctx.grade, ctx.difficulty ?? 2);
    if (!p) return null;
    const name = p.size === 4 ? '四宫格' : '九宫格';
    return [`${name}数独：在空格里填数，每行、每列、每个小宫里的数字都不能重复。\n${p.stem}`, p.answer];
  },
};

// ------------------------------------------------------------------ 24 点（多答案）

/**
 * 递归合并法枚举表达式：每一步任取两个数做 + － × ÷，直到剩一个。
 * 找到 limit 种就停，表达式字符串去重；除法按浮点、误差 1e-6 内算对。
 */
function solveExpressions(nums, limit) {
  const found = [];
  function norm(e) {
    return e.startsWith('(') && e.endsWith(')') ? e.slice(1, -1) : e;
  }
  function walk(list) {
    if (found.length >= limit) return;
    if (list.length === 1) {
      if (Math.abs(list[0].v - 24) < 1e-6) {
        const e = norm(list[0].e);
        if (!found.includes(e)) found.push(e);
      }
      return;
    }
    for (let i = 0; i < list.length && found.length < limit; i++) {
      for (let j = i + 1; j < list.length && found.length < limit; j++) {
        const a = list[i];
        const b = list[j];
        const rest = list.filter((_, k) => k !== i && k !== j);
        const tries = [
          [a.v + b.v, `(${a.e}＋${b.e})`],
          [a.v - b.v, `(${a.e}－${b.e})`],
          [b.v - a.v, `(${b.e}－${a.e})`],
          [a.v * b.v, `(${a.e}×${b.e})`],
        ];
        if (Math.abs(b.v) > 1e-9) tries.push([a.v / b.v, `(${a.e}÷${b.e})`]);
        if (Math.abs(a.v) > 1e-9) tries.push([b.v / a.v, `(${b.e}÷${a.e})`]);
        for (const [v, e] of tries) {
          walk([...rest, { v, e }]);
          if (found.length >= limit) return;
        }
      }
    }
  }
  walk(nums.map((v) => ({ v, e: String(v) })));
  return found;
}

export const Game24Generator = {
  type: 'GAME24',
  subject: Subject.MATH,
  minGrade: 2,
  maxGrade: 6,
  topic: '凑 24 · 多解法',

  make(ctx) {
    const rng = ctx.rng;
    const maxN = ctx.grade <= 3 ? 9 : 13;
    for (let t = 0; t < 40; t++) {
      const nums = [r(rng, 1, maxN), r(rng, 1, maxN), r(rng, 1, maxN), r(rng, 1, maxN)];
      const sols = solveExpressions(nums, 3);
      if (sols.length < 3) continue;
      const stem = `用 ${nums.join('、')} 各一次，写出 3 种算出 24 的方法：\n① ＿＿＿＿＿＿　② ＿＿＿＿＿＿　③ ＿＿＿＿＿＿`;
      return [stem, sols.join('｜')];
    }
    return null;
  },
};

// ------------------------------------------------------------------ 动脑筋（题库型）

/** 题库还没读到时的兜底：只放答案唯一、能说清的推理题 */
const FALLBACK_RIDDLES = [
  { q: '小明比小红高，小红比小刚高，谁最高？', a: '小明' },
  { q: '一队小朋友，小丽前面 4 人、后面 5 人，这队一共几人？', a: '10 人' },
  { q: '把一根木头锯成 3 段，要锯几次？', a: '2 次' },
  { q: '今天是星期三，再过 3 天是星期几？', a: '星期六' },
  { q: '一根绳子对折两次，展开前有几层？', a: '4 层' },
  { q: '3 点整，时针和分针成什么角？', a: '直角' },
  { q: '正方形有几条对称轴？', a: '4 条' },
  { q: '妈妈买了 4 个苹果，吃了 1 个，又买 2 个，现在有几个？', a: '5 个' },
  { q: '盒子里有 3 个红球、2 个蓝球，闭眼至少摸几个才能保证有 2 个同色？', a: '3 个' },
  { q: '小红排队，从前数第 3、从后数第 4，一共几人？', a: '6 人' },
  { q: '一个数加上 8 等于 15，这个数是多少？', a: '7' },
  { q: '一年里哪个月都有 28 天？', a: '每个月' },
];

function riddlePool() {
  const list = DATA.content?.riddles;
  return Array.isArray(list) && list.length ? list : FALLBACK_RIDDLES;
}

export const RiddleGenerator = {
  type: 'RIDDLE',
  subject: Subject.CHINESE,
  minGrade: 1,
  maxGrade: 6,
  topic: '动脑筋',

  generate(ctx) {
    const pool = riddlePool();
    const out = [];
    for (const item of ctx.rng.shuffle(pool)) {
      if (out.length >= ctx.count) break;
      const stem = `【动脑筋】${item.q}（　　）`;
      const answer = String(item.a ?? '').trim();
      if (!stem || !answer) continue;
      out.push({ stem, answer });
    }
    return out;
  },
};

export const generators = [SudokuGenerator, Game24Generator, RiddleGenerator];

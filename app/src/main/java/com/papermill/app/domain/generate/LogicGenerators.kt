package com.papermill.app.domain.generate

import com.papermill.app.domain.content.ThinkingBank
import java.util.Random

/**
 * 思维类题型 —— 与 web/js/gen/logic.js 一一对应。
 *
 * SUDOKU：4×4 / 9×9，挖空后回溯校验唯一解；
 * GAME24：4 个数凑 24，枚举 3 种不同算法（多答案，不按唯一答案判错）；
 * RIDDLE：自编逻辑脑筋急转弯，答案唯一且能说清。
 *
 * 洗牌自己写 Fisher–Yates（和网页 Rng.shuffle 调用顺序一致），
 * 不用 List.shuffled() —— 那个内部走的随机序列不同，同 seed 两端会出不同卷。
 */

private fun r(rng: Random, from: Int, to: Int): Int =
    if (to <= from) from else from + rng.nextInt(to - from + 1)

private fun <T> shuf(list: List<T>, rng: Random): List<T> {
    val out = list.toMutableList()
    for (i in out.size - 1 downTo 1) {
        val j = r(rng, 0, i)
        val t = out[i]; out[i] = out[j]; out[j] = t
    }
    return out
}

// ------------------------------------------------------------------ 数独

private fun sudokuCandidates(grid: IntArray, idx: Int, size: Int, base: Int): List<Int> {
    val used = HashSet<Int>()
    val row = idx / size
    val col = idx % size
    for (j in 0 until size) used.add(grid[row * size + j])
    for (i in 0 until size) used.add(grid[i * size + col])
    val br = (row / base) * base
    val bc = (col / base) * base
    for (i in br until br + base) for (j in bc until bc + base) used.add(grid[i * size + j])
    return (1..size).filterNot { used.contains(it) }
}

private fun fillBoard(grid: IntArray, size: Int, base: Int, rng: Random): Boolean {
    var best = -1
    var bestCand: List<Int>? = null
    for (i in grid.indices) {
        if (grid[i] != 0) continue
        val c = sudokuCandidates(grid, i, size, base)
        if (c.isEmpty()) return false
        if (bestCand == null || c.size < bestCand!!.size) {
            best = i; bestCand = c
            if (c.size == 1) break
        }
    }
    if (best < 0) return true
    for (v in shuf(bestCand!!, rng)) {
        grid[best] = v
        if (fillBoard(grid, size, base, rng)) return true
        grid[best] = 0
    }
    return false
}

private fun countSolutions(grid: IntArray, size: Int, base: Int, limit: Int): Int {
    var count = 0
    val p = grid.copyOf()
    fun walk() {
        if (count >= limit) return
        var best = -1
        var bestCand: List<Int>? = null
        for (i in p.indices) {
            if (p[i] != 0) continue
            val c = sudokuCandidates(p, i, size, base)
            if (c.isEmpty()) return
            if (bestCand == null || c.size < bestCand!!.size) {
                best = i; bestCand = c
                if (c.size == 1) break
            }
        }
        if (best < 0) { count++; return }
        for (v in bestCand!!) {
            p[best] = v
            walk()
            p[best] = 0
            if (count >= limit) return
        }
    }
    walk()
    return count
}

private fun givenCount(size: Int, difficulty: Int): Int = when (difficulty) {
    1 -> if (size == 4) 10 else 45
    3 -> if (size == 4) 6 else 28
    else -> if (size == 4) 8 else 36
}

private class SudokuPuzzle(val stem: String, val answer: String, val size: Int)

private fun sudokuPuzzle(rng: Random, grade: Int, difficulty: Int): SudokuPuzzle? {
    val size = if (grade <= 2) 4 else 9
    val base = if (size == 4) 2 else 3
    val full = IntArray(size * size)
    if (!fillBoard(full, size, base, rng)) return null

    val grid = full.copyOf()
    val target = givenCount(size, difficulty)
    var kept = grid.size
    for (i in shuf(grid.indices.toList(), rng)) {
        if (kept <= target) break
        val old = grid[i]
        grid[i] = 0
        if (countSolutions(grid, size, base, 2) == 1) kept-- else grid[i] = old
    }

    val lines = ArrayList<String>()
    for (row in 0 until size) {
        val cells = ArrayList<String>()
        for (col in 0 until size) cells.add(if (grid[row * size + col] == 0) "·" else grid[row * size + col].toString())
        lines.add(cells.joinToString(" "))
    }
    val answer = ArrayList<String>()
    for (row in 0 until size) {
        answer.add((row * size until (row + 1) * size).joinToString("") { full[it].toString() })
    }
    return SudokuPuzzle(lines.joinToString("\n"), answer.joinToString(" "), size)
}

object SudokuGenerator : BaseGenerator() {
    override val type = QuestionType.SUDOKU
    override val subject = Subject.MATH
    override val minGrade = 1
    override val maxGrade = 6
    override val topic = "数独"

    override fun make(ctx: GenContext): Pair<String, String> {
        val p = sudokuPuzzle(ctx.rng, ctx.grade, ctx.difficulty) ?: return "" to ""
        val name = if (p.size == 4) "四宫格" else "九宫格"
        return "${name}数独：在空格里填数，每行、每列、每个小宫里的数字都不能重复。\n${p.stem}" to p.answer
    }
}

// ------------------------------------------------------------------ 24 点（多答案）

private class Expr(val v: Double, val e: String)

/** 找到 limit 种就停；表达式字符串去重，除法按浮点误差 1e-6 判等 */
private fun solveExpressions(nums: List<Int>, limit: Int): List<String> {
    val found = ArrayList<String>()
    fun norm(e: String) = if (e.startsWith("(") && e.endsWith(")")) e.substring(1, e.length - 1) else e
    fun walk(list: List<Expr>) {
        if (found.size >= limit) return
        if (list.size == 1) {
            if (kotlin.math.abs(list[0].v - 24.0) < 1e-6) {
                val e = norm(list[0].e)
                if (!found.contains(e)) found.add(e)
            }
            return
        }
        for (i in list.indices) {
            if (found.size >= limit) return
            for (j in i + 1 until list.size) {
                if (found.size >= limit) return
                val a = list[i]
                val b = list[j]
                val rest = list.filterIndexed { k, _ -> k != i && k != j }
                val tries = ArrayList<Pair<Double, String>>()
                tries.add(a.v + b.v to "(${a.e}＋${b.e})")
                tries.add(a.v - b.v to "(${a.e}－${b.e})")
                tries.add(b.v - a.v to "(${b.e}－${a.e})")
                tries.add(a.v * b.v to "(${a.e}×${b.e})")
                if (kotlin.math.abs(b.v) > 1e-9) tries.add(a.v / b.v to "(${a.e}÷${b.e})")
                if (kotlin.math.abs(a.v) > 1e-9) tries.add(b.v / a.v to "(${b.e}÷${a.e})")
                for ((v, e) in tries) {
                    walk(rest + Expr(v, e))
                    if (found.size >= limit) return
                }
            }
        }
    }
    walk(nums.map { Expr(it.toDouble(), it.toString()) })
    return found
}

object Game24Generator : BaseGenerator() {
    override val type = QuestionType.GAME24
    override val subject = Subject.MATH
    override val minGrade = 2
    override val maxGrade = 6
    override val topic = "凑 24 · 多解法"

    override fun make(ctx: GenContext): Pair<String, String> {
        val maxN = if (ctx.grade <= 3) 9 else 13
        repeat(40) {
            val nums = listOf(r(ctx.rng, 1, maxN), r(ctx.rng, 1, maxN), r(ctx.rng, 1, maxN), r(ctx.rng, 1, maxN))
            val sols = solveExpressions(nums, 3)
            if (sols.size >= 3) {
                val stem = "用 ${nums.joinToString("、")} 各一次，写出 3 种算出 24 的方法：\n" +
                    "① ＿＿＿＿＿＿　② ＿＿＿＿＿＿　③ ＿＿＿＿＿＿"
                return stem to sols.joinToString("｜")
            }
        }
        return "" to ""
    }
}

// ------------------------------------------------------------------ 动脑筋（题库型）

object RiddleGenerator : QuestionGenerator {
    override val type = QuestionType.RIDDLE
    override val subject = Subject.CHINESE
    override val minGrade = 1
    override val maxGrade = 6

    override fun generate(ctx: GenContext): List<GeneratedQuestion> {
        val out = ArrayList<GeneratedQuestion>(ctx.count)
        for (item in shuf(ThinkingBank.riddles, ctx.rng)) {
            if (out.size >= ctx.count) break
            val stem = "【动脑筋】${item.q}（　　）"
            val answer = item.a.trim()
            if (stem.isEmpty() || answer.isEmpty()) continue
            if (!ctx.blocked.add(stableHash(stem))) continue
            out.add(GeneratedQuestion(no = 0, type = type, stem = stem, answer = answer, topic = "动脑筋"))
        }
        return out
    }
}

package com.papermill.app.feature

import android.app.Activity
import android.content.Context
import android.graphics.Bitmap
import android.graphics.pdf.PdfRenderer
import android.os.Build
import android.os.ParcelFileDescriptor
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.asImageBitmap
import com.papermill.app.BuildConfig
import com.papermill.app.core.export.PdfExporter
import com.papermill.app.core.export.PdfSharer
import com.papermill.app.core.pdf.render.PaperAssembler
import com.papermill.app.core.pdf.render.PaperRenderer
import com.papermill.app.core.pdf.render.PdfPreviewRenderer
import com.papermill.app.core.pdf.render.PracticeRenderer
import com.papermill.app.core.pdf.render.ReferenceRenderer
import com.papermill.app.core.pdf.render.RenderedPdf
import com.papermill.app.core.print.PrintLauncher
import com.papermill.app.core.print.PrintServiceProbe
import com.papermill.app.core.store.AppSettings
import com.papermill.app.core.store.LocalStore
import com.papermill.app.core.store.MistakeItem
import com.papermill.app.core.store.SavedPaper
import com.papermill.app.core.store.SavedQuestion
import com.papermill.app.core.store.SessionState
import com.papermill.app.core.update.UpdateChecker
import com.papermill.app.domain.content.CurricUnit
import com.papermill.app.domain.content.CurriculumBank
import com.papermill.app.domain.content.ExamBank
import com.papermill.app.domain.content.ExamQuestion
import com.papermill.app.domain.content.RefBank
import com.papermill.app.domain.content.ScienceBank
import com.papermill.app.domain.content.TextbookCatalog
import com.papermill.app.domain.generate.AnswerMode
import com.papermill.app.domain.generate.BankQuestionSource
import com.papermill.app.domain.generate.CustomSheet
import com.papermill.app.domain.generate.Density
import com.papermill.app.domain.generate.ExamFamily
import com.papermill.app.domain.generate.MathPoint
import com.papermill.app.domain.generate.GenContext
import com.papermill.app.domain.generate.GeneratedPaper
import com.papermill.app.domain.generate.GeneratedQuestion
import com.papermill.app.domain.generate.GeneratedSection
import com.papermill.app.domain.generate.FooterSize
import com.papermill.app.domain.generate.GeneratorRegistry
import com.papermill.app.domain.generate.GradeProfiles
import com.papermill.app.domain.generate.LineGap
import com.papermill.app.domain.generate.PaperComposer
import com.papermill.app.domain.generate.PaperKind
import com.papermill.app.domain.generate.PaperSpec
import com.papermill.app.domain.generate.PageOrientation
import com.papermill.app.domain.generate.QuestionType
import com.papermill.app.domain.generate.Subject
import com.papermill.app.domain.generate.Term
import com.papermill.app.domain.generate.Tilt
import com.papermill.app.domain.generate.stableHash
import com.papermill.app.domain.profile.Gender
import com.papermill.app.domain.profile.Student
import com.papermill.app.domain.reference.PracticeSheet
import com.papermill.app.domain.reference.ReferenceSheet
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.Random
import kotlin.math.ceil
import kotlin.math.roundToInt

/** 用户自己选的本地 PDF（只读地活在 cacheDir 里，不打包、不上传） */
data class LocalPdf(
    val file: File,
    val name: String,
    val pages: Int,
    val preview: ImageBitmap?,
    /** 首页宽 > 高：打印框按横版 A4 匹配，否则会被驱动再转一次 */
    val landscape: Boolean,
)

enum class Screen { HOME, CREATE, PREVIEW, MISTAKES, HISTORY, HELP, REFERENCE, MORE, TEXTBOOK, LOCAL_PDF, STUDENTS }

/**
 * 底部 dock 的页签。
 *
 * v0.18.0 起把「显示文字」和「对应页面」收进枚举本身：
 * 原来 `Screens.kt` 里有一份 `TAB_ORDER`、`CommonUi.kt` 里又有一份 `DOCK_TABS`，
 * 两处硬编码靠一句注释「顺序必须一致」维持，一加页签就错位。
 * 现在唯一的事实来源是这里，加一个页签只改一处。
 *
 * 注意：[label] 会直接印在 dock 上，所以保持 2~3 个字，格子窄时也放得下。
 */
enum class NavTab(val label: String, val screen: Screen) {
    HOME("出卷", Screen.HOME),
    REFERENCE("打印纸", Screen.REFERENCE),
    MISTAKES("错题本", Screen.MISTAKES),
    HISTORY("试卷库", Screen.HISTORY),
    TEXTBOOK("课本", Screen.TEXTBOOK),
    MORE("更多", Screen.MORE),
}

/** 默认全部显示；用户可以在「更多 → tab 栏」里关掉用不上的 */
private val DEFAULT_DOCK_TABS: List<NavTab> = NavTab.entries.toList()

/** 所有「可以出现在 dock 里」的页面 */
private val ALL_TAB_SCREENS: Set<Screen> = NavTab.entries.map { it.screen }.toSet()

/**
 * 一次「批改记错题」的现场（v0.18.0）。
 *
 * 记的是**题目快照**而不是 paper 对象：从试卷库直接批改时不需要重新渲染 PDF，
 * 打开面板就是一张题号表，点几下就进错题本了。
 * 题目少的时候点格子，题目多的时候直接敲「3 7 12-15」，两条路都留着。
 */
data class GradingSession(
    val paperId: String,
    val title: String,
    val grade: Int,
    val subjectCode: String,
    val items: List<SavedQuestion>,
)

/** v0.31.0 工作台增强：一行常用设置（题型配比按枚举名存，读档时再还原）。 */
/** v0.32.0 学习报告：一次批改只留一行摘要，全对也留，避免只记错题导致正确率虚高 */
data class PracticeLog(
    val date: String,
    val total: Int,
    val wrong: Int,
    val grade: Int,
    val subject: String,
    val title: String,
)

/** v0.32.0 每日一练：只记日期与种子，卷子本身仍由同种子现场重出 */
data class DailyLog(
    val date: String,
    val seed: Long,
)

data class PaperPreset(
    val id: String,
    val name: String,
    val grade: Int,
    val subjectCodes: String,
    val counts: Map<String, Int>,
    val difficulty: Int,
    val tilt: String,
    val kind: String,
    val term: Int,
    val columns: Int,
    val targetPages: Int,
    val margin: Float,
    val bodySize: Float,
    val lineGap: String,
    val orientation: String,
    val createdAt: String,
)

data class PrintPreset(
    val id: String,
    val name: String,
    val values: Map<String, String>,
)

data class QuestionFeedback(
    val id: String,
    val no: Int,
    val reason: String,
    val note: String,
    val stem: String,
    val answer: String,
    val at: String,
)

private data class Built(
    val paper: GeneratedPaper,
    val pdf: RenderedPdf,
    val previews: List<ImageBitmap>,
    val savedId: String,
)

/** 一页正文大约能装的高度与单题高度，用于把「还差多少题」估算出来 */
private const val TYPICAL_CONTENT_H = 657f
private const val TYPICAL_CONTENT_H_LANDSCAPE = 410f
private const val TYPICAL_QUESTION_H = 20.5f

/** 一条答题横线占的高度：与 QuestionBlock 的 lineHeight × 1.55 对齐 */
private const val TYPICAL_ANSWER_LINE_H = 24.8f
private const val FILL_TARGET = 0.84f
/** 自动补题总量上限：想要更多由用户在预览页显式点「加 N 题」 */
private const val MAX_AUTO_EXTRA = 24

/** A/B 卷的标号。顺带决定了「生成张数」的最大值 */
private val COPY_LABELS = listOf("A 卷", "B 卷")

/**
 * B 卷相对 A 卷的种子偏移。
 *
 * 取一个质数，避免 seed 与 seed+1 这种相邻值在某些随机实现里抽出高度相似的题序；
 * 又不能用 0 —— 同种子会出完全一样的两张卷，A/B 卷就失去意义了。
 */
private const val COPY_SEED_STEP = 7919L

/** 导出图片的渲染倍率：A4 竖版 595×842pt × 2.2 ≈ 1309×1852px，放微信里看/打印都清楚 */
private const val EXPORT_IMAGE_SCALE = 2.2f

/**
 * 卷面排版口径的版本（v0.18.1）。
 *
 * 每次「改了默认样式、且老用户的旧设置必须跟着变」就 +1，并在 [AppState.applySettings]
 * 里写对应的迁移。只改字段默认值对老用户是无效的 —— 他磁盘上那份设置会被原样读回来。
 */
private const val LAYOUT_VERSION = 1

/**
 * 页签表的版本（v0.24.0）。
 *
 * 每加一个新页签就 +1：老存档里那串页签名是旧版本写的，里面新页签根本不存在，
 * 不补的话升级上来的用户永远看不到这个入口（[parseDockTabs] 里按版本补一次）。
 */
private const val DOCK_TABS_VERSION = 1

class AppState(private val rawContext: Context) {

    private val ctx = rawContext.applicationContext

    /**
     * 落盘用的后台协程域（v0.17.1）。
     *
     * 「记住上次看到哪儿」原来是在主线程直接写 JSON 文件：滚停 1.2 秒后整份
     * session 序列化 + 写盘，正好卡在手指刚离开屏幕、用户以为要响应的那一刻。
     * 一次写 1~2KB 看着不大，但 SharedPreferences 之外的文件写要过一遍
     * fsync，落在一帧里就是 8~20ms 的卡顿 —— 滑动时最容易被察觉。
     */
    private val ioScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /**
     * 开机就去读「上次停在哪儿」，而不是等界面挂起来再读。
     *
     * 踩过的坑：一开始在 `LaunchedEffect` 里异步复原（goTab 切页面）。可底部
     * 页签的 pager 有个「落页后校正」的监听，它拿初始的 settledPage=0（首页）
     * 往回对齐，把刚复原好的 REFERENCE 又拽回首页 —— 看起来就是「记忆没生效」。
     * 现在初始 screen 直接由这份 session 决定，pager 建出来第一帧就是对的。
     */
    private val bootSession: SessionState =
        runCatching { LocalStore.loadSession(ctx) }.getOrDefault(SessionState())

    var screen by mutableStateOf(bootScreen())

    var grade by mutableStateOf(3)
    var subject by mutableStateOf(Subject.MATH)
    var subjects by mutableStateOf(listOf(Subject.MATH))
    var counts by mutableStateOf<Map<QuestionType, Int>>(emptyMap())
    /**
     * 配比是否被用户手调锁定（v0.30.0）。true = 点倾向 / 卷型 / 换学生时不再整份重算，
     * 只剔掉新年级已经没有的题型。空配比或显式「恢复推荐配比」才解锁。
     */
    var countsLocked by mutableStateOf(false)

    var difficulty by mutableStateOf(2)
    /** 题型倾向：决定这份卷以哪类题为主 */
    var tilt by mutableStateOf(Tilt.BALANCED)
    /**
     * 卷型：全部 / 单元测试 / 期中测试 / 期末测试 / 练习题 / 拼音 / 复习题 /
     * 综合测试 / 竞赛 / 奥数 / 小升初（决定铺多宽、题量多大、优先挑哪类题）
     */
    var kind by mutableStateOf(PaperKind.ALL)
    var columns by mutableStateOf(2)
    var answerMode by mutableStateOf(AnswerMode.LAST_PAGE)
    var showNameRow by mutableStateOf(true)
    var titleOverride by mutableStateOf<String?>(null)
    /** v0.34.0 随机一张纸：ALL = 不限科目；其余是 Subject.name */
    var randomSubjectKey by mutableStateOf("ALL")
    var randomMode by mutableStateOf(false)
    private var lastRandomSeed = 0L
    var autoFillPage by mutableStateOf(true)
    /** 竖版 / 横版 A4，预览页可直接改并即时重排 */
    var orientation by mutableStateOf(PageOrientation.PORTRAIT)

    // ---------------- v0.17.0 卷面定制（都进 settings.json，下次开 App 还在） ----------------

    /** 标题与「共 N 题 满分 M 分」排一行：省下 17pt 卷头高度 */
    var headerOneLine by mutableStateOf(false)

    /**
     * 页脚模式：0 = 不写字（只印右侧时间与页码），1 = 自定义，2 = 不印。
     *
     * 为什么用三个状态而不是「留空 = 不印」：留空是「我懒得写」还是「我不要页脚」
     * 分不出来，而这两种意图的结果差 26pt 纸面高度。
     */
    var footerMode by mutableStateOf(0)
    var footerCustom by mutableStateOf("")

    /** 页脚右侧印生成时间 */
    var showCreatedAt by mutableStateOf(true)

    /** 页脚右侧印「第 N/M 页」（v0.18.1；第一页也有，页眉只有第 2 页起才有） */
    var showPageNo by mutableStateOf(true)

    /** 页脚高度档位：矮 / 标准 / 高，直接决定正文可用高度 */
    var footerSize by mutableStateOf(FooterSize.NORMAL)

    /**
     * 题间行距档位。
     *
     * v0.18.1 默认从「标准」改成「紧凑」：用户的原话是「行与行之间不要那么宽，
     * 再窄一点」。想要更松的自己往上选，别让所有人一起忍受宽行距。
     */
    var lineGap by mutableStateOf(LineGap.COMPACT)

    /**
     * 行距选「自定义」时用的具体 pt 值（v0.18.1）。
     *
     * 用户的原话是「行与行之间不要那么宽，再窄一点，或者后台可以自定义」——
     * 原来只有三档预设，而且**撑开算法会把题间距拉到 26~34pt**（为了填满纸），
     * 三档之间的差别被吃掉大半。现在自定义值同时作为撑开的上界，
     * 选了它就严格按这个间距排，不再偷偷拉开。
     */
    var lineGapCustom by mutableStateOf(8f)

    /**
     * 正文页数上限（v0.18.3）。0 = 不限制。
     *
     * 用户的原话是「可以选择试卷生成几页，这样的话题目可以根据试卷自动压缩
     * 显示的内容大小」。渲染器拿到的题量如果超出这个数，会二分缩小正文字号
     * 硬压进去（下限 0.72 倍）；压不进就老实多印一页，不印看不清的卷子。
     *
     * 只约束正文，答案页另算。
     */
    var targetPages by mutableStateOf(0)

    // ---------------- v0.22.0 排版自由度 ----------------

    /**
     * 纸边留白（pt）：12 极窄 / 20 窄 / 28 中 / 40 标准。
     *
     * 为什么它比「缩字号」更该先给用户：同样题量要少印一页，收窄页边距只损失四周空白，
     * 缩字号却直接损失可读性。所以「排版密度」预设里第一个动的就是它。
     */
    var margin by mutableStateOf(40f)

    /** 正文字号（pt）：9 / 10 / 11 / 12。大题标题与说明按固定比例跟随，不会比例失衡 */
    var bodySize by mutableStateOf(11f)

    /**
     * 当前这组「页边距 / 字号 / 行距」落在哪个密度档上。
     *
     * 只用于界面高亮：三个值分别存，用户单独微调任何一项都会自然落到「自定义」，
     * 不会出现「界面说紧凑、实际已经改了字号」的假开关。
     */
    val density: Density
        get() = Density.of(margin, bodySize, lineGap)

    /** 一键套用密度：三个数一起摆好，之后仍可单独改 */
    fun applyDensity(d: Density) {
        margin = d.margin
        bodySize = d.bodySize
        lineGap = d.lineGap
        saveSettings()
    }

    // ---------------- v0.23.0 知识点专项 ----------------

    /**
     * 选中的数学知识点（v0.23.0，照试卷库的「知识点导航」搬的 15 个）。
     *
     * 非空 = 这份卷子是专项卷：一个知识点一道大题、只考这一课，题型配比整块失效。
     * 为什么单独一个维度：常规卷是「按题型配比拼一张纸」，专项卷是「20 道全是它」，
     * 后者才是家长真会买的教辅形态（口算天天练、有余数除法专项）。
     */
    var points by mutableStateOf<List<MathPoint>>(emptyList())
        private set

    /** 专项卷里每个知识点出几题（网站的范围 5~50） */
    var pointCount by mutableStateOf(20)
        private set

    // ------------------------------------------------------------------
    // 真题库（v0.25.0）
    //
    // 跟「知识点专项」互斥：两种都是「把考什么锁死」，同时开着用户会以为有一个没生效。
    // ------------------------------------------------------------------

    /** 开了就从真题库（下载的公开试卷切出来的题）抽题，不再现场生成 */
    var exam by mutableStateOf(false)
        private set

    /** 要哪几类题，勾几类就排几个大题（「其他题」默认不勾，见 ExamFamily.offByDefault） */
    var examFamilies by mutableStateOf(ExamFamily.defaults)
        private set

    /** 每类抽几道 */
    var examPer by mutableStateOf(5)
        private set

    /** 真题库读完了没有：没读完时卡片显示「正在读取」，按钮点不动 */
    var examBankReady by mutableStateOf(false)
        private set

    /**
     * 真题抽查（v0.27.0）：随机抽一批真题给家长过一眼。
     *
     * 为什么要这么个东西：题库是从 760 份 docx 里机器切出来的，答案靠正则对上，
     * 「题干和答案是一对」这件事没法百分百自动验证（v0.26.0 只能挡住格式不对的）。
     * 与其让用户某天在这张卷子上撞见一道错答案，不如给个入口让他一次看 20 道 ——
     * 看两眼就知道整体靠谱不靠谱。纯看的页面，不写回题库。
     */
    var examSample by mutableStateOf<List<ExamQuestion>>(emptyList())
        private set

    /** 抽查浮层开着没有 */
    var examSampleOpen by mutableStateOf(false)
        private set

    /** 抽查范围：勾着的科目；一个都没勾就退回来用当前科目 */
    private fun examSamplePool(): List<ExamQuestion> {
        val codes = (if (subjects.isEmpty()) listOf(subject) else subjects).map { it.code }.toSet()
        return ExamBank.items.filter { it.grade == grade && it.subject in codes }
    }

    fun openExamSample() {
        examSample = examSamplePool().shuffled().take(20)
        examSampleOpen = true
    }

    /** 「换一批」：同一个池再洗一次，不关浮层 */
    fun shuffleExamSample() {
        examSample = examSamplePool().shuffled().take(20)
    }

    fun closeExamSample() {
        examSampleOpen = false
        examSample = emptyList()
    }

    fun chooseExam(on: Boolean) {
        exam = on
        // 开真题就把知识点清掉；关掉则完全恢复成按题型配比
        if (on) points = emptyList()
        titleOverride = null
        previewSeed = System.currentTimeMillis()
        saveSettings()
    }

    fun toggleExamFamily(f: ExamFamily) {
        val set = examFamilies.toMutableSet()
        if (!set.add(f)) set.remove(f)
        // 按固定顺序存，卷面大题顺序就不受点击先后影响
        examFamilies = ExamFamily.entries.filter { it in set }
        if (examFamilies.isEmpty()) examFamilies = ExamFamily.defaults
        previewSeed = System.currentTimeMillis()
        saveSettings()
    }

    fun chooseExamPer(n: Int) {
        examPer = n.coerceIn(1, 30)
        previewSeed = System.currentTimeMillis()
        saveSettings()
    }

    fun choosePointCount(n: Int) {
        pointCount = n.coerceIn(5, 50)
        titleOverride = null
        previewSeed = System.currentTimeMillis()
        saveSettings()
    }

    /**
     * 勾 / 取消一个知识点。
     *
     * 顺手做三件事：科目切到数学（知识点全是数学的，勾着英语点它会出一张
     * 一道数学题都没有的「专项卷」）、年级跟着知识点走（点「表内乘法」而卷头
     * 还写着三年级，家长会以为点错了）、标题立刻换成知识点名。
     */
    fun togglePoint(p: MathPoint) {
        val set = points.toMutableSet()
        if (!set.remove(p)) set.add(p)
        // 按枚举顺序存：界面与卷面顺序就永远一致，不受点击先后影响
        points = MathPoint.values().filter { it in set }
        if (points.isNotEmpty()) {
            subjects = listOf(Subject.MATH)
            subject = Subject.MATH
            grade = points.maxOf { it.grade }
            normalizeTilt()
            normalizeKind()
        }
        clearUnitFilter()
        titleOverride = null
        previewSeed = System.currentTimeMillis()
        saveSettings()
    }

    fun clearPoints() {
        points = emptyList()
        titleOverride = null
        previewSeed = System.currentTimeMillis()
        saveSettings()
    }

    // ---------------- v0.19.0 学生档案 / 学期 / 自编题 ----------------

    /**
     * 学生档案。点名字 = 年级 + 学期 + 科目一次就位，直接出卷。
     *
     * 数据只在本机 `students.json`，不联网、不上传；只收姓名 / 年级 / 学期 / 性别 / 科目。
     */
    var students by mutableStateOf(emptyList<Student>())
        private set
    var activeStudentId by mutableStateOf("")
    /** 学期：0 全学年 / 1 上册 / 2 下册。只影响真带学期数据的资源（课标题库 / 课本目录） */
    var term by mutableStateOf(Term.FIRST)
    /** 自编题：用户自己写的题，按学生归属 */
    var customSheets by mutableStateOf(emptyList<CustomSheet>())
        private set

    val activeStudent: Student? get() = students.firstOrNull { it.id == activeStudentId }

    /** 当前学生能用的自编题：共用（studentId 空）+ 他自己的 */
    val visibleCustomSheets: List<CustomSheet>
        get() = customSheets.filter { it.studentId.isEmpty() || it.studentId == activeStudentId }

    /** 自编题一共会印几道（去重 + 去无效行之后） */
    val customQuestionCount: Int get() = visibleCustomSheets.sumOf { CustomSheet.validCount(it) }

    /** 页脚最终要印的文字：null 走默认，"" 表示不印 */
    private fun footerTextForSpec(): String? = when (footerMode) {
        1 -> footerCustom.trim()
        2 -> ""
        else -> null
    }

    var paper by mutableStateOf<GeneratedPaper?>(null)
    var pdf by mutableStateOf<RenderedPdf?>(null)
    var previews by mutableStateOf<List<ImageBitmap>>(emptyList())
    var savedPaperId by mutableStateOf("")

    /**
     * 一次出几张：1 张普通卷，2 张出 A / B 卷。
     *
     * A/B 卷的用法是防抄：同桌拿到的是同一套结构、不同的题目。
     * 所以 B 卷**沿用 A 卷补满后的题量**，只换种子 —— 两张卷的大题结构、每大题题数
     * 完全一致，批改时对得上号；如果让 B 卷自己再补一轮，很可能补出不同题数，
     * 反而变成两份不同的卷子。
     */
    var copies by mutableStateOf(1)

    /** 这一批生成的卷（通常 1 张，A/B 卷时 2 张），供预览页在 A / B 之间切换 */
    private var batchBuilt by mutableStateOf<List<Built>>(emptyList())

    /** 当前预览的是批里的第几张 */
    var activeCopy by mutableStateOf(0)
        private set

    /** 这一批共几张（A/B 卷 = 2）；预览页据此决定要不要显示 A/B 切换 */
    val batchSize: Int get() = batchBuilt.size

    /** 当前卷的标号（「A 卷」/「B 卷」），单张卷返回空串 */
    val copyLabel: String get() = if (batchBuilt.size <= 1) "" else COPY_LABELS.getOrElse(activeCopy) { "" }

    fun selectCopy(index: Int) {
        if (index !in batchBuilt.indices || index == activeCopy) return
        activeCopy = index
        applyBuilt(batchBuilt[index], clearBatch = false)
        previewPage = 0
        toast = "${copyLabel}：共 ${batchBuilt[index].pdf.pageCount} 页"
    }
    var wrongNumbers by mutableStateOf<Set<Int>>(emptySet())
    var showQuestionList by mutableStateOf(false)

    /**
     * 题目清单的「批量删题」模式（v0.18.3）。
     *
     * 为什么单开一个模式而不是复用错题勾选：那个 checkbox 是「这道做错了」，
     * 勾完是点「加入错题本」；如果同一套勾选还能一键删除，家长勾好错题、
     * 手滑点到旁边的删除，半张卷子就没了。两个动作共用一份选择，迟早出事。
     */
    var batchSelect by mutableStateOf(false)
        private set

    /** 批量删题模式下已选中的题号 */
    var selectedNos by mutableStateOf<Set<Int>>(emptySet())
        private set

    fun enterBatchSelect() {
        batchSelect = true
        selectedNos = emptySet()
    }

    fun exitBatchSelect() {
        batchSelect = false
        selectedNos = emptySet()
    }

    fun toggleSelect(no: Int) {
        selectedNos = if (no in selectedNos) selectedNos - no else selectedNos + no
    }

    fun selectAllQuestions() {
        selectedNos = paper?.questions?.map { it.no }?.toSet() ?: emptySet()
    }

    fun clearSelection() {
        selectedNos = emptySet()
    }

    /**
     * 按题号表达式选中，如「3 7 12-15」。
     *
     * 复用判分面板那套解析口径：空格/逗号/顿号分隔，`-~～` 都算区间。
     * 题多的卷子（60 道口算）逐格点太累，敲一串数字快得多。
     *
     * @return 实际命中的题数（用户敲了卷里没有的题号时不吭声，只按命中的算）
     */
    fun selectByExpr(raw: String): Int {
        val valid = paper?.questions?.map { it.no }?.toSet() ?: emptySet()
        val hit = parseNumberList(raw, valid)
        if (hit.isEmpty()) {
            // 敲了卷里没有的号：不静默 —— 用户会以为输入框坏了
            toast = "这些题号不在卷里（卷子共 ${valid.size} 题）"
            return 0
        }
        selectedNos = selectedNos + hit
        toast = "已选中 ${selectedNos.size} 题"
        return hit.size
    }

    /**
     * 「加一题」选题型的面板开没开（v0.18.2）。
     *
     * 放在 state 里而不是 Composable 的 remember：面板挂在预览页的 LazyColumn 内部，
     * 滚出屏幕那段 item 会整块销毁，remember 里的 true 跟着没了 ——
     * 用户滚一下面板就自己关掉。
     */
    var addingQuestion by mutableStateOf(false)
    var isReference by mutableStateOf(false)

    // 预览页改成「一次只看一页」，不再把 3 页 A4 竖着铺满整个屏幕
    var previewPage by mutableStateOf(0)
    // 参数页默认只露题量；卷面细节收进折叠区，避免一屏塞 6 组开关
    var showAdvanced by mutableStateOf(false)
    var showAllTypes by mutableStateOf(false)
    /** v0.6.0 组合面板的题型搜索词 */
    var typeQuery by mutableStateOf("")
    /** 预览页「自定义加题」一次加几道，用户可调 */
    var extraAddCount by mutableStateOf(5)

    var livePreview by mutableStateOf<ImageBitmap?>(null)
    var liveFillPercent by mutableStateOf(0)
    /** 实时预览里「自动补满」额外加了多少题（0 = 没补或没开） */
    var liveAutoExtra by mutableStateOf(0)
    /** 实时预览的真实正文页数 */
    var livePages by mutableStateOf(0)
    var previewSeed by mutableStateOf(daySeed())

    var busy by mutableStateOf(false)
    var toast by mutableStateOf("")

    /** 进预览页之前在哪：返回键要回到「上一页」，不是一律回首页 */
    var previewOrigin by mutableStateOf(Screen.HOME)

    /** 返回键二段式退出：第一次只提示，2 秒内再按才真的退到桌面 */
    var exitArmed by mutableStateOf(false)

    var savedPapers by mutableStateOf(emptyList<SavedPaper>())
    var mistakes by mutableStateOf(emptyList<MistakeItem>())
    var masteryFilter by mutableStateOf("ALL")

    var updateInfo by mutableStateOf("")
    var updateRelease by mutableStateOf<UpdateChecker.Release?>(null)

    /** 正在下新 APK（进度见 [updatePercent]，0~100） */
    var updateDownloading by mutableStateOf(false)
    var updatePercent by mutableStateOf(0)

    /** 已经下好、等着装的安装包。留在内存里：用户被弹去「安装未知应用」授权页
     *  再回来时，不用重新下 3MB。 */
    var updateSavedApk by mutableStateOf<File?>(null)

    /** 底部 tab 栏用玻璃半透明（默认关：不透明实底，透出的卡片文字会干扰阅读） */
    var dockGlass by mutableStateOf(false)
        private set

    // ---------------- v0.18.0 底部 tab 栏可自定义 ----------------

    /**
     * dock 上显示哪几个页签，顺序即顺序。
     *
     * 为什么连顺序也存：页签数量一多，常用的那个总在最右边很难受；
     * 存成一串名字后，将来做「长按拖动排序」只是改这个列表，不用再动存储格式。
     */
    var dockTabs by mutableStateOf(DEFAULT_DOCK_TABS)
        private set

    // ---------------- v0.31.0 工作台增强 ----------------

    var presets by mutableStateOf(emptyList<PaperPreset>())
        private set
    var printPresets by mutableStateOf(emptyList<PrintPreset>())
        private set
    var feedback by mutableStateOf(emptyList<QuestionFeedback>())
        private set
    var bankPackName by mutableStateOf("")
        private set
    var bankPackCount by mutableStateOf(0)
        private set
    /** v0.32.0：导入前先停在这里让用户看清来源 / 条数 / 校验值 */
    var pendingBankPack by mutableStateOf<Pair<String, ExamBank.PackInfo>?>(null)
        private set
    /** 最近一次换一题的前后对照；只留一条，够用且不占地方 */
    var lastReroll by mutableStateOf<Pair<GeneratedQuestion, GeneratedQuestion>?>(null)
        private set

    /** v0.32.0：批改摘要，喂「学习报告」；存在 workbenchJson 里，跟着完整设置包一起迁移 */
    var practiceLog by mutableStateOf(emptyList<PracticeLog>())
        private set
    var dailyLog by mutableStateOf(emptyList<DailyLog>())
        private set

    /** 生成复习卷时只从这一个 1/3/7 天桶里取题；null = 不过滤 */
    private var reviewBucket by mutableStateOf<String?>(null)

    /** 打开一个页签；它被隐藏时退到「更多」，不会白屏 */
    fun isTabScreen(s: Screen): Boolean = dockTabs.any { it.screen == s }

    /**
     * 开 / 关某个页签。
     *
     * 三条护栏，缺一条都会出现「进不去也回不来」的死界面：
     * ① 「更多」不能关 —— 它是这套开关自己的入口，关掉就再也打不开了；
     * ② 至少留两个 —— 只剩一个时 pager 的滑动、胶囊动画都没有意义；
     * ③ 正停留在被关掉的那一页时，先退回「更多」再关，否则当前页会从 pager 里消失。
     */
    fun toggleDockTab(tab: NavTab): String? {
        if (tab == NavTab.MORE) return "「更多」是设置入口，不能隐藏"
        val on = tab in dockTabs
        if (on && dockTabs.size <= 2) return "至少保留两个页签"
        // 加回来时按枚举顺序插回原位：「更多」永远在最后，
        // 否则关掉再打开的那一格会跑到「更多」右边，看着像被挤出去了
        dockTabs = if (on) dockTabs - tab else (dockTabs + tab).sortedBy { it.ordinal }
        if (on && screen == tab.screen) screen = Screen.MORE
        saveSettings()
        return null
    }

    // ---------------- v0.18.0 批改记错题 ----------------

    /** 非 null = 批改面板正开着 */
    var grading by mutableStateOf<GradingSession?>(null)

    /** 从预览页当前这张卷开始批改 */
    fun startGrading() {
        val gp = paper ?: run { toast = "还没有生成卷子"; return }
        grading = GradingSession(
            paperId = savedPaperId,
            title = gp.spec.title,
            grade = gp.spec.grade,
            subjectCode = gp.spec.subject.code,
            items = gp.questions.map {
                SavedQuestion(it.no, it.stem, it.answer, it.type.name, it.topic)
            },
        )
    }

    /** 从试卷库的历史卷开始批改：不重新排版，直接用题目快照 */
    fun startGrading(saved: SavedPaper) {
        grading = GradingSession(
            paperId = saved.id,
            title = saved.title,
            grade = saved.grade,
            subjectCode = saved.subject,
            items = saved.questions,
        )
    }

    fun finishGrading(numbers: Set<Int>) {
        val g = grading ?: return
        if (numbers.isEmpty()) {
            toast = "没有勾任何题"
            return
        }
        val added = LocalStore.addMistakesForPaper(
            ctx, g.grade, g.subjectCode, g.paperId, g.items, numbers,
        )
        grading = null
        refreshLists()
        toast = if (added == numbers.size) {
            "已加入错题本：${added} 道"
        } else {
            "已加入 ${added} 道，另外 ${numbers.size - added} 道之前错过（已重置为待练）"
        }
    }

    /**
     * 按单元出卷时的知识点白名单（空 = 不限制）。
     *
     * 从「课本」页点某个单元的「出卷」进来时会填上，
     * 用户一旦改年级 / 改科目 / 从首页重新出卷就必须清掉 ——
     * 否则会出现「换了科目，出来的还是上个单元那几道题」这种鬼故事。
     */
    var unitTopicIds by mutableStateOf<Set<String>>(emptySet())
        private set
    var unitTitle by mutableStateOf("")
        private set

    fun clearUnitFilter() {
        if (unitTopicIds.isEmpty() && unitTitle.isEmpty()) return
        unitTopicIds = emptySet()
        unitTitle = ""
        titleOverride = null
    }

    fun updateDockGlass(on: Boolean) {
        if (dockGlass == on) return
        dockGlass = on
        saveSettings()
    }

    /**
     * 把「dock 玻璃 + 卷面定制」一起落盘。
     *
     * v0.17.0 之前这里每次只存 dockGlass，于是 `AppSettings(showNameRow = ...)` 这种
     * 半新半旧的对象会把别的字段冲回默认值 —— 用户改了页脚，顺手切一下 dock 玻璃，
     * 页脚就悄悄变回去了。所以所有写入统一走这一个出口。
     */
    private fun stringMapJson(map: Map<String, String>): JSONObject = JSONObject().apply {
        map.forEach { put(it.key, it.value) }
    }

    private fun intMapJson(map: Map<String, Int>): JSONObject = JSONObject().apply {
        map.forEach { put(it.key, it.value) }
    }

    private fun jsonToStringMap(o: JSONObject?): Map<String, String> {
        if (o == null) return emptyMap()
        val out = LinkedHashMap<String, String>()
        o.keys().forEach { out[it] = o.optString(it, "") }
        return out
    }

    private fun jsonToIntMap(o: JSONObject?): Map<String, Int> {
        if (o == null) return emptyMap()
        val out = LinkedHashMap<String, Int>()
        o.keys().forEach { out[it] = o.optInt(it, 0) }
        return out
    }

    /** v0.31.0：工作台三张小清单塞一份 JSON，读坏了只丢清单，不动主设置。 */
    private fun serializeWorkbench(): String = JSONObject().apply {
        put("presets", JSONArray().apply {
            presets.forEach { p ->
                put(JSONObject()
                    .put("id", p.id).put("name", p.name).put("grade", p.grade)
                    .put("subjectCodes", p.subjectCodes).put("counts", intMapJson(p.counts))
                    .put("difficulty", p.difficulty).put("tilt", p.tilt).put("kind", p.kind)
                    .put("term", p.term).put("columns", p.columns).put("targetPages", p.targetPages)
                    .put("margin", p.margin.toDouble()).put("bodySize", p.bodySize.toDouble())
                    .put("lineGap", p.lineGap).put("orientation", p.orientation)
                    .put("createdAt", p.createdAt))
            }
        })
        put("printPresets", JSONArray().apply {
            printPresets.forEach { p ->
                put(JSONObject().put("id", p.id).put("name", p.name).put("values", stringMapJson(p.values)))
            }
        })
        put("feedback", JSONArray().apply {
            feedback.forEach { f ->
                put(JSONObject()
                    .put("id", f.id).put("no", f.no).put("reason", f.reason).put("note", f.note)
                    .put("stem", f.stem).put("answer", f.answer).put("at", f.at))
            }
        })
        put("bankPackName", bankPackName)
        put("bankPackCount", bankPackCount)
        put("practiceLog", JSONArray().apply {
            practiceLog.forEach { l ->
                put(JSONObject()
                    .put("date", l.date).put("total", l.total).put("wrong", l.wrong)
                    .put("grade", l.grade).put("subject", l.subject).put("title", l.title))
            }
        })
        put("dailyLog", JSONArray().apply {
            dailyLog.forEach { d -> put(JSONObject().put("date", d.date).put("seed", d.seed)) }
        })
    }.toString()

    private fun applyWorkbench(raw: String) {
        if (raw.isBlank()) return
        runCatching {
            val o = JSONObject(raw)
            val ps = ArrayList<PaperPreset>()
            o.optJSONArray("presets")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val x = arr.optJSONObject(i) ?: continue
                    ps.add(PaperPreset(
                        id = x.optString("id"), name = x.optString("name"),
                        grade = x.optInt("grade", 3).coerceIn(0, 9),
                        subjectCodes = x.optString("subjectCodes", "MATH"),
                        counts = jsonToIntMap(x.optJSONObject("counts")),
                        difficulty = x.optInt("difficulty", 2).coerceIn(1, 3),
                        tilt = x.optString("tilt", Tilt.BALANCED.name),
                        kind = x.optString("kind", PaperKind.ALL.name),
                        term = x.optInt("term", 1).coerceIn(0, 2),
                        columns = x.optInt("columns", 2).coerceIn(1, 4),
                        targetPages = x.optInt("targetPages", 0).coerceIn(0, 8),
                        margin = x.optDouble("margin", 40.0).toFloat(),
                        bodySize = x.optDouble("bodySize", 11.0).toFloat(),
                        lineGap = x.optString("lineGap", LineGap.COMPACT.name),
                        orientation = x.optString("orientation", PageOrientation.PORTRAIT.name),
                        createdAt = x.optString("createdAt", ""),
                    ))
                }
            }
            presets = ps.take(12)

            val prs = ArrayList<PrintPreset>()
            o.optJSONArray("printPresets")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val x = arr.optJSONObject(i) ?: continue
                    prs.add(PrintPreset(x.optString("id"), x.optString("name"), jsonToStringMap(x.optJSONObject("values"))))
                }
            }
            printPresets = prs.take(8)

            val fs = ArrayList<QuestionFeedback>()
            o.optJSONArray("feedback")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val x = arr.optJSONObject(i) ?: continue
                    fs.add(QuestionFeedback(
                        x.optString("id"), x.optInt("no"), x.optString("reason"), x.optString("note"),
                        x.optString("stem"), x.optString("answer"), x.optString("at"),
                    ))
                }
            }
            feedback = fs.take(200)
            bankPackName = o.optString("bankPackName", "")
            bankPackCount = o.optInt("bankPackCount", 0)
            val logs = ArrayList<PracticeLog>()
            o.optJSONArray("practiceLog")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val x = arr.optJSONObject(i) ?: continue
                    logs.add(PracticeLog(
                        date = x.optString("date"),
                        total = x.optInt("total"),
                        wrong = x.optInt("wrong"),
                        grade = x.optInt("grade", 3),
                        subject = x.optString("subject", "MATH"),
                        title = x.optString("title", ""),
                    ))
                }
            }
            practiceLog = logs.take(200)
            val days = ArrayList<DailyLog>()
            o.optJSONArray("dailyLog")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val x = arr.optJSONObject(i) ?: continue
                    days.add(DailyLog(x.optString("date"), x.optLong("seed")))
                }
            }
            dailyLog = days.take(60)
        }
    }

    fun saveSettings() {
        runCatching {
            LocalStore.saveSettings(
                ctx,
                AppSettings(
                    dockGlass = dockGlass,
                    showNameRow = showNameRow,
                    headerOneLine = headerOneLine,
                    footerMode = footerMode,
                    footerCustom = footerCustom,
                    showCreatedAt = showCreatedAt,
                    lineGap = lineGap.name,
                    lineGapCustom = lineGapCustom,
                    showPageNo = showPageNo,
                    footerSize = footerSize.name,
                    dockTabs = dockTabs.joinToString(",") { it.name },
                    dockTabsVersion = DOCK_TABS_VERSION,
                    targetPages = targetPages,
                    margin = margin,
                    bodySize = bodySize,
                    points = points.joinToString(",") { it.name },
                    pointCount = pointCount,
                    exam = exam,
                    examFamilies = examFamilies.joinToString(",") { it.name },
                    examPer = examPer,
                    countsText = if (countsLocked) counts.entries.joinToString(",") { "${it.key.name}=${it.value}" } else "",
                    layoutVersion = LAYOUT_VERSION,
                    activeStudentId = activeStudentId,
                    term = term,
                    workbenchJson = serializeWorkbench(),
                ),
            )
        }
    }

    /** 启动时把设置读回来（v0.17.0 起卷面样式也在里面） */
    private fun applySettings(s: AppSettings) {
        dockGlass = s.dockGlass
        showNameRow = s.showNameRow
        headerOneLine = s.headerOneLine
        footerMode = s.footerMode.coerceIn(0, 2)
        footerCustom = s.footerCustom
        showCreatedAt = s.showCreatedAt
        lineGap = LineGap.of(s.lineGap)
        lineGapCustom = s.lineGapCustom.coerceIn(0f, 24f)
        showPageNo = s.showPageNo
        footerSize = FooterSize.of(s.footerSize)
        dockTabs = parseDockTabs(s.dockTabs, s.dockTabsVersion)
        targetPages = s.targetPages.coerceIn(0, 8)
        margin = s.margin.coerceIn(8f, 60f)
        bodySize = s.bodySize.coerceIn(8f, 14f)
        points = s.points.split(",").mapNotNull { MathPoint.of(it.trim()) }
        pointCount = s.pointCount.coerceIn(5, 50)
        exam = s.exam
        examFamilies = s.examFamilies.split(',').mapNotNull { ExamFamily.ofKey(it.trim()) }
            .ifEmpty { ExamFamily.defaults }
        examPer = s.examPer.coerceIn(1, 30)
        activeStudentId = s.activeStudentId
        term = s.term.coerceIn(0, 2)
        // v0.31.0：常用设置 / 打印预设 / 反馈 / 题库包名
        applyWorkbench(s.workbenchJson)
        // v0.30.0：冷启动恢复手调配比；只认当前年级真能出的题型
        if (s.countsText.isNotBlank()) {
            val ok = PaperComposer.defaultSpec(grade, subjects, tilt, kind).counts.keys
            val restored = LinkedHashMap<QuestionType, Int>()
            s.countsText.split(',').forEach { part ->
                val kv = part.split('=')
                if (kv.size != 2) return@forEach
                val t = runCatching { QuestionType.valueOf(kv[0].trim()) }.getOrNull() ?: return@forEach
                val n = kv[1].trim().toIntOrNull() ?: return@forEach
                if (t in ok && n in 1..100) restored[t] = n
            }
            if (restored.isNotEmpty()) { counts = restored; countsLocked = true }
        }

        // v0.18.1 一次性迁移：老版本行距默认 NORMAL，用户反馈「行与行之间太宽」。
        // 只改默认值不够 —— 磁盘上存的还是 NORMAL，升级后读回来照样宽。
        // 这里把「没自己动过、还是老默认值」的换成 COMPACT；
        // 选过 TIGHT / LOOSE / CUSTOM 的一律不动，那是用户明确的意图。
        if (s.layoutVersion < LAYOUT_VERSION) {
            if (LineGap.of(s.lineGap) == LineGap.NORMAL) lineGap = LineGap.COMPACT
            saveSettings()
        }
    }

    // ---------------------------------------------------------------- 学生档案

    /** 把档案里的年级 / 学期 / 科目搬到参数上（不动题型配比） */
    private fun applyProfile(s: Student) {
        // 勾着知识点时年级跟知识点走（v0.24.0）：学生档案是三年级、勾的却是六年级
        // 「圆的周长与面积」，按学生的年级把卷头印成三年级就说不通了 —— 题本身是六年级的。
        // 知识点的年级更具体，所以它优先；没勾知识点时才用学生档案的年级。
        grade = if (points.isNotEmpty()) points.maxOf { it.grade } else s.grade.coerceIn(0, 9)
        term = s.term.coerceIn(0, 2)
        subjects = s.subjects.filter { it.availableFor(grade) }.ifEmpty { listOf(Subject.MATH) }
        subject = subjects.first()
        normalizeTilt()
    }

    /**
     * 点学生名字：档案就位 + 直接出卷。
     *
     * 用户的原话是「点击名字自动选择对应的教学资源来生成卷子」，所以这里不只是切参数，
     * 还会立刻排一张新卷。**年级/科目真的变了才重算题量** —— 同一个人连点两下，
     * 题量不该被他上次的手动调整冲掉。
     */
    suspend fun useStudent(id: String) {
        val s = students.firstOrNull { it.id == id } ?: return
        val changed = grade != s.grade || subjects.toSet() != s.subjects.toSet() || term != s.term
        activeStudentId = id
        applyProfile(s)
        normalizeKind()
        titleOverride = null
        clearUnitFilter()
        if (changed || counts.isEmpty()) {
            recomputeCounts()
        }
        saveSettings()
        if (totalQuestions <= 0) {
            toast = "「${s.name}」的配置出不了题，去参数页挑一下题型"
            return
        }
        generate()
    }

    fun upsertStudent(s: Student) {
        val prev = students.firstOrNull { it.id == s.id }
        val exists = prev != null
        students = if (exists) students.map { if (it.id == s.id) s else it } else students + s
        LocalStore.saveStudents(ctx, students)
        // 新增第一个学生、或改的正好是当前学生：参数跟着变，省得再去点一次名字
        if (!exists || s.id == activeStudentId) {
            // 改了年级 / 科目要重算配比 —— 否则留着「初一物理」那套题型去出三年级的卷，
            // 那些题型在三年级根本不存在，会静默消失（纸上少一整道大题）
            val recollect = prev == null || prev.grade != s.grade ||
                prev.subjects.toSet() != s.subjects.toSet()
            activeStudentId = s.id
            applyProfile(s)
            normalizeKind()
            if (recollect) recomputeCounts()
        }
        saveSettings()
    }

    fun deleteStudent(id: String) {
        val name = students.firstOrNull { it.id == id }?.name.orEmpty()
        students = students.filterNot { it.id == id }
        // 学生没了，挂在他名下的自编题也没意义了 —— 留着只会在别的孩子卷上冒出来
        customSheets = customSheets.filterNot { it.studentId == id }
        LocalStore.saveStudents(ctx, students)
        LocalStore.saveCustomSheets(ctx, customSheets)
        if (activeStudentId == id) {
            activeStudentId = ""
            saveSettings()
        }
        toast = "已删除「$name」的档案"
    }

    /** 新建档案的空壳 id：时间戳 36 进制，够唯一又不重复 */
    fun newStudentId(): String = "s" + System.currentTimeMillis().toString(36)

    // ---------------------------------------------------------------- 自编题

    fun upsertCustomSheet(sheet: CustomSheet) {
        val exists = customSheets.any { it.id == sheet.id }
        customSheets = if (exists) {
            customSheets.map { if (it.id == sheet.id) sheet else it }
        } else customSheets + sheet
        LocalStore.saveCustomSheets(ctx, customSheets)
    }

    fun deleteCustomSheet(id: String) {
        customSheets = customSheets.filterNot { it.id == id }
        LocalStore.saveCustomSheets(ctx, customSheets)
    }

    fun newCustomId(): String = "c" + System.currentTimeMillis().toString(36)

    /**
     * 解析存下来的页签串。
     *
     * 三个必须兜住的情况：枚举改名（旧名字直接丢掉）、手改过文件（出现脏值）、
     * 全部解析失败或被清空（回落到默认全集，绝不留一个空 dock 让用户无路可走）。
     * 「更多」一定要在：它是这套开关的入口。
     */
    private fun parseDockTabs(raw: String, version: Int): List<NavTab> {
        val parsed = raw.split(',').mapNotNull { name ->
            NavTab.entries.firstOrNull { it.name == name.trim() }
        }.distinct().filter { it != NavTab.MORE }

        // 新增页签（v0.18 的课本、v0.24 的名卷、v0.26 起名卷已退场）时，老存档里
        // 那串名字是旧版本写的，光靠 parse 新页签永远不会出现 —— 升上来的用户会
        // 觉得「说好的新页面呢」。按版本号补一次：用户不可能主动隐藏一个还没
        // 发布的页签，所以补进去是对的。补完把版本号一起落盘，下次不再补。
        // 反过来，删掉的页签（PAPERS）在老存档里还在，parse 会对不上枚举名字，
        // 自动被 mapNotNull 丢掉 —— 不需要额外迁移。
        val upgraded = if (version < DOCK_TABS_VERSION) {
            (parsed + NavTab.entries.filter { it !in parsed && it != NavTab.MORE })
                .sortedBy { it.ordinal }
        } else {
            parsed
        }

        val withMore = (upgraded + NavTab.MORE).distinct()
        return if (withMore.size < 2) DEFAULT_DOCK_TABS else withMore
    }

    // ---------------------------------------------------------------- 上次位置

    /** 上次退出时存下的浏览位置；界面据此决定列表从哪里开始滚 */
    var restoredSession by mutableStateOf(bootSession)
        private set

    /** 当前会话的实时位置（滚动时不断更新，退出时落盘） */
    private var liveScrolls: MutableMap<String, List<Int>> = LinkedHashMap(bootSession.scrolls)

    /** 参数页用的是 ScrollState（像素），不进 scrolls */
    var createScrollPx by mutableStateOf(bootSession.createScroll)
        private set

    /**
     * 记某个列表滚到了哪儿。
     *
     * 只存内存不落盘：滚动每帧都调，落盘会把主线程 IO 打满。
     * 真正写文件在 [persistSession]（Activity onStop 时调一次）。
     */
    fun noteScroll(key: String, index: Int, offset: Int) {
        val prev = liveScrolls[key]
        if (prev != null && prev[0] == index && prev[1] == offset) return
        liveScrolls[key] = listOf(index, offset)
    }

    fun noteCreateScroll(px: Int) {
        createScrollPx = px
    }

    /**
     * 取一次「复原参数页滚动位置」的任务，取完就作废。
     *
     * 不能直接把 createScrollPx 当初始值：参数页的滚动条是共用的，
     * 每次从别的页面进来都该从顶部开始，只有「刚从盘里复原」这一次要回到原位。
     */
    fun takeCreateScrollRestore(): Int? {
        if (!createScrollPending) return null
        createScrollPending = false
        return createScrollPx
    }

    /** 退出 / 切后台时把当前状态写盘。失败不打扰用户：丢了只是下次回到顶部 */
    fun persistSession() {
        // 快照在主线程取（读 Compose 状态必须在主线程），序列化与写盘丢到 IO。
        // 先取快照再切线程：反过来在 IO 线程读 mutableStateOf 会撞上快照系统的
        // 「只能在一个线程改状态」检查。
        val snapshot = SessionState(
            tab = navTab.name,
            screen = screen.name,
            previewPage = previewPage,
            // 只在预览页记卷 id：其他页面上 savedPaperId 可能是上一次的残留
            paperId = if (screen == Screen.PREVIEW) savedPaperId else "",
            createScroll = createScrollPx,
            scrolls = liveScrolls.toMap(),
        )
        ioScope.launch {
            runCatching { LocalStore.saveSession(ctx, snapshot) }
        }
    }

    /**
     * 启动时的异步复原：只有「上次停在试卷预览页」需要它。
     *
     * 列表类页面（首页 / 打印纸 / 错题本 / 更多 / 参数页）在 [bootScreen] 里
     * 已经定好了初始页面，不需要再切 —— 再切一次反而会和 pager 打架。
     */
    suspend fun restoreSessionOnce() {
        if (sessionRestored) return
        sessionRestored = true
        val saved = bootSession
        if (saved.screen != "PREVIEW" || saved.paperId.isEmpty()) {
            // 参数页：记下待复原的滚动位置，界面切进去时取一次
            if (saved.screen == "CREATE" && saved.createScroll > 0) createScrollPending = true
            return
        }
        // 预览页需要重新渲染才有东西可看：按记下的卷 id 打开，页码也回到原处。
        // 卷被删了就老实待着（bootScreen 已经把 screen 落到首页了）
        val paper = savedPapers.firstOrNull { it.id == saved.paperId } ?: return
        runCatching {
            reopen(paper)
            if (screen == Screen.PREVIEW) {
                previewPage = saved.previewPage.coerceIn(0, (previews.size - 1).coerceAtLeast(0))
            }
        }
    }

    /** 从 session 推出开机页面：预览页先落首页，等 [restoreSessionOnce] 把卷渲染出来再说 */
    private fun bootScreen(): Screen = when (bootSession.screen) {
        Screen.REFERENCE.name -> Screen.REFERENCE
        Screen.MISTAKES.name -> Screen.MISTAKES
        Screen.MORE.name -> Screen.MORE
        Screen.CREATE.name -> Screen.CREATE
        Screen.HISTORY.name -> Screen.HISTORY
        Screen.TEXTBOOK.name -> Screen.TEXTBOOK
        Screen.HELP.name -> Screen.HELP
        else -> Screen.HOME
    }

    private var sessionRestored = false
    private var createScrollPending = false

    val hasPrintService: Boolean = PrintServiceProbe.hasService(ctx)
    val versionName: String = BuildConfig.VERSION_NAME
    val bankSize: Int

    val availableTypes: List<QuestionType>
        get() = GeneratorRegistry.availableFor(grade, subjects)

    /** 参数页只列已选题型；没选的收进「添加题型」折叠区 */
    val selectedTypes: List<QuestionType>
        get() = availableTypes.filter { (counts[it] ?: 0) > 0 }


    val navTab: NavTab
        get() {
            // 预览页不属于任何一个页签：速查表预览算「打印纸」，试卷预览算「出卷」
            if (screen == Screen.PREVIEW) return if (isReference) NavTab.REFERENCE else NavTab.HOME
            // 子页面一律高亮它所属的页签，否则顶栏有返回键、dock 一个都不亮（像丢了）
            if (screen == Screen.CREATE) return NavTab.HOME
            if (screen == Screen.STUDENTS) return NavTab.HOME
            if (screen == Screen.HELP) return NavTab.MORE
            return NavTab.entries.firstOrNull { it.screen == screen } ?: NavTab.HOME
        }

    /**
     * App 内返回：逐层退回，**最后才在首页退出 App**。
     *
     * 旧版全靠系统默认行为，预览页按一下返回就直接回桌面，卷子、滚动位置全丢。
     * 现在顺序是：预览 → 来时的页面 → 首页 → （2 秒内再按）退出。
     *
     * @return true = 已在本 App 内处理；false = 已在首页根节点，交给调用方退出
     */
    fun back(): Boolean {
        toast = ""
        return when (screen) {
            Screen.PREVIEW -> {
                // 来时的那一页也可能在这期间被用户藏进 tab 栏了，藏了就退回首页
                screen = if (isTabScreen(previewOrigin) || previewOrigin == Screen.CREATE) {
                    previewOrigin
                } else {
                    Screen.HOME
                }
                true
            }
            Screen.CREATE -> {
                screen = Screen.HOME
                true
            }
            // 打印帮助是从「更多」点进来的子页面，退回去还是「更多」
            Screen.HELP, Screen.LOCAL_PDF -> {
                screen = Screen.MORE
                true
            }
            // 页签页：返回键先回首页，首页再按才退出 App
            Screen.REFERENCE, Screen.MISTAKES, Screen.HISTORY, Screen.TEXTBOOK,
            Screen.MORE, Screen.STUDENTS -> {
                screen = Screen.HOME
                true
            }
            Screen.HOME -> false
        }
    }

    fun goTab(tab: NavTab) {
        toast = ""
        // 页签被隐藏时它不在 pager 里，直接跳过去会落到空白页
        if (tab !in dockTabs) return
        screen = tab.screen
        // 这里原来同步调 refreshLists()（两次 JSON 磁盘读取 + 解析）。
        // 滑到「更多」页的那一帧正好是 pager settle 收尾，主线程一堵就是明显掉帧。
        // 现在交给 MoreScreen 进页时异步刷，见 refreshListsAsync()。
    }

    /** 首页快捷卡片：套用题量后立刻出卷，不再先跳去参数页 */
    fun useTemplate(newCounts: Map<QuestionType, Int>) {
        counts = LinkedHashMap(newCounts)
        titleOverride = null
        previewSeed = System.currentTimeMillis()
    }

    /**
     * v0.5.0 首页「本版新增」快捷卷：自动切到对应科目再出卷。
     * 不切的话卷头会写「三年级 · 数学练习」，纸上却印着英语 / 识字题，
     * 家长拿到纸会觉得出错了；同时低年级没开英语、初中不开主题识字，先拦一下。
     */
    suspend fun generateForSubject(target: Subject, newCounts: Map<QuestionType, Int>) {
        if (!target.availableFor(grade)) {
            toast = "${target.label}在${GradeProfiles.gradeLabel(grade)}尚未开课，请先换年级"
            return
        }
        subjects = listOf(target)
        subject = target
        useTemplate(newCounts)
        generate()
    }

    /**
     * 跨科专项卷：勾多个科目，只保留当前年级真有生成器的题型。
     * 「课本同步卷」要同时用到语文生字和英语单词，单科目版本会漏一半。
     */
    suspend fun generateForSubjects(targets: List<Subject>, newCounts: Map<QuestionType, Int>) {
        val usable = targets.filter { it.availableFor(grade) }
        if (usable.isEmpty()) {
            toast = "当前年级还没有这些科目，请先换年级"
            return
        }
        subjects = usable
        subject = usable.first()
        useTemplate(newCounts)
        generate()
    }

    fun addType(type: QuestionType) = setCount(type, 10)

    fun nextPreviewPage(delta: Int) {
        val last = (previews.size - 1).coerceAtLeast(0)
        previewPage = (previewPage + delta).coerceIn(0, last)
    }

    fun clearToast() { toast = "" }

    init {
        val t0 = android.os.SystemClock.elapsedRealtime()
        bankSize = BankQuestionSource.loadFromAssets(ctx)
        val t1 = android.os.SystemClock.elapsedRealtime()
        // 课标题库必须先 init：题型可用性判断要读 index.json 的题量统计，
        // 没初始化时 countOf 一律返回 0，那两个题型会静默消失
        CurriculumBank.init(ctx)
        val t2 = android.os.SystemClock.elapsedRealtime()
        ScienceBank.init(ctx)
        val t3 = android.os.SystemClock.elapsedRealtime()
        TextbookCatalog.init(ctx)
        val t4 = android.os.SystemClock.elapsedRealtime()
        // 真题库几 MB，启动时不占主线程：读完再切回主线程把状态翻成「就绪」
        ExamBank.warmUp(ctx) {
            android.os.Handler(android.os.Looper.getMainLooper()).post { examBankReady = true }
        }
        // 卷面样式（姓名栏 / 一行标题 / 页脚 / 行距）跟着设置一起读回来，
        // 用户上次调好的版式下次开 App 还是那样
        applySettings(LocalStore.loadSettings(ctx))
        // 学生档案与自编题：小文件，开机一次读完就够（加起来几 KB）
        students = LocalStore.loadStudents(ctx)
        customSheets = LocalStore.loadCustomSheets(ctx)
        // 上次选中的学生还在：把年级 / 学期 / 科目带回来，但**不**自动出卷 ——
        // 冷启动直接弹一张卷子会让人以为「我只想看看错题本，怎么给我印卷子」。
        activeStudent?.let { applyProfile(it) }
        // 上次停在「试卷库」或「课本」，这次那个页签被关掉了 —— 落到首页，
        // 否则会渲染一个既不在 pager 里、又不是子页面的空白界面
        if (screen in ALL_TAB_SCREENS && !isTabScreen(screen)) screen = Screen.HOME
        val t5 = android.os.SystemClock.elapsedRealtime()
        recomputeCounts()
        val t6 = android.os.SystemClock.elapsedRealtime()
        refreshLists()
        val t7 = android.os.SystemClock.elapsedRealtime()
        if (BuildConfig.DEBUG) {
            android.util.Log.i(
                "Boot",
                "题库 ${t1 - t0} · 课标 ${t2 - t1} · 科学 ${t3 - t2} · 教材 ${t4 - t3} · " +
                    "设置 ${t5 - t4} · defaultSpec ${t6 - t5} · 列表 ${t7 - t6} = 合计 ${t7 - t0}ms",
            )
        }
    }

    fun refreshLists() {
        savedPapers = LocalStore.loadPapers(ctx)
        mistakes = LocalStore.loadMistakes(ctx)
    }

    /**
     * 异步版刷新：磁盘读取 + JSON 解析全在 IO 线程。
     * 切页 / 进「更多」页这类交互路径上不能再同步读盘，否则掉帧。
     * 只在真变了才赋值，避免白白触发一轮重组。
     */
    suspend fun refreshListsAsync() {
        val papers = withContext(Dispatchers.IO) { LocalStore.loadPapers(ctx) }
        val marks = withContext(Dispatchers.IO) { LocalStore.loadMistakes(ctx) }
        if (savedPapers != papers) savedPapers = papers
        if (mistakes != marks) mistakes = marks
    }

    // ---------------------------------------------------------------- 选择

    /**
     * 从「课本」页点某个单元直接出卷：只考这一个单元的知识点。
     *
     * 题量按**单元里实际有多少题**封顶（选择题最多 20、填空最多 16），
     * 不硬凑：一个小单元只有 6 道题，就出 6 道 —— 凑到 20 道只能靠别的单元甚至别的年级来填，
     * 那就不叫「这一单元的练习卷」了。
     */
    suspend fun generateUnitPaper(unit: CurricUnit) {
        val ids = unit.topicIds.toSet()
        if (ids.isEmpty()) {
            toast = "这个单元还没有配套题"
            return
        }
        val blank = CurriculumBank.countIn(ids, choice = false)
        val choice = CurriculumBank.countIn(ids, choice = true)
        if (blank == 0 && choice == 0) {
            toast = "「${unit.name}」还没有配套题，可换个单元或按年级出卷"
            return
        }

        val newCounts = LinkedHashMap<QuestionType, Int>()
        if (blank > 0) newCounts[QuestionType.CURRIC_BLANK] = minOf(blank, 16)
        if (choice > 0) newCounts[QuestionType.CURRIC_CHOICE] = minOf(choice, 20)

        grade = unit.grade
        subject = unit.subject
        subjects = listOf(unit.subject)
        clearUnitFilter()
        unitTopicIds = ids
        unitTitle = unit.name
        counts = newCounts
        titleOverride = null
        previewSeed = System.currentTimeMillis()
        generate()
        // 从课本页出的卷子，返回时应该回到课本页而不是首页 —— 家长通常要连着出好几个单元
        previewOrigin = Screen.TEXTBOOK
    }

    /**
     * 单元题不够时一键「改成按整册出卷」。
     *
     * 保留课标题库的题型（家长要的仍是知识点练习，不是口算），只是把单元这个圈去掉，
     * 题量拉回 20 道让自动补满去裁剪页数。语文没有填空题，会自然只剩选择题。
     */
    suspend fun widenToGrade() {
        val wanted = counts.keys.filter {
            it == QuestionType.CURRIC_BLANK || it == QuestionType.CURRIC_CHOICE
        }.ifEmpty { listOf(QuestionType.CURRIC_CHOICE) }
        clearUnitFilter()
        val usable = wanted.filter { t ->
            val choice = t == QuestionType.CURRIC_CHOICE
            subjects.any { CurriculumBank.countOf(it, choice) > 0 }
        }.ifEmpty { listOf(QuestionType.CURRIC_CHOICE) }
        counts = usable.associateWith { 20 }
        previewSeed = System.currentTimeMillis()
        generate()
    }

    /**
     * 这个倾向在当前「年级 + 科目」下能不能真出题。
     *
     * 数学没有判断题、语文没有计算题 —— 这类组合点下去配比一个字都不会变。
     * UI 拿它把 chip 置灰，让人一眼看出「不是我不想选，是这科压根没有」。
     */
    fun canUseTilt(t: Tilt): Boolean = PaperComposer.fits(grade, subjects, t)

    /**
     * 换年级 / 换科目后，原来选的倾向可能就落空了（比如从科学切到数学、
     * 而当前选的是「判断题偏多」）。落空就静默回落到均衡搭配 ——
     * 留在那个 chip 上会一直显示「已选中」，但配比是别的，比不选更误导。
     */
    private fun normalizeTilt() {
        if (!PaperComposer.fits(grade, subjects, tilt)) tilt = Tilt.BALANCED
    }

    /**
     * 换年级 / 换科目后，原来选的卷型可能就落空了：拼音只到六年级、小升初只在五六年级，
     * 拼音卷认语文、奥数卷认数学。落空就回落到「全部」——
     * 留着一个名不副实的卷型比不选更误导。
     */
    private fun normalizeKind() {
        if (!kind.fits(grade)) kind = PaperKind.ALL
        val forced = kind.forceSubject
        if (forced != null && forced !in subjects) kind = PaperKind.ALL
    }

    fun selectGrade(g: Int) {
        clearUnitFilter()
        grade = g
        val kept = subjects.filter { it.availableFor(g) }.ifEmpty { listOf(Subject.MATH) }
        subjects = kept
        subject = kept.first()
        normalizeTilt()
        normalizeKind()
        recomputeCounts()
        titleOverride = null
        previewSeed = System.currentTimeMillis()
    }

    /**
     * 换学期（v0.19.0）。
     *
     * 只影响**真带学期数据**的资源：课标题库的知识点、课本目录。
     * 口算/字词按年级分段，选上册不会变少 —— 所以换学期只换种子，不重算题量，
     * 免得用户以为「换了学期题量怎么变了」，其实那只是配比重算的副作用。
     */
    fun selectTerm(t: Int) {
        val next = t.coerceIn(0, 2)
        if (term == next) return
        term = next
        saveSettings()
        previewSeed = System.currentTimeMillis()
        toast = "已切到${GradeProfiles.gradeLabel(grade)}${Term.suffix(grade, next)}"
    }

    /** 多学科交叉：点一下加进来，再点一下取消（至少留一科） */
    fun toggleSubject(s: Subject) {
        if (!s.availableFor(grade)) return
        clearUnitFilter()
        val list = subjects.toMutableList()
        if (s in list) {
            if (list.size == 1) return
            list.remove(s)
        } else {
            list.add(s)
        }
        subjects = list
        subject = list.first()
        normalizeTilt()
        normalizeKind()
        recomputeCounts()
        titleOverride = null
        previewSeed = System.currentTimeMillis()
    }

    /**
     * 改「题型倾向 / 卷型」后重新配比。
     *
     * 只重算题型与题量，不动难度、栏数、纸向 —— 这两个参数决定「出什么题」，
     * 不决定「怎么印」，混在一起改会让人以为只是换了个标签。
     *
     * 卷型认科目时（拼音 = 语文、奥数 = 数学）顺手把科目切过去：留着「英语 + 拼音」
     * 会出一张一道拼音题都没有的拼音卷 —— 那正是「点了有反应、反应是假的」。
     */
    fun applyPreference(newTilt: Tilt = tilt, newKind: PaperKind = kind) {
        clearUnitFilter()
        // 该科做不出来的倾向直接不接 —— 接了就变成「点了没反应」的假控件
        tilt = if (newTilt == tilt || canUseTilt(newTilt)) newTilt else tilt
        kind = newKind
        val forced = newKind.forceSubject
        if (forced != null && forced.availableFor(grade) && subjects != listOf(forced)) {
            subjects = listOf(forced)
            subject = forced
        }
        recomputeCounts()
        titleOverride = null
        previewSeed = System.currentTimeMillis()
    }

    fun applyTemplate(newCounts: Map<QuestionType, Int>) {
        clearUnitFilter()
        counts = LinkedHashMap(newCounts)
        titleOverride = null
        previewSeed = System.currentTimeMillis()
        screen = Screen.CREATE
    }

    /** 参数页「换一套看看」：只换实时预览的题目，不动正式卷 */
    fun shufflePreviewSeed() {
        previewSeed = System.currentTimeMillis()
    }

    /**
     * 重算配比（v0.30.0）：用户手调锁定后，点倾向 / 卷型 / 换学生 / 换学期
     * 不再整份重排，只剔掉新条件下已经出不了题的题型。
     */
    private fun recomputeCounts(force: Boolean = false) {
        if (!force && countsLocked && counts.isNotEmpty()) {
            val ok = PaperComposer.defaultSpec(grade, subjects, tilt, kind).counts.keys
            val kept = LinkedHashMap<QuestionType, Int>()
            counts.forEach { (t, n) -> if (t in ok && n > 0) kept[t] = n }
            counts = kept
        } else {
            counts = PaperComposer.defaultSpec(grade, subjects, tilt, kind).counts
        }
    }

    /** 显式恢复成当前年级 / 科目的推荐配比（解锁） */
    fun resetCounts() {
        countsLocked = false
        recomputeCounts(force = true)
        titleOverride = null
        previewSeed = System.currentTimeMillis()
        saveSettings()
        toast = "已恢复推荐配比"
    }

    fun setCount(type: QuestionType, delta: Int) {
        val map = LinkedHashMap(counts)
        val next = ((map[type] ?: 0) + delta).coerceIn(0, 100)
        if (next == 0) map.remove(type) else map[type] = next
        counts = map
        countsLocked = true
    }

    /** v0.6.0 组合面板：单独移除一种题型 */
    fun removeType(type: QuestionType) {
        if (counts[type] == null) return
        counts = LinkedHashMap(counts).apply { remove(type) }
        countsLocked = true
        previewSeed = System.currentTimeMillis()
    }

    fun clearTypes() {
        counts = emptyMap()
        countsLocked = true
        titleOverride = null
        previewSeed = System.currentTimeMillis()
        toast = "已清空题型，重新挑几样吧"
    }

    /**
     * v0.6.0 智能配比：把当前年级 / 科目下**所有能出的题型**各取一点，
     * 组成大约一页纸的组合。用户不用自己算「每种几题才够一页」。
     *
     * 规则：每科最多取 2 种题型，客观题 8 题、需书写过程的题 3 题，
     * 总题量封顶 32 —— 再多就必然翻到第二页，反而浪费纸。
     */
    fun smartCompose() {
        val types = availableTypes
        if (types.isEmpty()) {
            toast = "这个年级还没有可用题型"
            return
        }
        val map = LinkedHashMap<QuestionType, Int>()
        var budget = 32
        types.groupBy { GeneratorRegistry.subjectOf(it) }
            .forEach { (_, list) ->
                list.take(2).forEach { t ->
                    if (budget <= 0) return@forEach
                    val want = if (t.answerLines > 0) 3 else 8
                    val n = minOf(want, budget)
                    if (n > 0) {
                        map[t] = n
                        budget -= n
                    }
                }
            }
        counts = map
        countsLocked = true
        titleOverride = null
        previewSeed = System.currentTimeMillis()
        toast = "已按 ${map.size} 种题型智能配比，共 ${map.values.sum()} 题"
    }

    /**
     * 这张卷一共几道题。
     *
     * v0.19.0 起把自编题也算进来 —— 原来只数 counts，用户写 20 个词进卷子，
     * 首页还显示「0 题」，点「直接出卷」直接被 `totalQuestions > 0` 挡掉。
     */
    val totalQuestions: Int
        get() = when {
            // 真题：按「勾了几类 × 每类几题」估。同年级题不够时会少给，
            // 所以这只是上限，卷面实际题数以生成结果为准
            exam -> examFamilies.size * examPer + customQuestionCount
            points.isNotEmpty() -> points.size * pointCount + customQuestionCount
            else -> counts.values.sum() + customQuestionCount
        }

    val estimatedPages: Int
        get() {
            // 按题型各自的高度折算：竖式 3 栏、每道还要 3 条答题线，一道顶 4 道口算。
            // 以前统一按「每页 2 栏 × 26 题」估，竖式卷会多报一页（估 3 页实际 2 页）。
            val contentH = if (orientation == PageOrientation.LANDSCAPE) {
                TYPICAL_CONTENT_H_LANDSCAPE
            } else {
                TYPICAL_CONTENT_H
            }
            var used = 0f
            counts.forEach { (t, n) ->
                val cols = if (t.columns <= 1) 1 else maxOf(t.columns, columns)
                val h = TYPICAL_QUESTION_H + t.answerLines * TYPICAL_ANSWER_LINE_H
                used += n * h / cols
            }
            // 自编题也占纸：按各自栏数 / 答题线估一个高度，否则首页会少报一页
            visibleCustomSheets.forEach { sheet ->
                val n = CustomSheet.validCount(sheet)
                val cols = sheet.columns.coerceIn(1, 4)
                val h = TYPICAL_QUESTION_H + sheet.answerLines * TYPICAL_ANSWER_LINE_H
                used += n * h / cols
            }
            var pages = 1 + (used / contentH).toInt()
            if (answerMode == AnswerMode.LAST_PAGE) pages += 1
            return pages.coerceAtLeast(1)
        }

    /** 当前正式卷「最后一页正文」的填充百分比 */
    val lastContentFillPercent: Int
        get() {
            val p = pdf ?: return 0
            return (contentFillRatio(p) * 100).toInt()
        }

    private fun contentFillRatio(p: RenderedPdf): Float {
        val list = p.pageFillRatios
        if (list.isEmpty()) return 1f
        // PaperRenderer 已把答案页排除在 contentPageCount 之外，
        // 不再用「倒数第二页」这种在答案跨页时会算错的近似。
        val idx = (p.contentPageCount - 1).coerceIn(0, list.lastIndex)
        return list[idx]
    }

    /** 参数页实时预览用：还差多少题才能把最后一页正文印满 */
    val liveSuggestExtra: Int get() = suggestedExtra(liveFillPercent / 100f)

    /** 正式卷用：还差多少题 */
    val finalSuggestExtra: Int get() = suggestedExtra(lastContentFillPercent / 100f)

    /**
     * 题库抽干了（这一年级能出的题已经全部印上）。
     *
     * 和「版面排满了」要分开说：前者再点「补满这一页」也不会多一道题，
     * 界面上却还写着「建议再加约 16 题」，等于骗人 —— 科学题库一个年级只有三十几道，
     * 一张卷就能把它用光。
     */
    var poolDrained by mutableStateOf(false)
        private set

    private fun suggestedExtra(ratio: Float): Int = suggestedExtra(ratio, null)

    /**
     * v0.5.0：补题量按「实际要补的那个题型」折算栏数。
     * 连词成句 / 选词填空是单栏整行题，一道顶 2 道两栏口算的高度；
     * 之前统一按全局 columns=2 估算，一次补 16 题直接顶到第二页，
     * 触发「不增页」硬约束后整轮回退，结果一题没补、末页只有 65%。
     */
    private fun suggestedExtra(ratio: Float, fillType: QuestionType?): Int {
        if (ratio >= FILL_TARGET) return 0
        val pageH = if (orientation == PageOrientation.LANDSCAPE) {
            TYPICAL_CONTENT_H_LANDSCAPE
        } else {
            TYPICAL_CONTENT_H
        }
        // 2 栏时一道题只占约半行高度；单栏长句题按 1 栏算。
        // 栏数口径与 PaperComposer 保持一致（题型推荐栏数与用户选的取较大者），
        // 否则这里按 1 栏估、实际印成 3 栏，补题量会算得离谱。
        val effectiveCols = when {
            fillType == null -> columns.coerceAtLeast(1)
            fillType.columns <= 1 -> 1
            else -> maxOf(fillType.columns, columns)
        }
        // 每道题在「页高」上占多少：栏数决定并排几道，答题横线决定它比口算高几倍。
        // 以前只算栏数、不算答题线，竖式（3 条横线）被当成口算那么矮，
        // 估算出的补题量偏大，试排时越过页边界被回退，末页永远差一截。
        val qHeight = TYPICAL_QUESTION_H + (fillType?.answerLines ?: 0) * TYPICAL_ANSWER_LINE_H
        val gainPerQuestion = qHeight / effectiveCols
        return ceil((0.90f - ratio) * pageH / gainPerQuestion)
            .toInt().coerceIn(1, 16)
    }

    /**
     * 优先补「最后一个大题」的题型 —— 它就在最后一页正文上，补它才真的把最后一张纸填满。
     *
     * v0.5.0：先排除「已经补不动」的题型。像选词填空只有有限条自编小题库，
     * 请求 20 题实际只能出 8 题时，继续给它加题只会空转，还会弹出
     * 「可用题量不足」却始终填不满纸。这时改补其它还有容量的题型。
     */
    private fun pickFillType(map: Map<QuestionType, Int>, probe: Built?): QuestionType? {
        val used = map.filter { it.value > 0 }.keys
        // 每个大类当前实际出了几道（题库见底时会少于目标数）
        val have = probe?.paper?.sections?.associate { it.type to it.questions.size }.orEmpty()
        val exhausted = probe?.paper?.sections
            ?.filter { it.questions.size < (map[it.type] ?: 0) }
            ?.map { it.type }
            ?.toSet() ?: emptySet()
        // 补满时按「谁出得最少」轮流补（v0.27.0）。
        // 原来这里直接返回**最后一个大类**，于是每一次补满都往同一个题型上加题 ——
        // 实测一张 33 道题的学前卷里有 18 道都是「找规律」，家长看到只会觉得卷子出歪了。
        // 同题数时优先「没有答题线」的题型：口算那种一行能塞好几道，更省纸。
        val pool = used.filter { it !in exhausted }.ifEmpty { used.toList() }
        return pool.minWithOrNull(
            compareBy({ have[it] ?: 0 }, { if (it.answerLines == 0) 0 else 1 })
        ) ?: availableTypes.firstOrNull()
    }

    private fun currentSpec(
        seed: Long,
        useCounts: Map<QuestionType, Int> = counts,
        /** A/B 卷后缀：题量结构与 A 卷完全一致，只是换了种子重抽题目 */
        copySuffix: String = "",
    ): PaperSpec {
        val total = if (points.isEmpty()) useCounts.values.sum() else points.size * pointCount
        // 「三年级上册」这种写法家长最熟：只写「三年级」分不出这学期学的是哪册
        val gradeText = GradeProfiles.gradeLabel(grade) + Term.suffix(grade, term)
        val autoTitle = when {
            // 按单元出卷：标题直接写单元名，家长一眼知道这张卷考的是哪一课
            unitTitle.isNotEmpty() -> "$gradeText · $unitTitle"
            // 卷型直接进标题（「数学期末测试」），点一下就看得见效果
            else -> PaperComposer.autoTitle(grade, subjects.ifEmpty { listOf(subject) }, kind, points)
        }
        val current = titleOverride?.takeIf { it.isNotBlank() } ?: autoTitle
        // titleOverride 可能是「…数学练习　A 卷」（从试卷库改参数、或上一轮生成 A 卷
        // 时存下来的成品标题）。再拼一次后缀就印成「A 卷　A 卷」——
        // 截图里已经出现过。只在真的要加后缀时剥旧后缀，用户自己写的
        // 「…A 卷」在单张卷模式下原样保留。
        val baseTitle = if (copySuffix.isEmpty()) current else stripCopyLabel(current)
        return PaperSpec(
            grade = grade,
            subject = subject,
            subjects = subjects,
            // 卷头直接印「A 卷 / B 卷」：两张纸混在一起时，老师一眼能分出来
            title = if (copySuffix.isEmpty()) baseTitle else "$baseTitle　$copySuffix",
            subtitle = "共 $total 题　满分 ${total * 2} 分",
            counts = useCounts,
            difficulty = difficulty,
            columns = columns,
            answerMode = answerMode,
            showNameRow = showNameRow,
            fontSize = 11f,
            seed = seed,
            tilt = tilt,
            kind = kind,
            orientation = orientation,
            topicIds = unitTopicIds,
            headerOneLine = headerOneLine,
            footerText = footerTextForSpec(),
            showCreatedAt = showCreatedAt,
            showPageNo = showPageNo,
            footerSize = footerSize,
            lineGap = lineGap,
            lineGapCustom = lineGapCustom,
            targetPages = targetPages,
            // v0.22.0：排版自由度（纸边留白 / 正文字号）
            margin = margin,
            bodySize = bodySize,
            // v0.19.0：学期 / 卷头姓名 / 自编题
            term = term,
            studentName = activeStudent?.name.orEmpty(),
            customSheets = visibleCustomSheets,
            // v0.23.0：知识点专项（非空时 counts 不参与出题）
            points = points,
            pointCount = pointCount,
            // v0.25.0：真题库（开着时 counts 与知识点都不参与）
            exam = exam,
            examFamilies = examFamilies,
            examPer = examPer,
        )
    }

    /**
     * 切换纸张方向。在预览页直接切会立刻用同一套题重新排版，
     * 用户看到空白页时可以先试试横版，不用回参数页重新生成。
     */
    suspend fun setOrientation(value: PageOrientation) {
        if (orientation == value) return
        orientation = value
        val gp = paper
        if (screen == Screen.PREVIEW && gp != null && !isReference) {
            busy = true
            try {
                reRender(gp.copy(spec = gp.spec.copy(orientation = value)))
                toast = "已切换为${value.label}，共 ${pdf?.pageCount ?: 0} 页，末页正文 $lastContentFillPercent%"
            } catch (t: Throwable) {
                toast = "切换方向失败：${t.message}"
            }
            busy = false
        } else {
            toast = "已切换为${value.label}，生成试卷时生效"
        }
    }

    // ---------------------------------------------------------------- 构建

    private fun buildOnce(
        seed: Long,
        useCounts: Map<QuestionType, Int>,
        save: Boolean,
        withPreviews: Boolean = save,
        copySuffix: String = "",
        avoidRecent: Boolean = true,
    ): Built {
        val spec = currentSpec(seed, useCounts, copySuffix)
        // 参考资料库（词表 / 英语单词）必须在取词之前就绪，否则这一卷只用手写的 80 个词，
        // 跟网页版对不上。出卷本来就在 IO 线程上，这里同步等一下不卡界面。
        RefBank.ensure(ctx)
        // 改版式重排时必须关掉「近卷去重」：同一颗种子 + 同一份题量必须出同一张卷。
        // 否则刚存的那张卷进了 recentHashes，重排就会换一批题 —— 用户只想改字号。
        val recent = if (avoidRecent) LocalStore.recentHashes(ctx, grade, subject) else emptySet()
        // 错题优先：只认同年级同科目的错题 —— 三年级的错题不该影响六年级的卷子。
        // 错题本为空时 of() 返回 null，compose 走原来的纯随机路径。
        val bias = PaperComposer.MistakeBias.of(
            mistakes.filter { it.grade == spec.grade && it.subject == spec.subject.name },
        )
        val gp = PaperComposer.compose(spec, recent, bias)
        android.util.Log.d(
            "PapermillGen",
            "buildOnce grade=$grade counts=${spec.counts} sections=${gp.sections.size} " +
                "questions=${gp.questions.size} exam=${spec.exam} points=${spec.points.size} " +
                "bias=${bias?.let { "${it.stems.size}题/${it.topics.size}类" } ?: "-"}",
        )
        val rendered = PaperRenderer.render(PaperAssembler.build(gp))
        val pages = if (withPreviews) PdfPreviewRenderer.render(ctx, rendered.bytes) else emptyList()
        val savedId = if (save) LocalStore.savePaper(ctx, gp, rendered.fileName).id else ""
        return Built(gp, rendered, pages, savedId)
    }

    /**
     * 「自动补满」的试排结果：[counts] 补后题量、[extra] 补了几题、[fill] 末页正文填充率。
     */
    private class FillPlan(
        val counts: LinkedHashMap<QuestionType, Int>,
        val extra: Int,
        val fill: Float,
        /** 加题已经加不出新题了（题源见底），界面要据此换文案 */
        val drained: Boolean = false,
    )

    /**
     * 反复「试排 → 加题 → 再试排」，把最后一张正文纸填满。
     *
     * 三条约束，少一条都会印得更糟：
     *  1. **不许增页**：补出来的卷比原来多一张纸就整轮回退，宁可少补；
     *  2. **不许空转**：词表抽干后计数再涨也出不了新题，看实际题数没涨就停；
     *  3. **多页也要补**：v0.7.4 之前只补「正文一页」的卷，可用户开这个开关，
     *     要的就是「最后一张纸别空着」——现在任何页数都补，只是照样不许增页。
     *
     * [autoFillPage] 关闭时原样返回（extra = 0），调用方不用自己分支。
     * 参数页的实时预览与正式生成共用这一份逻辑，才能做到「预览看到的就是印出来的」。
     */
    private suspend fun fillToPage(
        seed: Long,
        start: Map<QuestionType, Int>,
        rounds: Int,
    ): FillPlan {
        if (!autoFillPage) return FillPlan(LinkedHashMap(start), 0, -1f)

        var working = LinkedHashMap(start)
        var bestCounts = LinkedHashMap(start)
        var bestRatio = -1f
        var bestExtra = 0
        var extraAdded = 0
        var basePages = -1
        var lastCount = -1
        var drained = false

        for (attempt in 0..rounds) {
            val probe = withContext(Dispatchers.IO) { buildOnce(seed, working, save = false) }
            val pages = probe.pdf.contentPageCount
            if (basePages < 0) basePages = pages
            // 补到多出一张纸就停，回退到之前最好的那一版
            if (pages > basePages) break

            val ratio = contentFillRatio(probe.pdf)
            if (ratio > bestRatio) {
                bestRatio = ratio
                bestCounts = LinkedHashMap(working)
                bestExtra = extraAdded
            }
            // 题库抽干后计数再涨也出不了新题，别空转
            val noProgress = lastCount >= 0 && probe.paper.questions.size <= lastCount
            if (noProgress) drained = true
            lastCount = probe.paper.questions.size

            val fillType = pickFillType(working, probe)
            if (fillType == null || attempt == rounds || noProgress) break
            if (extraAdded >= MAX_AUTO_EXTRA) break
            val need = suggestedExtra(ratio, fillType)
            if (need <= 0) break

            // 每轮只走估算量的 80%，靠多轮试排逼近 90%：
            // 一次补满容易越过页边界，被「不增页」约束整轮回退。
            // 答题线的高度已经在 suggestedExtra 里算过了，这里不能再除一次。
            val step = (need * 0.8f).toInt()
                .coerceIn(1, need)
                .coerceAtMost(MAX_AUTO_EXTRA - extraAdded)
            if (step <= 0) break
            working[fillType] = (working[fillType] ?: 0) + step
            extraAdded += step
        }

        // 一轮都没补（说明第一版就已经满页 / 或者加不进去）不算「抽干」，
        // 只有「加了题但题数没涨」才是题源见底
        return FillPlan(bestCounts, bestExtra, bestRatio.coerceAtLeast(0f), drained)
    }

    /**
     * 生成正式卷。
     *
     * 「补满整页」的**硬约束：补题不能让正文页数变多**。
     * 上一版只盯填充率补，遇到多题型卷（每个大题单独起页）会越补越多页：
     * 24 题被补成 72 题 / 4 页，末页还是空的，比不补更浪费纸。
     * 这一版逐轮试排，只保留「不增页 & 填充率最高」的那一轮定稿。
     */
    suspend fun generate(seed: Long = System.currentTimeMillis()) {
        if (totalQuestions <= 0) {
            toast = "至少选一种题型、题量大于 0"
            return
        }
        busy = true
        try {
            randomMode = false
            val plan = fillToPage(seed, counts, rounds = 5)
            counts = LinkedHashMap(plan.counts)
            // A/B 卷：B 卷沿用 A 卷补满后的题量与结构，只换种子。
            // 让 B 卷自己再补一轮的话，两张卷的大题题数很可能对不上，批改时没法对号。
            val wanted = copies.coerceIn(1, COPY_LABELS.size)
            val built = withContext(Dispatchers.IO) {
                (0 until wanted).map { i ->
                    val s = seed + i * COPY_SEED_STEP
                    buildOnce(s, plan.counts, save = true, copySuffix = COPY_LABELS.getOrElse(i) { "" })
                }
            }
            val result = built.first()
            batchBuilt = built
            activeCopy = 0
            applyBuilt(result, clearBatch = false)
            // 「抽干」的判定不能只看 fillToPage 的 noProgress —— 它可能提前因为
            // 页数到顶就 break 了。更稳的推断：自动补满已经加过题（extra>0）、
            // 末页却还是没排满，那就是题源见底了，不是版面限制。
            poolDrained = plan.drained || (plan.extra > 0 && lastContentFillPercent < 84)

            val extraAdded = plan.extra
            val actual = result.paper.questions.size
            toast = buildString {
                append("已生成 $actual 题，共 ${result.pdf.pageCount} 页")
                if (built.size > 1) {
                    append("　已出 A / B 两张：题量与结构一致、题目各不相同")
                }
                if (extraAdded > 0) append("（自动补了 $extraAdded 题，未增加页数）")
                // 去重 / 历史卷避让少给两三题是常态，别动不动报「题量不足」吓人
                val shortage = totalQuestions - actual
                when {
                    // 按单元出卷：这一单元的题本来就有限，印满不了是正常的，别报成错误
                    unitTopicIds.isNotEmpty() -> append("　这一单元的题已全部印上")
                    shortage > maxOf(4, totalQuestions / 5) ->
                        append("　⚠ 可用题量不足 $shortage 题，可减少题量或增选其它题型")
                }
                append("　最后一页正文用了 $lastContentFillPercent%")
                if (unitTopicIds.isEmpty() && lastContentFillPercent < 84) {
                    append("　可在预览页点「补满这一页」继续加题")
                }
            }
            previewOrigin = if (screen == Screen.CREATE) Screen.CREATE else Screen.HOME
            screen = Screen.PREVIEW
        } catch (t: Throwable) {
            android.util.Log.e("PapermillGen", "生成失败 grade=$grade", t)
            toast = "生成失败：${t.message ?: t.javaClass.simpleName}"
        }
        busy = false
    }

    // ---------------------------------------------------------------- 随机一张纸（v0.35.0）
    //
    // 与网页端同一口径：targetPages=1 管正文，answerMode=LAST_PAGE 出答案页；
    // 试排时同时校验「正文一页 + 答案一页」，排版器再把答题线和行距撑到 96%。

    /**
     * 题量试排：装不下就**所有大题一起按比例缩**，空白就往短答题型里加。
     *
     * 以前每轮只缩最大的那一个 —— 七个大题轮流缩一轮才动一圈，
     * 12pt 字号下 12 轮根本压不回一页，界面只会回一句「凑不出来」。
     * 每类缩到 1 题还放不下，才删掉题量最少的那一类；最多 18 轮，全程不落库、不渲染缩略图。
     */
    private suspend fun fitRandomOnePage(seed: Long): Built? {
        var working = LinkedHashMap(counts)
        var best: Built? = null
        var bestScore = -1
        var bestFill = -1f
        var loose: Built? = null
        var looseFill = -1f
        for (attempt in 0 until 18) {
            val probe = withContext(Dispatchers.IO) {
                buildOnce(seed, working, save = false, withPreviews = false)
            }
            val pages = probe.pdf.contentPageCount
            val answerPages = probe.pdf.pageCount - probe.pdf.contentPageCount
            val ratio = contentFillRatio(probe.pdf)
            // App 的题型表比网页端更容易出现长题（科学选择题带选项行），
            // 压到 0.85 仍有 9.35pt，能读；与其为了 0.94 把科目砍光，不如接受轻微缩字。
            val crisp = probe.pdf.typeScale >= 0.85f
            val fit = pages == 1 && answerPages == 1
            // 先挑不缩字的；真凑不出来也要留下「正文一页 + 答案一页但缩过字」的那版 ——
            // 用户点名要的是两张固定纸，不能为了字体大一点就回他一句「凑不出来」。
            //
            // 判据是「能读优先，其次才看铺得满」：旧写法 `ratio > bestFill && crisp` 会让
            // 第一轮那个缩字版（铺得最满）一直压着后面「字正常、只铺 88%」的候选不放，
            // 结果 11pt 也会交出一张 typeScale 0.76 的卷子 —— 用户要的是能读的纸。
            val score = (if (crisp) 1000 else 0) + (ratio * 100).toInt()
            if (fit && score > bestScore) {
                best = probe
                bestScore = score
                bestFill = ratio
            }
            // 正文一页、答案两页：兜底也比交一张两页的正文好
            if (pages == 1 && ratio > looseFill) {
                loose = probe
                looseFill = ratio
            }
            if (fit && crisp && ratio >= 0.9f) return probe

            val entries = working.entries.sortedByDescending { it.value }
            if (entries.isEmpty()) break
            if (!fit || !crisp) {
                val next = LinkedHashMap<QuestionType, Int>()
                var shrunk = false
                entries.forEach { (k, v) ->
                    val nv = (v * 0.82f).roundToInt().coerceAtLeast(1)
                    if (nv != v) shrunk = true
                    next[k] = nv
                }
                if (!shrunk) {
                    if (next.size <= 1) break
                    next.remove(entries.last().key)
                }
                working = next
            } else {
                val dense = entries.firstOrNull { it.key.answerLines == 0 } ?: entries.first()
                working[dense.key] = dense.value + 4
            }
        }
        return best ?: loose
    }

    /**
     * 随机卷只开「每科一个代表题型」：默认卷多学科会铺 7 个大大小小的题型，
     * 七个大题标题本身就占掉小半页，一页装不下就会被压到 72% 字号。
     * 每个科目留一个短答题型，科目照样混着出，字能大一号。
     */
    private fun compactRandomCounts(subs: List<Subject>): LinkedHashMap<QuestionType, Int> {
        val types = GeneratorRegistry.availableFor(grade, subs)
        val out = LinkedHashMap<QuestionType, Int>()
        subs.forEach { s ->
            val t = types.firstOrNull { it.answerLines == 0 && GeneratorRegistry.subjectOf(it) == s }
                ?: types.firstOrNull { GeneratorRegistry.subjectOf(it) == s }
            if (t != null && t !in out) out[t] = 12
        }
        if (out.size < 2) {
            types.filter { it.answerLines == 0 && it !in out }
                .take(3 - out.size)
                .forEach { out[it] = 12 }
        }
        return out.ifEmpty {
            LinkedHashMap(PaperComposer.defaultSpec(grade, subs, Tilt.BALANCED, PaperKind.ALL).counts)
        }
    }

    /**
     * 改完卷面参数后的重排：**种子不变，题还是原来那些**。
     *
     * 和网页端 [retuneRandomPaper] 同一口径。以前用户想「字大一点」，只能在参数页
     * 调完再点「出卷」，而 generate() 默认吃一颗新种子 —— 整张卷换掉，他还得重新
     * 找自己刚看的那几道题。这里沿用当前卷的 seed，只动**排版顺序上最后一个**大题：
     * 超页就从它末尾减几道，空得多就往它尾部补几道；前面的题逐字不动。
     */
    suspend fun retuneRandomPaper() {
        val current = paper ?: return
        if (!randomMode) return
        val seed = current.spec.seed
        var working = LinkedHashMap(current.spec.counts)
        val before = current.questions.size
        busy = true
        try {
            var bestCounts: Map<QuestionType, Int>? = null
            var bestScore = -1
            for (attempt in 0 until 18) {
                val probe = withContext(Dispatchers.IO) {
                    buildOnce(seed, working, save = false, withPreviews = false, avoidRecent = false)
                }
                val contentPages = probe.pdf.contentPageCount
                val answerPages = probe.pdf.pageCount - probe.pdf.contentPageCount
                val ratio = contentFillRatio(probe.pdf)
                val crisp = probe.pdf.typeScale >= 0.85f
                val fit = contentPages == 1 && answerPages == 1
                if (fit) {
                    // 先看字能不能读，再看铺得满不满 —— 与网页端 randomScore 同序
                    val score = (if (crisp) 1000 else 0) + (ratio * 100).toInt()
                    if (score > bestScore) {
                        bestCounts = LinkedHashMap(working)
                        bestScore = score
                    }
                    if (ratio >= 0.86f) break
                }
                // 只动 ordinal 最大的那一类：compose 就是按 ordinal 顺序逐段生成的，
                // 动最后一段不会改变前面各段的随机流与「已用素材」账本。
                val tail = working.entries.filter { it.value > 0 }
                    .maxByOrNull { it.key.ordinal } ?: break
                if (!fit) {
                    if (tail.value <= 1) {
                        if (working.count { it.value > 0 } <= 1) break
                        working.remove(tail.key)
                    } else {
                        working[tail.key] = tail.value - 1
                    }
                } else {
                    working[tail.key] = tail.value + 2
                }
            }
            val chosenCounts = bestCounts
            if (chosenCounts == null) {
                toast = "这个版式下压不进一页，题量已经减到最少；把字号调小一档再试"
                return
            }
            // 试排时不渲染缩略图（省时间），正式落库必须重 build 一次带 previews ——
            // 否则跳到预览页是空白纸，用户会以为重排把卷子弄丢了。
            val final = withContext(Dispatchers.IO) {
                buildOnce(seed, chosenCounts, save = true, withPreviews = true, avoidRecent = false)
            }
            counts = LinkedHashMap(chosenCounts)
            applyBuilt(final)
            randomMode = true
            previewOrigin = if (screen == Screen.CREATE) Screen.CREATE else Screen.HOME
            screen = Screen.PREVIEW
            val delta = final.paper.questions.size - before
            toast = when {
                delta == 0 -> "版式已更新，题目一道没变 · 正文一页 + 答案一页"
                delta > 0 -> "版式已更新，题还是原来那些：补了 $delta 道"
                else -> "版式已更新，题还是原来那些：减了 ${-delta} 道"
            }
        } catch (t: Throwable) {
            toast = "重排失败：${t.message}"
        } finally {
            busy = false
        }
    }

    /**
     * 随机一张纸：一颗新种子 → 试排到一页铺满 → 正式出卷并直接进预览。
     * [subjectKey] 为 ALL 时按当前年级能开的科目混着出；否则只出那一科。
     */
    suspend fun generateRandomOnePage(subjectKey: String = randomSubjectKey) {
        busy = true
        try {
            randomSubjectKey = subjectKey
            val subs = if (subjectKey == "ALL" || subjectKey.isBlank()) {
                Subject.values().filter { it.availableFor(grade) }
            } else {
                listOf(runCatching { Subject.valueOf(subjectKey) }.getOrDefault(Subject.MATH))
            }
            subjects = subs
            subject = subs.first()
            points = emptyList()
            exam = false
            answerMode = AnswerMode.LAST_PAGE
            targetPages = 1
            titleOverride = "随机一张纸"
            counts = compactRandomCounts(subs)

            var seed = kotlin.math.abs(Random().nextLong())
            if (seed <= 0L || seed == lastRandomSeed) seed = (seed % 2147483646L) + 1L
            lastRandomSeed = seed

            val fitted = fitRandomOnePage(seed)
                ?: throw IllegalStateException("这个年级暂时凑不出满页的随机卷")
            counts = LinkedHashMap(fitted.paper.spec.counts)
            val final = withContext(Dispatchers.IO) {
                buildOnce(seed, counts, save = true, withPreviews = true)
            }
            applyBuilt(final)
            randomMode = true
            poolDrained = false
            previewOrigin = if (screen == Screen.CREATE) Screen.CREATE else Screen.HOME
            screen = Screen.PREVIEW
            val answerPages = final.pdf.pageCount - final.pdf.contentPageCount
            toast = "换好了：${final.paper.questions.size} 题 · 正文 ${final.pdf.contentPageCount} 页 + 答案 $answerPages 页 · 铺满 $lastContentFillPercent%"
        } catch (t: Throwable) {
            android.util.Log.e("PapermillGen", "随机出卷失败", t)
            toast = "随机出卷失败：${t.message ?: t.javaClass.simpleName}"
        }
        busy = false
    }

    /**
     * 参数页实时预览：不落库、只渲染第 1 页缩略图。
     *
     * 开了「自动补满整页」时先在后台把题补到真满，再渲染 ——
     * 否则预览永远显示「没满」的那一版，用户开了开关也看不出效果，
     * 只有点「生成」进预览页才发现题量被改过。补满的题数同时回传，界面直接说明。
     */
    suspend fun refreshLivePreview() {
        if (totalQuestions <= 0) {
            livePreview = null
            liveFillPercent = 0
            liveAutoExtra = 0
            return
        }
        runCatching {
            // 预览只走 3 轮：参数页每次改题量都会重排，轮数太多会让缩略图跟不上手指
            val plan = fillToPage(previewSeed, counts, rounds = 3)
            val result = withContext(Dispatchers.IO) {
                val b = buildOnce(previewSeed, plan.counts, save = false)
                val bmp = PdfPreviewRenderer.render(ctx, b.pdf.bytes, scale = 0.75f).firstOrNull()
                Triple(bmp, (contentFillRatio(b.pdf) * 100).toInt(), b.pdf.contentPageCount)
            }
            livePreview = result.first
            liveFillPercent = result.second
            livePages = result.third
            liveAutoExtra = plan.extra
        }
    }

    /** 试卷库里点一张历史卷：同一种子会生成同一套题 */
    /**
     * 「再次编辑」：把一张历史卷的**参数**搬回参数页（v0.18.0）。
     *
     * 和 [reopen] 的区别要讲清楚：
     *  - reopen = 原样再看一遍这张纸（题目是当时生成的那批，参数不重要）；
     *  - editSaved = 拿这张卷当模板，改题量/加题型/换年级再出一张新的。
     *
     * 所以这里必须把 counts 从卷子里读回来 —— 不能像 reopen 那样用
     * `defaultSpec` 的默认配比，否则用户看到的题量和卷子上印的完全不是一回事。
     */
    fun editSaved(saved: SavedPaper) {
        val s = runCatching { Subject.valueOf(saved.subject) }.getOrDefault(Subject.MATH)
        grade = saved.grade
        subject = s
        subjects = listOf(s)
        val restored = LinkedHashMap<QuestionType, Int>()
        saved.counts.forEach { (k, v) ->
            runCatching { QuestionType.valueOf(k) }.getOrNull()?.let { restored[it] = v }
        }
        // 卷里一种题型都读不出来（老版本的备份）时退回默认配比，别给一张空卷
        counts = if (restored.isEmpty()) {
            PaperComposer.defaultSpec(grade, subjects, tilt, kind).counts
        } else {
            restored
        }
        titleOverride = stripCopyLabel(saved.title)
        // 换一个新种子再出卷：否则「编辑」出来的和原卷一模一样，看着像没生效
        previewSeed = System.currentTimeMillis()
        clearUnitFilter()
        showAdvanced = false
        screen = Screen.CREATE
        toast = "已载入「${saved.title}」的参数，改完再点生成"
    }

    /**
     * 去掉标题末尾的「　A 卷 / 　B 卷」。
     *
     * 存进试卷库的标题是**已经拼过后缀**的成品（卷头要印），
     * 拿它当「再次编辑」的模板标题、再走一遍 `currentSpec` 拼后缀，
     * 就会印出「…数学练习　A 卷　A 卷」。这里只剥后缀，标题正文照旧留用。
     */
    private fun stripCopyLabel(title: String): String {
        COPY_LABELS.forEach { label ->
            val suffix = "\u3000$label"
            if (title.endsWith(suffix)) return title.removeSuffix(suffix).trim()
        }
        return title
    }

    /**
     * 把「当前的卷面样式」套到一份 spec 上（v0.18.1）。
     *
     * 重开历史卷原来只搬了标题和种子，页脚 / 行距 / 姓名栏全走 `PaperSpec` 的默认值 ——
     * 用户明明调好了页脚、选了「极窄」，从试卷库点开一张旧卷，印出来又是默认样式，
     * 像是设置丢了。卷面样式是「全局偏好」而不是「这张卷的属性」，所以统一在这里盖。
     */
    private fun PaperSpec.withCurrentLayout(): PaperSpec = copy(
        showNameRow = showNameRow,
        headerOneLine = headerOneLine,
        footerText = footerTextForSpec(),
        showCreatedAt = showCreatedAt,
        showPageNo = showPageNo,
        footerSize = footerSize,
        lineGap = lineGap,
        lineGapCustom = lineGapCustom,
        targetPages = targetPages,
        margin = margin,
        bodySize = bodySize,
    )

    suspend fun reopen(saved: SavedPaper) {
        grade = saved.grade
        subject = runCatching { Subject.valueOf(saved.subject) }.getOrDefault(Subject.MATH)
        subjects = listOf(subject)
        counts = PaperComposer.defaultSpec(grade, subjects, tilt, kind).counts
        titleOverride = saved.title
        busy = true
        try {
            val built = withContext(Dispatchers.IO) {
                val spec = LocalStore.toSpec(saved)
                    .copy(title = saved.title, seed = saved.createdAt)
                    .withCurrentLayout()
                val gp = PaperComposer.compose(spec)
                val rendered = PaperRenderer.render(PaperAssembler.build(gp))
                Built(gp, rendered, PdfPreviewRenderer.render(ctx, rendered.bytes), saved.id)
            }
            applyBuilt(built)
            toast = "已重新打开：${saved.title}"
            previewOrigin = Screen.HISTORY
            screen = Screen.PREVIEW
        } catch (t: Throwable) {
            toast = "打开失败：${t.message}"
        }
        busy = false
    }

    /** 批量导出：把试卷库里最近几套重新排成 PDF，一次交给系统分享。 */
    suspend fun shareRecentPdfs(limit: Int = 5) {
        val list = savedPapers.take(limit.coerceIn(1, 10))
        if (list.isEmpty()) { toast = "试卷库还是空的"; return }
        busy = true
        try {
            val files = withContext(Dispatchers.IO) {
                list.mapIndexed { i, saved ->
                    val spec = LocalStore.toSpec(saved)
                        .copy(title = saved.title, seed = saved.createdAt)
                        .withCurrentLayout()
                    val gp = PaperComposer.compose(spec)
                    val rendered = PaperRenderer.render(PaperAssembler.build(gp))
                    val safe = saved.title.replace(Regex("[\\\\/:*?\"<>|\\s]+"), "-").take(30)
                    PdfExporter.write(ctx, "batch-${i + 1}-${safe}.pdf", rendered.bytes)
                }
            }
            PdfSharer.sharePdfs(ctx, files, "最近 ${files.size} 套试卷")
            toast = "已准备好 ${files.size} 套 PDF，选一个应用发送"
        } catch (t: Throwable) {
            toast = "批量导出失败：${t.message}"
        }
        busy = false
    }

    suspend fun generateMistakePaper() {
        val bucketPool = reviewBucket?.let { name ->
            reviewBuckets().firstOrNull { it.first == name }?.second ?: emptyList()
        }
        val pool = (bucketPool ?: mistakes.filter { it.mastery != "MASTERED" })
            .groupBy { it.topic }
            .flatMap { (_, list) -> list.take(3) }
            .take(40)
        if (pool.isEmpty()) {
            toast = "没有待练的错题（已掌握的不参与组卷）"
            return
        }
        busy = true
        try {
            val built = withContext(Dispatchers.IO) {
                val qs = pool.mapIndexed { i, m ->
                    GeneratedQuestion(
                        no = i + 1,
                        type = runCatching { QuestionType.valueOf(m.type) }.getOrDefault(QuestionType.ORAL),
                        stem = m.stem, answer = m.answer, topic = m.topic,
                    )
                }
                val sections = qs.groupBy { it.type }.entries.mapIndexed { idx, (type, list) ->
                    GeneratedSection(
                        index = idx + 1,
                        title = "${idx + 1}、${type.label}（错题重练）",
                        type = type, questions = list,
                        // 与 PaperComposer 同一套栏数口径，错题卷才不会和普通卷排得不一样
                        columns = if (type.columns <= 1) 1
                        else maxOf(type.columns, columns),
                        answerLines = type.answerLines,
                        instruction = type.instruction,
                    )
                }
                val spec = currentSpec(System.currentTimeMillis()).copy(
                    title = "${subject.label}错题重练",
                    subtitle = "共 ${qs.size} 题　来自错题本",
                    isMistakePaper = true,
                    answerMode = AnswerMode.LAST_PAGE,
                    counts = emptyMap(),
                )
                val gp = GeneratedPaper(spec, sections, qs, System.currentTimeMillis())
                val rendered = PaperRenderer.render(PaperAssembler.build(gp))
                Built(
                    gp, rendered,
                    PdfPreviewRenderer.render(ctx, rendered.bytes),
                    LocalStore.savePaper(ctx, gp, rendered.fileName).id,
                )
            }
            LocalStore.markPracticed(ctx, pool.map { it.id })
            applyBuilt(built)
            toast = "已生成错题重练卷：${built.paper.questions.size} 题"
            previewOrigin = Screen.MISTAKES
            screen = Screen.PREVIEW
        } catch (t: Throwable) {
            toast = "生成失败：${t.message}"
        }
        busy = false
    }

    // ---------------------------------------------------------------- 预览页补题

    private data class AppendProbe(
        val paper: GeneratedPaper,
        val pdf: RenderedPdf,
        val ratio: Float,
        val pages: Int,
    )

    /**
     * 在现有卷子末尾追加 n 道题并试排一次（不落库、不渲染预览）。
     *
     * 新题追加到「最后一个大题」—— 它正好落在最后一页正文上，补它才真的把
     * 那张纸填满；补到第一个大题反而会把后面的版面整体往后推，越补越浪费纸
     * （v0.3.0 就踩过这个坑）。
     */
    private fun probeAppend(base: GeneratedPaper, n: Int): AppendProbe? {
        if (n <= 0) return null
        val last = base.sections.lastOrNull() ?: return null
        val generator = GeneratorRegistry.of(last.type, base.spec.grade) ?: return null
        val ctx2 = GenContext(
            grade = base.spec.grade,
            count = n,
            difficulty = base.spec.difficulty,
            rng = Random(System.nanoTime()),
            blocked = base.questions.map { stableHash(it.stem) }.toMutableSet(),
            subjects = base.spec.effectiveSubjectsForState().toSet(),
            // 补题要的是「真的多出几道新题」。池子抽干就返回空，
            // 否则会把这批题当成没出现过、原样再贴一遍，同一道题在同一张卷里印两次
            allowReuse = false,
        )
        val fresh = generator.generate(ctx2)
        if (fresh.isEmpty()) return null

        val mutable = base.sections.toMutableList()
        val idx = mutable.lastIndex
        mutable[idx] = mutable[idx].copy(questions = mutable[idx].questions + fresh)
        val sections = renumber(mutable)
        val gp = base.copy(sections = sections, questions = sections.flatMap { it.questions })
        val rendered = PaperRenderer.render(PaperAssembler.build(gp))
        return AppendProbe(gp, rendered, contentFillRatio(rendered), rendered.contentPageCount)
    }

    fun changeExtraAdd(delta: Int) {
        extraAddCount = (extraAddCount + delta).coerceIn(1, 30)
    }

    /** 自定义加 N 题：若会多出一张纸，自动退到「不增页」的最大题数 */
    suspend fun addQuestions(n: Int) {
        val gp = paper ?: return
        if (isReference || n <= 0) return
        busy = true
        try {
            val basePages = withContext(Dispatchers.IO) {
                PaperRenderer.render(PaperAssembler.build(gp)).contentPageCount
            }
            val candidates = buildList {
                add(n)
                listOf(0.75f, 0.5f, 0.25f).forEach { f ->
                    val v = (n * f).toInt()
                    if (v > 0) add(v)
                }
                add(1)
            }.distinct()

            var chosen: AppendProbe? = null
            var exhausted = false
            for (candidate in candidates) {
                val probe = withContext(Dispatchers.IO) { probeAppend(gp, candidate) }
                if (probe == null) {
                    exhausted = true
                    continue
                }
                if (probe.pages <= basePages && probe.paper.questions.size > gp.questions.size) {
                    chosen = probe
                    break
                }
            }
            if (chosen != null) {
                applyAppend(chosen, "已加")
            } else {
                toast = if (exhausted) {
                    "这类题暂时抽不出新题了，可回参数页换题型"
                } else {
                    "这一页已经放不下了：再加题会多出一张纸，已取消"
                }
            }
        } catch (t: Throwable) {
            toast = "加题失败：${t.message}"
        }
        busy = false
    }

    /** 「补满这一页」：逐轮试排，只保留「不增页 & 填充率最高」的那一轮 */
    suspend fun fillLastPage() {
        val gp = paper ?: return
        if (isReference) return
        busy = true
        try {
            val basePages = withContext(Dispatchers.IO) {
                PaperRenderer.render(PaperAssembler.build(gp)).contentPageCount
            }
            var best: AppendProbe? = null
            var bestRatio = pdf?.let { contentFillRatio(it) } ?: 0f
            var total = 0
            // 补上去到底有没有多出题。没有 = 题源抽干了（科学题库一个年级就三十几道），
            // 不是「版面排满了」—— 两种情况的说法不能混，否则用户一直点、一直没反应
            var sawMore = false
            val baseSize = gp.questions.size

            for (attempt in 0..5) {
                if (bestRatio >= FILL_TARGET) break
                val step = suggestedExtra(bestRatio)
                if (step <= 0) break
                val want = total + step
                if (want > 40) break
                val probe = withContext(Dispatchers.IO) { probeAppend(gp, want) } ?: break
                if (probe.paper.questions.size > baseSize) sawMore = true
                // 补到多出一张纸、或填充率没有长进，就停，保留上一轮最好的版本
                if (probe.pages > basePages || probe.ratio <= bestRatio + 0.005f) break
                best = probe
                bestRatio = probe.ratio
                total = want
            }

            if (best != null) {
                poolDrained = false
                applyAppend(best, "自动补满，已加")
            } else if (!sawMore) {
                poolDrained = true
                toast = "这一年级的题已经全部用上了（共 $baseSize 道），想多练可以换年级或换科目"
            } else {
                toast = "当前版面已经排得比较满，再加题会多出一张纸"
            }
        } catch (t: Throwable) {
            toast = "补题失败：${t.message}"
        }
        busy = false
    }

    private suspend fun applyAppend(probe: AppendProbe, prefix: String) {
        val baseSize = paper?.questions?.size ?: 0
        val added = probe.paper.questions.size - baseSize
        val total = probe.paper.questions.size
        // 卷头副标题写着「共 N 题」，加题后必须同步，不然印出来数字对不上
        val fixed = probe.paper.copy(
            spec = probe.paper.spec.copy(subtitle = "共 $total 题　满分 ${total * 2} 分"),
        )
        reRender(fixed)
        val type = fixed.sections.lastOrNull()?.type
        if (type != null) {
            val map = LinkedHashMap(counts)
            map[type] = (map[type] ?: 0) + added
            counts = map
        }
        toast = "$prefix $added 题，共 $total 题 / ${probe.pdf.pageCount} 页，" +
            "末页正文 $lastContentFillPercent%，未增加页数"
    }

    // ---------------------------------------------------------------- 单题编辑

    private fun freshQuestion(gp: GeneratedPaper, type: QuestionType): GeneratedQuestion? {
        val generator = GeneratorRegistry.of(type, gp.spec.grade) ?: return null
        val ctx2 = GenContext(
            grade = gp.spec.grade,
            count = 1,
            difficulty = gp.spec.difficulty,
            rng = Random(System.nanoTime()),
            blocked = gp.questions.map { com.papermill.app.domain.generate.stableHash(it.stem) }.toMutableSet(),
            subjects = gp.spec.effectiveSubjectsForState().toSet(),
        )
        return generator.generate(ctx2).firstOrNull()
    }

    /** 所有题目重新连续编号，避免删掉中间一题后题号出现跳号 */
    private fun renumber(sections: List<GeneratedSection>): List<GeneratedSection> {
        var cursor = 0
        return sections.map { s ->
            val qs = s.questions.mapIndexed { i, q -> q.copy(no = cursor + i + 1) }
            cursor += qs.size
            s.copy(questions = qs)
        }
    }

    /**
     * 删题后重建大题（v0.18.3）：题号连续、标题重印、删空的大题整段去掉。
     *
     * 之前只有「加题」会重算标题，删题不会 —— 删掉 3 道口算，标题还印着
     * 「共 60 分」，底下只剩 27 道；某道大题被删空后，序号还会从「一」跳到「三」。
     * 这些在纸上一眼就能看出来，属于「程序算的和印的对不上」那类硬伤。
     */
    private fun rebuildSections(
        sections: List<GeneratedSection>,
        spec: PaperSpec,
    ): List<GeneratedSection> {
        var no = 0
        return sections.filter { it.questions.isNotEmpty() }.mapIndexed { i, s ->
            val qs = s.questions.map { q -> q.copy(no = ++no) }
            s.copy(
                index = i + 1,
                questions = qs,
                // 用 s.name / s.points 重印，而不是按 type 重算：
                // 自编题的名字是用户起的，按类型重算会变回「自编题」、分值也回到 2
                title = PaperComposer.titleFor(
                    name = s.name.ifBlank {
                        PaperComposer.subjectPrefixFor(spec, s.type) + s.type.label
                    },
                    points = s.points,
                    count = qs.size,
                    ordinal = i + 1,
                ),
            )
        }
    }

    /** 删掉一组题并重排（单题删除与批量删除共用，两条路的纸上结果必须一致） */
    private suspend fun commitRemoval(gp: GeneratedPaper, nos: Set<Int>) {
        val stripped = gp.sections.map { s ->
            s.copy(questions = s.questions.filter { it.no !in nos })
        }
        val sections = rebuildSections(stripped, gp.spec)
        reRender(gp.copy(sections = sections, questions = sections.flatMap { it.questions }))
        // 题号整体重排后，之前勾的「第 5 题做错了」已经指向另一道题了 ——
        // 留着比清掉危险得多：用户点「加入错题本」，进错题本的会是别的题。
        // 删题属于「整理卷子」阶段，勾错题属于「批改」阶段，清掉不算打断他。
        wrongNumbers = emptySet()
    }

    /** 换一题：只重出这一道，其它题不动 */
    suspend fun replaceQuestion(no: Int) {
        val gp = paper ?: return
        val old = gp.questions.firstOrNull { it.no == no } ?: return
        busy = true
        try {
            val fresh = withContext(Dispatchers.IO) { freshQuestion(gp, old.type) }
            if (fresh == null) {
                toast = "这类题暂时抽不出新题了，可换其它题型"
            } else {
                val replaced = fresh.copy(no = no)
                lastReroll = old to replaced
                val sections = gp.sections.map { s ->
                    s.copy(questions = s.questions.map { q -> if (q.no == no) replaced else q })
                }
                reRender(gp.copy(sections = sections, questions = sections.flatMap { it.questions }))
                toast = "第 $no 题已换；可在「更多」看前后对照"
            }
        } catch (t: Throwable) {
            toast = "换题失败：${t.message}"
        }
        busy = false
    }

    /** 把最近一次「换一题」还原；只改这一题，其它题和页数不动。 */
    suspend fun restoreLastReroll() {
        val gp = paper ?: return
        val pair = lastReroll ?: run { toast = "还没有换过题"; return }
        busy = true
        try {
            val old = pair.first
            val sections = gp.sections.map { s ->
                s.copy(questions = s.questions.map { q -> if (q.no == old.no) old else q })
            }
            reRender(gp.copy(sections = sections, questions = sections.flatMap { it.questions }))
            lastReroll = null
            toast = "已还原第 ${old.no} 题"
        } catch (t: Throwable) {
            toast = "还原失败：${t.message}"
        }
        busy = false
    }

    /** 删一题：后续题号自动顺延，重新排版 */
    suspend fun removeQuestion(no: Int) {
        val gp = paper ?: return
        if (gp.questions.size <= 1) {
            toast = "至少留一道题"
            return
        }
        busy = true
        try {
            commitRemoval(gp, setOf(no))
            toast = "已删除第 $no 题，题号已顺延"
        } catch (t: Throwable) {
            toast = "删除失败：${t.message}"
        }
        busy = false
    }

    /**
     * 批量删题（v0.18.3）。
     *
     * 用户的原话是「题目清单的支持批量删除」—— 一张 60 题的口算卷要删掉中间
     * 十来道重复的，一题一题点「删这题」要点十几下，而且每删一次整卷重排、
     * 题号重编，点着点着眼花。这里一次删完、一次重排。
     *
     * 两条护栏：「至少留一道题」（跟单题删除一致）；删空的大题整段去掉 ——
     * 只剩个标题底下一道题都没有，印出来像漏印。
     */
    suspend fun removeQuestions(nos: Set<Int>) {
        val gp = paper ?: return
        if (nos.isEmpty()) {
            toast = "先勾选要删的题"
            return
        }
        if (nos.size >= gp.questions.size) {
            toast = "至少留一道题，不能全删"
            return
        }
        busy = true
        try {
            commitRemoval(gp, nos)
            selectedNos = emptySet()
            toast = "已删 ${nos.size} 题，还剩 ${gp.questions.size - nos.size} 题"
        } catch (t: Throwable) {
            toast = "删除失败：${t.message}"
        }
        busy = false
    }

    /** 加一题：跟最后一道题同题型，追加到对应大题末尾并整卷重新编号 */
    /**
     * 在末尾加一题。
     *
     * [type] 为 null 时沿用「最后一题的题型」（老行为，点一下就加）；
     * 指定题型时，卷里已有这道大题就并进去，没有就**新起一道大题** ——
     * 用户的原话是「生成的卷子可以自定义删减添加」，光能删不能挑着加不够用。
     */
    suspend fun appendQuestion(type: QuestionType? = null) {
        val gp = paper ?: return
        val target = type ?: gp.questions.lastOrNull()?.type ?: return
        busy = true
        try {
            val fresh = withContext(Dispatchers.IO) { freshQuestion(gp, target) }
            if (fresh == null) {
                toast = "「${target.label}」暂时抽不出新题了，换一种题型试试"
            } else {
                val mutable = gp.sections.toMutableList()
                val prefix = PaperComposer.subjectPrefixFor(gp.spec, target)
                val at = mutable.indexOfLast { it.type == target }
                if (at >= 0) {
                    // 并进已有的大题：标题里的「共 N 分」得跟着题数重算，
                    // 否则纸上会出现「共 6 分」底下排着 4 道题
                    val merged = mutable[at].questions + fresh
                    mutable[at] = PaperComposer.sectionOf(
                        spec = gp.spec,
                        type = target,
                        questions = merged,
                        ordinal = at + 1,
                        instruction = mutable[at].instruction,
                        prefix = prefix,
                    )
                } else {
                    mutable.add(
                        PaperComposer.sectionOf(
                            spec = gp.spec,
                            type = target,
                            questions = listOf(fresh),
                            ordinal = mutable.size + 1,
                            prefix = prefix,
                        )
                    )
                }
                val sections = renumber(mutable)
                reRender(gp.copy(sections = sections, questions = sections.flatMap { it.questions }))
                toast = "已加 1 道${target.label}，共 ${sections.flatMap { it.questions }.size} 题"
            }
        } catch (t: Throwable) {
            toast = "加题失败：${t.message}"
        }
        busy = false
    }

    /**
     * 这张卷现在还能加哪些题型。
     *
     * 只列「当前年级 + 已选科目能真正出题」的，跟参数页的题型库同一套判断 ——
     * 列出来点了却抽不出题，比不给这个入口更糟。
     */
    fun addableTypes(): List<QuestionType> {
        // 没有在看的卷子就没有「加题」这回事，直接空列表（面板只在预览页开）
        val spec = paper?.spec ?: return emptyList()
        return GeneratorRegistry.availableFor(spec.grade, spec.effectiveSubjectsForState())
    }

    private suspend fun reRender(gp: GeneratedPaper) {
        val rendered = withContext(Dispatchers.IO) {
            val r = PaperRenderer.render(PaperAssembler.build(gp))
            r to PdfPreviewRenderer.render(ctx, r.bytes)
        }
        paper = gp
        pdf = rendered.first
        previews = rendered.second
        previewPage = previewPage.coerceIn(0, (rendered.second.size - 1).coerceAtLeast(0))
        wrongNumbers = emptySet()
    }

    // ---------------------------------------------------------------- 速查表 / 每日一练

    suspend fun renderReference(sheet: ReferenceSheet) {
        busy = true
        try {
            val result = withContext(Dispatchers.IO) {
                val r = PaperRenderer.render(ReferenceRenderer.build(sheet))
                r to PdfPreviewRenderer.render(ctx, r.bytes)
            }
            pdf = result.first
            previews = result.second
            previewPage = 0
            paper = null
            savedPaperId = ""
            wrongNumbers = emptySet()
            showQuestionList = false
            isReference = true
            toast = "《${sheet.title}》共 ${result.first.pageCount} 页，可直接打印"
            previewOrigin = Screen.REFERENCE
            screen = Screen.PREVIEW
        } catch (t: Throwable) {
            toast = "生成速查表失败：${t.message}"
        }
        busy = false
    }

    /** 练习纸：一页铺满，横版那张会同时把打印框切到 A4 横向 */
    suspend fun renderPractice(sheet: PracticeSheet) {
        busy = true
        try {
            val result = withContext(Dispatchers.IO) {
                val r = PaperRenderer.render(PracticeRenderer.build(sheet))
                r to PdfPreviewRenderer.render(ctx, r.bytes)
            }
            pdf = result.first
            previews = result.second
            previewPage = 0
            paper = null
            savedPaperId = ""
            wrongNumbers = emptySet()
            showQuestionList = false
            isReference = true
            toast = "《${sheet.title}》1 页 ${sheet.orientation.shortLabel}，已铺满整页，可直接打印"
            previewOrigin = Screen.REFERENCE
            screen = Screen.PREVIEW
        } catch (t: Throwable) {
            toast = "生成练习纸失败：${t.message}"
        }
        busy = false
    }

    /** 每天一份不重样：以当天日期为种子，混合该年级 3 门主科 */
    suspend fun generateDaily(
        dateStr: String = SimpleDateFormat("yyyy-MM-dd", Locale.CHINA).format(Date()),
    ) {
        // 科学不算主科：混进来的话，一二年级的「每日一练」会变成 数+语+科学，
        // 把英语挤掉。想要科学就用「选个卷子」单独出。
        val picked = Subject.values()
            .filter { it != Subject.SCIENCE && it.availableFor(grade) }
            .take(3)
        subjects = picked
        subject = picked.first()
        val types = GeneratorRegistry.availableFor(grade, picked)
        val map = LinkedHashMap<QuestionType, Int>()
        types.firstOrNull { it == QuestionType.ORAL || it == QuestionType.RATIONAL }
            ?.let { map[it] = 20 }
        types.filter { it.answerLines == 0 && it != QuestionType.KNOWLEDGE && it !in map }
            .take(2).forEach { map[it] = 8 }
        if (QuestionType.KNOWLEDGE in types) map[QuestionType.KNOWLEDGE] = 6
        counts = map
        titleOverride = "${GradeProfiles.gradeLabel(grade)} · 每日一练 · $dateStr"
        val seed = seedForDate(dateStr)
        generate(seed)
        dailyLog = (listOf(DailyLog(dateStr, seed)) + dailyLog.filter { it.date != dateStr }).take(60)
        saveSettings()
    }

    // ---------------------------------------------------------------- 打印 / 导出

    /**
     * 把一份生成结果推上界面。
     *
     * [clearBatch] 默认清掉 A/B 批 —— 打开历史卷、错题卷、每日一练都会经过这里，
     * 不清的话预览页会残留上一批的「A 卷 / B 卷」切换，点下去跳到一个毫不相干的卷子。
     * 只有 generate() 自己（以及 A/B 之间切换）需要保留整批。
     */
    private fun applyBuilt(b: Built, clearBatch: Boolean = true) {
        if (clearBatch) {
            batchBuilt = emptyList()
            activeCopy = 0
        }
        paper = b.paper
        pdf = b.pdf
        previews = b.previews
        previewPage = 0
        savedPaperId = b.savedId
        wrongNumbers = emptySet()
        showQuestionList = false
        isReference = false
        refreshLists()
    }

    suspend fun print(activity: Activity) {
        val current = pdf ?: return
        busy = true
        try {
            PrintLauncher.print(activity, paper?.spec?.title ?: "练习卷", current)
            toast = "已调起系统打印框：选择奔图 M1（共 ${current.pageCount} 页）"
        } catch (t: Throwable) {
            toast = "打印失败：${t.message}"
        }
        busy = false
    }

    fun savePdf(): File? {
        val current = pdf ?: return null
        val file = PdfExporter.write(ctx, current.fileName, current.bytes)
        toast = "已保存：${file.absolutePath}"
        return file
    }

    fun sharePdf() {
        val file = savePdf() ?: return
        runCatching { PdfSharer.share(ctx, file, paper?.spec?.title ?: "练习卷") }
            .onFailure { toast = "分享失败：${it.message}" }
    }

    /**
     * 把当前卷的每一页导出成 PNG，并一次性交给分享面板。
     *
     * 为什么要有这条路：奔图云打印小程序、微信里的一些打印号只收图片不收 PDF；
     * 老师把卷子发群里让家长自己打印时，图片也比 PDF 更容易在手机上直接打。
     *
     * 渲染倍率用 [EXPORT_IMAGE_SCALE]（高于预览的 1.5），因为预览只求看得清，
     * 导出是要落到纸上或放大看的 —— 用预览那张图导出，1 页 A4 只有 892px 宽，
     * 打印出来字会发虚。
     */
    suspend fun exportImages() {
        val current = pdf ?: return
        busy = true
        try {
            val files = withContext(Dispatchers.IO) {
                val dir = File(PdfExporter.papersDir(ctx), "images").apply { mkdirs() }
                val base = current.fileName.substringBeforeLast('.').ifBlank { "试卷" }
                PdfPreviewRenderer.render(ctx, current.bytes, scale = EXPORT_IMAGE_SCALE)
                    .mapIndexed { i, image ->
                        val file = File(dir, "${base}_第${i + 1}页.png")
                        FileOutputStream(file).use { out ->
                            image.asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, out)
                        }
                        file
                    }
            }
            if (files.isEmpty()) {
                toast = "没有可导出的页"
            } else {
                toast = "已导出 ${files.size} 张图片到 ${files.first().parent}/"
                runCatching { PdfSharer.shareImages(ctx, files, paper?.spec?.title ?: "练习卷") }
                    .onFailure { toast = "图片已存好，但打开分享面板失败：${it.message}" }
            }
        } catch (t: Throwable) {
            toast = "导出图片失败：${t.message ?: t.javaClass.simpleName}"
        }
        busy = false
    }

    fun addWrongToMistakes() {
        val gp = paper ?: return
        val added = LocalStore.addMistakes(ctx, gp, savedPaperId, wrongNumbers)
        // v0.32.0：全对也要留一条，否则学习报告只有错题数，算不出真实正确率。
        val title = titleOverride?.takeIf { it.isNotBlank() }
            ?: "${GradeProfiles.gradeLabel(grade)} · ${subject.label}"
        practiceLog = (listOf(
            PracticeLog(
                date = SimpleDateFormat("yyyy-MM-dd", Locale.CHINA).format(Date()),
                total = gp.questions.size,
                wrong = wrongNumbers.size,
                grade = grade,
                subject = subject.name,
                title = title,
            )
        ) + practiceLog).take(200)
        saveSettings()
        refreshLists()
        toast = if (wrongNumbers.isEmpty()) "这份全对，已记进学习报告"
        else "已加入错题本：$added 道（重复的题只更新状态）"
        wrongNumbers = emptySet()
    }

    fun toggleWrong(no: Int) {
        val set = wrongNumbers.toMutableSet()
        if (!set.add(no)) set.remove(no)
        wrongNumbers = set
    }

    fun setMastery(id: String, value: String) {
        LocalStore.setMastery(ctx, id, value)
        refreshLists()
    }

    // ---------------------------------------------------------------- 备份

    fun exportBackup(): File {
        val file = File(PdfExporter.papersDir(ctx), "卷子备份_${System.currentTimeMillis()}.json")
        file.writeText(LocalStore.exportAll(ctx))
        toast = "备份已存到：${file.absolutePath}"
        return file
    }

    fun importBackup(uri: Uri) {
        val text = runCatching {
            ctx.contentResolver.openInputStream(uri)?.bufferedReader()?.use { it.readText() }
        }.getOrNull()
        toast = if (text != null && LocalStore.importAll(ctx, text)) {
            // v0.32.0：备份里现在带偏好设置（预设 / 打印预设 / 反馈 / dock 布局），
            // 必须重新套用一次，否则界面还停在导入前的状态，像「只恢复了一半」。
            applySettings(LocalStore.loadSettings(ctx))
            refreshLists()
            "完整设置包已恢复"
        } else "备份文件读取失败或格式不对"
    }

    fun shareBackup() {
        val file = exportBackup()
        val uri = androidx.core.content.FileProvider.getUriForFile(
            ctx, "${ctx.packageName}.fileprovider", file,
        )
        val send = Intent(Intent.ACTION_SEND).apply {
            type = "application/json"
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        runCatching {
            ctx.startActivity(
                Intent.createChooser(send, "发送备份").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
        }.onFailure { toast = "分享失败：${it.message}" }
    }

    // ---------------------------------------------------------------- v0.32.0 学习报告

    /** 累计做了多少道、平均正确率；没批改过就返回 null，不画编造的趋势。 */
    fun practiceAccuracy(): Pair<Int, Int?> {
        val total = practiceLog.sumOf { it.total }
        val wrong = practiceLog.sumOf { it.wrong }
        return total to if (total == 0) null else ((1f - wrong.toFloat() / total) * 100).roundToInt()
    }

    fun dailyStreak(): Int = dailyLog.streak()

    /** 1/3/7 天复习桶：按错题距今天数分组，已标「掌握」的不再排。 */
    fun reviewBuckets(): List<Pair<String, List<MistakeItem>>> {
        val now = System.currentTimeMillis()
        val day = 86_400_000L
        val buckets = linkedMapOf(
            "1 天" to ArrayList<MistakeItem>(),
            "3 天" to ArrayList<MistakeItem>(),
            "7 天" to ArrayList<MistakeItem>(),
            "超过 7 天" to ArrayList<MistakeItem>(),
        )
        mistakes.filter { it.mastery != "MASTERED" }.forEach { m ->
            val days = maxOf(0L, (now - m.wrongAt) / day)
            val key = when {
                days <= 1 -> "1 天"
                days <= 3 -> "3 天"
                days <= 7 -> "7 天"
                else -> "超过 7 天"
            }
            buckets.getValue(key).add(m)
        }
        return buckets.map { it.key to it.value }
    }

    suspend fun generateReviewPaper(bucket: String) {
        reviewBucket = bucket
        generateMistakePaper()
        reviewBucket = null
    }

    // ---------------------------------------------------------------- v0.31.0 工作台增强

    /** 题库体检：App 端与网页端同口径——只报真实条数，不报编造的覆盖率。 */
    fun contentHealthRows(): List<Triple<String, String, String>> {
        ExamBank.warmUp(ctx)
        fun level(n: Int, good: Int, ok: Int) = when {
            n >= good -> "充足"
            n >= ok -> "可用"
            else -> "偏少"
        }
        return listOf(
            Triple("真题库", "${ExamBank.items.size} 道", level(ExamBank.items.size, 10000, 1000)),
            Triple("课标题库", "${CurriculumBank.totalQuestions()} 道", level(CurriculumBank.totalQuestions(), 8000, 1000)),
            Triple("小学科学", "${ScienceBank.total()} 道", level(ScienceBank.total(), 500, 100)),
            Triple("参考词表", "${RefBank.cnWords.size + RefBank.enWords.size} 词", "可用"),
        )
    }

    fun savePreset(name: String) {
        val used = if (countsLocked && counts.isNotEmpty()) counts else PaperComposer.defaultSpec(grade, subjects, tilt, kind).counts
        val p = PaperPreset(
            id = "u_${System.currentTimeMillis().toString(36)}",
            name = name.ifBlank { "${GradeProfiles.gradeLabel(grade)} · ${subjects.firstOrNull()?.label ?: subject.label}" },
            grade = grade,
            subjectCodes = subjects.joinToString(",") { it.name }.ifBlank { subject.name },
            counts = used.mapKeys { it.key.name },
            difficulty = difficulty, tilt = tilt.name, kind = kind.name, term = term,
            columns = columns, targetPages = targetPages, margin = margin, bodySize = bodySize,
            lineGap = lineGap.name, orientation = orientation.name,
            createdAt = SimpleDateFormat("yyyy-MM-dd", Locale.getDefault()).format(Date()),
        )
        presets = (listOf(p) + presets).take(12)
        saveSettings()
        toast = "已存常用设置：${p.name}"
    }

    fun applyPreset(p: PaperPreset) {
        grade = p.grade.coerceIn(0, 9)
        subjects = p.subjectCodes.split(',').mapNotNull { runCatching { Subject.valueOf(it.trim()) }.getOrNull() }
            .ifEmpty { listOf(Subject.MATH) }
        subject = subjects.first()
        counts = p.counts.mapNotNull { (k, v) ->
            runCatching { QuestionType.valueOf(k) }.getOrNull()?.let { it to v.coerceIn(1, 100) }
        }.toMap()
        countsLocked = counts.isNotEmpty()
        difficulty = p.difficulty.coerceIn(1, 3)
        tilt = runCatching { Tilt.valueOf(p.tilt) }.getOrDefault(Tilt.BALANCED)
        kind = runCatching { PaperKind.valueOf(p.kind) }.getOrDefault(PaperKind.ALL)
        term = p.term.coerceIn(0, 2)
        columns = p.columns.coerceIn(1, 4)
        targetPages = p.targetPages.coerceIn(0, 8)
        margin = p.margin.coerceIn(8f, 60f)
        bodySize = p.bodySize.coerceIn(8f, 14f)
        lineGap = runCatching { LineGap.valueOf(p.lineGap) }.getOrDefault(LineGap.COMPACT)
        orientation = runCatching { PageOrientation.valueOf(p.orientation) }.getOrDefault(PageOrientation.PORTRAIT)
        titleOverride = null
        normalizeKind()
        saveSettings()
        toast = "已套用「${p.name}」"
    }

    fun savePrintPreset() {
        val values = mapOf(
            "margin" to margin.toString(), "bodySize" to bodySize.toString(),
            "lineGap" to lineGap.name, "lineGapCustom" to lineGapCustom.toString(),
            "columns" to columns.toString(), "orientation" to orientation.name,
            "headerOneLine" to headerOneLine.toString(), "showNameRow" to showNameRow.toString(),
            "targetPages" to targetPages.toString(),
        )
        val p = PrintPreset("pr_${System.currentTimeMillis().toString(36)}", "${orientation.shortLabel} ${margin.toInt()}pt · ${bodySize.toInt()}pt", values)
        printPresets = (listOf(p) + printPresets).take(8)
        saveSettings()
        toast = "已存打印预设：${p.name}"
    }

    fun applyPrintPreset(p: PrintPreset) {
        p.values.forEach { (k, v) ->
            when (k) {
                "margin" -> margin = v.toFloatOrNull()?.coerceIn(8f, 60f) ?: margin
                "bodySize" -> bodySize = v.toFloatOrNull()?.coerceIn(8f, 14f) ?: bodySize
                "lineGap" -> lineGap = runCatching { LineGap.valueOf(v) }.getOrDefault(lineGap)
                "lineGapCustom" -> lineGapCustom = v.toFloatOrNull()?.coerceIn(0f, 24f) ?: lineGapCustom
                "columns" -> columns = v.toIntOrNull()?.coerceIn(1, 4) ?: columns
                "orientation" -> orientation = runCatching { PageOrientation.valueOf(v) }.getOrDefault(orientation)
                "headerOneLine" -> headerOneLine = v.toBoolean()
                "showNameRow" -> showNameRow = v.toBoolean()
                "targetPages" -> targetPages = v.toIntOrNull()?.coerceIn(0, 8) ?: targetPages
            }
        }
        saveSettings()
        toast = "已套用打印预设：${p.name}"
    }

    fun addFeedback(reason: String, note: String) {
        val qs = paper?.questions?.filter { it.no in selectedNos }.orEmpty()
        if (qs.isEmpty()) { toast = "先勾选要反馈的题"; return }
        val day = SimpleDateFormat("yyyy-MM-dd", Locale.getDefault()).format(Date())
        val added = qs.map { q ->
            QuestionFeedback(
                id = "f_${System.currentTimeMillis().toString(36)}_${q.no}", no = q.no, reason = reason, note = note,
                stem = q.stem, answer = q.answer, at = day,
            )
        }
        feedback = (added + feedback).take(200)
        saveSettings()
        toast = "已记下 ${added.size} 道题的反馈"
    }

    fun feedbackText(): String = buildString {
        append("试卷工坊 · 题目反馈\n")
        append("导出时间：${SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.getDefault()).format(Date())}\n\n")
        if (feedback.isEmpty()) append("（暂无反馈）\n")
        feedback.forEach {
            append("${it.no}. [${it.reason}] ${it.stem}\n")
            append("   答案：${it.answer}\n")
            if (it.note.isNotBlank()) append("   备注：${it.note}\n")
            append("   日期：${it.at}\n\n")
        }
    }

    private fun shareTextFile(name: String, text: String) {
        val file = File(ctx.cacheDir, name)
        file.writeText(text)
        val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.fileprovider", file)
        val send = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, text)
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        runCatching {
            ctx.startActivity(Intent.createChooser(send, "发送反馈").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }.onFailure { toast = "分享失败：${it.message}" }
    }

    fun shareFeedback() {
        if (feedback.isEmpty()) { toast = "还没有反馈"; return }
        shareTextFile("papermill-feedback.txt", feedbackText())
    }

    suspend fun importBankPack(uri: Uri) {
        val raw = withContext(Dispatchers.IO) {
            ctx.contentResolver.openInputStream(uri)?.bufferedReader()?.use { it.readText() }
        }
        if (raw.isNullOrBlank()) { toast = "题库包读取失败"; return }
        val info = runCatching { ExamBank.previewPack(raw) }
            .onFailure { toast = "题库包格式不对：${it.message}" }
            .getOrNull() ?: return
        // 只暂存，不落盘 —— 用户点「确认导入」才覆盖当前题库。
        pendingBankPack = raw to info
    }

    fun confirmBankPack() {
        val (raw, info) = pendingBankPack ?: return
        val n = runCatching { ExamBank.importPack(ctx, raw) }
            .onFailure { toast = "导入失败：${it.message}" }
            .getOrNull() ?: return
        bankPackName = info.source.takeIf { it != "未标注" } ?: "导入的题库包"
        bankPackCount = n
        saveSettings()
        pendingBankPack = null
        toast = "已载入题库包：$n 道 · 校验值 ${info.checksum}"
    }

    fun cancelBankPack() {
        pendingBankPack = null
    }

    fun clearBankPack() {
        ExamBank.clearOverride(ctx)
        bankPackName = ""
        bankPackCount = 0
        saveSettings()
        toast = "已恢复内置题库"
    }

    // ---------------------------------------------------------------- 更新

    suspend fun checkUpdate() {
        updateInfo = "正在检查更新…"
        val release = UpdateChecker.check()
        updateRelease = release
        updateInfo = when {
            release == null -> "检查失败（可能访问不到 GitHub），可到「打印帮助」里手动打开仓库"
            UpdateChecker.isNewer(release.version, versionName) ->
                "发现新版本 ${release.version}：${release.name}"
            else -> "已是最新版本 $versionName"
        }
    }

    /**
     * 在 App 内把新版 APK 下下来，下完直接调系统安装器（v0.26.0）。
     *
     * 用户原来的要求：「下载更新，直接在 app 内下载，下载完直接调用系统来安装」。
     * 以前这里是 `openUrl(apkUrl)`，甩给浏览器 —— 下完还得自己翻通知栏点安装。
     *
     * 下载失败不静默：把原因写进 [updateInfo]，用户知道是网络问题还是别的问题。
     */
    suspend fun downloadUpdate() {
        val release = updateRelease ?: return
        val url = release.apkUrl ?: return
        if (updateDownloading) return
        updateDownloading = true
        updatePercent = 0
        updateSavedApk = null
        val main = android.os.Handler(android.os.Looper.getMainLooper())
        try {
            val apk = UpdateChecker.download(ctx, url, release.version) { done, total ->
                if (total > 0) {
                    val p = ((done * 100) / total).toInt().coerceIn(0, 100)
                    // 回调在 IO 线程，改 Compose 状态要回主线程
                    main.post { updatePercent = p }
                }
            }
            main.post {
                updateSavedApk = apk
                updateInfo = "已下载 ${release.version}，正在调起安装"
            }
            installApk(apk)
        } catch (e: Exception) {
            updateInfo = "下载失败：${e.message ?: "网络不通，换个网络再试"}"
        } finally {
            updateDownloading = false
        }
    }

    /**
     * 调系统安装器装本地 APK。
     *
     * Android 8 起装「未知来源」的应用要单独授权：没授权就跳授权页，
     * 回来再点一次「安装」就行（安装包还在 [updateSavedApk] 里，不用重下）。
     */
    fun installApk(file: File) {
        if (!file.exists()) {
            toast = "安装包不见了，重新下载一次"
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !ctx.packageManager.canRequestPackageInstalls()
        ) {
            toast = "请先允许「安装未知应用」，回来点「安装」"
            runCatching {
                ctx.startActivity(
                    Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${ctx.packageName}"),
                    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                )
            }.onFailure {
                toast = "打不开授权页，请到系统设置里手动允许安装"
            }
            return
        }
        runCatching {
            val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.fileprovider", file)
            ctx.startActivity(
                Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, "application/vnd.android.package-archive")
                    // 少了 FLAG_GRANT_READ_URI_PERMISSION，安装器打不开 content:// 会直接崩
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            )
        }.onFailure {
            toast = "调不起安装器：${it.message}"
        }
    }

    /**
     * 上一次下好的安装包还在不在磁盘上。
     *
     * [updateSavedApk] 只在内存里，App 被系统回收或用户手动划掉就没了，但文件还躺在
     * cacheDir 里。用户被弹去「允许安装未知应用」再回来时，不该被迫重下 3MB。
     * 按版本号取文件，免得缓存里躺着上一版的包时「点 v0.27 装成 v0.26」。
     */
    fun cachedUpdateApk(): File? {
        val v = updateRelease?.version ?: return null
        val f = File(ctx.cacheDir, "updates/papermill-${v.filter { it.isDigit() || it == '.' }}.apk")
        return if (f.exists() && f.length() > 512 * 1024) f else null
    }

    fun openUrl(url: String) {
        runCatching {
            ctx.startActivity(
                Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
        }.onFailure { toast = "打开失败：${it.message}" }
    }

    // ---------------------------------------------------------------- 本地 PDF

    /**
     * 演示：用户自己选的 PDF（老师发的卷子、自己下的教材）。
     *
     * 为什么不放进 assets：那属于**用户自己的副本**，App 只是个打印工具。
     * 我们只把它复制进 cacheDir 临时用，不落数据目录、不上传、不打进包，
     * 也就不存在任何再分发问题。
     */
    var localPdf by mutableStateOf<LocalPdf?>(null)
        private set

    suspend fun openLocalPdf(uri: Uri) {
        busy = true
        try {
            val loaded = withContext(Dispatchers.IO) { loadLocalPdf(uri) }
            localPdf = loaded
            screen = Screen.LOCAL_PDF
            toast = "已读取 ${loaded.pages} 页，点「系统打印」选奔图 M1"
        } catch (t: Throwable) {
            toast = "读取失败：${t.message ?: t.javaClass.simpleName}"
        }
        busy = false
    }

    private fun loadLocalPdf(uri: Uri): LocalPdf {
        val name = queryDisplayName(uri)
        val target = File(ctx.cacheDir, "local_print.pdf")
        ctx.contentResolver.openInputStream(uri)?.use { input ->
            target.outputStream().use { out -> input.copyTo(out) }
        } ?: error("读不到这个文件，换个位置试试")

        val pfd = ParcelFileDescriptor.open(target, ParcelFileDescriptor.MODE_READ_ONLY)
        val renderer = PdfRenderer(pfd)
        val pages = renderer.pageCount
        var preview: ImageBitmap? = null
        var landscape = false
        if (pages > 0) {
            val page = renderer.openPage(0)
            landscape = page.width > page.height
            // 缩略图按最长边 900px 收一下：A4 原尺寸位图要 15MB，一进页面就掉帧
            val scale = 900f / maxOf(page.width, page.height).coerceAtLeast(1)
            val w = (page.width * minOf(1f, scale)).toInt().coerceAtLeast(1)
            val h = (page.height * minOf(1f, scale)).toInt().coerceAtLeast(1)
            val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
            bmp.eraseColor(android.graphics.Color.WHITE)
            page.render(bmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
            page.close()
            preview = bmp.asImageBitmap()
        }
        renderer.close()
        pfd.close()
        return LocalPdf(target, name, pages, preview, landscape)
    }

    private fun queryDisplayName(uri: Uri): String {
        val fallback = "本地文档.pdf"
        return runCatching {
            ctx.contentResolver.query(uri, null, null, null, null)?.use { c ->
                val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0 && c.moveToFirst()) c.getString(idx) else null
            }
        }.getOrNull() ?: fallback
    }

    suspend fun printLocalPdf(activity: Activity) {
        val doc = localPdf ?: return
        if (doc.pages <= 0) {
            toast = "这个 PDF 没有可打印的页"
            return
        }
        busy = true
        try {
            PrintLauncher.printFile(activity, doc.name, doc.file, doc.pages, doc.landscape)
            toast = "已调起系统打印：在打印机列表里选奔图 M1"
        } catch (t: Throwable) {
            toast = "打印失败：${t.message ?: t.javaClass.simpleName}"
        }
        busy = false
    }

    fun openPrintSettings() = PrintServiceProbe.openSettings(ctx)
}

private fun daySeed(): Long = seedForDate(SimpleDateFormat("yyyy-MM-dd", Locale.CHINA).format(Date()))

private fun seedForDate(dateStr: String): Long =
    dateStr.replace("-", "").toLongOrNull() ?: System.currentTimeMillis()

/** 连续天数：今天没做就从昨天往前数，避免一大早就把连续记录清零。 */
private fun List<DailyLog>.streak(): Int {
    val have = map { it.date }.toSet()
    val cal = java.util.Calendar.getInstance(Locale.CHINA)
    val key = {
        SimpleDateFormat("yyyy-MM-dd", Locale.CHINA).format(cal.time)
    }
    if (!have.contains(key())) cal.add(java.util.Calendar.DAY_OF_MONTH, -1)
    var n = 0
    while (have.contains(key())) {
        n += 1
        cal.add(java.util.Calendar.DAY_OF_MONTH, -1)
    }
    return n
}

private fun todayText(): String = SimpleDateFormat("M 月 d 日", Locale.CHINA).format(Date())

private fun PaperSpec.effectiveSubjectsForState(): List<Subject> =
    if (subjects.isEmpty()) listOf(subject) else subjects

/**
 * 数据获取步骤判定失败时的一项检查：把传给工具的入参和工具的返回值分别序列化，
 * 各取前 16000 个字符，与失败特征表比对；写入类工具再检查实际写入的条数。
 *
 * 对应交底书《数据获取步骤的服务端直调》的 S6 第 2、3 项，以及实施例四、实施例五。
 */
import { describe, it, expect } from "vitest";
import { detectIOContamination } from "../mission-executor";

const CLEAN = { contaminated: false };

/** 上游跨语言改写留下的占位内容：第 2 篇没有改写成功 */
const REWRITE_ARTICLES = [
  { title: "Three new bus routes launched in the city", body: "The city launched three new bus routes today.", language: "en" },
  { title: "[NEEDS REVIEW] 我市新增三条公交专线", body: "LLM did not return a rewrite", language: "en" },
];

/** 只在返回值的 text 字段里放一段文字 */
const textResult = (text: string) => detectIOContamination(null, { text });

/** 入库步骤收到 3 条、写入 2 条，跳过列表里有一项 */
const skippedResult = (reason: string) =>
  detectIOContamination(null, { totalRequested: 3, totalCreated: 2, skipped: [{ index: 2, title: "第二条", reason }] });

/** 稿件入库步骤：返回值是入库结果，入参无关紧要 */
const archiveResult = (result: unknown) => detectIOContamination({ articles: [] }, result, "archive_to_drafts");

/** 一项跳过记录：原因是来源地址重复，带着已有稿件的标识 */
const skippedDuplicates = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    index: index + 1,
    reason: "duplicate_source_url",
    existingArticleId: `article-existing-${index + 1}`,
  }));

/** 稿件入库请求 5 条、全部因为来源地址重复被跳过、返回值里带有可用稿件的返回值 */
const dedupOnlyResult = (overrides: Record<string, unknown> = {}) => ({
  success: true,
  totalRequested: 5,
  totalCreated: 0,
  totalSkipped: 5,
  skipped: skippedDuplicates(5),
  articles: [{ id: "article-existing-1" }],
  ...overrides,
});

describe("失败特征表：返回值里带着上游的失败痕迹", () => {
  it("上游写入的待复核标记 [NEEDS REVIEW]", () => {
    expect(textResult("[NEEDS REVIEW] 我市新增三条公交专线")).toEqual({
      contaminated: true,
      pattern: "needs_review_fallback",
      sample: '{"text":"[NEEDS REVIEW] 我市新增三条公交专线"}',
    });
    // 标记里的空白和大小写可以不同
    expect(textResult("[needs  review] 另一篇")).toMatchObject({ pattern: "needs_review_fallback" });
  });

  it("上游写入的英文句子 LLM did not return a rewrite", () => {
    expect(textResult("LLM did not return a rewrite")).toMatchObject({ contaminated: true, pattern: "llm_no_rewrite" });
    // 词与词之间的空白可以不同
    expect(textResult("LLM   did not   return a rewrite")).toMatchObject({ pattern: "llm_no_rewrite" });
  });

  it.each(["fail", "failed", "error", "timeout"])("抓取状态字段的取值是 %s", (status) => {
    const detection = detectIOContamination(null, {
      results: [
        { title: "国产大飞机C919开通首条国际航线", url: "https://example.com/a", fetchStatus: "ok" },
        { title: "第二条", fetchStatus: status },
      ],
    });

    expect(detection).toMatchObject({ contaminated: true, pattern: "fetch_status_failed" });
  });

  it("回退标记字段的取值是 true", () => {
    expect(detectIOContamination(null, { text: "改写结果", fallback: true })).toMatchObject({
      contaminated: true,
      pattern: "fallback_marker",
    });
  });

  it("带错误码的错误对象", () => {
    const detection = detectIOContamination(null, {
      items: [{ index: 1, error: { code: "fetch_failed", message: "网页读取失败" } }],
    });

    expect(detection).toMatchObject({ contaminated: true, pattern: "explicit_error_field" });
  });

  it("上游写入的中文句子“该条 LLM 调用失败”", () => {
    expect(textResult("第 3 篇：该条 LLM 调用失败，已跳过")).toMatchObject({
      contaminated: true,
      pattern: "translation_failure_zh",
    });
  });

  it.each(["error", "failed", "timeout"])("跳过列表里有原因字段，取值是 %s", (reason) => {
    expect(skippedResult(reason)).toMatchObject({ contaminated: true, pattern: "skipped_with_reason" });
  });

  it("各项的取值不是失败时都不命中", () => {
    expect(textResult("[NEEDED REVIEW] 不是待复核标记")).toEqual(CLEAN);
    expect(textResult("LLM 返回了改写结果")).toEqual(CLEAN);
    expect(detectIOContamination(null, { results: [{ title: "第一条", fetchStatus: "ok" }, { fetchStatus: "success" }] })).toEqual(CLEAN);
    expect(detectIOContamination(null, { text: "改写结果", fallback: false })).toEqual(CLEAN);
    expect(detectIOContamination(null, { items: [{ index: 1, error: "网页读取失败" }, { index: 2, error: null }] })).toEqual(CLEAN);
    expect(textResult("该条 LLM 调用成功")).toEqual(CLEAN);
    expect(skippedResult("duplicate_source_url")).toEqual(CLEAN);
  });
});

describe("入参和返回值分别比对", () => {
  it("上游的占位内容通过参数模板流入入库步骤：入库成功，仍然在入参里匹配到待复核标记", () => {
    const params = { articles: REWRITE_ARTICLES, initialStatus: "draft", dedupBySourceUrl: false };
    const result = { success: true, totalRequested: 2, totalCreated: 2, created: [{ id: "article-1" }, { id: "article-2" }] };

    const detection = detectIOContamination(params, result, "archive_to_drafts");

    expect(detection).toEqual({
      contaminated: true,
      // 同一段文字里同时有待复核标记和英文句子，先匹配到的是失败特征表里靠前的那一项
      pattern: "needs_review_fallback",
      sample: '.","language":"en"},{"title":"[NEEDS REVIEW] 我市新增三条公交专线","body":"LLM did not return a rewrite","language":"en"}],"initia',
    });
    // 单看返回值没有问题：问题出在入参
    expect(detectIOContamination(null, result, "archive_to_drafts")).toEqual(CLEAN);
  });

  it("入参正常、返回值里带着失败特征时，在返回值里匹配到", () => {
    const detection = detectIOContamination({ query: "C919", maxResults: 8 }, { results: [{ title: "第一条", fetchStatus: "timeout" }] });

    expect(detection).toEqual({
      contaminated: true,
      pattern: "fetch_status_failed",
      // 片段从匹配位置前 30 个字符开始，这里取到了入参序列化结果的末尾
      sample: '8} {"results":[{"title":"第一条","fetchStatus":"timeout"}]}',
    });
  });

  it("匹配到的文字片段：取匹配位置前 30 个字符到后 90 个字符，连续空白压成一个空格", () => {
    const detection = textResult(`${"甲".repeat(60)}该条 LLM 调用失败${"乙".repeat(120)}`);

    // 匹配到的 11 个字符算在后 90 个字符里，所以后面跟的是 79 个字符
    expect(detection.sample).toBe(`${"甲".repeat(30)}该条 LLM 调用失败${"乙".repeat(79)}`);
  });

  it("入参和返回值各取前 16000 个字符：位置靠后的失败特征不参与比对，两边互不占用", () => {
    const beyond = { padding: "x".repeat(16100), items: [{ fetchStatus: "error" }] };
    const within = { padding: "x".repeat(15900), items: [{ fetchStatus: "error" }] };
    const longParams = { padding: "y".repeat(40000), items: [{ fetchStatus: "timeout" }] };
    const clean = { results: [{ title: "第一条" }] };

    // 两边都在 16000 个字符之外
    expect(detectIOContamination(beyond, beyond)).toEqual(CLEAN);
    // 入参很长，返回值里的失败特征仍在返回值自己的 16000 个字符之内
    expect(detectIOContamination(longParams, within)).toMatchObject({ contaminated: true, pattern: "fetch_status_failed" });
    // 入参里的失败特征在入参的 16000 个字符之外，返回值正常
    expect(detectIOContamination(longParams, clean)).toEqual(CLEAN);
  });

  it("一边序列化失败时跳过这一边，另一边照常比对", () => {
    const circular: Record<string, unknown> = { items: [] };
    circular.self = circular;
    const clean = { results: [{ title: "第一条" }] };
    const failed = { results: [{ fetchStatus: "error" }] };

    expect(detectIOContamination(circular, clean)).toEqual(CLEAN);
    expect(detectIOContamination(circular, failed)).toMatchObject({ contaminated: true, pattern: "fetch_status_failed" });
    expect(detectIOContamination({ query: "C919" }, circular)).toEqual(CLEAN);
  });

  it("没有入参也没有返回值，或者两边都是空对象时，不判失败", () => {
    expect(detectIOContamination(null, null)).toEqual(CLEAN);
    expect(detectIOContamination(undefined, undefined)).toEqual(CLEAN);
    expect(detectIOContamination({}, {})).toEqual(CLEAN);
  });

  it("正常的入参和返回值不命中任何一项", () => {
    const params = { query: "台风梅花登陆浙江", maxResults: 8, timeRange: "24h" };
    const result = {
      success: true,
      results: [
        { title: "台风梅花登陆浙江 沿海多地停课", url: "https://example.com/1", fetchStatus: "ok", fallback: false },
        { title: "多地停课背后的应急响应机制", url: "https://example.com/2", fetchStatus: "ok", error: null },
      ],
      skipped: [],
    };

    expect(detectIOContamination(params, result, "web_search")).toEqual(CLEAN);
  });

  it("同时命中几项时，返回失败特征表里靠前的那一项", () => {
    const byPriority = [
      { pattern: "needs_review_fallback", result: { text: "[NEEDS REVIEW] 标题", fallback: true } },
      { pattern: "llm_no_rewrite", result: { text: "LLM did not return a rewrite", fallback: true, items: [{ fetchStatus: "error" }] } },
      { pattern: "fetch_status_failed", result: { fallback: true, items: [{ fetchStatus: "error" }], text: "该条 LLM 调用失败" } },
      { pattern: "fallback_marker", result: { fallback: true, items: [{ error: { code: "x" } }] } },
      { pattern: "explicit_error_field", result: { items: [{ error: { code: "x" } }], text: "该条 LLM 调用失败" } },
      { pattern: "translation_failure_zh", result: { text: "该条 LLM 调用失败", skipped: [{ reason: "error" }] } },
    ];

    for (const { pattern, result } of byPriority) {
      expect(detectIOContamination(null, result), pattern).toMatchObject({ contaminated: true, pattern });
    }
  });
});

describe("写入类工具实际写入 0 条", () => {
  it("上游产出 0 条：稿件入库请求 0 条、写入 0 条，判失败", () => {
    expect(archiveResult({ success: true, totalRequested: 0, totalCreated: 0 })).toEqual({
      contaminated: true,
      pattern: "write_tool_zero_created:archive_to_drafts",
      sample: "上游产出 0 条入参,实际没写任何数据",
    });
  });

  it("请求了 5 条、全部因为来源地址重复被跳过，每一项都带有已有稿件的标识：不判失败", () => {
    expect(archiveResult(dedupOnlyResult())).toEqual(CLEAN);
    // 可用的稿件列表放在 created 字段里时同样成立
    expect(archiveResult(dedupOnlyResult({ articles: undefined, created: [{ id: "article-existing-1" }] }))).toEqual(CLEAN);
  });

  it("全部被跳过，但有一项没有带已有稿件的标识：判失败，说明里写明请求和写入的条数", () => {
    const skipped: Array<Record<string, unknown>> = skippedDuplicates(5);
    skipped[4] = { index: 5, reason: "duplicate_source_url" };

    expect(archiveResult(dedupOnlyResult({ skipped }))).toEqual({
      contaminated: true,
      pattern: "write_tool_zero_created:archive_to_drafts",
      sample: "请求 5 条但实际写入 0 条(全被跳过或失败)",
    });
  });

  it("跳过的条数与请求的条数不相等、跳过列表的长度不对、没有可用的稿件列表：都判失败", () => {
    expect(archiveResult(dedupOnlyResult({ totalSkipped: 4 }))).toMatchObject({ contaminated: true });
    expect(archiveResult(dedupOnlyResult({ skipped: skippedDuplicates(4) }))).toMatchObject({ contaminated: true });
    expect(archiveResult(dedupOnlyResult({ skipped: skippedDuplicates(6) }))).toMatchObject({ contaminated: true });
    expect(archiveResult(dedupOnlyResult({ articles: undefined }))).toMatchObject({ contaminated: true });
    expect(archiveResult(dedupOnlyResult({ articles: undefined, created: [] }))).toMatchObject({ contaminated: true });
  });

  it("发布到内容管理系统、批量发布到内容管理系统的写入条数是 0 时判失败", () => {
    expect(detectIOContamination({ articleId: "article-1" }, { success: true, totalCreated: 0 }, "cms_publish")).toEqual({
      contaminated: true,
      pattern: "write_tool_zero_created:cms_publish",
      sample: "请求 未知 条但实际写入 0 条(全被跳过或失败)",
    });
    expect(detectIOContamination({ articleIds: ["a1"] }, { success: true, totalPublished: 0 }, "cms_batch_publish")).toMatchObject({
      contaminated: true,
      pattern: "write_tool_zero_created:cms_batch_publish",
    });
  });

  it("写入条数大于 0 时不判失败", () => {
    expect(archiveResult({ success: true, totalRequested: 5, totalCreated: 3, totalSkipped: 2 })).toEqual(CLEAN);
    expect(detectIOContamination({ articleIds: ["a1"] }, { success: true, totalPublished: 2 }, "cms_batch_publish")).toEqual(CLEAN);
  });

  it("说明里带有工具返回的备注时，备注跟在原因后面，最多 150 个字符", () => {
    const detection = archiveResult({ success: true, totalRequested: 3, totalCreated: 0, note: "备".repeat(200) });

    expect(detection.sample).toBe(`请求 3 条但实际写入 0 条(全被跳过或失败)。工具 note:${"备".repeat(150)}`);
  });

  it("不是写入类工具，或者没有给出工具名时，不按写入条数判失败", () => {
    expect(detectIOContamination({ query: "C919" }, { success: true, results: [], totalCreated: 0 }, "web_search")).toEqual(CLEAN);
    expect(detectIOContamination(null, { success: true, totalCreated: 0 }, "content_generate")).toEqual(CLEAN);
    expect(detectIOContamination(null, { success: true, totalCreated: 0 })).toEqual(CLEAN);
  });

  it("返回值里带着失败特征时，按失败特征判，不按写入条数判", () => {
    const withMarker = archiveResult({
      success: true,
      totalRequested: 1,
      totalCreated: 0,
      articles: [{ title: "[NEEDS REVIEW] 我市新增三条公交专线" }],
    });
    expect(withMarker).toMatchObject({ contaminated: true, pattern: "needs_review_fallback" });

    // 即使满足来源重复的例外条件，失败特征仍然优先
    const dedupOnlyWithFailure = archiveResult(
      dedupOnlyResult({ articles: [{ id: "article-existing-1", fetchStatus: "timeout" }] }),
    );
    expect(dedupOnlyWithFailure).toMatchObject({ contaminated: true, pattern: "fetch_status_failed" });
  });
});

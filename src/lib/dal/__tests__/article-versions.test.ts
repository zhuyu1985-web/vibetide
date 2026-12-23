import { describe, it, expect, vi, beforeEach } from "vitest";
import type { InMemoryDb } from "@/db/__tests__/in-memory-db";

const mem = vi.hoisted(() => ({ current: undefined as InMemoryDb | undefined }));

vi.mock("@/db", async () => {
  const { createInMemoryDb } = await import("@/db/__tests__/in-memory-db");
  mem.current = createInMemoryDb();
  return { db: mem.current.db };
});

import { articles } from "@/db/schema/articles";
import { articleVersions } from "@/db/schema/article-versions";
import { appendArticleVersion } from "../article-versions";

const ORG_ID = "org-a";

function seedArticle(id: string, overrides: Record<string, unknown> = {}) {
  return mem.current!.seed(articles, {
    id,
    organizationId: ORG_ID,
    title: `稿件${id}`,
    body: "正文",
    status: "draft",
    ...overrides,
  });
}

const append = (overrides: Record<string, unknown> = {}) =>
  appendArticleVersion({
    organizationId: ORG_ID,
    articleId: "article-zh",
    language: "zh",
    changeKind: "initial",
    ...overrides,
  });

const versionsOf = (articleId: string) =>
  mem
    .current!.rows(articleVersions)
    .filter((row) => row.articleId === articleId)
    .sort((a, b) => Number(a.versionNo) - Number(b.versionNo));

beforeEach(() => {
  mem.current!.clear();
});

describe("appendArticleVersion：稿件版本链", () => {
  it("同一篇稿件同一种语言的版本号从 1 起逐次加 1，每一版记下标题、正文、字数和触发本次改动的指令", async () => {
    await seedArticle("article-zh", { version: 1 });
    const before = Date.now();

    const first = await append({ title: "我市新增三条公交专线", body: "正文第一版", wordCount: 800 });
    const second = await append({
      title: "我市新增三条公交专线",
      body: "正文第二版",
      wordCount: 820,
      changeKind: "rewrite",
      changeInstruction: "第二段补一下数据来源",
    });
    const third = await append({
      title: "我市新增三条公交专线（修订）",
      body: "正文第三版",
      wordCount: 830,
      changeKind: "rewrite",
      changeInstruction: "把标题里的数字改成和正文一样",
    });

    expect([first.versionNo, second.versionNo, third.versionNo]).toEqual([1, 2, 3]);
    expect(versionsOf("article-zh")).toEqual([
      expect.objectContaining({
        organizationId: ORG_ID,
        versionNo: 1,
        language: "zh",
        title: "我市新增三条公交专线",
        body: "正文第一版",
        wordCount: 800,
        changeKind: "initial",
        changeInstruction: null,
      }),
      expect.objectContaining({
        versionNo: 2,
        body: "正文第二版",
        wordCount: 820,
        changeKind: "rewrite",
        changeInstruction: "第二段补一下数据来源",
      }),
      expect.objectContaining({
        versionNo: 3,
        title: "我市新增三条公交专线（修订）",
        body: "正文第三版",
        changeKind: "rewrite",
        changeInstruction: "把标题里的数字改成和正文一样",
      }),
    ]);
    for (const row of versionsOf("article-zh")) {
      expect((row.createdAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    }
  });

  it("只追加，不改动已有的版本", async () => {
    await seedArticle("article-zh");
    await append({ body: "正文第一版" });
    await append({ body: "正文第二版", changeKind: "rewrite", changeInstruction: "改短一点" });

    const chain = versionsOf("article-zh");
    expect(chain).toHaveLength(2);
    expect(chain.map((row) => row.body)).toEqual(["正文第一版", "正文第二版"]);
  });

  it("同一篇稿件的不同语言分别编号：中文链到第 2 版时，英文链从第 1 版起", async () => {
    await seedArticle("article-zh");

    await append({ body: "中文第一版" });
    await append({ body: "中文第二版", changeKind: "rewrite", changeInstruction: "改短一点" });
    const englishFirst = await append({ language: "en", body: "English draft", changeKind: "translate" });
    const chineseThird = await append({ body: "中文第三版", changeKind: "rewrite", changeInstruction: "再改一次" });

    expect([englishFirst.versionNo, chineseThird.versionNo]).toEqual([1, 3]);
    // versionsOf 按版本号排列，所以英文的第 1 版排在中文的第 1 版和第 2 版之间
    expect(versionsOf("article-zh").map((row) => [row.versionNo, row.language, row.body])).toEqual([
      [1, "zh", "中文第一版"],
      [1, "en", "English draft"],
      [2, "zh", "中文第二版"],
      [3, "zh", "中文第三版"],
    ]);
  });

  it("不同稿件分别编号：转写新建的英文稿是另一篇稿件，从第 1 版起", async () => {
    await seedArticle("article-zh", { language: "zh" });
    await seedArticle("article-en", { language: "en", translatedFromArticleId: "article-zh" });

    await append({ body: "中文第一版" });
    await append({ body: "中文第二版", changeKind: "rewrite", changeInstruction: "改短一点" });
    const englishFirst = await append({
      articleId: "article-en",
      language: "en",
      body: "English draft",
      changeKind: "translate",
    });

    expect(englishFirst.versionNo).toBe(1);
    expect(versionsOf("article-zh").map((row) => row.versionNo)).toEqual([1, 2]);
    expect(versionsOf("article-en").map((row) => [row.versionNo, row.language, row.changeKind])).toEqual([
      [1, "en", "translate"],
    ]);
  });

  it("不同稿件分别编号", async () => {
    await seedArticle("article-a");
    await seedArticle("article-b");

    await append({ articleId: "article-a", body: "A 的第一版" });
    await append({ articleId: "article-a", body: "A 的第二版", changeKind: "rewrite" });
    const firstOfB = await append({ articleId: "article-b", body: "B 的第一版" });

    expect(firstOfB.versionNo).toBe(1);
    expect(versionsOf("article-a").map((row) => row.versionNo)).toEqual([1, 2]);
    expect(versionsOf("article-b").map((row) => row.versionNo)).toEqual([1]);
  });
});

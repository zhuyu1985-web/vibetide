"use client";

export interface PagefindResult {
  url: string;
  meta: { title: string; description?: string; category?: string };
  excerpt: string;   // 带 <mark> 高亮的 HTML 片段
}

/**
 * 浏览器里 /pagefind/pagefind.js 导出的接口，只列 searchHelp 用到的部分。
 * pagefind 这个 npm 包自带的类型只覆盖 Node 端建索引的 API（createIndex 等），没有浏览器端脚本的。
 */
interface PagefindBrowserApi {
  search(query: string): Promise<{ results: Array<{ data(): Promise<PagefindResult> }> }>;
}

let pagefindPromise: Promise<PagefindBrowserApi> | null = null;

function importPagefind(): Promise<PagefindBrowserApi> {
  // 这个脚本是 postbuild 之后才生成到 public/pagefind/ 下的，构建时不存在。
  // 路径后面接 `as string` 是为了让 TS 不去解析它；去掉类型之后仍然是一个字符串字面量。
  return import(/* webpackIgnore: true */ "/pagefind/pagefind.js" as string);
}

async function loadPagefind() {
  if (!pagefindPromise) {
    pagefindPromise = importPagefind().catch((err) => {
      pagefindPromise = null;
      throw err;
    });
  }
  return pagefindPromise;
}

/**
 * pagefind 索引 root 是 .next/server/app/help,产物 url 是相对 root 的
 * "/workflows/start.html" 这种;前端跳转需要加 /help 前缀 + 去掉 .html
 * 例如:
 *   "/workflows/start-first-workflow.html" → "/help/workflows/start-first-workflow"
 *   "/faq.html" → "/help/faq"
 *   "/index.html" → "/help"
 */
function normalizePagefindUrl(rawUrl: string): string {
  let url = rawUrl;
  // 去 .html 后缀
  url = url.replace(/\.html$/, "");
  // /index → /
  url = url.replace(/\/index$/, "/");
  // 加 /help 前缀(避免重复加)
  if (!url.startsWith("/help")) {
    url = url === "/" ? "/help" : `/help${url}`;
  }
  return url;
}

export async function searchHelp(query: string, limit = 8): Promise<PagefindResult[]> {
  if (!query.trim()) return [];
  try {
    const pf = await loadPagefind();
    const { results } = await pf.search(query);
    const data = await Promise.all(results.slice(0, limit).map((r) => r.data()));
    return data.map((d: PagefindResult) => ({ ...d, url: normalizePagefindUrl(d.url) }));
  } catch (err) {
    console.warn("pagefind unavailable", err);
    return [];
  }
}

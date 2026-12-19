import { visit } from "unist-util-visit";
import { toString } from "mdast-util-to-string";
import GithubSlugger from "github-slugger";
import type { Transformer } from "unified";
import type { VFile } from "vfile";
import type { TocEntry } from "./types";

// @types/mdast、@types/unist 不是本仓库的直接依赖，从项目代码里引不到 mdast 的 Root 类型。
// 这里从 unified 的 Transformer 上取参数类型：tree 是 unist 的 Node，file 是 vfile 的 VFile。
type SyntaxTree = Parameters<Transformer>[0];

/** mdast 的 heading 节点里这段代码用到的字段。 */
interface HeadingNode {
  type: "heading";
  depth: number;
  children: unknown[];
}

// 用 github-slugger 与 rehype-slug 内部算法完全一致,避免 TOC id 与 DOM id mismatch
export function remarkExtractToc() {
  return (tree: SyntaxTree, file: VFile) => {
    const slugger = new GithubSlugger();   // 每次调用 new 一次,自动处理重复 heading 后缀 -1/-2
    const toc: TocEntry[] = [];
    visit(tree, "heading", (node: HeadingNode) => {
      if (node.depth !== 2 && node.depth !== 3) return;
      const text = toString(node);
      const id = slugger.slug(text);
      toc.push({ depth: node.depth, text, id });
    });
    file.data.toc = toc;
  };
}

"use client";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import Fuse from "fuse.js";
import {
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionContent,
} from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/shared/search-input";
import type { FaqFile } from "@/lib/help/faq";

// 地址栏里的 hash（不带 #）。它存在组件外面，所以用 useSyncExternalStore 读：
// 服务端和水合的那一次渲染按“没有 hash”处理，水合之后再读真实的值，hash 变化时重新渲染。
function subscribeHash(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

function readHash(): string {
  return window.location.hash.slice(1);
}

export function FaqAccordion({ data }: { data: FaqFile }) {
  const [q, setQ] = useState("");
  const [cat, setCat] = useState("all");
  const [openItems, setOpenItems] = useState<string[]>([]);
  const hash = useSyncExternalStore(subscribeHash, readHash, () => "");

  const fuse = useMemo(
    () => new Fuse(data.items, { keys: ["question", "answer"], threshold: 0.4 }),
    [data],
  );

  // URL hash → 默认展开。在渲染期间比较这次的 hash 和上一次的，
  // 变了、并且指向某一条常见问题时，把这一条展开。
  const isOpenedByHash = hash !== "" && data.items.some((i) => i.id === hash);
  const [openForHash, setOpenForHash] = useState<string | null>(null);
  if (hash !== openForHash) {
    setOpenForHash(hash);
    if (isOpenedByHash) setOpenItems([hash]);
  }

  // hash 指向的那一条展开之后，滚到它的位置
  useEffect(() => {
    if (!isOpenedByHash) return;
    const timer = setTimeout(
      () =>
        document
          .getElementById(hash)
          ?.scrollIntoView({ behavior: "smooth", block: "start" }),
      100,
    );
    return () => clearTimeout(timer);
  }, [hash, isOpenedByHash]);

  const filtered = q.trim() ? fuse.search(q).map((r) => r.item) : data.items;
  const visible = cat === "all" ? filtered : filtered.filter((i) => i.category === cat);

  return (
    <div>
      <SearchInput
        placeholder="搜索常见问题…"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        className="mb-6"
      />
      {/* Filter chips(不是真 tabs — 下面是 accordion 不是不同 panel) */}
      <div className="flex gap-2 flex-wrap" role="group" aria-label="按分类筛选">
        <Button
          variant={cat === "all" ? "default" : "ghost"}
          size="sm"
          onClick={() => setCat("all")}
        >
          全部
        </Button>
        {data.categories.map((c) => (
          <Button
            key={c.id}
            variant={cat === c.id ? "default" : "ghost"}
            size="sm"
            onClick={() => setCat(c.id)}
          >
            {c.name}
          </Button>
        ))}
      </div>
      <Accordion
        type="multiple"
        className="mt-6"
        value={openItems}
        onValueChange={setOpenItems}
      >
        {visible.map((item) => (
          // 外包 div 真正承载 DOM id(Radix AccordionItem 的 id prop 不会透传到 DOM)
          <div key={item.id} id={item.id} className="scroll-mt-20">
            <AccordionItem value={item.id}>
              <AccordionTrigger>
                <span>
                  {item.question}
                  {item.popular && (
                    <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">
                      热门
                    </span>
                  )}
                </span>
              </AccordionTrigger>
              <AccordionContent>
                <div className="prose prose-sm dark:prose-invert max-w-none">
                  <ReactMarkdown>{item.answer}</ReactMarkdown>
                </div>
                {item.relatedDocs && item.relatedDocs.length > 0 && (
                  <div className="mt-3 text-xs text-muted-foreground">
                    相关文档:
                    {item.relatedDocs.map((d) => (
                      <Link key={d} href={d} className="text-primary mr-3">
                        {d}
                      </Link>
                    ))}
                  </div>
                )}
              </AccordionContent>
            </AccordionItem>
          </div>
        ))}
      </Accordion>
    </div>
  );
}

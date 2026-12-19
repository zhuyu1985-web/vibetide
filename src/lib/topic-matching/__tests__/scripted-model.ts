/**
 * 同题匹配测试用的模型替身。
 *
 * matchSameTopicViaLLM 每次调用只判断一篇稿件：用户消息里写着"我方稿件：\\n标题：…"。
 * 这里按这个标题查表给出固定返回，表里没有的标题直接报错，提示测试数据缺项。
 */
import { vi } from "vitest";

export interface ScriptedMatch {
  candidateId: string;
  similarityScore: number;
  reason: string;
}

export type ScriptedJudgments = Record<string, { matched: ScriptedMatch[]; overallTopic: string }>;

/** 从用户消息里取出"我方稿件"的标题，和 llm-matcher.ts 里拼提示词的写法对应 */
export function myPostTitleOf(messages: Array<{ role: string; content: string }>): string | null {
  const user = messages.find((message) => message.role === "user")?.content ?? "";
  const title = /我方稿件：\n标题：(.+)\n/.exec(user)?.[1];
  return title ?? null;
}

export function scriptedModel(judgments: ScriptedJudgments) {
  return vi.fn(async ({ messages }: { messages: Array<{ role: string; content: string }> }) => {
    const title = myPostTitleOf(messages);
    if (title === null || !judgments[title]) {
      throw new Error(`模型替身没有登记这篇稿件的返回：${String(title)}`);
    }
    return {
      object: { matched: judgments[title].matched, overallTopic: judgments[title].overallTopic },
    };
  });
}

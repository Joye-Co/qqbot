/**
 * Per-turn budgets for the web 问夹夹 (#1332). Two limits, both applied by the host and not by the model:
 * a tool-call cap, enforced by wrapping the tools, and an answer-length note on the user message.
 */

/** Tool calls one turn may run. Calls past this return a "use what you have" result instead of running. */
export const WEB_TOOL_CALL_LIMIT = 4;
/** About this many tokens (roughly 1.5 Chinese characters each) for a default answer. */
export const WEB_ANSWER_BUDGET_TOKENS = 800;

/** Shown to the model in place of a tool result once the cap is reached. */
export const TOOL_LIMIT_RESULT = `（本轮工具调用已达上限 ${WEB_TOOL_CALL_LIMIT} 次，这次没有执行。请只用已经查到的资料作答；资料不够的地方如实说明缺了什么。不要让用户回复某句话来触发下一步，也不要把下一步交还给用户。）`;

const DETAIL_ASK = /详细|详尽|展开|具体(?:的?(?:步骤|做法)|讲|说|点|些|一些|一点|怎么|咋)|仔细|逐[条个项点]|完整(?:地?(?:介绍|讲|说|写|给)|版|分析|回答)|多(?:讲|说)(?:点|一些|一点)|长一点|deep ?dive|in detail|elaborate/i;
/**
 * A narrowing word in front of the detail word means the opposite: 「不用太详细」「别展开」「简单说，别展开」
 * (#1450). Checked first; the ask words still win when the narrowing is itself negated or broken by
 * punctuation (「不要太简单，详细讲讲」).
 */
const DETAIL_DENY = /(?:不用|不要|不必|无需|不需要|别)[^，。,.！？!?\s]{0,4}?(?:详细|详尽|展开|具体|完整|仔细)|(?:简单|简短|简洁|精简)[^，。,.！？!?\s]{0,6}?(?:详细|详尽|展开|完整)/;
/**
 * Explicit brevity requests only: bind 「一句话」「简短」「简洁」「精简」 to answering/summarizing actions
 * and exclude casual Chinese openers like 「简单讲讲」 or bare adjectives describing target code/design
 * (e.g. 「如何写出简洁可维护的架构」) so ordinary technical Q&A stays on the default 3～5 点 budget (#36).
 */
const BRIEF_ASK = /(?:用|以|给)?(?:一句话|一两句话?|两三句话?)(?:概括|总结|说清|说明|介绍|回答|回复|讲完|讲清|解释|形容|定义|带过|就行|就好|即可|够了|足矣)|(?:请|只|就)用(?:一句话|一两句话?|两三句话?)|不超过[一二两三123]句话?|只(?:要|给|说|看)(?:核心)?结论|直接给结论|简短(?:地?(?:回答|回复|说|讲|概括|总结|介绍)|一点|点|些)|(?:简洁|精简)地?(?:回答|回复|概括|总结)|(?:回答|回复|总结|概括)得?(?:简短|简洁|精简)|长话短说|言简意赅|极简版?(?:回答|回复|概括|总结)|\btl;?dr\b|in one sentence|one[- ]sentence|(?:answer|reply|explain|summarize|sum up) briefly|briefly (?:explain|summarize|answer|reply)|keep it (?:short|brief)|short answer/i;
const BRIEF_DENY = /(?:不用|不要|不必|无需|不需要|别)[^，。,.！？!?\s]{0,4}?(?:简单|简短|简洁|精简|太短|短|一句话|一两句|两三句|言简意赅|极简|(?:只(?:要|给|说|看)(?:核心)?|直接给)结论)|\b(?:don't|do not|never|no|not)(?:\s+(?:just|only))?(?:\s+(?:give|write|use|send|want)(?:\s+me)?)?(?:\s+(?:a|an))?(?:\s+(?:answer|reply|explain|summarize|sum up)(?:\s+(?:it|this|that))?)?\s+(?:tl;?dr|one[- ]sentence|in one sentence|briefly|keep it (?:short|brief)|short answer)\b/i;
const REPO_LINK = /github\.com\/[\w.-]+\/[\w.-]+/i;
const RESUME_WORDS = /简历|JD|岗位描述|职位描述|岗位要求|项目经历/;

/**
 * Whether this question earns the long form: the asker says so, or the question is a repo review
 * or a pasted resume/JD (the fixed four-part answer in edge-ask.ts needs room).
 */
export function wantsDetail(question: string): boolean {
  if (!DETAIL_DENY.test(question) && DETAIL_ASK.test(question)) return true;
  if (REPO_LINK.test(question)) return true;
  return RESUME_WORDS.test(question) && [...question].length >= 120;
}

/** Whether the asker explicitly asked for a brief / one-sentence / conclusion-only answer (#36). */
export function wantsBrief(question: string): boolean {
  if (wantsDetail(question)) return false;
  return !BRIEF_DENY.test(question) && BRIEF_ASK.test(question);
}

/** The note that goes after the question. Constant text per kind, so it caches with the prompt. */
export function budgetNote(question: string): string {
  if (wantsDetail(question)) {
    return '【回答篇幅】这个问题需要展开：分点写清楚，但不要重复，也不要把工具结果整段复述。';
  }
  if (wantsBrief(question)) {
    return '【回答篇幅】先给结论：用户要求简短回答，直接用一两句话说清核心结论，不要列点展开，也不要补充多余背景。';
  }
  return `【回答篇幅】先给结论，再给最有用的 3～5 点，整体控制在约 ${WEB_ANSWER_BUDGET_TOKENS} token（约 1200 字）以内；用户要详细版时再展开。`;
}

export const withBudgetNote = (question: string): string => `${question}\n\n${budgetNote(question)}`;

interface Executable { execute: (...args: any[]) => Promise<any> }

export interface ToolBudget {
  /** True and counted while under the cap; false (counted as refused) once it is reached. */
  take(): boolean;
  readonly refusal: string;
}

/**
 * Counts tool calls for one turn and refuses the ones past the cap. Parallel calls in one model step
 * are counted as they start, in order. A refused call is not counted as used.
 * `take` is for brain.ts, whose tools carry effect declarations bound to their identity and so must
 * not be copied (tool-effects.ts); `wrap` is for the Worker's own tools.
 * One gate per user turn, shared by every attempt of that turn (a fallback-model retry included) on both
 * paths, so a retry cannot reset the count (#1436).
 */
export type ToolGate = ReturnType<typeof toolGate>;
export function toolGate(limit: number = WEB_TOOL_CALL_LIMIT) {
  let used = 0, refused = 0;
  const take = () => { if (used >= limit) { refused++; return false; } used++; return true; };
  return {
    take,
    refusal: TOOL_LIMIT_RESULT,
    wrap<T extends Executable>(tool: T): T {
      const run = tool.execute.bind(tool);
      return {
        ...tool,
        async execute(...args: any[]) {
          if (!take()) return { content: [{ type: 'text' as const, text: TOOL_LIMIT_RESULT }], details: {} };
          return run(...args);
        },
      };
    },
    get used() { return used; },
    get refused() { return refused; },
  };
}

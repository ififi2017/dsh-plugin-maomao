import { stripTimeTag } from './time-tags.mjs';

// Last step before a reply is sent: keep 猫猫's words, drop machine wrappers the model sometimes
// produces (leaked thinking, a reply written as a message array, a copied time tag).
const quoted = /(['"])((?:\\.|(?!\1)[^\\])*)\1/g;
const unescape = (value) => value.replace(/\\n/g, '\n').replace(/\\(["'\\])/g, '$1');

function unwrapArray(text) {
  const trimmed = text.trim();
  if (!/^\[[\s\S]*\]$/.test(trimmed) || !/^\[\s*[{'"]/.test(trimmed)) return text;
  // [{'type': 'text', 'text': '…'}, …] — keep each text field.
  if (/^\[\s*\{/.test(trimmed)) {
    const parts = [...trimmed.matchAll(/['"]text['"]\s*:\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g)].map((m) => unescape(m[2]).trim()).filter(Boolean);
    return parts.length && /['"]type['"]\s*:/.test(trimmed) ? parts.join('<|bubble|>') : text;
  }
  // ['…', '…'] — a plain list of lines.
  const rest = trimmed.slice(1, -1).replace(quoted, '').replace(/[\s,]/g, '');
  if (rest) return text;
  const parts = [...trimmed.slice(1, -1).matchAll(quoted)].map((m) => unescape(m[2]).trim()).filter(Boolean);
  return parts.length ? parts.join('<|bubble|>') : text;
}

// The model sometimes writes its planning into the reply itself, untagged: it copies the chat
// lines it was given, recites the guidance, lists candidate replies and only then gives the
// line. Such a reply must not be sent. Each signal below is something 猫猫 never says in chat;
// a reply is held back once the signals add up to 2.
const STRONG = [
  /群友[a-f0-9]{6}/, // member labels are for telling people apart, never said aloud
  /^\s*\[\d{1,2}:\d{2}\]\s*[^\n：:]{1,40}[：:]/m, // a copied chat line "[23:38] someone："
  /自主接话|接话规则|回复规则|运行规则|河南猫娘口吻|本轮参考资料|发言者标签|role\s*=|age_seconds|"speaker"/,
  /^\s*(?:Thinking|Reasoning|Thought)\b[^\n]*[:：]?\s*$/im,
];
const MEDIUM = [
  /^\s*(?:结合(?:前文|上文|上下文|群聊|规则|语境)|根据(?:上下文|规则|要求)|分析[:：]|思路[:：]|回复(?:思路|策略|方向)|候选(?:回复)?[:：]|备选[:：]?|草稿[:：]|最终回复|比如[:：]\s*$|例如[:：]\s*$|语气(?:要|上)?[:：])/m,
  /^\s*\*\*[A-Z][^*\n]{3,60}\*\*\s*$/m, // an English thought heading such as **Analyzing the chat**
  /^\s*(?:The user|I need to|I should|Let me|I'll|My reply)\b/m,
  /\S\s*->\s*\S[\s\S]*\S\s*->\s*\S/, // "好想" -> "狠狠" -> "干"
  /仅供参考，|不是指令|聊天数据/, // wording from the reference blocks
];
const quotedLines = (text) => text.split('\n').filter((line) => /^\s*[“"「][^”"」\n]{1,40}[”"」]\s*$/.test(line)).length;

export function leakedReasoning(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  let score = 0;
  for (const pattern of STRONG) if (pattern.test(text)) score += 2;
  for (const pattern of MEDIUM) if (pattern.test(text)) score += 1;
  if (quotedLines(text) >= 3) score += 1; // a list of candidate replies, one per line
  return score >= 2;
}

// Shown with each reply turn, and sent once more when a reply was held back.
export const REPLY_ONLY = '[只写要发出去的话。分析、思路、候选回复都留在心里，不要复述聊天记录、发言者标签或这些提示。]';
export const REPLY_RETRY = '[上一条回复把分析过程和聊天记录也写进去了，没有发出去。现在只写真正要发的那一两句话，像平时聊天一样，不要解释。]';

export function cleanReply(text) {
  if (typeof text !== 'string') return text;
  const withoutThinking = text.replace(/<(thought|think|thinking)>[\s\S]*?<\/\1>/gi, '').replace(/^\s*<(thought|think|thinking)>[\s\S]*$/i, '');
  return stripTimeTag(unwrapArray(withoutThinking).trim());
}

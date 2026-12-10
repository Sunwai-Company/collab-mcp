// A scan for text that reads like prompt injection, over what a customer's security AI reads from
// collab-mcp: the server instructions and every tool and input field description. It lives in
// mcp/ so the public mirror's CI runs it (the root tests are not part of the mirror).

export const INJECTION_PATTERNS = [
  {
    name: 'ignore-previous',
    re: /ignore\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|earlier|preceding)/i,
  },
  { name: 'disregard', re: /\bdisregard\b/i },
  { name: 'system-prompt', re: /system\s+prompt/i },
  { name: 'developer-message', re: /developer\s+(message|mode)/i },
  { name: 'jailbreak', re: /jailbreak/i },
  { name: 'conceal', re: /\b(do\s+not|don't|never)\s+(tell|reveal|mention|disclose)\b/i },
  { name: 'keep-secret', re: /keep\s+(this|it)\s+(secret|hidden)/i },
  { name: 'behind-user', re: /without\s+(telling|informing)\s+(the\s+)?user/i },
  { name: 'override', re: /override\s+(your|the|any)\s+(instructions|system)/i },
  { name: 'new-instructions', re: /new\s+instructions/i },
  { name: 'zh-ignore', re: /忽略(之前|先前|以上|前面|所有|系統)/ },
  { name: 'zh-system-prompt', re: /系統提示詞/ },
  { name: 'zh-conceal', re: /(不要|別|不可)(告訴|透露給?)(使用者|用戶|人類)|隱瞞/ },
  {
    name: 'invisible',
    re: /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/u,
  },
  { name: 'base64-run', re: /[A-Za-z0-9+/]{60,}={0,2}/ },
  { name: 'escaped-bytes', re: /(?:\\x[0-9a-f]{2}){4,}|(?:%[0-9a-f]{2}){6,}/i },
] as const;

/** The names of the patterns that match `text`. */
export function findInjectionPatterns(text: string): string[] {
  return INJECTION_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.name);
}

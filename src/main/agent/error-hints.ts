// Local models read a bare error and tend to retry the same call or give up. A
// short, specific hint appended to a failed tool result tells them what to do
// instead. The hints are generic: they describe the kind of failure and never name
// a site or a task.

interface Hint {
  /** Matches the error text of the failed result. */
  when: RegExp
  /** Only for tools whose name matches (the error alone is ambiguous). */
  tool?: RegExp
  text: string
}

const HINTS: Hint[] = [
  {
    when:
      /not found in the current page snapshot|is not a valid target|does not match any elements|strict mode violation|execution context was destroyed|waiting for (locator|selector)/i,
    text:
      'The page changed or that element reference is not valid. Take a fresh page snapshot and use ' +
      'a reference from it (or a selector that matches exactly one element).'
  },
  {
    when: /access denied|outside (of )?(the )?allowed directories|not in an allowed directory/i,
    text:
      'That path is outside the folders the filesystem tool may use. Use a path inside the allowed ' +
      'directory named in the error (or a relative path), or ask the user.'
  },
  {
    when: /input validation error|validation error|invalid arguments|input should be|must be (a|an) /i,
    text:
      "The arguments did not match the tool's schema. Send each argument with the type the tool " +
      'declares (numbers as numbers, lists as arrays) and include every required one.'
  },
  {
    when: /timeout|timed out/i,
    text:
      'The call timed out, so its outcome is unknown. Check the current state before retrying, and ' +
      'prefer a smaller or simpler request.'
  },
  {
    when:
      /robots\.txt|failed to fetch|err_http_response_code_failure|err_aborted|err_connection|\b(403|429|451)\b|forbidden|captcha|blocked/i,
    tool: /fetch|navigate|goto|browser|http|download|search/i,
    text:
      'The site refused or blocked the request. Try one different approach at most once (another ' +
      "tool or another source). If it still fails, apply the user's fallback rule for items that " +
      'cannot be reached and move on to the next one.'
  }
]

/** A hint for a failed tool result, or null when nothing specific applies. */
export function errorHint(tool: string, resultText: string): string | null {
  for (const hint of HINTS) {
    if (hint.tool && !hint.tool.test(tool)) continue
    if (hint.when.test(resultText)) return hint.text
  }
  return null
}

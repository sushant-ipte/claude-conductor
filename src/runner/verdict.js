// Classifiers for a run's outcome. One source of truth for how a Claude Code run
// is judged: done, blocked, transient (retry), limit, or failed.

// A tool_result that is an actual permission denial, e.g.
// "Permission to use Bash with command X has been denied."
export function looksDenied(text = '') {
  const t = text.toLowerCase();
  return (
    (t.includes('permission to use') && t.includes('denied'))
    || t.includes('permission denied')
    || t.includes('has been denied')
    || t.includes('not allowed to use')
    || t.includes('requires permission')
  );
}

// A transient infrastructure failure (network blip, API overload, 5xx). Only
// consulted after the run actually failed, so benign output can't trigger it.
export function looksTransient(text = '') {
  return [
    /connection (lost|reset|closed|error)/i,
    /\bapi error\b/i,
    /overloaded/i,
    /rate limit|too many requests/i,
    /service unavailable|bad gateway|gateway timeout/i,
    // status codes only near HTTP-ish context ("all 500 tests passed" must not match)
    /(?:status|code|http|error|:)\s*(?:429|500|502|503|504|529)\b/i,
    /\b529\b/,
    /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED/,
    /timed? ?out/i,
    /socket hang ?up/i,
  ].some((re) => re.test(text));
}

// A usage/token/context limit: retrying immediately won't help.
export function looksTokenExceeded(text = '') {
  return [
    /usage limit reached/i,
    /\b(claude )?usage limit\b/i,
    /prompt is too long/i,
    /maximum context length/i,
    /context (?:length|window) (?:exceeded|limit)/i,
    /exceed(?:s|ed)? (?:the )?context/i,
    /input length and max_tokens exceed/i,
    /out of (?:tokens|quota)/i,
    /insufficient quota/i,
    /\btoken limit (?:exceeded|reached)\b/i,
  ].some((re) => re.test(text));
}

// The model explicitly reporting it STOPPED and needs a human. High precision.
export function selfReportsBlocked(text = '') {
  // A run that emitted the completion summary finished; quoted denials in its
  // report are not a stop.
  if (extractSummary(text)) return false;
  return [
    /\b(need|require[sd]?)\s+(your |operator |human |my )?(approval|permission)\b/i,
    /\bcan(?:'|no)?t proceed\b/i,
    /\bcannot proceed\b/i,
    /\bstopping here\b/i,
    /\bblocked by (the )?permission/i,
    /\bplease (approve|grant)\b/i,
  ].some((re) => re.test(text));
}

// Every task is asked to end with this section; its presence is the completion signal.
export const SUMMARY_HEADING = 'Summary of work done';
export const SUMMARY_INSTRUCTION =
  `\n\n## Final step (required)\nWhen you have finished, end your very last message with a section that starts `
  + `with the heading line "## ${SUMMARY_HEADING}" followed by a concise summary of what you did, what `
  + `remains, and what to continue next. Emit this section ONLY when the work is actually complete — it is `
  + `the signal the orchestrator uses to mark the task done. If something only the operator can fix stopped you `
  + `from doing the task's main work (a missing login, permission or tool), still write the summary and make its `
  + `first line "NEEDS_OPERATOR: <one-line reason and what to do>".\n`;

// The "## Summary of work done" section to the end of the text, or null.
export function extractSummary(text = '') {
  if (!text) return null;
  const re = /^[ \t]*#{1,6}[ \t]*summary(?:\s+of\s+work\s+done)?\b.*$/im;
  const m = re.exec(text);
  if (!m) return null;
  const body = text.slice(m.index).trim();
  return body.length > m[0].trim().length + 1 ? body : null; // a bare heading is not a summary
}

// "NEEDS_OPERATOR: ..." line from a summary, or null.
export function needsOperator(summary = '') {
  const m = /^\s*NEEDS_OPERATOR:\s*(.+)$/m.exec(summary || '');
  return m ? m[1].trim() : null;
}

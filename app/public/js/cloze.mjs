// Self-contained so the same scanner can be embedded in offline HTML.
export function parseClozeSegments(input) {
  const s = String(input ?? "");
  const parts = [];
  const starts = /\{\{c?\d+::|(?<!=)==(?!=)/gi;
  let pos = 0;
  for (let m; (m = starts.exec(s)); ) {
    const start = starts.lastIndex;
    let split = -1, end = -1;
    if (m[0] === "==") {
      end = s.indexOf("==", start);
      if (end < 0 || /[\n\r]/.test(s.slice(start, end))) continue;
    } else {
      let depth = 0;
      for (let i = start; i < s.length; i++) {
        if (s[i] === "\\") { i++; continue; }
        if (s[i] === "{") depth++;
        else if (s[i] === "}") {
          if (!depth && s[i + 1] === "}") { end = i; break; }
          if (depth) depth--;
        } else if (!depth && split < 0 && s[i] === ":" && s[i + 1] === ":") {
          split = i++;
        }
      }
      if (end < 0) break;
    }
    const answer = s.slice(start, split < 0 ? end : split);
    if (!answer.trim()) continue;
    if (m.index > pos) parts.push({ kind: "text", value: s.slice(pos, m.index) });
    pos = starts.lastIndex = end + 2;
    parts.push({ kind: "cloze", answer, hint: split < 0 ? "" : s.slice(split + 2, end).trim(), raw: s.slice(m.index, pos) });
  }
  if (pos < s.length) parts.push({ kind: "text", value: s.slice(pos) });
  return parts;
}

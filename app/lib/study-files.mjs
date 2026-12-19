// Packaged with both the workbench and the standalone MCP. Keep the copies identical.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const delay = new Int32Array(new SharedArrayBuffer(4));
const wait = ms => Atomics.wait(delay, 0, 0, ms);

// Publish a non-empty directory atomically. A stale owner can only be removed
// by its unique filename, never by recursively deleting a successor's lock.
export function withStudyLock(root, fn) {
  mkdirSync(root, { recursive: true });
  const lock = path.join(root, ".study-write.lock");
  const owner = process.pid + "-" + randomUUID();
  const claim = lock + "." + owner;
  const deadline = Date.now() + 5000;
  mkdirSync(claim);
  let acquired = false;
  try {
    writeFileSync(path.join(claim, owner), "");
    for (;;) {
      try {
        renameSync(claim, lock);
        acquired = true;
        break;
      } catch (err) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES", "EBUSY"].includes(err.code)) throw err;
        if (Date.now() >= deadline) throw Object.assign(new Error("Study files are busy. Please retry."), { statusCode: 503 });
        try {
          const [name] = readdirSync(lock);
          if (/^\d+-[a-f0-9-]{36}$/.test(name)) {
            try { process.kill(Number(name.split("-")[0]), 0); }
            catch (check) {
              if (check.code === "ESRCH") {
                unlinkSync(path.join(lock, name));
                rmdirSync(lock);
              }
            }
          } else if (!name) rmdirSync(lock);
        } catch { /* owner released the lock */ }
        wait(12);
      }
    }
    return fn();
  } finally {
    const dir = acquired ? lock : claim;
    try { unlinkSync(path.join(dir, owner)); } catch (err) { if (err.code !== "ENOENT") throw err; }
    try { rmdirSync(dir); } catch (err) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(err.code)) throw err; }
  }
}

function replaceFile(tmp, file) {
  for (let attempt = 0; ; attempt++) {
    try { renameSync(tmp, file); return; }
    catch (err) {
      if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(err.code)) throw err;
      wait(20 * (attempt + 1));
    }
  }
}

// Stage all outputs before replacing any file. Roll back earlier replacements
// on an I/O error. Each individual replacement is an atomic same-directory rename.
export function writeBatch(entries) {
  const staged = [];
  const changed = [];
  try {
    for (const [file, data] of entries) {
      mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + "." + randomUUID() + ".tmp";
      const prev = entries.length > 1 && existsSync(file) ? readFileSync(file) : null;
      staged.push({ tmp, file, prev });
      writeFileSync(tmp, data, { flag: "wx", flush: true });
    }
    for (const item of staged) {
      replaceFile(item.tmp, item.file);
      changed.push(item);
    }
  } catch (err) {
    for (const { file, prev } of changed.reverse()) {
      if (prev === null) unlinkSync(file);
      else writeBatch([[file, prev]]);
    }
    throw err;
  } finally {
    for (const { tmp } of staged) {
      try { unlinkSync(tmp); } catch (err) { if (err.code !== "ENOENT") throw err; }
    }
  }
}

export function readMistakes(file) {
  if (!existsSync(file)) return [];
  const items = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  if (!Array.isArray(items) || items.some(it => !it || typeof it !== "object" || Array.isArray(it))) {
    throw new Error("Invalid mistakes.json: expected an array of records. Original file preserved.");
  }
  return items;
}

export function renderMistakesMarkdown(items) {
  const highRiskTotal = items.filter((it) => (Number(it.mastery) || 1) <= 2).length;
  const masteredTotal = items.filter((it) => (Number(it.mastery) || 1) >= 4).length;
  const lines = [
    "# AI 专业期末错题本",
    "",
    `> 总计 **${items.length}** 道错题 · 高危未掌握（熟练度 ≤ 2）：**${highRiskTotal}** 道 · 已基本掌握（熟练度 ≥ 4）：**${masteredTotal}** 道`,
    `> 熟练度 1=高危未掌握，5=完全掌握；可在 AI 期末冲刺工作台（\`http://127.0.0.1:18777\`）或调用 \`mistake_log_manage(action="export_flashcards")\` 一键转为 FSRS 急救闪卡。`,
    "",
  ];

  if (items.length > 0) {
    const courseStats = new Map();
    for (const it of items) {
      const courseName = String(it.course || "未分类").trim() || "未分类";
      const cur = courseStats.get(courseName) || { total: 0, highRisk: 0, mid: 0, mastered: 0, sum: 0 };
      const m = Math.max(1, Math.min(5, Number(it.mastery) || 1));
      cur.total++;
      cur.sum += m;
      if (m <= 2) cur.highRisk++;
      else if (m === 3) cur.mid++;
      else cur.mastered++;
      courseStats.set(courseName, cur);
    }
    lines.push("## 课程掌握度概览", "");
    lines.push("| 课程 | 错题总数 | 高危 (≤2) | 待巩固 (3) | 已掌握 (≥4) | 平均熟练度 |");
    lines.push("| :--- | :---: | :---: | :---: | :---: | :---: |");
    for (const [courseName, st] of courseStats.entries()) {
      const avg = (st.sum / st.total).toFixed(1);
      lines.push(`| ${courseName.replace(/\|/g, "\\|")} | ${st.total} | ${st.highRisk} | ${st.mid} | ${st.mastered} | ${avg} / 5 |`);
    }
    lines.push("", "---", "");
  }

  for (const item of items) {
    lines.push(`## [${item.course}] ${item.topic} (熟练度 ${item.mastery}/5 · ID: \`${item.id}\`)`);
    if (Array.isArray(item.tags) && item.tags.length > 0) {
      lines.push(`- **标签**：${item.tags.map((t) => `\`${t}\``).join(" ")}`);
    }
    lines.push(`- **题目 / 考点**：${item.question}`);
    if (item.myError) lines.push(`- **我的错因**：${item.myError}`);
    lines.push(`- **正解 / 关键推导**：${item.correctKey}`);
    const metaParts = [];
    if (item.source) metaParts.push(`来源：\`${item.source}\``);
    if (item.cardId) metaParts.push(`关联闪卡：\`${item.cardId}\``);
    if (metaParts.length > 0) lines.push(`- **追踪信息**：${metaParts.join(" · ")}`);
    lines.push(`- **更新时间**：${item.updatedAt}`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

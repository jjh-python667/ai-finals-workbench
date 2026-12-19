import path from "node:path";

const [, , url, root, attempts] = process.argv;
for (let i = 0; i < Number(attempts); i++) {
  if (i) await new Promise(resolve => setTimeout(resolve, 200));
  try {
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(1000) });
    const health = await res.json();
    if (res.ok && health.ok && health.service === "ai-study-workbench" &&
        typeof health.studyRoot === "string" && path.relative(root, health.studyRoot) === "") {
      process.exitCode = 0;
      break;
    }
  } catch { /* Service may still be starting. */ }
  process.exitCode = 1;
}

# 更新日志 · Changelog

## 未发布 · 2026-12-20

- **P0 可靠性加固**：服务端考试尝试与版本化草稿/绝对截止恢复（503 断网刷新保留未同步答卷，双标签 409 版本锁禁止旧窗口交卷或放弃且隔离未保存本地草稿）；写锁内幂等交卷（防连点/并发/重启重复记分，丢回包可安全重放）；严格令牌化 LIFO 撤销并与考试隔离；冲刺模式冻结游标（201+ 卡翻页不漏卡不重复，默认不改长期 FSRS 计划）；`.deck.json` 元数据同步区分缺省与显式清空并支持冲突解决；稳定 `courseId` 改名跟随与安全旧数据迁移回滚。
- **P1 体验与规划升级**：总览重构为「未完任务 → 仅本次临时时长 → 推荐行动与理由 → 一键开始」，压缩 KPI 摘要条适配 360/390 窄屏首屏直达；七天复习计划严格按项与分钟预算守恒，支持考期边界冲突、0% 权重与卷面分测算；精确队列过滤（到期/新卡/高危/预习）；专注统计严格按课程/牌组/模式/筛选计数并支持撤销同步扣减；错题多次尝试历史、推导变式训练、6 步讲义导入与 3 层本地离线智能建议（0 外发、中和提示词注入）、备份恢复差异预览。
- **P2 考前速查、自愿副本导入与大规模优化**：新增「考前最后一页」离线可打印速查页（离线 KaTeX 预渲染原生 MathML、默认展开答案、0 CSP 报错、默认脱敏排除个人作答/考场/本地路径）；支持自愿复制本地讲义独立副本（取消零写入，删原件可用）；1,000/10,000 卡批量导入、连续评分与内存占用显著优化。

## v1.0.0 · 2026-12-19

### 中文

- 通过 Windows 启动器或一条 Node.js 命令打开离线工作台，附 24 张起步卡、六科倒计时、24 周热力图和 14 天负荷预测。
- 支持 FSRS-5、考前间隔封顶、离线 KaTeX、分步推导、限时模拟考与错题回流。
- 说明与 AIStudyPlugins 的共享目录和文件锁。修复浏览器测试直接运行时未执行的问题，补齐字体许可。
- CI 在 Node.js 22 / 24 上验证核心测试、文档解析、语法、离线资源和启动器。

### English

- Start locally on Windows, macOS or Linux without npm runtime dependencies. Explore 24 starter cards, six exam countdowns and a 24-week heatmap.
- Review with FSRS-5 and offline KaTeX, take timed exams and turn mistakes into new cards.
- Share study files with AIStudyPlugins, run the Edge smoke test directly and review the bundled font license.
- CI covers Node.js 22 / 24, document fixtures, syntax, offline assets and launcher checks.

[快速开始 / Quick start](https://github.com/jjh-python667/ai-finals-workbench#readme)

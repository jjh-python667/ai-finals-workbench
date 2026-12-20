import {
  escapeHtml,
  rememberSearch,
  renderRichContent,
  renderMath,
  formatExamCountdown,
  formatShortDate,
} from '../render.js';

const WEIGHT_META = {
  high: { label: '高频必考', tone: 'danger', next: 'medium' },
  medium: { label: '中频重点', tone: 'warning', next: 'low' },
  low: { label: '拓展了解', tone: 'subtle', next: 'high' },
};

const COURSE_COLORS = ['#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#f97316', '#2dd4bf'];

function normalizeLibraryFiles(res) {
  if (!res) return { courses: [], papers: [], visuals: [], imported: [] };
  if (Array.isArray(res.files)) {
    const out = { courses: [], papers: [], visuals: [], imported: [] };
    for (const f of res.files) {
      const cat = f.category || f.folder || (String(f.rel || f.path || '').split(/[\\/]/)[0]);
      if (cat === 'materials') out.imported.push(f);
      else if (out[cat]) out[cat].push(f);
      else out.courses.push(f);
    }
    return out;
  }
  return {
    courses: Array.isArray(res.courses) ? res.courses : [],
    papers: Array.isArray(res.papers) ? res.papers : [],
    visuals: Array.isArray(res.visuals) ? res.visuals : [],
    imported: Array.isArray(res.imported)
      ? res.imported
      : Array.isArray(res.materials)
        ? res.materials
        : [],
  };
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const str = String(reader.result || '');
      const idx = str.indexOf(',');
      resolve(idx >= 0 ? str.slice(idx + 1) : str);
    };
    reader.onerror = () => reject(new Error('读取本地文件失败'));
    reader.readAsDataURL(file);
  });
}

export async function mountLibrary(container, ctx) {
  const params = ctx.store.routeParams || {};
  const validSections = ['courses', 'extract', 'files', 'memory'];

  const state = {
    section: validSections.includes(params.section) ? params.section : 'courses',
    courses: ctx.getCoursesArray(),
    library: { courses: [], papers: [], visuals: [], imported: [] },
    fileSearch: '',
    extracting: false,
    extractResult: null,
    extractBatchId: '',
    extractFilterTab: 'all', // all | review | duplicate
    extractCommittedBatches: [],
    extractDeckName: '',
    extractCourseId: ctx.getCoursesArray().some(c => c.id === params.course) ? params.course : '',
    memory: null,
    memorySearch: '',
    memoryTypeFilter: '',
  };

  async function refreshCourses() {
    try {
      const res = await ctx.api('/api/courses');
      state.courses = Array.isArray(res) ? res : res?.courses || ctx.getCoursesArray();
    } catch (_) {
      state.courses = ctx.getCoursesArray();
    }
  }

  async function refreshLibraryFiles() {
    try {
      const res = await ctx.api('/api/library');
      state.library = normalizeLibraryFiles(res);
    } catch (_) {
      state.library = { courses: [], papers: [], visuals: [], imported: [] };
    }
  }

  async function refreshMemory() {
    try {
      state.memory = await ctx.api('/api/memory');
    } catch (err) {
      state.memory = { exists: false, bytes: 0, entities: [], relations: [], skippedLines: 0, error: err.message };
    }
  }

  // ========================================================================
  // Section 1: Courses & Syllabus
  // ========================================================================

  function openCourseModal(existing = null) {
    const isEdit = Boolean(existing);
    const pickedColor = existing?.color || COURSE_COLORS[state.courses.length % COURSE_COLORS.length];

    const bodyHtml = `
      <div class="grid-2">
        <label class="field-label">
          <span>课程名称 *</span>
          <input id="cm-name" class="input input-sm" value="${escapeHtml(existing?.name || '')}" placeholder="如：深度学习 / 计算机视觉" />
        </label>
        <label class="field-label">
          <span>课程代码</span>
          <input id="cm-code" class="input input-sm" value="${escapeHtml(existing?.code || '')}" placeholder="如：AI-302" />
        </label>
      </div>
      <div class="grid-3">
        <label class="field-label">
          <span>考试日期</span>
          <input id="cm-date" class="input input-sm" type="date" value="${escapeHtml(existing?.examDate ? String(existing.examDate).slice(0, 10) : '')}" />
        </label>
        <label class="field-label">
          <span>目标分数</span>
          <input id="cm-target" class="input input-sm" type="number" min="60" max="100" value="${Number(existing?.targetScore ?? 90)}" />
        </label>
        <label class="field-label">
          <span>主题色</span>
          <input id="cm-color" class="input input-sm" type="color" value="${escapeHtml(pickedColor)}" style="height:34px;padding:3px;" />
        </label>
      </div>
      ${
        !isEdit
          ? `<label class="field-label">
              <span>初始考纲章节（每行一章，选填）</span>
              <textarea id="cm-chapters" class="input" style="min-height:90px;" placeholder="第 1 章 线性模型与正则化\n第 2 章 反向传播与优化算法\n第 3 章 注意力机制与 Transformer"></textarea>
             </label>`
          : ''
      }
    `;

    const footerHtml = `
      ${isEdit ? `<button type="button" class="btn btn-danger btn-sm" id="btn-cm-del" style="margin-right:auto;">🗑 删除课程</button>` : ''}
      <button type="button" class="btn btn-ghost" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" id="btn-cm-save">${isEdit ? '保存课程' : '创建课程'}</button>
    `;

    ctx.openModal({
      title: isEdit ? `✏️ 编辑课程 · ${existing.name}` : '➕ 新增期末课程',
      bodyHtml,
      footerHtml,
      onMount(modalEl, close) {
        modalEl.querySelector('#btn-cm-save').addEventListener('click', async () => {
          const name = modalEl.querySelector('#cm-name').value.trim();
          if (!name) {
            ctx.toast('请填写课程名称', 'warning');
            return;
          }
          const payload = {
            name,
            code: modalEl.querySelector('#cm-code').value.trim() || undefined,
            examDate: modalEl.querySelector('#cm-date').value || null,
            targetScore: Number(modalEl.querySelector('#cm-target').value) || 90,
            color: modalEl.querySelector('#cm-color').value || '#38bdf8',
          };

          try {
            if (isEdit) {
              await ctx.api(`/api/courses/${encodeURIComponent(existing.id)}`, {
                method: 'PATCH',
                body: payload,
              });
              ctx.toast('课程信息已更新', 'success');
            } else {
              const rawCh = modalEl.querySelector('#cm-chapters')?.value || '';
              const chapters = rawCh
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean)
                .map((title, idx) => ({
                  id: `ch_${Date.now()}_${idx}`,
                  title,
                  done: false,
                  weight: 'high',
                }));
              await ctx.api('/api/courses', {
                method: 'POST',
                body: { ...payload, chapters },
              });
              ctx.toast(`✅ 已添加课程「${name}」`, 'success');
            }
            close();
            await ctx.refreshBootstrap({ silent: true });
            await refreshCourses();
            render();
          } catch (err) {
            ctx.toast(`保存失败：${err.message}`, 'error');
          }
        });

        modalEl.querySelector('#btn-cm-del')?.addEventListener('click', async () => {
          if (!window.confirm(`确定删除课程「${existing.name}」？（不会删除已有闪卡）`)) return;
          try {
            await ctx.api(`/api/courses/${encodeURIComponent(existing.id)}`, { method: 'DELETE' });
            ctx.toast('已删除课程', 'info');
            close();
            await ctx.refreshBootstrap({ silent: true });
            await refreshCourses();
            render();
          } catch (err) {
            ctx.toast(err.message, 'error');
          }
        });
      },
    });
  }

  let chapterWrites = Promise.resolve();
  function patchCourseChapters(course, nextChapters) {
    course.chapters = nextChapters;
    chapterWrites = chapterWrites.then(async () => {
      try {
        await ctx.api(`/api/courses/${encodeURIComponent(course.id)}`, {
          method: 'PATCH',
          body: { chapters: nextChapters },
        });
        if (course.chapters === nextChapters) {
          ctx.refreshBootstrap({ silent: true }).catch(() => {});
          render();
        }
      } catch (err) {
        ctx.toast(`更新章节失败：${err.message}`, 'error');
        if (course.chapters === nextChapters) { await refreshCourses(); render(); }
      }
    });
  }

  function renderCoursesSection() {
    return `
      <div class="section-head">
        <div>
          <h2 class="section-title">📚 课程考纲与复习进度</h2>
          <p class="section-sub">勾选已完成复习的考纲章节、调整考点权重、设置考试倒计时并直达本课 FSRS 闪卡</p>
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="lib-btn-add-course">➕ 新增课程</button>
      </div>

      ${
        state.courses.length === 0
          ? `<div class="empty-state">
              <div class="empty-icon">📚</div>
              <h3 class="empty-title">暂无课程</h3>
              <p class="empty-desc">添加本学期期末考试科目后，可追踪大纲进度、设置倒计时并开启考前 FSRS 自适应封顶。</p>
              <button type="button" class="btn btn-primary btn-sm" id="lib-empty-add-course">添加第一门课程</button>
             </div>`
          : `<div class="grid-2">
              ${state.courses
                .map((c) => {
                  const chapters = Array.isArray(c.chapters) ? c.chapters : [];
                  const doneCount = chapters.filter((ch) => ch.done).length;
                  const pct = chapters.length > 0 ? Math.round((doneCount / chapters.length) * 100) : 0;
                  const cd = formatExamCountdown(c.examDate);
                  const accent = c.color || 'var(--accent)';
                  return `
                    <article class="course-card" style="gap:14px;">
                      <div class="course-stripe" style="background:${escapeHtml(accent)}"></div>
                      <div class="course-card-head">
                        <div>
                          <h3 class="course-name">${escapeHtml(c.name)} <span class="course-code">${escapeHtml(c.code || '')}</span></h3>
                          <div class="course-code">目标 ${Number(c.targetScore || 90)} 分 · 进度 ${doneCount}/${chapters.length} (${pct}%)</div>
                        </div>
                        <div style="display:flex;align-items:center;gap:6px;">
                          <span class="badge badge-${cd.tone} mono-num">${escapeHtml(cd.text)}</span>
                          <button type="button" class="btn btn-ghost btn-xs" data-edit-course="${escapeHtml(c.id)}">✏️</button>
                        </div>
                      </div>

                      <div class="course-date-row">
                        <span>考试日期</span>
                        <div style="display:flex;align-items:center;gap:8px;">
                          <input type="date" class="date-inline-input" data-lib-exam-date="${escapeHtml(c.id)}" value="${escapeHtml(c.examDate ? String(c.examDate).slice(0, 10) : '')}" />
                          <button type="button" class="btn btn-subtle btn-xs" data-lib-study-course="${escapeHtml(c.id)}">去刷本课闪卡 →</button>
                        </div>
                      </div>

                      <div class="progress-track">
                        <div class="progress-fill" style="width:${pct}%;background:${escapeHtml(accent)}"></div>
                      </div>

                      <div class="chapter-list">
                        ${chapters
                          .map((ch, idx) => {
                            const w = WEIGHT_META[ch.weight] || WEIGHT_META.medium;
                            return `
                              <div class="chapter-row ${ch.done ? 'done' : ''}">
                                <label class="chapter-left">
                                  <input type="checkbox" data-ch-toggle="${escapeHtml(c.id)}" data-ch-idx="${idx}" ${ch.done ? 'checked' : ''} />
                                  <span class="chapter-title">${escapeHtml(ch.title)}</span>
                                </label>
                                <div style="display:flex;align-items:center;gap:5px;">
                                  <button type="button" class="badge badge-${w.tone}" style="border:none;cursor:pointer;" data-ch-weight="${escapeHtml(c.id)}" data-ch-idx="${idx}" title="点击切换高频/中频/了解权重">${w.label}</button>
                                  <button type="button" class="btn btn-ghost btn-xs" data-ch-del="${escapeHtml(c.id)}" data-ch-idx="${idx}" title="删除章节">×</button>
                                </div>
                              </div>
                            `;
                          })
                          .join('')}
                      </div>

                      <form class="add-chapter-form" data-add-ch-form="${escapeHtml(c.id)}" style="display:flex;gap:6px;align-items:center;">
                        <input type="text" class="input input-sm" name="title" placeholder="+ 添加新章节 / 考点（回车保存）" style="flex:1;" />
                        <select class="input input-sm" name="weight" style="width:94px;">
                          <option value="high">高频必考</option>
                          <option value="medium">中频重点</option>
                          <option value="low">拓展了解</option>
                        </select>
                        <button type="submit" class="btn btn-secondary btn-sm">添加</button>
                      </form>
                    </article>
                  `;
                })
                .join('')}
            </div>`
      }
    `;
  }

  // ========================================================================
  // Section 2: Lecture Extractor -> Candidate Flashcards
  // ========================================================================

  let extraction = 0;
  async function runExtraction(payload, sourceName) {
    const request = ++extraction;
    state.extracting = true;
    render();
    try {
      const res = await ctx.api('/api/extract', { method: 'POST', body: payload });
      if (request !== extraction) return;
      const rawCandidates = res?.candidateCards || res?.candidates || res?.cards || res?.drafts || [];
      const headings = res?.headings || res?.outline || [];
      const sections = Array.isArray(res?.sections) ? res.sections : [];
      const formulas = res?.formulas || [];
      const scannedPdf = res?.scannedPdf || {
        isScanned: Boolean(res?.noTextExtracted),
        noTextExtracted: Boolean(res?.noTextExtracted),
        pagesWithoutText: res?.meta?.pagesWithoutText || [],
        ocrGuidance: res?.ocrGuidance || '',
      };
      state.extractBatchId = `batch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      state.extractFilterTab = 'all';
      state.extractResult = {
        sourceName: res?.fileName || sourceName || '讲义文件',
        summary: res?.summary || res?.preview || '',
        pageCount: res?.pageCount ?? res?.pages?.length ?? null,
        headings,
        sections: sections.map((s) => ({ ...s, selected: true })),
        formulas,
        scannedPdf,
        candidates: rawCandidates.map((c) => {
          const dupId = c.duplicateOfCardId || c.duplicateOf || null;
          const needsReview = Boolean(c.needsReview);
          return {
            selected: !dupId && !needsReview,
            front: c.front || c.question || '',
            back: c.back || c.answer || '',
            cardType: c.cardType || 'basic',
            hint: c.hint || '',
            steps: Array.isArray(c.steps) ? c.steps : [],
            tags: Array.isArray(c.tags) ? c.tags : ['讲义提炼'],
            sourceRef: c.sourceRef || (c.provenanceVerified ? sourceName : ''),
            originType: c.originType || 'summary',
            provenanceVerified: c.provenanceVerified !== false,
            needsReview,
            qualityReasons: Array.isArray(c.qualityReasons) ? c.qualityReasons : (c.reviewReason ? [c.reviewReason] : []),
            duplicateOfCardId: dupId,
          };
        }),
      };
      if (scannedPdf.noTextExtracted) {
        ctx.toast('未提取到文字（疑似纯扫描 PDF），请查看本地 OCR 说明', 'warning', { durationMs: 5000 });
      } else if (scannedPdf.pagesWithoutText?.length) {
        ctx.toast(`有 ${scannedPdf.pagesWithoutText.length} 页无法提取文字，请检查扫描页或原文。`, 'warning');
      }
      const baseSlug = String(sourceName || '讲义提炼闪卡')
        .replace(/^.*[\\/]/, '')
        .replace(/\.[^.]+$/, '');
      state.extractDeckName = `${baseSlug}-速记卡`;
      ctx.toast(
        `✨ 解析完成！识别 ${formulas.length} 条公式，生成 ${state.extractResult.candidates.length} 张候选闪卡`,
        'success'
      );
    } catch (err) {
      ctx.toast(`讲义解析失败：${err.message}`, 'error');
    } finally {
      if (request === extraction) {
        state.extracting = false;
        render();
      }
    }
  }

  async function commitCandidateCards() {
    const res = state.extractResult;
    if (!res) return;
    const picked = res.candidates.filter((c) => c.selected && c.front.trim() && c.back.trim());
    if (picked.length === 0) {
      ctx.toast('请至少勾选 1 张有效的候选闪卡', 'warning');
      return;
    }
    const deckId = state.extractDeckName.trim() || '讲义提炼闪卡';
    const courseId = state.extractCourseId || undefined;
    const batchId = state.extractBatchId || `batch_${Date.now().toString(36)}`;

    try {
      const out = await ctx.api('/api/import/batch', {
        method: 'POST',
        body: {
          batchId,
          deckId,
          deckName: deckId,
          courseId,
          fileName: res.sourceName,
          cards: picked.map((c) => ({
            cardType: c.cardType || 'basic',
            front: c.front.trim(),
            back: c.back.trim(),
            hint: c.hint || '',
            steps: c.steps || [],
            tags: c.tags || ['讲义提炼'],
            sourceRef: c.sourceRef || '',
            originType: c.originType || 'summary',
          })),
        },
      });
      const addedCount = out?.addedCount ?? out?.created?.length ?? out?.cards?.length ?? out?.count ?? picked.length;
      if (!out?.idempotentReplay) {
        state.extractCommittedBatches = [
          { batchId: out?.batchId || batchId, deckId: out?.deckId || deckId, count: addedCount, sourceName: res.sourceName },
          ...state.extractCommittedBatches.filter((b) => b.batchId !== (out?.batchId || batchId)),
        ];
      }
      ctx.toast(
        out?.idempotentReplay
          ? `ℹ️ 批次 ${batchId} 已确认过（幂等防重，未重复新增卡片）`
          : `✅ 批次已写入 ${addedCount} 张闪卡到牌组「${deckId}」`,
        'success',
        {
          actionLabel: '立即去刷卡',
          onAction: () => ctx.navigate('flashcards', { deck: out.deckId || deckId }),
        }
      );
      await ctx.refreshBootstrap({ silent: true }).catch(() => {});
      render();
    } catch (err) {
      ctx.toast(`批量加入牌组失败：${err.message}`, 'error');
    }
  }

  async function undoImportBatch(batchId) {
    if (!batchId) return;
    try {
      const res = await ctx.api(`/api/import/batch/${encodeURIComponent(batchId)}`, { method: 'DELETE' });
      const removed = Number(res?.removedCount ?? res?.deletedIds?.length ?? 0);
      const kept = Number(res?.keptReviewedCount ?? res?.preservedReviewedIds?.length ?? 0);
      state.extractCommittedBatches = state.extractCommittedBatches.filter((b) => b.batchId !== batchId);
      ctx.toast(
        kept > 0
          ? `已撤回该批次 ${removed} 张未复习卡片，保留 ${kept} 张已有复习进度的卡片`
          : `已安全撤回导入批次（删除 ${removed} 张新增卡片）`,
        'info',
        { durationMs: 4500 }
      );
      await ctx.refreshBootstrap({ silent: true }).catch(() => {});
      render();
    } catch (err) {
      ctx.toast(`撤回导入批次失败：${err.message}`, 'error');
    }
  }

  function openVoluntaryCopyModal() {
    ctx.openModal({
      title: '📥 自愿导入本地讲义副本（独立隔离复制）',
      bodyHtml: `
        <div class="status-banner status-banner-info" style="margin-bottom:8px;">
          <div>
            <strong>🛡️ 零自动扫描 · 仅复制你主动选定的单份文件</strong>
            <div style="color:var(--text-secondary);margin-top:2px;">仅当你确认后才会复制独立副本至 <code>materials/imported/</code>。之后移走或删除原件不影响阅读与抽卡；绝不扫描 Telegram 目录或互通账号。</div>
          </div>
        </div>
        <label class="field-label">
          <span>选择本地讲义文件（.pdf / .pptx / .docx / .md / .txt / .tex / .ipynb）</span>
          <input type="file" id="vol-copy-file" class="input input-sm" accept=".pdf,.pptx,.docx,.md,.txt,.tex,.ipynb,.csv,.json" />
        </label>
        <div id="vol-copy-preview" class="grade-box hidden" style="display:flex;flex-direction:column;gap:6px;"></div>
      `,
      footerHtml: `
        <button type="button" class="btn btn-ghost" id="btn-vol-copy-cancel" data-modal-close>取消（不写入任何文件）</button>
        <button type="button" class="btn btn-primary" id="btn-vol-copy-confirm" disabled>确认复制独立副本</button>
      `,
      onMount(modalEl, close) {
        let staged = null;
        const fileInp = modalEl.querySelector('#vol-copy-file');
        const previewBox = modalEl.querySelector('#vol-copy-preview');
        const confirmBtn = modalEl.querySelector('#btn-vol-copy-confirm');

        fileInp?.addEventListener('change', async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          confirmBtn.disabled = true;
          previewBox.classList.remove('hidden');
          previewBox.innerHTML = `<span class="section-sub">正在校验文件并生成导入预览（只读，尚未写入）…</span>`;
          try {
            const contentBase64 = await readFileAsBase64(file);
            const prev = await ctx.api('/api/materials/import-copy', {
              method: 'POST',
              body: { fileName: file.name, contentBase64, confirmed: false },
            });
            staged = { fileName: file.name, contentBase64, preview: prev };
            previewBox.innerHTML = `
              <div class="grade-box-label">导入前只读预览（尚未落盘）</div>
              <div><strong>文件名：</strong>${escapeHtml(prev.fileName || file.name)} · <span class="mono-num">${formatBytes(prev.sizeBytes ?? file.size)}</span></div>
              <div><strong>副本目标：</strong><code>${escapeHtml(prev.targetRelPath || 'materials/imported/' + file.name)}</code></div>
              ${prev.notice ? `<div class="section-sub">${escapeHtml(prev.notice)}</div>` : ''}
            `;
            confirmBtn.disabled = false;
          } catch (err) {
            staged = null;
            previewBox.innerHTML = `<span style="color:var(--danger);">预览失败：${escapeHtml(err.message)}</span>`;
          }
        });

        confirmBtn?.addEventListener('click', async () => {
          if (!staged) return;
          confirmBtn.disabled = true;
          try {
            const res = await ctx.api('/api/materials/import-copy', {
              method: 'POST',
              body: {
                fileName: staged.fileName,
                contentBase64: staged.contentBase64,
                confirmed: true,
              },
            });
            close();
            await refreshLibraryFiles();
            ctx.toast(`✅ 已复制独立副本「${res.fileName || staged.fileName}」至学习工作台`, 'success', {
              durationMs: 4800,
              actionLabel: '立即提炼闪卡',
              onAction: () => {
                state.section = 'extract';
                runExtraction({ relPath: res.relPath }, res.fileName || staged.fileName);
              },
            });
            render();
          } catch (err) {
            ctx.toast(`复制失败：${err.message}`, 'error');
            confirmBtn.disabled = false;
          }
        });
      },
    });
  }

  function renderExtractSection() {
    const allLibFiles = [
      ...state.library.courses.map((f) => ({ ...f, group: 'courses' })),
      ...state.library.papers.map((f) => ({ ...f, group: 'papers' })),
      ...state.library.visuals.map((f) => ({ ...f, group: 'visuals' })),
      ...(state.library.imported || []).map((f) => ({ ...f, group: 'imported' })),
    ];
    const decks = ctx.getDecksArray();
    const ex = state.extractResult;

    return `
      <div class="section-head">
        <div>
          <h2 class="section-title">✨ 讲义智能解析 & 候选闪卡提炼</h2>
          <p class="section-sub">支持拖拽上传或直接选取本地资料库中的 <code>.md / .txt / .pdf / .pptx / .docx / .tex / .ipynb</code>，自动抽取大纲与公式并批量生成闪卡</p>
        </div>
      </div>

      <div class="grid-2">
        <div class="panel" style="display:flex;flex-direction:column;gap:12px;">
          <h3 style="margin:0;font-size:14.5px;">方法 A：上传本地课件 / 笔记</h3>
          <div class="dropzone" id="lib-dropzone" tabindex="0" role="button">
            <div style="font-size:28px;margin-bottom:6px;">📄</div>
            <div style="font-weight:600;">拖拽讲义文件到此处，或点击选择文件</div>
            <div style="font-size:12px;color:var(--text-muted);margin-top:4px;">支持 .md / .txt / .pdf / .pptx / .docx / .tex / .ipynb（全本地离线解析）</div>
            <input type="file" id="lib-upload-input" accept=".md,.txt,.pdf,.pptx,.docx,.tex,.ipynb,.py" style="display:none;" />
          </div>
        </div>

        <div class="panel" style="display:flex;flex-direction:column;gap:12px;">
          <h3 style="margin:0;font-size:14.5px;">方法 B：解析 Study 资料库已有文件</h3>
          ${
            allLibFiles.length === 0
              ? `<p class="section-sub">当前 <code>courses/</code>、<code>papers/</code>、<code>visuals/</code> 目录中暂无文件。可将课件直接放入对应目录后点击右上角刷新同步。</p>`
              : `<label class="field-label">
                  <span>选择已有讲义或论文</span>
                  <select id="lib-existing-file" class="input">
                    ${allLibFiles
                      .map((f) => {
                        const rel = f.relPath || f.rel || f.path || `${f.group}/${f.name}`;
                        return `<option value="${escapeHtml(rel)}">[${escapeHtml(f.group)}] ${escapeHtml(f.name || rel)}</option>`;
                      })
                      .join('')}
                  </select>
                </label>
                <div>
                  <button type="button" class="btn btn-primary btn-sm" id="btn-extract-existing">⚡ 开始解析所选文件</button>
                </div>`
          }
        </div>
      </div>

      ${
        state.extracting
          ? `<div class="panel"><div class="loading-shell" style="min-height:180px;"><div class="spinner"></div><p>正在解析文档结构与数学公式（PDF/PPTX/DOCX 通过本机 Python 3 离线处理）…</p></div></div>`
          : ''
      }

      ${
        ex && !state.extracting
          ? `<section class="panel" style="display:flex;flex-direction:column;gap:16px;">
              <div class="section-head">
                <div>
                  <h3 class="section-title">📑 6 步审核导入：${escapeHtml(ex.sourceName)}</h3>
                  <p class="section-sub">
                    ① 选文件 → ② 核对章节与真实出处（${ex.sections?.length || ex.headings.length} 节） → ③ 勾选重点 → ④ 审核正反面与原文/提炼/推断标识 → ⑤ 去重与待复核 → ⑥ 单批幂等确认
                    ${ex.pageCount ? ` · 共 ${ex.pageCount} 页` : ''}
                  </p>
                </div>
                <button type="button" class="btn btn-ghost btn-xs" id="ex-cancel-draft">取消本次导入（不写库）</button>
              </div>

              ${
                ex.scannedPdf?.noTextExtracted
                  ? `<div class="status-banner status-banner-warn" id="ex-scanned-warning">
                      <div>
                        <strong>⚠️ 未提取到文字（疑似纯扫描 PDF）</strong>
                        <div style="color:var(--text-secondary);margin-top:2px;">${escapeHtml(ex.scannedPdf.ocrGuidance || '当前文档未包含可提取文本层，不会伪造页码或内容。如需解析扫描件，请在本机运行离线 OCR（如 pytesseract / PaddleOCR）转为文本或可检索 PDF 后再导入。')}</div>
                      </div>
                    </div>`
                  : ''
              }

              ${
                (ex.sections?.length > 0 || ex.headings.length > 0 || ex.formulas.length > 0)
                  ? `<div class="grid-2">
                      <div class="grade-box">
                        <div class="grade-box-label">🗂️ 章节与真实来源定位（绝不伪造页码）</div>
                        ${
                          ex.sections?.length > 0
                            ? `<ul style="margin:0;padding-left:18px;font-size:13px;max-height:170px;overflow-y:auto;">
                                ${ex.sections
                                  .slice(0, 30)
                                  .map((s) => {
                                    const loc = s.page ? `p.${s.page}` : s.slide ? `Slide ${s.slide}` : s.cell != null ? `Cell ${s.cell}` : s.sourceRef || '无页码';
                                    return `<li><strong>${escapeHtml(s.title || '未命名章节')}</strong> <span class="badge badge-subtle">${escapeHtml(loc)}</span></li>`;
                                  })
                                  .join('')}
                               </ul>`
                            : ex.headings.length === 0
                              ? `<span style="color:var(--text-muted);font-size:12.5px;">未检测到明显标题层级</span>`
                              : `<ul style="margin:0;padding-left:18px;font-size:13px;max-height:170px;overflow-y:auto;">
                                  ${ex.headings
                                    .slice(0, 30)
                                    .map((h) => `<li>${escapeHtml(typeof h === 'string' ? h : h.title || h.text || JSON.stringify(h))}</li>`)
                                    .join('')}
                                 </ul>`
                        }
                      </div>
                      <div class="grade-box">
                        <div class="grade-box-label">∑ 识别到的数学公式 (KaTeX)</div>
                        ${
                          ex.formulas.length === 0
                            ? `<span style="color:var(--text-muted);font-size:12.5px;">未检测到 $...$ / $$...$$ 公式</span>`
                            : `<div class="rich-content" style="max-height:170px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;">
                                ${ex.formulas
                                  .slice(0, 20)
                                  .map((f) => {
                                    const str = typeof f === 'string' ? f : f.latex || f.raw || '';
                                    const wrapped = str.startsWith('$') ? str : `$$${str}$$`;
                                    return `<div style="padding:4px 8px;border-radius:6px;background:var(--bg-surface);">${renderRichContent(wrapped, { clozeMode: 'back' })}</div>`;
                                  })
                                  .join('')}
                               </div>`
                        }
                      </div>
                    </div>`
                  : ''
              }

              <!-- Target Deck & Batch Commit -->
              <div class="toolbar-bar" style="background:var(--bg-elevated);">
                <div class="toolbar-group">
                  <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;">
                    <span>目标牌组：</span>
                    <input type="text" id="ex-target-deck" class="input input-sm" style="width:190px;" list="ex-deck-datalist" value="${escapeHtml(state.extractDeckName)}" />
                    <datalist id="ex-deck-datalist">
                      ${decks.map((d) => `<option value="${escapeHtml(d.id)}"></option>`).join('')}
                    </datalist>
                  </label>
                  <select id="ex-target-course" class="input input-sm" style="width:auto;">
                    <option value="">关联课程（可选）</option>
                    ${state.courses
                      .map(
                        (c) =>
                          `<option value="${escapeHtml(c.id)}" ${c.id === state.extractCourseId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`
                      )
                      .join('')}
                  </select>
                  <div class="segmented" role="tablist" aria-label="审核筛选">
                    <button type="button" class="${state.extractFilterTab === 'all' ? 'active' : ''}" data-ex-filter="all">全部 (${ex.candidates.length})</button>
                    <button type="button" class="${state.extractFilterTab === 'review' ? 'active' : ''}" data-ex-filter="review">待复核 (${ex.candidates.filter((c) => c.needsReview).length})</button>
                    <button type="button" class="${state.extractFilterTab === 'duplicate' ? 'active' : ''}" data-ex-filter="duplicate">疑似重复 (${ex.candidates.filter((c) => c.duplicateOfCardId).length})</button>
                  </div>
                </div>
                <div class="toolbar-group">
                  <button type="button" class="btn btn-ghost btn-xs" id="ex-select-all">全选 / 取消全选</button>
                  <button type="button" class="btn btn-primary btn-sm" id="ex-commit-cards">
                    ⚡ 单批确认写入 (已选 ${ex.candidates.filter((c) => c.selected).length} 张)
                  </button>
                </div>
              </div>

              ${
                state.extractCommittedBatches.length > 0
                  ? `<div class="status-banner status-banner-info">
                      <div>最近已确认批次：${state.extractCommittedBatches.slice(0, 3).map((b) => `<code class="mono-num">${escapeHtml(b.batchId)}</code> (${b.count} 张)`).join(' · ')}</div>
                      <button type="button" class="btn btn-ghost btn-xs" id="ex-undo-last-batch">撤回最近批次（保留已复习进度）</button>
                    </div>`
                  : ''
              }

              ${
                ex.candidates.length === 0
                  ? `<p class="section-sub">未能自动拆分出候选闪卡，你可以在上方预览讲义内容后前往「闪卡刷题 → 速写制卡」手动编写。</p>`
                  : `<div style="display:flex;flex-direction:column;gap:10px;">
                      ${ex.candidates
                        .map((c, idx) => ({ c, idx }))
                        .filter(({ c }) => {
                          if (state.extractFilterTab === 'review') return c.needsReview;
                          if (state.extractFilterTab === 'duplicate') return Boolean(c.duplicateOfCardId);
                          return true;
                        })
                        .map(({ c, idx }) => {
                          const originMap = {
                            excerpt: { label: '原文摘录', tone: 'success' },
                            summary: { label: '结构提炼', tone: 'accent' },
                            inferred: { label: '自动推断', tone: 'warning' },
                          };
                          const org = originMap[c.originType] || originMap.summary;
                          return `
                          <div class="grade-box" style="display:flex;flex-direction:column;gap:8px;opacity:${c.selected ? '1' : '0.6'};">
                            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                                <label class="toggle-inline">
                                  <input type="checkbox" data-cand-sel="${idx}" ${c.selected ? 'checked' : ''} />
                                  <strong>候选卡 #${idx + 1}</strong>
                                </label>
                                <span class="badge badge-${org.tone}">${org.label}</span>
                                ${c.sourceRef ? `<span class="badge badge-subtle">📚 ${escapeHtml(c.sourceRef)}</span>` : `<span class="badge badge-subtle">无明确页码</span>`}
                                ${c.needsReview ? `<span class="badge badge-warning">待复核${c.qualityReasons.length ? `：${escapeHtml(c.qualityReasons.join('、'))}` : ''}</span>` : ''}
                                ${c.duplicateOfCardId ? `<span class="badge badge-danger">疑似重复 (${escapeHtml(c.duplicateOfCardId)})</span>` : ''}
                              </div>
                              <div style="display:flex;align-items:center;gap:6px;">
                                <select class="input input-sm" style="width:auto;" data-cand-type="${idx}">
                                  <option value="basic" ${c.cardType === 'basic' ? 'selected' : ''}>基础问答</option>
                                  <option value="cloze" ${c.cardType === 'cloze' ? 'selected' : ''}>完形填空</option>
                                  <option value="derivation" ${c.cardType === 'derivation' ? 'selected' : ''}>分步推导</option>
                                </select>
                                <button type="button" class="btn btn-ghost btn-xs" data-cand-del="${idx}">移除</button>
                              </div>
                            </div>
                            <div class="grid-2">
                              <textarea class="input input-sm" style="min-height:66px;" data-cand-front="${idx}" placeholder="正面问题">${escapeHtml(c.front)}</textarea>
                              <textarea class="input input-sm" style="min-height:66px;" data-cand-back="${idx}" placeholder="背面答案">${escapeHtml(c.back)}</textarea>
                            </div>
                          </div>
                        `;
                        })
                        .join('')}
                    </div>`
              }
            </section>`
          : ''
      }
    `;
  }

  // ========================================================================
  // Section 3: File Explorer with Safe In-App Preview Modal
  // ========================================================================

  async function openFilePreviewModal(fileObj, group) {
    const rel = fileObj.relPath || fileObj.rel || fileObj.path || `${group}/${fileObj.name}`;
    const name = fileObj.name || rel;
    const ext = name.toLowerCase().split('.').pop() || '';
    const fileUrl = `/api/library/file?rel=${encodeURIComponent(rel)}`;

    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) {
      ctx.openModal({
        title: `🖼️ 图片预览 · ${name}`,
        wide: true,
        bodyHtml: `<img class="preview-image" src="${escapeHtml(fileUrl)}" alt="${escapeHtml(name)}" />`,
        footerHtml: `<button type="button" class="btn btn-primary" data-modal-close>关闭</button>`,
      });
      return;
    }

    if (['pdf', 'html', 'htm'].includes(ext)) {
      ctx.openModal({
        title: `📄 文件预览 · ${name}`,
        wide: true,
        bodyHtml: `<iframe class="preview-frame" src="${escapeHtml(fileUrl)}" title="${escapeHtml(name)}"></iframe>`,
        footerHtml: `
          ${ext === 'pdf' ? `<button type="button" class="btn btn-subtle" id="prev-extract-btn">✨ 解析此 PDF 生成闪卡</button>` : ''}
          <button type="button" class="btn btn-primary" data-modal-close>关闭</button>
        `,
        onMount(modalEl, close) {
          modalEl.querySelector('#prev-extract-btn')?.addEventListener('click', () => {
            close();
            state.section = 'extract';
            runExtraction({ filePath: rel }, name);
          });
        },
      });
      return;
    }

    // Text / Markdown / Code
    try {
      const res = await fetch(fileUrl);
      if (!res.ok) throw new Error(`读取文件失败 (${res.status})`);
      const ct = res.headers.get('content-type') || '';
      let text = '';
      if (ct.includes('application/json')) {
        const j = await res.json();
        text = typeof j.content === 'string' ? j.content : JSON.stringify(j, null, 2);
      } else {
        text = await res.text();
      }
      const isMd = ext === 'md' || ext === 'markdown';
      ctx.openModal({
        title: `📝 文档预览 · ${name}`,
        wide: true,
        bodyHtml: isMd
          ? `<div id="md-preview-box" class="rich-content">${renderRichContent(text, { clozeMode: 'back' })}</div>`
          : `<pre style="margin:0;padding:14px;border-radius:10px;background:var(--bg-canvas);border:1px solid var(--border-subtle);overflow:auto;max-height:66vh;font-size:12.5px;"><code>${escapeHtml(text)}</code></pre>`,
        footerHtml: `
          <button type="button" class="btn btn-subtle" id="prev-extract-text">✨ 提取候选闪卡</button>
          <button type="button" class="btn btn-primary" data-modal-close>关闭</button>
        `,
        onMount(modalEl, close) {
          if (isMd) renderMath(modalEl.querySelector('#md-preview-box'));
          modalEl.querySelector('#prev-extract-text')?.addEventListener('click', () => {
            close();
            state.section = 'extract';
            runExtraction({ filePath: rel }, name);
          });
        },
      });
    } catch (err) {
      ctx.toast(err.message, 'error');
    }
  }

  function renderFilesSection() {
    const q = state.fileSearch.trim().toLowerCase();
    const groups = [
      { id: 'courses', title: '📘 课程讲义与笔记 (courses/)', items: state.library.courses },
      { id: 'papers', title: '📑 论文与三遍精读 (papers/)', items: state.library.papers },
      { id: 'visuals', title: '📊 数学可视化图解 (visuals/)', items: state.library.visuals },
      { id: 'imported', title: '📥 自愿导入的独立讲义副本 (materials/imported/)', items: state.library.imported || [] },
    ];

    return `
      <div class="section-head">
        <div>
          <h2 class="section-title">🗂️ 本地学习资料库浏览器</h2>
          <p class="section-sub">安全预览 Study 目录中的 Markdown 笔记、高清图解、交互 HTML、PDF 论文与自愿导入的独立副本</p>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <button type="button" class="btn btn-primary btn-sm" id="lib-voluntary-import">📥 自愿导入本地讲义副本</button>
          <input type="search" id="lib-file-search" class="input input-sm" style="width:200px;" placeholder="筛选文件名…" value="${escapeHtml(state.fileSearch)}" />
          <button type="button" class="btn btn-ghost btn-sm" id="lib-refresh-files">🔄 刷新</button>
        </div>
      </div>

      <div class="grid-3">
        ${groups
          .map((g) => {
            const list = g.items.filter((f) => !q || String(f.name || f.relPath || f.rel || '').toLowerCase().includes(q));
            return `
              <section class="panel" style="display:flex;flex-direction:column;gap:10px;">
                <div class="section-head">
                  <strong style="font-size:14px;">${g.title}</strong>
                  <button type="button" class="btn btn-ghost btn-xs" data-open-subdir="${g.id}" title="在资源管理器打开">📂</button>
                </div>
                ${
                  list.length === 0
                    ? `<p class="section-sub" style="padding:12px 0;">目录暂无文件</p>`
                    : `<div style="display:flex;flex-direction:column;gap:7px;">
                        ${list
                          .map((f, idx) => {
                            const name = f.name || f.relPath || f.rel || '未命名';
                            return `
                              <div class="file-item">
                                <div style="min-width:0;flex:1;">
                                  <div style="font-weight:500;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
                                  <div style="font-size:11px;color:var(--text-muted);" class="mono-num">
                                    ${f.size != null ? formatBytes(f.size) : ''}${f.updatedAt || f.mtime ? ` · ${formatShortDate(f.updatedAt || f.mtime)}` : ''}
                                  </div>
                                </div>
                                <div style="display:flex;gap:4px;">
                                  <button type="button" class="btn btn-subtle btn-xs" data-preview-group="${g.id}" data-preview-idx="${idx}">预览</button>
                                  <button type="button" class="btn btn-ghost btn-xs" data-extract-group="${g.id}" data-extract-idx="${idx}" title="提炼闪卡">✨</button>
                                </div>
                              </div>
                            `;
                          })
                          .join('')}
                      </div>`
                }
              </section>
            `;
          })
          .join('')}
      </div>
    `;
  }

  // ========================================================================
  // Section 4: Cross-Session Knowledge Graph (STRICTLY READ-ONLY)
  // ========================================================================

  function renderKgSvg(entities, relations) {
    const nodes = entities.slice(0, 24);
    const width = 760;
    const height = 310;
    const cx = width / 2;
    const cy = height / 2;
    const rx = Math.min(280, 120 + nodes.length * 10);
    const ry = 112;

    const pos = new Map();
    nodes.forEach((e, i) => {
      const angle = (2 * Math.PI * i) / Math.max(1, nodes.length) - Math.PI / 2;
      pos.set(e.name, {
        x: cx + rx * Math.cos(angle),
        y: cy + ry * Math.sin(angle),
        entity: e,
      });
    });

    const edgesSvg = relations
      .filter((r) => pos.has(r.from) && pos.has(r.to))
      .map((r) => {
        const a = pos.get(r.from);
        const b = pos.get(r.to);
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        return `
          <line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="var(--accent)" stroke-opacity="0.45" stroke-width="1.5" />
          <text class="svg-label" x="${mx.toFixed(1)}" y="${(my - 3).toFixed(1)}" text-anchor="middle">${escapeHtml(r.relationType || '')}</text>
        `;
      })
      .join('');

    const nodesSvg = nodes
      .map((e) => {
        const p = pos.get(e.name);
        const tip = `${e.name} (${e.entityType || '概念'}) · ${(e.observations || []).length} 条观察`;
        return `
          <g data-tip="${escapeHtml(tip)}" style="cursor:pointer;">
            <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="15" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1.8" />
            <text x="${p.x.toFixed(1)}" y="${(p.y + 27).toFixed(1)}" text-anchor="middle" fill="var(--text-primary)" font-size="11" font-weight="600">${escapeHtml(String(e.name).slice(0, 12))}</text>
          </g>
        `;
      })
      .join('');

    return `
      <svg class="kg-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="跨会话知识图谱可视化">
        ${edgesSvg}
        ${nodesSvg}
      </svg>
    `;
  }

  function renderMemorySection() {
    const mem = state.memory;
    if (!mem) {
      return `<div class="loading-shell" style="min-height:220px;"><div class="spinner"></div><p>正在只读加载知识图谱…</p></div>`;
    }
    const entities = Array.isArray(mem.entities) ? mem.entities : [];
    const relations = Array.isArray(mem.relations) ? mem.relations : [];
    const types = Array.from(new Set(entities.map((e) => e.entityType).filter(Boolean)));
    const q = state.memorySearch.trim().toLowerCase();

    const filteredEntities = entities.filter((e) => {
      if (state.memoryTypeFilter && e.entityType !== state.memoryTypeFilter) return false;
      if (!q) return true;
      const hay = `${e.name || ''} ${e.entityType || ''} ${(e.observations || []).join(' ')}`.toLowerCase();
      return hay.includes(q);
    });

    return `
      <div class="section-head">
        <div>
          <h2 class="section-title">🕸️ 跨会话知识图谱 <span class="badge badge-subtle">只读视图</span></h2>
          <p class="section-sub">
            来源：<code>ai-study-memory.jsonl</code>（可通过 <code>AI_STUDY_MEMORY_PATH</code> 配置） ·
            大小 <span class="mono-num">${formatBytes(mem.bytes)}</span> ·
            实体 <strong class="mono-num">${entities.length}</strong> ·
            关系 <strong class="mono-num">${relations.length}</strong>
            ${mem.skippedLines ? ` · 忽略异常行 ${mem.skippedLines}` : ''}
          </p>
        </div>
        <button type="button" class="btn btn-ghost btn-sm" id="lib-refresh-memory">🔄 重新读取</button>
      </div>

      ${
        entities.length === 0
          ? `<div class="empty-state">
              <div class="empty-icon">🕸️</div>
              <h3 class="empty-title">跨会话知识图谱当前为空 (${formatBytes(mem.bytes)})</h3>
              <p class="empty-desc">
                本工作台严格以 <strong>只读模式</strong> 监听 Codex MCP (<code>server-memory</code>) 写入的知识图谱。
                当你在 Codex 中使用 <code>ai-finals-coach</code> 或 <code>ai-paper-reader</code> 讨论知识点并记忆薄弱概念后，实体与关系会自动呈现在这里。
              </p>
             </div>`
          : `<div style="display:flex;flex-direction:column;gap:16px;">
              <div class="panel panel-tight">
                ${renderKgSvg(filteredEntities, relations)}
              </div>

              <div class="toolbar-bar">
                <div class="toolbar-group">
                  <input type="search" id="mem-search" class="input input-sm" style="width:240px;" placeholder="搜索概念实体或观察记录…" value="${escapeHtml(state.memorySearch)}" />
                  <select id="mem-type-sel" class="input input-sm" style="width:auto;">
                    <option value="">全部实体类型</option>
                    ${types
                      .map(
                        (t) =>
                          `<option value="${escapeHtml(t)}" ${t === state.memoryTypeFilter ? 'selected' : ''}>${escapeHtml(t)}</option>`
                      )
                      .join('')}
                  </select>
                </div>
                <span class="section-sub">共显示 ${filteredEntities.length} 个实体</span>
              </div>

              <div class="grid-2">
                ${filteredEntities
                  .map((e) => {
                    const outRels = relations.filter((r) => r.from === e.name);
                    const inRels = relations.filter((r) => r.to === e.name);
                    return `
                      <article class="panel panel-tight" style="display:flex;flex-direction:column;gap:8px;">
                        <div class="section-head">
                          <strong style="font-size:15px;">${escapeHtml(e.name)}</strong>
                          <span class="badge badge-violet">${escapeHtml(e.entityType || '概念')}</span>
                        </div>
                        ${
                          (e.observations || []).length > 0
                            ? `<ul style="margin:0;padding-left:18px;font-size:13px;color:var(--text-secondary);">
                                ${(e.observations || []).map((ob) => `<li>${escapeHtml(ob)}</li>`).join('')}
                               </ul>`
                            : `<span style="font-size:12px;color:var(--text-muted);">暂无观察记录</span>`
                        }
                        ${
                          outRels.length + inRels.length > 0
                            ? `<div style="display:flex;flex-wrap:wrap;gap:6px;padding-top:6px;border-top:1px solid var(--border-subtle);">
                                ${outRels.map((r) => `<span class="tag-pill">→ ${escapeHtml(r.relationType)} → <strong>${escapeHtml(r.to)}</strong></span>`).join('')}
                                ${inRels.map((r) => `<span class="tag-pill">← ${escapeHtml(r.relationType)} ← <strong>${escapeHtml(r.from)}</strong></span>`).join('')}
                               </div>`
                            : ''
                        }
                      </article>
                    `;
                  })
                  .join('')}
              </div>
            </div>`
      }
    `;
  }

  // ========================================================================
  // Main Render & Event Wiring
  // ========================================================================

  function render() {
    const tabs = [
      { id: 'courses', label: `📚 课程与大纲 (${state.courses.length})` },
      { id: 'extract', label: '✨ 讲义提炼闪卡' },
      { id: 'files', label: `🗂️ 资料库 (${state.library.courses.length + state.library.papers.length + state.library.visuals.length + (state.library.imported?.length || 0)})` },
      { id: 'memory', label: '🕸️ 跨会话知识图谱' },
    ];

    let bodyHtml = '';
    if (state.section === 'courses') bodyHtml = renderCoursesSection();
    else if (state.section === 'extract') bodyHtml = renderExtractSection();
    else if (state.section === 'files') bodyHtml = renderFilesSection();
    else bodyHtml = renderMemorySection();

    container.innerHTML = `
      <div class="view-stack">
        <div class="toolbar-bar">
          <div class="segmented" role="tablist">
            ${tabs
              .map(
                (t) =>
                  `<button type="button" role="tab" class="${state.section === t.id ? 'active' : ''}" data-lib-tab="${t.id}">${t.label}</button>`
              )
              .join('')}
          </div>
          <button type="button" class="btn btn-ghost btn-sm" id="lib-open-root">📂 打开 Study 根目录</button>
        </div>

        <div id="lib-content" class="view-stack">
          ${bodyHtml}
        </div>
      </div>
    `;

    renderMath(container);

    // Tab switches
    container.querySelectorAll('[data-lib-tab]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        state.section = btn.dataset.libTab;
        if (state.section === 'files' || state.section === 'extract') {
          await refreshLibraryFiles();
        } else if (state.section === 'memory' && !state.memory) {
          await refreshMemory();
        }
        render();
      });
    });

    container.querySelector('#lib-open-root')?.addEventListener('click', () => {
      ctx.api('/api/system/open-folder', { method: 'POST', body: {} }).catch((e) => ctx.toast(e.message, 'error'));
    });

    // Bind active section events
    if (state.section === 'courses') {
      container.querySelector('#lib-btn-add-course')?.addEventListener('click', () => openCourseModal(null));
      container.querySelector('#lib-empty-add-course')?.addEventListener('click', () => openCourseModal(null));

      container.querySelectorAll('[data-edit-course]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const c = state.courses.find((x) => x.id === btn.dataset.editCourse);
          if (c) openCourseModal(c);
        });
      });

      container.querySelectorAll('[data-lib-study-course]').forEach((btn) => {
        btn.addEventListener('click', () => ctx.navigate('flashcards', { course: btn.dataset.libStudyCourse }));
      });

      container.querySelectorAll('[data-lib-exam-date]').forEach((inp) => {
        inp.addEventListener('change', async () => {
          const cid = inp.dataset.libExamDate;
          const examDate = inp.value || null;
          try {
            await ctx.api(`/api/courses/${encodeURIComponent(cid)}`, {
              method: 'PATCH',
              body: { examDate },
            });
            const c = state.courses.find((x) => x.id === cid);
            if (c) c.examDate = examDate;
            ctx.toast(examDate ? `考试日期已设为 ${examDate}` : '已清除考试日期', 'success');
            ctx.refreshBootstrap({ silent: true }).catch(() => {});
            render();
          } catch (err) {
            ctx.toast(err.message, 'error');
          }
        });
      });

      container.querySelectorAll('[data-ch-toggle]').forEach((cb) => {
        cb.addEventListener('change', () => {
          const c = state.courses.find((x) => x.id === cb.dataset.chToggle);
          if (!c) return;
          const idx = Number(cb.dataset.chIdx);
          const next = (c.chapters || []).map((ch, i) => (i === idx ? { ...ch, done: cb.checked } : ch));
          patchCourseChapters(c, next);
        });
      });

      container.querySelectorAll('[data-ch-weight]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const c = state.courses.find((x) => x.id === btn.dataset.chWeight);
          if (!c) return;
          const idx = Number(btn.dataset.chIdx);
          const next = (c.chapters || []).map((ch, i) => {
            if (i !== idx) return ch;
            const cur = WEIGHT_META[ch.weight] || WEIGHT_META.medium;
            return { ...ch, weight: cur.next };
          });
          patchCourseChapters(c, next);
        });
      });

      container.querySelectorAll('[data-ch-del]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const c = state.courses.find((x) => x.id === btn.dataset.chDel);
          if (!c) return;
          const idx = Number(btn.dataset.chIdx);
          const next = (c.chapters || []).filter((_, i) => i !== idx);
          patchCourseChapters(c, next);
        });
      });

      container.querySelectorAll('[data-add-ch-form]').forEach((form) => {
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          const c = state.courses.find((x) => x.id === form.dataset.addChForm);
          if (!c) return;
          const titleInput = form.querySelector('input[name="title"]');
          const weightSelect = form.querySelector('select[name="weight"]');
          const title = titleInput.value.trim();
          if (!title) return;
          const next = [
            ...(c.chapters || []),
            { id: `ch_${Date.now()}`, title, done: false, weight: weightSelect.value || 'high' },
          ];
          titleInput.value = '';
          patchCourseChapters(c, next);
        });
      });
    } else if (state.section === 'extract') {
      const dropzone = container.querySelector('#lib-dropzone');
      const fileInput = container.querySelector('#lib-upload-input');

      const handleLocalFile = async (file) => {
        if (!file) return;
        try {
          const contentBase64 = await readFileAsBase64(file);
          await runExtraction({ fileName: file.name, contentBase64 }, file.name);
        } catch (err) {
          ctx.toast(err.message, 'error');
        }
      };

      dropzone?.addEventListener('click', e => { if (e.target !== fileInput) fileInput?.click(); });
      dropzone?.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput?.click(); }
      });
      dropzone?.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('dragover');
      });
      dropzone?.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
      dropzone?.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('dragover');
        const file = e.dataTransfer?.files?.[0];
        if (file) handleLocalFile(file);
      });
      fileInput?.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (file) handleLocalFile(file);
      });

      container.querySelector('#btn-extract-existing')?.addEventListener('click', () => {
        const rel = container.querySelector('#lib-existing-file')?.value;
        if (rel) runExtraction({ filePath: rel }, rel);
      });

      if (state.extractResult) {
        container.querySelector('#ex-cancel-draft')?.addEventListener('click', () => {
          state.extractResult = null;
          state.extractBatchId = '';
          ctx.toast('已取消导入，未写入任何卡片', 'info');
          render();
        });
        container.querySelector('#ex-undo-last-batch')?.addEventListener('click', () => {
          const last = state.extractCommittedBatches[0];
          if (last) undoImportBatch(last.batchId);
        });
        container.querySelectorAll('[data-ex-filter]').forEach((btn) => {
          btn.addEventListener('click', () => {
            state.extractFilterTab = btn.dataset.exFilter;
            render();
          });
        });
        container.querySelector('#ex-target-deck')?.addEventListener('input', (e) => {
          state.extractDeckName = e.target.value;
        });
        container.querySelector('#ex-target-course')?.addEventListener('change', (e) => {
          state.extractCourseId = e.target.value;
        });
        container.querySelector('#ex-select-all')?.addEventListener('click', () => {
          const allSelected = state.extractResult.candidates.every((c) => c.selected);
          state.extractResult.candidates.forEach((c) => {
            c.selected = !allSelected;
          });
          render();
        });
        container.querySelector('#ex-commit-cards')?.addEventListener('click', commitCandidateCards);

        container.querySelectorAll('[data-cand-sel]').forEach((cb) => {
          cb.addEventListener('change', () => {
            state.extractResult.candidates[Number(cb.dataset.candSel)].selected = cb.checked;
            render();
          });
        });
        container.querySelectorAll('[data-cand-type]').forEach((sel) => {
          sel.addEventListener('change', () => {
            state.extractResult.candidates[Number(sel.dataset.candType)].cardType = sel.value;
          });
        });
        container.querySelectorAll('[data-cand-front]').forEach((ta) => {
          ta.addEventListener('input', () => {
            state.extractResult.candidates[Number(ta.dataset.candFront)].front = ta.value;
          });
        });
        container.querySelectorAll('[data-cand-back]').forEach((ta) => {
          ta.addEventListener('input', () => {
            state.extractResult.candidates[Number(ta.dataset.candBack)].back = ta.value;
          });
        });
        container.querySelectorAll('[data-cand-del]').forEach((btn) => {
          btn.addEventListener('click', () => {
            state.extractResult.candidates.splice(Number(btn.dataset.candDel), 1);
            render();
          });
        });
      }
    } else if (state.section === 'files') {
      container.querySelector('#lib-voluntary-import')?.addEventListener('click', openVoluntaryCopyModal);
      let fileSearchComposing = false;
      const fileSearchEl = container.querySelector('#lib-file-search');
      fileSearchEl?.addEventListener('compositionstart', () => { fileSearchComposing = true; });
      fileSearchEl?.addEventListener('compositionend', (e) => {
        fileSearchComposing = false;
        const restoreSearch = rememberSearch(container, 'lib-file-search');
        state.fileSearch = e.target.value;
        render();
        restoreSearch();
      });
      fileSearchEl?.addEventListener('input', (e) => {
        state.fileSearch = e.target.value;
        if (fileSearchComposing || e.isComposing) return;
        const restoreSearch = rememberSearch(container, 'lib-file-search');
        render();
        restoreSearch();
      });
      container.querySelector('#lib-refresh-files')?.addEventListener('click', async () => {
        await refreshLibraryFiles();
        ctx.toast('已刷新资料库文件列表', 'info', { durationMs: 1600 });
        render();
      });
      container.querySelectorAll('[data-open-subdir]').forEach((btn) => {
        btn.addEventListener('click', () => {
          ctx.api('/api/system/open-folder', { method: 'POST', body: { target: btn.dataset.openSubdir } })
            .catch((e) => ctx.toast(e.message, 'error'));
        });
      });

      const q = state.fileSearch.trim().toLowerCase();
      container.querySelectorAll('[data-preview-group]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const group = btn.dataset.previewGroup;
          const list = (state.library[group] || []).filter(
            (f) => !q || String(f.name || f.relPath || f.rel || '').toLowerCase().includes(q)
          );
          const f = list[Number(btn.dataset.previewIdx)];
          if (f) openFilePreviewModal(f, group);
        });
      });
      container.querySelectorAll('[data-extract-group]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const group = btn.dataset.extractGroup;
          const list = (state.library[group] || []).filter(
            (f) => !q || String(f.name || f.relPath || f.rel || '').toLowerCase().includes(q)
          );
          const f = list[Number(btn.dataset.extractIdx)];
          if (f) {
            const rel = f.relPath || f.rel || f.path || `${group}/${f.name}`;
            state.section = 'extract';
            runExtraction({ filePath: rel }, f.name || rel);
          }
        });
      });
    } else if (state.section === 'memory') {
      container.querySelector('#lib-refresh-memory')?.addEventListener('click', async () => {
        await refreshMemory();
        render();
      });
      container.querySelector('#mem-search')?.addEventListener('input', (e) => {
        state.memorySearch = e.target.value;
        render();
      });
      container.querySelector('#mem-type-sel')?.addEventListener('change', (e) => {
        state.memoryTypeFilter = e.target.value;
        render();
      });
    }
  }

  await Promise.all([refreshCourses(), refreshLibraryFiles()]);
  if (state.section === 'memory') {
    await refreshMemory();
  }
  render();
}

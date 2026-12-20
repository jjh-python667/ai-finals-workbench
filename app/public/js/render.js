import { parseClozeSegments } from "./cloze.mjs";

// Safe Markdown + Interactive Cloze + Offline KaTeX + Pure SVG Visualization Helpers

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderInlineFragment(rawText, mathStore) {
  // Protect math inside an inline fragment (e.g., cloze answer or inline text)
  let s = String(rawText ?? '');
  s = s.replace(/\$\$([\s\S]+?)\$\$/g, (m) => {
    const key = `\u0000MATH${mathStore.length}\u0000`;
    mathStore.push(escapeHtml(m));
    return key;
  });
  s = s.replace(/\\\[([\s\S]+?)\\\]/g, (m) => {
    const key = `\u0000MATH${mathStore.length}\u0000`;
    mathStore.push(escapeHtml(m));
    return key;
  });
  s = s.replace(/\\\(([\s\S]+?)\\\)/g, (m) => {
    const key = `\u0000MATH${mathStore.length}\u0000`;
    mathStore.push(escapeHtml(m));
    return key;
  });
  s = s.replace(/(^|[^\\])\$(?!\s)([^\n$]+?)(?<!\s)\$/g, (full, pre, inner) => {
    const key = `\u0000MATH${mathStore.length}\u0000`;
    mathStore.push(escapeHtml(`$${inner}$`));
    return `${pre}${key}`;
  });

  let html = escapeHtml(s);
  html = html.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/__([^_\n]+?)__/g, '<strong>$1</strong>');
  html = html.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '<em>$1</em>');
  html = html.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
  return html;
}

function restoreTokens(html, prefix, store) {
  const re = new RegExp(`\\u0000${prefix}(\\d+)\\u0000`, 'g');
  return html.replace(re, (_, idx) => store[Number(idx)] ?? '');
}

/**
 * Render safe Markdown + Anki/Mochi/Obsidian Cloze + protected KaTeX delimiters.
 * @param {string} source
 * @param {{ clozeMode?: 'front'|'back'|'raw'|'exam' }} [options]
 */
export function renderRichContent(source, options = {}) {
  const clozeMode = options.clozeMode || 'back';
  const text = String(source ?? '').replace(/\r\n?/g, '\n');
  if (!text.trim()) return '';

  const codeBlocks = [];
  const inlineCodes = [];
  const clozeTokens = [];
  const mathTokens = [];

  // 1. Protect fenced code blocks
  let working = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    const langAttr = lang ? ` data-lang="${escapeHtml(lang)}"` : '';
    codeBlocks.push(`<pre${langAttr}><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
    return `\n\u0000CODEBLK${idx}\u0000\n`;
  });

  // 2. Protect inline code
  working = working.replace(/`([^`\n]+?)`/g, (_, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000INLCODE${idx}\u0000`;
  });

  // Helper to construct interactive cloze HTML (supports LaTeX inside both answer and hint!)
  const makeClozeToken = ({ answer, hint, raw }) => {
    const idx = clozeTokens.length;
    if (clozeMode === 'exam') {
      clozeTokens.push('<span class="cloze-mask" aria-label="待作答空白">[ …… ]</span>');
      return `\u0000CLOZE${idx}\u0000`;
    }
    if (clozeMode === 'raw') {
      clozeTokens.push(escapeHtml(raw));
      return `\u0000CLOZE${idx}\u0000`;
    }
    const ansHtml = renderInlineFragment(answer, mathTokens);
    const maskHtml = hint ? `[${renderInlineFragment(hint, mathTokens)}]` : '[ …… ]';
    if (clozeMode === 'front') {
      clozeTokens.push(
        `<span class="cloze-pill" role="button" tabindex="0" data-cloze="toggle" data-revealed="false" title="点击揭示或隐藏挖空">` +
        `<span class="cloze-mask">${maskHtml}</span>` +
        `<span class="cloze-answer">${ansHtml}</span>` +
        `</span>`
      );
    } else {
      clozeTokens.push(
        `<span class="cloze-pill" data-revealed="true">` +
        `<span class="cloze-answer">${ansHtml}</span>` +
        `</span>`
      );
    }
    return `\u0000CLOZE${idx}\u0000`;
  };

  working = parseClozeSegments(working).map(p => p.kind === 'text' ? p.value : makeClozeToken(p)).join('');

  // 4. Protect math delimiters ($$...$$, \[...\], \(...\), $...$)
  working = working.replace(/\$\$([\s\S]+?)\$\$/g, (m) => {
    const idx = mathTokens.length;
    mathTokens.push(escapeHtml(m));
    return `\u0000MATH${idx}\u0000`;
  });
  working = working.replace(/\\\[([\s\S]+?)\\\]/g, (m) => {
    const idx = mathTokens.length;
    mathTokens.push(escapeHtml(m));
    return `\u0000MATH${idx}\u0000`;
  });
  working = working.replace(/\\\(([\s\S]+?)\\\)/g, (m) => {
    const idx = mathTokens.length;
    mathTokens.push(escapeHtml(m));
    return `\u0000MATH${idx}\u0000`;
  });
  working = working.replace(/(^|[^\\])\$(?!\s)([^\n$]+?)(?<!\s)\$/g, (full, pre, inner) => {
    const idx = mathTokens.length;
    mathTokens.push(escapeHtml(`$${inner}$`));
    return `${pre}\u0000MATH${idx}\u0000`;
  });

  // 5. Block-level Markdown parser
  const lines = working.split('\n');
  const out = [];
  let i = 0;

  const formatInline = (line) => {
    let s = escapeHtml(line);
    s = s.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_\n]+?)__/g, '<strong>$1</strong>');
    s = s.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '<em>$1</em>');
    s = s.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
    return s;
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Standalone fenced code placeholder
    if (/^\u0000CODEBLK\d+\u0000$/.test(trimmed)) {
      out.push(trimmed);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push('<hr />');
      i++;
      continue;
    }

    // Heading
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const lvl = headingMatch[1].length;
      out.push(`<h${lvl}>${formatInline(headingMatch[2])}</h${lvl}>`);
      i++;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const qLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        qLines.push(formatInline(lines[i].trim().replace(/^>\s?/, '')));
        i++;
      }
      out.push(`<blockquote>${qLines.join('<br />')}</blockquote>`);
      continue;
    }

    // Markdown table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])
    ) {
      const parseCells = (row) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => formatInline(c.trim()));

      const headers = parseCells(lines[i]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(parseCells(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows
        .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`)
        .join('')}</tbody>`;
      out.push(`<table>${thead}${tbody}</table>`);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(`<li>${formatInline(lines[i].trim().replace(/^[-*+]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${formatInline(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (collect consecutive plain lines)
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\u0000CODEBLK\d+\u0000$/.test(lines[i].trim()) &&
      !/^(#{1,4})\s+/.test(lines[i].trim()) &&
      !/^>\s?/.test(lines[i].trim()) &&
      !/^[-*+]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim()) &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim())
    ) {
      pLines.push(formatInline(lines[i]));
      i++;
    }
    out.push(`<p>${pLines.join('<br />')}</p>`);
  }

  let html = out.join('\n');
  html = restoreTokens(html, 'CLOZE', clozeTokens);
  html = restoreTokens(html, 'MATH', mathTokens);
  html = restoreTokens(html, 'INLCODE', inlineCodes);
  html = restoreTokens(html, 'CODEBLK', codeBlocks);
  return html;
}

const KATEX_DELIMITERS = [
  { left: '$$', right: '$$', display: true },
  { left: '\\[', right: '\\]', display: true },
  { left: '$', right: '$', display: false },
  { left: '\\(', right: '\\)', display: false },
];

/**
 * Trigger offline KaTeX auto-render on a DOM container, with graceful retry if defer scripts are still loading.
 * Also wraps ultra-wide formulas for internal horizontal scroll and adds copyable raw-TeX fallback on KaTeX parse errors.
 */
function enhanceRenderedMath(container) {
  if (!container) return;
  // Ensure display & inline math never break narrow viewports: wrap or mark scrollable containers
  container.querySelectorAll('.katex-display').forEach((el) => {
    el.setAttribute('tabindex', '0');
    el.setAttribute('aria-label', '数学公式（可横向滚动）');
  });

  // Convert any .katex-error into an accessible fallback card with copyable raw TeX & optional repair callback
  container.querySelectorAll('.katex-error').forEach((errEl) => {
    if (errEl.dataset.fallbackWired === '1') return;
    const rawTex = (errEl.textContent || '').trim();
    const errMsg = errEl.getAttribute('title') || '公式语法解析失败';
    const box = document.createElement('span');
    box.className = 'katex-fallback-box';
    box.dataset.rawTex = rawTex;
    box.innerHTML =
      `<span class="katex-fallback-head">公式渲染异常（${escapeHtml(errMsg.slice(0, 60))}）</span>` +
      `<code class="katex-fallback-raw">${escapeHtml(rawTex)}</code>` +
      `<span class="katex-fallback-actions">` +
      `<button type="button" class="btn btn-ghost btn-xs" data-copy-tex>复制原式</button>` +
      `<button type="button" class="btn btn-subtle btn-xs" data-repair-tex>修复入口</button>` +
      `</span>`;
    box.querySelector('[data-copy-tex]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(rawTex).catch(() => {});
      }
      const btn = e.currentTarget;
      btn.textContent = '已复制';
      window.setTimeout(() => { btn.textContent = '复制原式'; }, 1400);
    });
    box.querySelector('[data-repair-tex]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      container.dispatchEvent(new CustomEvent('study:repair-tex', { bubbles: true, detail: { rawTex, error: errMsg } }));
    });
    errEl.replaceWith(box);
  });
}

export function renderMath(container, retries = 18) {
  if (!container) return;
  if (typeof window.renderMathInElement === 'function') {
    try {
      window.renderMathInElement(container, {
        delimiters: KATEX_DELIMITERS,
        throwOnError: false,
        strict: 'ignore',
        ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code'],
      });
      enhanceRenderedMath(container);
    } catch (_) {
      // Fallback gracefully to raw LaTeX text
    }
    return;
  }
  if (retries > 0) {
    window.setTimeout(() => {
      if (document.contains(container)) {
        renderMath(container, retries - 1);
      }
    }, 90);
  }
}

/**
 * Bind click & keyboard reveal toggles for interactive front-side cloze pills.
 */
export function wireInteractiveClozes(container) {
  if (!container) return;
  const pills = container.querySelectorAll('.cloze-pill[data-cloze="toggle"]');
  for (const pill of pills) {
    const toggle = (e) => {
      e.stopPropagation();
      const isRev = pill.getAttribute('data-revealed') === 'true';
      pill.setAttribute('data-revealed', isRev ? 'false' : 'true');
      if (!isRev) renderMath(pill);
    };
    pill.addEventListener('click', toggle);
    pill.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggle(e);
      }
    });
  }
}

/**
 * Render both Markdown/Cloze HTML into a container and invoke offline KaTeX + cloze interaction.
 */
export function mountRichContent(container, text, options = {}) {
  if (!container) return;
  container.classList.add('rich-content');
  container.innerHTML = renderRichContent(text, options);
  wireInteractiveClozes(container);
  renderMath(container);
}

// ==========================================================================
// Pure SVG Visualizations (Zero external libraries)
// ==========================================================================

function formatLocalDayKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function buildPast168Days(rawDays) {
  const map = new Map();
  if (Array.isArray(rawDays)) {
    for (const item of rawDays) {
      if (!item) continue;
      const key = item.dayKey || item.date || item.day;
      if (key) {
        map.set(key, {
          dayKey: key,
          reviews: Number(item.reviews ?? item.reviewCount ?? item.count ?? 0),
          minutes: Number(item.minutes ?? item.focusMinutes ?? item.studyMinutes ?? 0),
          level: item.level,
        });
      }
    }
  } else if (rawDays && typeof rawDays === 'object') {
    for (const [key, val] of Object.entries(rawDays)) {
      if (typeof val === 'number') {
        map.set(key, { dayKey: key, reviews: val, minutes: 0 });
      } else if (val && typeof val === 'object') {
        map.set(key, {
          dayKey: key,
          reviews: Number(val.reviews ?? val.count ?? 0),
          minutes: Number(val.minutes ?? val.focusMinutes ?? 0),
          level: val.level,
        });
      }
    }
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = [];
  for (let offset = 167; offset >= 0; offset--) {
    const dt = new Date(today);
    dt.setDate(today.getDate() - offset);
    const key = formatLocalDayKey(dt);
    const entry = map.get(key) || { dayKey: key, reviews: 0, minutes: 0 };
    const score = entry.reviews + Math.round(entry.minutes / 5);
    let level = entry.level;
    if (typeof level !== 'number') {
      if (score <= 0) level = 0;
      else if (score <= 5) level = 1;
      else if (score <= 15) level = 2;
      else if (score <= 30) level = 3;
      else level = 4;
    }
    days.push({
      dayKey: key,
      date: dt,
      dow: (dt.getDay() + 6) % 7, // 0=Mon..6=Sun
      reviews: entry.reviews,
      minutes: entry.minutes,
      level: Math.max(0, Math.min(4, level)),
    });
  }
  return days;
}

/**
 * GitHub/Anki style 24-week (168-day) Review Heatmap SVG.
 */
export function renderHeatmapSvg(rawDays) {
  const days = buildPast168Days(rawDays);
  const cellSize = 13;
  const gap = 3;
  const step = cellSize + gap;
  const padLeft = 26;
  const padTop = 20;

  // Group into calendar weeks (Mon..Sun)
  const firstDow = days[0].dow;
  const cells = [];
  const monthMarkers = new Map();

  days.forEach((d, idx) => {
    const gridIndex = firstDow + idx;
    const col = Math.floor(gridIndex / 7);
    const row = gridIndex % 7;
    const x = padLeft + col * step;
    const y = padTop + row * step;

    if (d.date.getDate() <= 7 && !monthMarkers.has(col)) {
      const monthStr = `${d.date.getMonth() + 1}月`;
      // Avoid overlapping adjacent column labels
      if (!monthMarkers.has(col - 1)) {
        monthMarkers.set(col, { x, text: monthStr });
      }
    }

    const tip = `${d.dayKey} · 复习 ${d.reviews} 次 · 专注 ${d.minutes} 分钟`;
    cells.push(
      `<rect class="heat-cell heat-l${d.level}" x="${x}" y="${y}" width="${cellSize}" height="${cellSize}" data-tip="${escapeHtml(tip)}" />`
    );
  });

  const totalCols = Math.ceil((firstDow + days.length) / 7);
  const width = padLeft + totalCols * step + 6;
  const height = padTop + 7 * step + 4;

  const weekdayLabels = [
    { row: 0, text: '一' },
    { row: 2, text: '三' },
    { row: 4, text: '五' },
    { row: 6, text: '日' },
  ]
    .map(
      (w) =>
        `<text class="svg-label" x="4" y="${padTop + w.row * step + 10}">${w.text}</text>`
    )
    .join('');

  const monthLabels = Array.from(monthMarkers.values())
    .map((m) => `<text class="svg-label" x="${m.x}" y="12">${m.text}</text>`)
    .join('');

  return `
    <svg class="heatmap-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="过去 24 周学习热力图">
      ${monthLabels}
      ${weekdayLabels}
      ${cells.join('')}
    </svg>
  `;
}

/**
 * 14-day FSRS Workload Forecast bar chart SVG.
 */
export function renderForecastSvg(rawForecast) {
  const list = Array.isArray(rawForecast) ? rawForecast.slice(0, 14) : [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const items = [];
  for (let i = 0; i < 14; i++) {
    const dt = new Date(today);
    dt.setDate(today.getDate() + i);
    const key = formatLocalDayKey(dt);
    const found = list[i] || list.find((f) => (f.dayKey || f.date) === key);
    const count = Number(found?.dueCount ?? found?.count ?? found?.due ?? found?.cards ?? 0);
    items.push({
      dayKey: found?.dayKey || found?.date || key,
      shortLabel: i === 0 ? '今天' : i === 1 ? '明天' : `${dt.getMonth() + 1}/${dt.getDate()}`,
      count,
      isToday: i === 0,
    });
  }

  const maxVal = Math.max(4, ...items.map((x) => x.count));
  const width = 520;
  const height = 166;
  const padL = 28;
  const padR = 10;
  const padT = 22;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const slotW = plotW / items.length;
  const barW = Math.max(12, slotW - 10);

  const gridLines = [0, 0.5, 1]
    .map((ratio) => {
      const y = padT + plotH * (1 - ratio);
      const val = Math.round(maxVal * ratio);
      return `
        <line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="currentColor" stroke-opacity="0.1" stroke-dasharray="3 3" />
        <text class="svg-label" x="${padL - 5}" y="${y + 3}" text-anchor="end">${val}</text>
      `;
    })
    .join('');

  const bars = items
    .map((item, idx) => {
      const h = item.count > 0 ? Math.max(4, (item.count / maxVal) * plotH) : 2;
      const x = padL + idx * slotW + (slotW - barW) / 2;
      const y = padT + plotH - h;
      const tip = `${item.dayKey} (${item.shortLabel}) · 预计待复习 ${item.count} 张`;
      const showLabel = idx % 2 === 0 || idx === 1;
      return `
        <g>
          <rect class="forecast-bar ${item.isToday ? 'today' : ''}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="4" data-tip="${escapeHtml(tip)}" />
          ${item.count > 0 ? `<text class="svg-label" x="${(x + barW / 2).toFixed(1)}" y="${(y - 5).toFixed(1)}" text-anchor="middle">${item.count}</text>` : ''}
          ${showLabel ? `<text class="svg-label" x="${(x + barW / 2).toFixed(1)}" y="${height - 8}" text-anchor="middle">${escapeHtml(item.shortLabel)}</text>` : ''}
        </g>
      `;
    })
    .join('');

  return `
    <svg class="forecast-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="未来 14 天 FSRS 负荷预测">
      ${gridLines}
      ${bars}
    </svg>
  `;
}

/**
 * Retrievability / Mastery distribution visual bar + legend.
 */
export function renderRetentionBarsHtml(dist) {
  let buckets = [];
  const palette = ['var(--danger)', 'var(--warning)', 'var(--violet)', 'var(--accent)', 'var(--success)'];

  if (dist && Array.isArray(dist.buckets)) {
    const bucketTotal = dist.buckets.reduce((a, b) => a + Number(b.count ?? 0), 0);
    if (bucketTotal > 0) {
      buckets = dist.buckets.map((b, idx) => ({
        label: b.label || `档位 ${idx + 1}`,
        count: Number(b.count ?? 0),
        color: b.color || palette[idx % palette.length],
      }));
      if (Number(dist.states?.new || 0) > 0) {
        buckets.unshift({ label: '未学新卡', count: Number(dist.states.new), color: 'var(--text-muted)' });
      }
    } else if (dist.states) {
      const st = dist.states;
      buckets = [
        { label: '未学新卡', count: Number(st.new || 0), color: 'var(--text-muted)' },
        { label: '学习中', count: Number(st.learning || 0), color: 'var(--warning)' },
        { label: '复习态', count: Number(st.review || 0), color: 'var(--success)' },
        { label: '重学中', count: Number(st.relearning || 0), color: 'var(--danger)' },
      ].filter((b) => b.count > 0);
    }
  } else if (Array.isArray(dist) && dist.length > 0) {
    buckets = dist.map((b, idx) => ({
      label: b.label || b.name || `档位 ${idx + 1}`,
      count: Number(b.count ?? b.value ?? 0),
      color: b.color || palette[idx % palette.length],
    }));
  } else if (dist && typeof dist === 'object') {
    const mapSpec = [
      { keys: ['new', 'unseen'], label: '未学新卡', color: 'var(--text-muted)' },
      { keys: ['low', 'critical', 'below70', 'lt70', 'learning'], label: '记忆薄弱 (<70%)', color: 'var(--danger)' },
      { keys: ['medium', 'mid', 'r70_85', 'b70_85'], label: '巩固中 (70–85%)', color: 'var(--warning)' },
      { keys: ['good', 'high', 'r85_95', 'b85_95'], label: '稳固 (85–95%)', color: 'var(--accent)' },
      { keys: ['mastered', 'strong', 'above95', 'gt95'], label: '极稳 (>95%)', color: 'var(--success)' },
    ];
    for (const spec of mapSpec) {
      for (const k of spec.keys) {
        if (dist[k] !== undefined) {
          buckets.push({ label: spec.label, count: Number(dist[k] || 0), color: spec.color });
          break;
        }
      }
    }
  }

  const total = buckets.reduce((acc, b) => acc + b.count, 0);
  if (total === 0) {
    return `<p class="section-sub">暂无记忆分布数据，完成首轮复习后将自动绘制遗忘曲线分布。</p>`;
  }

  const segs = buckets
    .filter((b) => b.count > 0)
    .map((b) => {
      const pct = ((b.count / total) * 100).toFixed(1);
      return `<div class="retention-seg" style="width:${pct}%;background:${b.color}" data-tip="${escapeHtml(b.label)}：${b.count} 张 (${pct}%)"></div>`;
    })
    .join('');

  const legend = buckets
    .map((b) => {
      const pct = Math.round((b.count / total) * 100);
      return `
        <span class="retention-legend-item">
          <span class="dot-swatch" style="background:${b.color}"></span>
          <span>${escapeHtml(b.label)}</span>
          <strong class="mono-num">${b.count}</strong>
          <span style="color:var(--text-muted)">(${pct}%)</span>
        </span>
      `;
    })
    .join('');

  return `
    <div class="retention-bar-track">${segs}</div>
    <div class="retention-legend">${legend}</div>
  `;
}

// ==========================================================================
// Date, Countdown & Interval Formatters
// ==========================================================================

export function computeDaysUntil(dateStr) {
  if (!dateStr) return null;
  const target = new Date(`${String(dateStr).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(target.getTime())) return null;
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  return Math.round((target.getTime() - now.getTime()) / 86400000);
}

export function formatExamCountdown(dateStr) {
  const days = computeDaysUntil(dateStr);
  if (days === null) return { text: '未设考试日', tone: 'subtle', days: null };
  if (days < 0) return { text: `已过 ${Math.abs(days)} 天`, tone: 'subtle', days };
  if (days === 0) return { text: '就在今天！', tone: 'danger', days: 0 };
  if (days === 1) return { text: '还剩 1 天', tone: 'danger', days: 1 };
  if (days <= 7) return { text: `倒计时 ${days} 天`, tone: 'danger', days };
  if (days <= 14) return { text: `倒计时 ${days} 天`, tone: 'warning', days };
  return { text: `还有 ${days} 天`, tone: 'accent', days };
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m === 0) return `${rem} 秒`;
  return `${m} 分 ${String(rem).padStart(2, '0')} 秒`;
}

export function formatShortDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function formatIntervalLabel(previewItem) {
  if (!previewItem) return '—';
  if (typeof previewItem === 'string') return previewItem;
  if (previewItem.label) return previewItem.label;
  const mins = Number(previewItem.intervalMinutes ?? 0);
  const days = Number(previewItem.intervalDays ?? previewItem.scheduledDays ?? 0);
  if (days >= 365) return `${(days / 365).toFixed(1)} 年`;
  if (days >= 30) return `${(days / 30).toFixed(1)} 个月`;
  if (days >= 1) return `${Math.round(days)} 天`;
  if (mins >= 60) return `${Math.round(mins / 60)} 小时`;
  if (mins > 0) return `${Math.round(mins)} 分钟`;
  return '< 1 分钟';
}

export function formatNextDueDate(previewItem) {
  if (!previewItem || typeof previewItem !== 'object') return '';
  const iso = previewItem.nextDueIso || previewItem.due || previewItem.nextDate;
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
  const today = new Date();
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return `今日 ${hh}:${mi}`;
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatCardState(state) {
  switch (Number(state)) {
    case 0: return { label: '新卡', tone: 'accent' };
    case 1: return { label: '学习中', tone: 'warning' };
    case 2: return { label: '复习态', tone: 'success' };
    case 3: return { label: '重学中', tone: 'danger' };
    default: return { label: '未知', tone: 'subtle' };
  }
}

export function formatCardType(type) {
  switch (type) {
    case 'cloze': return '完形填空';
    case 'derivation': return '分步推导';
    default: return '基础问答';
  }
}

export function truncatePlain(str, maxLen = 76) {
  const clean = String(str ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

// Keep the caret when a filtered panel replaces its search field.
export function rememberSearch(container, id) {
  const el = document.activeElement;
  if (el?.id !== id || !container.contains(el)) return () => {};
  const { selectionStart, selectionEnd } = el;
  return () => {
    if (!container.isConnected) return;
    const next = container.querySelector('#' + id);
    next?.focus({ preventScroll: true });
    next?.setSelectionRange(selectionStart, selectionEnd);
  };
}

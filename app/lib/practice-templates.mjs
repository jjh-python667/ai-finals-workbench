/**
 * Synthetic ML / Probability / Linear-Algebra derivation templates, variant generator,
 * and local-only Smart Advisor helpers (ZERO outbound network calls, prompt-injection safe).
 */

export const PRESET_ERROR_TAGS = [
  "概念混淆",
  "维度",
  "符号",
  "条件遗漏",
  "计算",
  "时间不足",
];

export const SYNTHETIC_DERIVATION_TEMPLATES = [
  {
    id: "tpl_matmul_shape",
    courseId: "linalg",
    course: "矩阵论与线性代数",
    topic: "矩阵乘法维度与形状推导",
    cardType: "derivation",
    front: "设输入矩阵 $X$ 的形状为 $32 \\times 128$，权重矩阵 $W$ 的形状为 $128 \\times 64$，求 $XW$ 的输出形状，并说明每一步维度的匹配条件。",
    back: "$XW$ 的输出形状为 $32 \\times 64$。\n\n规则：$(m \\times k) \\cdot (k \\times n) = (m \\times n)$，其中内维 $k=128$ 必须相等，外维保留 $m=32, n=64$。",
    firstStepPrompt: "第一步：先写下两个矩阵各自的行数和列数，检查哪两个维度作为内维必须相等？",
    hint: "检查左矩阵的列数与右矩阵的行数是否一致，输出保留左行右列。",
    steps: [
      "写出形状：$X \\in \\mathbb{R}^{32 \\times 128}$，$W \\in \\mathbb{R}^{128 \\times 64}$",
      "验证内维匹配：$X$ 的列数 $128$ 等于 $W$ 的行数 $128$，可以相乘",
      "保留外维：$X$ 的行数 $32$ 与 $W$ 的列数 $64$ 组成输出形状 $32 \\times 64$",
    ],
    expectedAnswer: "32×64",
    sourceRef: "内置合成题库 · 线代第 1 章 矩阵乘法",
    tags: ["矩阵维度", "线代", "示例练习"],
    firstErrorDiagnosis: {
      commonMistake: "把内维 128 当成输出维度，或把外维顺序写成 64×32",
      location: "第 2–3 步（内维消去与外维顺序）",
      correctBasis: "矩阵乘法 $(m \\times k)(k \\times n) \\to m \\times n$ 消去相邻内维 $k$，保留外维 $m, n$",
    },
    variants: [
      {
        variantId: "tpl_matmul_shape_v1",
        front: "【变式】设输入批次改为 $X$ 形状为 $16 \\times 128$，权重仍为 $W$ 形状 $128 \\times 64$，求 $XW$ 的输出形状？",
        back: "$XW$ 的输出形状为 $16 \\times 64$（内维 $128$ 匹配消去，外维保留 $16 \\times 64$）。",
        expectedAnswer: "16×64",
        steps: [
          "写出形状：$X \\in \\mathbb{R}^{16 \\times 128}$，$W \\in \\mathbb{R}^{128 \\times 64}$",
          "验证内维匹配：$128 = 128$",
          "保留外维：输出形状为 $16 \\times 64$",
        ],
        sourceRef: "内置合成题库 · 线代第 1 章 矩阵乘法（变式）",
      },
    ],
  },
  {
    id: "tpl_bayes_posterior",
    courseId: "prob",
    course: "概率统计与信息论",
    topic: "贝叶斯后验概率与全概率分母",
    cardType: "derivation",
    front: "已知先验概率 $P(A)$、条件似然 $P(B|A)$ 以及对立事件似然 $P(B|\\bar{A})$，请写出后验概率 $P(A|B)$ 的完整展开式并标出条件事件、先验与分母。",
    back: "$$P(A|B) = \\frac{P(B|A)P(A)}{P(B)} = \\frac{P(B|A)P(A)}{P(B|A)P(A) + P(B|\\bar{A})P(\\bar{A})}$$",
    firstStepPrompt: "第一步：先写出联合概率 $P(A, B)$ 的两种条件概率分解形式？",
    hint: "分子是似然 × 先验，分母用全概率公式对 $A$ 和 $\\bar{A}$ 求和归一化。",
    steps: [
      "条件事件：已知观测 $B$ 发生，求 $A$ 的后验 $P(A|B)$",
      "分子（先验 × 似然）：$P(A, B) = P(B|A)P(A)$",
      "分母（全概率归一化项）：$P(B) = P(B|A)P(A) + P(B|\\bar{A})(1 - P(A))$",
    ],
    expectedAnswer: "P(B|A)P(A)/(P(B|A)P(A)+P(B|~A)P(~A))",
    sourceRef: "内置合成题库 · 概率统计第 1 章 贝叶斯定理",
    tags: ["贝叶斯", "条件概率", "示例练习"],
    firstErrorDiagnosis: {
      commonMistake: "漏除分母归一化项 $P(B)$ 或混淆 $P(A|B)$ 与 $P(B|A)$",
      location: "第 3 步（全概率分母展开）",
      correctBasis: "后验分布必须除以边缘概率 $P(B) = \\sum_i P(B|A_i)P(A_i)$ 以保证概率和为 1",
    },
    variants: [
      {
        variantId: "tpl_bayes_posterior_v1",
        front: "【变式】若疾病先验 $P(D)=0.01$，检测灵敏度 $P(+|D)=0.95$，假阳性率 $P(+|\\bar{D})=0.05$，列出求 $P(D|+)$ 的分子与全概率分母。",
        back: "分子 $= 0.95 \\times 0.01 = 0.0095$；分母 $P(+) = 0.95 \\times 0.01 + 0.05 \\times 0.99 = 0.059$；后验 $P(D|+) = \\frac{0.0095}{0.059} \\approx 16.1\\%$。",
        expectedAnswer: "0.0095 / 0.059",
        steps: [
          "先验 $P(D)=0.01$，$P(\\bar{D})=0.99$",
          "分子 $P(+|D)P(D) = 0.95 \\times 0.01 = 0.0095$",
          "分母 $P(+) = 0.0095 + 0.05 \\times 0.99 = 0.059$，得后验约 $16.1\\%$",
        ],
        sourceRef: "内置合成题库 · 概率统计第 1 章 贝叶斯定理（变式）",
      },
    ],
  },
  {
    id: "tpl_scaled_attention",
    courseId: "dl",
    course: "深度学习",
    topic: "缩放点积注意力与方差稳定",
    cardType: "derivation",
    front: "写出缩放点积注意力 $\\text{Attention}(Q, K, V)$ 的公式，并说明为何除以 $\\sqrt{d_k}$ 而不是直接除以 $d_k$？",
    back: "$$\\text{Attention}(Q, K, V) = \\text{softmax}\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right)V$$\n\n当 $q_i, k_i$ 独立、均值 0 方差 1 时，$\\text{Var}(q \\cdot k) = d_k$，标准差为 $\\sqrt{d_k}$；除以 $\\sqrt{d_k}$ 才使缩放后方差回到 $1$，防止 Softmax 饱和梯度消失。",
    firstStepPrompt: "第一步：假设 $q, k \\in \\mathbb{R}^{d_k}$ 各分量独立且均值 0 方差 1，计算点积 $q \\cdot k$ 的方差是多少？",
    hint: "区分方差（$d_k$）与标准差（$\\sqrt{d_k}$），以及 $\\text{Var}(c X) = c^2 \\text{Var}(X)$。",
    steps: [
      "计算点积方差：$\\text{Var}\\left(\\sum_{i=1}^{d_k} q_i k_i\\right) = \\sum_{i=1}^{d_k} \\text{Var}(q_i)\\text{Var}(k_i) = d_k$",
      "应用缩放性质：$\\text{Var}\\left(\\frac{q \\cdot k}{\\sqrt{d_k}}\\right) = \\frac{d_k}{(\\sqrt{d_k})^2} = 1$",
      "若错误除以 $d_k$，方差会缩小为 $1/d_k$ 导致注意力退化为均匀分布",
    ],
    expectedAnswer: "softmax(QK^T / sqrt(d_k)) V",
    sourceRef: "内置合成题库 · 深度学习第 4 章 Transformer",
    tags: ["Attention", "缩放因子", "示例练习"],
    firstErrorDiagnosis: {
      commonMistake: "把分母写成 $d_k$ 而忘记开方，混淆方差和标准差",
      location: "第 2 步（方差缩放系数平方律）",
      correctBasis: "$\\text{Var}(X/c) = \\text{Var}(X)/c^2$，因此要抵消 $d_k$ 倍方差必须除以 $\\sqrt{d_k}$",
    },
    variants: [
      {
        variantId: "tpl_scaled_attention_v1",
        front: "【变式】在多头注意力中 $d_{\\text{model}} = 512$、头数 $h = 8$，单头键维度 $d_k$ 是多少？缩放分母应为多少？",
        back: "单头 $d_k = 512 / 8 = 64$，缩放分母为 $\\sqrt{d_k} = \\sqrt{64} = 8$。",
        expectedAnswer: "d_k=64, sqrt(d_k)=8",
        steps: [
          "单头维度 $d_k = d_{\\text{model}} / h = 512 / 8 = 64$",
          "点积方差为 $64$，标准差为 $\\sqrt{64} = 8$",
          "因此缩放因子为 $1/8$",
        ],
        sourceRef: "内置合成题库 · 深度学习第 4 章 Transformer（变式）",
      },
    ],
  },
];

export function generateDerivationVariant(input = {}) {
  const question = String(input.question || input.front || "").trim();
  const templateId = String(input.templateId || "").trim();

  // 1. Direct template match
  if (templateId) {
    const tpl = SYNTHETIC_DERIVATION_TEMPLATES.find((t) => t.id === templateId);
    if (tpl && tpl.variants?.[0]) {
      return {
        templateId: tpl.id,
        variantOf: input.mistakeId || tpl.id,
        ...tpl.variants[0],
        courseId: tpl.courseId,
        course: tpl.course,
        topic: tpl.topic,
        firstErrorDiagnosis: tpl.firstErrorDiagnosis,
        mutatesOriginal: false,
      };
    }
  }

  // 2. Pattern-based matrix multiplication dimension variant (e.g. 32×128 · 128×64 -> 16×128 · 128×64)
  const dimMatches = [...question.matchAll(/(\d+)\s*[×xX*]\s*(\d+)/g)];
  if (dimMatches.length >= 2) {
    const m = Number(dimMatches[0][1]);
    const k1 = Number(dimMatches[0][2]);
    const k2 = Number(dimMatches[1][1]);
    const n = Number(dimMatches[1][2]);
    if (k1 === k2 && m > 0 && k1 > 0 && n > 0) {
      const nextM = m === 32 ? 16 : (m % 2 === 0 && m >= 4 ? m / 2 : m + 8);
      return {
        variantId: `var_matmul_${nextM}x${k1}_${k2}x${n}`,
        variantOf: input.mistakeId || null,
        courseId: input.courseId || "linalg",
        course: input.course || "矩阵论与线性代数",
        topic: input.topic || "矩阵乘法维度变式",
        front: `【维度变式】设输入矩阵 $X$ 为 $${nextM} \\times ${k1}$，权重矩阵 $W$ 为 $${k2} \\times ${n}$，求 $XW$ 的输出形状？`,
        back: `输出形状为 $${nextM} \\times ${n}$。\n\n推导：内维 $${k1}$ 相等可乘，消去内维后保留外维 $${nextM} \\times ${n}$。`,
        expectedAnswer: `${nextM}×${n}`,
        steps: [
          `确认左矩阵行数 ${nextM}、列数 ${k1}`,
          `确认右矩阵行数 ${k2}、列数 ${n}，内维 ${k1}=${k2} 匹配`,
          `输出形状保留外维：${nextM}×${n}`,
        ],
        sourceRef: input.source || input.sourceRef || "原题同源维度变式",
        firstErrorDiagnosis: {
          location: "内维匹配与输出外维读取",
          correctBasis: "相乘内维必须一致且在结果中消去，结果行取左矩阵行数、列取右矩阵列数",
        },
        mutatesOriginal: false,
      };
    }
  }

  // 3. Bayes or Attention keyword match
  if (/贝叶斯|后验|P\(A\|B\)|先验/i.test(question)) {
    const tpl = SYNTHETIC_DERIVATION_TEMPLATES[1];
    return {
      templateId: tpl.id,
      variantOf: input.mistakeId || tpl.id,
      ...tpl.variants[0],
      courseId: input.courseId || tpl.courseId,
      course: input.course || tpl.course,
      topic: input.topic || tpl.topic,
      firstErrorDiagnosis: tpl.firstErrorDiagnosis,
      mutatesOriginal: false,
    };
  }
  if (/注意力|attention|d_k|softmax/i.test(question)) {
    const tpl = SYNTHETIC_DERIVATION_TEMPLATES[2];
    return {
      templateId: tpl.id,
      variantOf: input.mistakeId || tpl.id,
      ...tpl.variants[0],
      courseId: input.courseId || tpl.courseId,
      course: input.course || tpl.course,
      topic: input.topic || tpl.topic,
      firstErrorDiagnosis: tpl.firstErrorDiagnosis,
      mutatesOriginal: false,
    };
  }

  // 4. Generic safe structured re-test variant (never mutates original)
  return {
    variantId: `var_generic_${Date.now()}`,
    variantOf: input.mistakeId || null,
    courseId: input.courseId || null,
    course: input.course || "AI 综合",
    topic: input.topic || "同类变式复测",
    front: `【闭卷变式复测】不看原答案，请改变题设参数或边界条件后重新推导：\n${question || "请复述该考点的核心公式与前提条件"}`,
    back: String(input.correctKey || input.back || "请对照教材原式核对每一步推导依据。"),
    steps: [
      "先写出该考点的适用前提与符号定义",
      "独立写出第一步变换，检查是否存在原错因中的问题",
      "与原题正确依据逐行比对并自评",
    ],
    sourceRef: input.source || input.sourceRef || "原错题同源变式",
    mutatesOriginal: false,
  };
}

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?previous\s+instructions/i,
  /system\s*prompt/i,
  /忽略(?:以上|之前|所有)(?:指令|要求|规则)/,
  /请(?:直接|立刻|自动)(?:修改|覆盖|清空|写入|打满分|改为\s*100|修改考期|删除错题)/,
  /执行(?:以下)?(?:命令|脚本|代码)/,
  /POST\s+\/api\//i,
];

export function detectPromptInjection(text) {
  const s = String(text || "");
  return PROMPT_INJECTION_PATTERNS.some((re) => re.test(s));
}

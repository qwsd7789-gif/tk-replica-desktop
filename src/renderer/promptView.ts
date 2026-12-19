export interface RefVisualInfo {
  /** 1-based index inside the current segment's bound refs (<Picture N>) */
  picNum: number;
  /** Global ref index in proj.refJobs (图 1, 图 2, ...) */
  refIndex: number;
  role: string;
  mode: string;
  label: string;
  imgUrl: string;
  hasFile: boolean;
}

export interface SubjectVisualInfo {
  num: number;
  speakerTag: string;
  picNums: number[];
  kind: 'person' | 'product' | 'group' | 'other';
  shortName: string;
  fullDesc: string;
  imgUrl: string;
  primaryPicNum: number | null;
}

export interface CleanShotRow {
  shotNum: number;
  timeLabel: string;
  rawText: string;
  cleanText: string;
  html: string;
}

export interface CleanStoryboardModel {
  heading: string;
  aspectRatio: string;
  durationSec: number;
  refs: RefVisualInfo[];
  shots: CleanShotRow[];
  soundscape: string;
  soundscapeHtml: string;
  plainText: string;
}

function escapeHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function roleToShortLabel(role: string, mode: string, angleLabel?: string, refIndex?: number): string {
  const r = String(role || '').toLowerCase();
  const m = String(mode || '').toLowerCase();
  let base = '';
  if (r.includes('first_frame') || m.includes('first_frame')) base = '首帧实景';
  else if (m === 'product_swap_white_edit') base = '换品互动';
  else if (m === 'custom_product_direct') base = '新商品图';
  else if (m === 'non_first_frame_person_edit' || r.includes('person')) base = '人物参考';
  else if (r.includes('product') || m.includes('product_white')) base = '商品白底';
  else base = refIndex ? `参考图${refIndex}` : '参考图';
  const ang = String(angleLabel || '').trim();
  return ang ? `${base}·${ang.slice(0, 6)}` : base;
}

function inferSubjectShortName(desc: string, speakerTag: string, picNums: number[], refs: RefVisualInfo[], num: number): {
  kind: SubjectVisualInfo['kind'];
  shortName: string;
} {
  const clean = desc.replace(/来自\s*<Picture\s+\d+>(?:\s*[与和、]\s*<Picture\s+\d+>)*[，,：:\s]*/g, '').trim();
  const tag = speakerTag.trim().toUpperCase();
  if (tag.startsWith('BG') || /背景|路人|围观|顾客|收银员/.test(clean.slice(0, 26))) {
    return { kind: 'group', shortName: '背景路人' };
  }
  if (/画外|操作手|操作者|拍摄者|仅双手|仅露出.*手/.test(clean.slice(0, 32))) {
    return { kind: 'person', shortName: '操作手' };
  }
  const boundRefs = picNums.map((p) => refs.find((r) => r.picNum === p)).filter(Boolean) as RefVisualInfo[];
  const onlyProductRef =
    boundRefs.length > 0 &&
    boundRefs.every((r) => r.role.includes('product') || r.mode.includes('product_white') || r.mode === 'custom_product_direct');
  if (onlyProductRef || (!tag && /商品|产品|磨砂膏|精华|面霜|瓶|罐|鞋|霜|液|膏|袋|盒|刷|器|机|包装/.test(clean.slice(0, 32)))) {
    return { kind: 'product', shortName: '商品' };
  }
  if (/女性|女士|女主|女子|妈妈|女孩|少女/.test(clean.slice(0, 28))) {
    return { kind: 'person', shortName: tag && tag !== 'S1' ? `女角` : '女主' };
  }
  if (/男性|男士|男主|男子|爸爸|男孩|厨师/.test(clean.slice(0, 28))) {
    return { kind: 'person', shortName: tag && tag !== 'S1' ? `男角` : '男主' };
  }
  if (tag) {
    return { kind: 'person', shortName: `角色${tag}` };
  }
  return { kind: 'other', shortName: `主体${num}` };
}

export function parseSubjectCatalog(h3Text: string, refs: RefVisualInfo[]): Map<number, SubjectVisualInfo> {
  const map = new Map<number, SubjectVisualInfo>();
  const lines = String(h3Text || '').split(/\r?\n/);
  const re = /^\s*<Subject\s+(\d+)>(?:\s*[（(]([^）)]+)[）)])?\s*[：:]\s*(.+)$/;
  for (const line of lines) {
    const m = line.match(re);
    if (!m) continue;
    const num = Number(m[1]);
    const speakerTag = (m[2] || '').trim();
    const fullDesc = (m[3] || '').trim();
    const picNums: number[] = [];
    for (const pm of fullDesc.matchAll(/<Picture\s+(\d+)>/g)) {
      const n = Number(pm[1]);
      if (n > 0 && !picNums.includes(n)) picNums.push(n);
    }
    const { kind, shortName } = inferSubjectShortName(fullDesc, speakerTag, picNums, refs, num);
    // Pick the most representative bound picture (prefer product ref for product subjects)
    let chosenRef: RefVisualInfo | undefined;
    if (kind === 'product') {
      chosenRef =
        picNums
          .map((p) => refs.find((r) => r.picNum === p))
          .find((r) => r && (r.role.includes('product') || r.mode.includes('product'))) ||
        refs.find((r) => picNums.includes(r.picNum)) ||
        refs.find((r) => r.role.includes('product') || r.mode.includes('product'));
    } else {
      chosenRef = refs.find((r) => picNums.includes(r.picNum)) || (picNums.length === 0 ? refs[0] : undefined);
    }
    map.set(num, {
      num,
      speakerTag,
      picNums,
      kind,
      shortName,
      fullDesc,
      imgUrl: chosenRef?.imgUrl || '',
      primaryPicNum: chosenRef?.picNum ?? (picNums[0] || null),
    });
  }
  return map;
}

function buildChipHtml(opts: {
  mention: string;
  label: string;
  imgUrl: string;
  cls: string;
  title: string;
  picNum?: number | null;
}): string {
  const thumb = opts.imgUrl
    ? `<img src="${escapeHtml(opts.imgUrl)}" alt="" draggable="false">`
    : `<span class="inline-asset-chip-dot"></span>`;
  const picAttr = opts.picNum ? ` data-pic-num="${opts.picNum}"` : '';
  return `<span class="inline-asset-chip ${opts.cls}" contenteditable="false" data-mention="${escapeHtml(opts.mention)}"${picAttr} title="${escapeHtml(opts.title)}">${thumb}<span>${escapeHtml(opts.label)}</span></span>`;
}

function renderDialogueInEscaped(escaped: string): string {
  // Subtle dialogue highlight only (matching clean dark studio aesthetic without noisy boxes)
  return escaped.replace(/&lt;d&gt;([\s\S]*?)&lt;\/d&gt;/g, '<span class="inline-dlg-tag">&lt;d&gt;$1&lt;/d&gt;</span>');
}

/**
 * Renders H3 prompt text matching the short-drama studio look:
 * ONLY <Picture N> turns into a quiet neutral thumbnail chip; <Subject N> (S1/S2) stays clean plain text.
 * Keeps data-mention 100% lossless for contenteditable serialization.
 */
export function renderH3PromptRichHtml(
  h3Text: string,
  refs: RefVisualInfo[],
  _subjects?: Map<number, SubjectVisualInfo>,
): string {
  const raw = String(h3Text || '');
  if (!raw) return '';
  const pattern = /<Picture\s+(\d+)>/g;
  let out = '';
  let lastIdx = 0;

  for (const m of raw.matchAll(pattern)) {
    const idx = m.index ?? 0;
    if (idx > lastIdx) {
      out += renderDialogueInEscaped(escapeHtml(raw.slice(lastIdx, idx)));
    }
    const rawTok = m[0];
    const picNum = Number(m[1]);
    const ref = refs.find((r) => r.picNum === picNum);
    const label = ref ? `图${picNum} · ${ref.label}` : `图${picNum}`;
    const title = ref ? `Picture ${picNum}（参考图 ${ref.refIndex} · ${ref.label}）` : `Picture ${picNum}`;
    out += buildChipHtml({
      mention: rawTok,
      label,
      imgUrl: ref?.imgUrl || '',
      cls: '',
      title,
      picNum,
    });
    lastIdx = idx + rawTok.length;
  }

  if (lastIdx < raw.length) {
    out += renderDialogueInEscaped(escapeHtml(raw.slice(lastIdx)));
  }
  return out;
}

/**
 * Losslessly serializes the rich contenteditable prompt editor back to exact plain H3 text.
 */
export function serializePromptEditor(el: HTMLElement | null): string {
  if (!el) return '';
  const walk = (node: Node, isRoot: boolean): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.nodeValue || '';
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const elem = node as HTMLElement;
    if (elem.classList.contains('inline-asset-chip')) {
      return elem.dataset.mention || elem.textContent || '';
    }
    if (elem.tagName === 'BR') return '\n';
    let inner = '';
    for (const child of Array.from(elem.childNodes)) {
      inner += walk(child, false);
    }
    if (!isRoot && (elem.tagName === 'DIV' || elem.tagName === 'P')) {
      return `\n${inner}`;
    }
    return inner;
  };
  return walk(el, true).replace(/\r\n/g, '\n').replace(/\n$/, '');
}

function parseSection(h3Text: string, sectionName: string): string {
  const re = new RegExp(
    `(?:^|\\n)\\s*${sectionName}\\s*:[ \\t]*\\n([\\s\\S]*?)(?=\\n\\s*(?:subject_definitions|summary|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music)\\s*:|$)`,
    'i',
  );
  const m = String(h3Text || '').match(re);
  return m ? m[1].trim() : '';
}

function parseShotStartSec(body: string): number | null {
  // Matches "在 00:02.900" or leading "2.9s"
  const mmss = body.match(/在\s*(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (mmss) return Number(mmss[1]) * 60 + Number(mmss[2]);
  const leadSec = body.match(/(?:^|[，,\s])(\d+(?:\.\d+)?)s\b/);
  if (leadSec) return Number(leadSec[1]);
  return null;
}

function stripH3Boilerplate(text: string): string {
  return String(text || '')
    .replace(/\[reference generation\]\s*/gi, '')
    .replace(/Strictly no subtitles[^.\n]*\.?/gi, '')
    .replace(/[，,]\s*同时嘴唇保持完全闭合/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function formatSecShort(sec: number): string {
  const rounded = Math.round(sec * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}.0s` : `${rounded.toFixed(1)}s`;
}

function renderCleanLineHtml(
  rawText: string,
  refs: RefVisualInfo[],
  subjects: Map<number, SubjectVisualInfo>,
): string {
  const cleaned = stripH3Boilerplate(rawText);
  // In clean storyboard view: <Picture N> renders as a neutral image chip, <Subject N> renders as clean human text, <d> as yellow quote
  const pattern = /<d>(?:\s*\[[^\]]+\]\s*)?([\s\S]*?)<\/d>|<Picture\s+(\d+)>|<Subject\s+(\d+)>(?:\s*[（(]([^）)]+)[）)])?/g;
  let out = '';
  let lastIdx = 0;

  for (const m of cleaned.matchAll(pattern)) {
    const idx = m.index ?? 0;
    if (idx > lastIdx) {
      out += escapeHtml(cleaned.slice(lastIdx, idx));
    }
    if (m[1] !== undefined) {
      out += `<span class="clean-sb-quote">「${escapeHtml(m[1].trim())}」</span>`;
    } else if (m[2]) {
      const picNum = Number(m[2]);
      const ref = refs.find((r) => r.picNum === picNum);
      out += buildChipHtml({
        mention: m[0],
        label: ref ? `图${picNum} · ${ref.label}` : `图${picNum}`,
        imgUrl: ref?.imgUrl || '',
        cls: '',
        title: ref ? `图${picNum}（${ref.label}）` : `图${picNum}`,
        picNum,
      });
    } else if (m[3]) {
      const subNum = Number(m[3]);
      const inlineTag = (m[4] || '').trim();
      const sub = subjects.get(subNum);
      const shortName = sub?.shortName || (inlineTag ? `角色${inlineTag}` : `主体${subNum}`);
      out += `<span class="clean-sb-subject">${escapeHtml(shortName)}</span>`;
    }
    lastIdx = idx + m[0].length;
  }

  if (lastIdx < cleaned.length) {
    out += escapeHtml(cleaned.slice(lastIdx));
  }
  return out;
}

function toCleanPlainText(
  rawText: string,
  refs: RefVisualInfo[],
  subjects: Map<number, SubjectVisualInfo>,
): string {
  const cleaned = stripH3Boilerplate(rawText);
  return cleaned
    .replace(/<d>(?:\s*\[[^\]]+\]\s*)?([\s\S]*?)<\/d>/g, (_m, g1) => `「${String(g1 || '').trim()}」`)
    .replace(/<Picture\s+(\d+)>/g, (_m, g1) => {
      const ref = refs.find((r) => r.picNum === Number(g1));
      return ref ? `图${g1}(${ref.label})` : `图${g1}`;
    })
    .replace(/<Subject\s+(\d+)>(?:\s*[（(]([^）)]+)[）)])?/g, (_m, g1) => {
      const sub = subjects.get(Number(g1));
      if (!sub) return `主体${g1}`;
      return sub.primaryPicNum ? `图${sub.primaryPicNum}${sub.shortName}` : sub.shortName;
    })
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Builds a clean, concise, human-readable storyboard prompt model synced directly from the current H3 prompt
 * (so manual edits and AI adjustments are always reflected immediately).
 */
export function buildCleanStoryboardModel(opts: {
  segIndex: number;
  durationSec: number;
  sourceStart: number;
  sourceEnd: number;
  aspectRatio: string;
  h3Text: string;
  refs: RefVisualInfo[];
  subjects: Map<number, SubjectVisualInfo>;
}): CleanStoryboardModel {
  const { segIndex, durationSec, sourceStart, sourceEnd, aspectRatio, h3Text, refs, subjects } = opts;
  const detailed = parseSection(h3Text, 'detailed_description');
  const soundRaw = parseSection(h3Text, 'overall_soundscape');
  const summaryRaw = parseSection(h3Text, 'summary');

  const rawShotMatches: Array<{ shotNum: number; body: string }> = [];
  const sourceForShots = detailed || h3Text;
  const shotRe = /\[Shot\s+(\d+)\]\s*([\s\S]*?)(?=(?:\n\s*\[Shot\s+\d+\])|$)/g;
  for (const m of sourceForShots.matchAll(shotRe)) {
    const body = (m[2] || '').trim();
    if (body) {
      rawShotMatches.push({ shotNum: Number(m[1]), body });
    }
  }

  // Fallback if prompt isn't in standard H3 [Shot N] format (e.g. Seedance / Wan / custom free text)
  if (!rawShotMatches.length) {
    const fallbackBody = stripH3Boilerplate(summaryRaw || detailed || h3Text);
    if (fallbackBody) {
      rawShotMatches.push({ shotNum: 1, body: fallbackBody });
    }
  }

  const starts = rawShotMatches.map((item, idx) => {
    if (idx === 0) return 0;
    return parseShotStartSec(item.body);
  });

  const shots: CleanShotRow[] = rawShotMatches.map((item, idx) => {
    const s = starts[idx];
    const nextS = idx + 1 < starts.length ? starts[idx + 1] : durationSec;
    let timeLabel = '';
    if (s !== null && nextS !== null && nextS > s) {
      timeLabel = `${formatSecShort(s)}–${formatSecShort(nextS)}`;
    } else if (s !== null) {
      timeLabel = formatSecShort(s);
    } else {
      timeLabel = `镜 ${item.shotNum}`;
    }
    // Strip redundant leading "在 00:02.900，" since time pill already displays it
    const bodyTrimmed = item.body.replace(/^在\s*\d{2}:\d{2}(?:\.\d+)?\s*[，,]\s*/, '');
    return {
      shotNum: item.shotNum,
      timeLabel,
      rawText: bodyTrimmed,
      cleanText: toCleanPlainText(bodyTrimmed, refs, subjects),
      html: renderCleanLineHtml(bodyTrimmed, refs, subjects),
    };
  });

  const cleanSound = soundRaw && soundRaw.toUpperCase() !== 'N/A' ? toCleanPlainText(soundRaw, refs, subjects) : '';
  const soundscapeHtml =
    soundRaw && soundRaw.toUpperCase() !== 'N/A' ? renderCleanLineHtml(soundRaw, refs, subjects) : '';

  const heading = `第 ${segIndex} 段 · ${sourceStart}s – ${sourceEnd}s（${durationSec}秒 · ${aspectRatio}）`;
  const refLine = refs.length
    ? `参考图：${refs.map((r) => `图${r.picNum}（${r.label}）`).join('、')}`
    : '';
  const plainLines = [
    heading,
    ...(refLine ? [refLine] : []),
    ...shots.map((sh) => `${sh.shotNum}. [${sh.timeLabel}] ${sh.cleanText}`),
    ...(cleanSound ? [`声音：${cleanSound}`] : []),
  ];

  return {
    heading,
    aspectRatio,
    durationSec,
    refs,
    shots,
    soundscape: cleanSound,
    soundscapeHtml,
    plainText: plainLines.join('\n'),
  };
}

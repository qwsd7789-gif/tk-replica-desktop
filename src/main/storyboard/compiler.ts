import type {
  AspectSpec,
  CompileBundleResult,
  CompiledSegment,
  CompiledSegmentPrompts,
  CompilePackOptions,
  CompileSegmentOptions,
  PackInput,
  PrecheckIssue,
  RefJob,
  SegmentItem,
  ShotItem,
  SpeechCatalogEntry,
  SpeechRef,
  StoryboardBundle,
  SubjectItem,
} from './types.js';
import {
  applyAspectOverrideToPrompt,
  aspectSpecFromRatio,
  isWhiteBgRefJob,
  lookupRefJob,
  normalizeAspectRatio,
  resolveEffectiveSpec,
} from './aspect.js';
import {
  findPackagingTextLeaks,
  findUnknownAudioIdsInSegment,
  precheckCompiledH3,
} from './precheck.js';

export const COMPILER_VERSION = '0.2.0';

const LANG_NORMALIZE_MAP: Record<string, string> = {
  en: 'English',
  'en-us': 'English',
  'en-gb': 'English',
  english: 'English',
  英文: 'English',
  英语: 'English',
  es: 'Spanish',
  'es-mx': 'Spanish',
  'es-es': 'Spanish',
  spanish: 'Spanish',
  西语: 'Spanish',
  西班牙语: 'Spanish',
  zh: 'Chinese',
  'zh-cn': 'Chinese',
  cn: 'Chinese',
  chinese: 'Chinese',
  mandarin: 'Mandarin',
  中文: 'Chinese',
  普通话: 'Mandarin',
  fr: 'French',
  french: 'French',
  法语: 'French',
  de: 'German',
  german: 'German',
  德语: 'German',
  pt: 'Portuguese',
  'pt-br': 'Portuguese',
  portuguese: 'Portuguese',
  葡语: 'Portuguese',
  葡萄牙语: 'Portuguese',
  ja: 'Japanese',
  jp: 'Japanese',
  japanese: 'Japanese',
  日语: 'Japanese',
  ko: 'Korean',
  kr: 'Korean',
  korean: 'Korean',
  韩语: 'Korean',
  it: 'Italian',
  italian: 'Italian',
  意大利语: 'Italian',
  ar: 'Arabic',
  arabic: 'Arabic',
  阿拉伯语: 'Arabic',
  th: 'Thai',
  thai: 'Thai',
  泰语: 'Thai',
  vi: 'Vietnamese',
  vietnamese: 'Vietnamese',
  越南语: 'Vietnamese',
  id: 'Indonesian',
  indonesian: 'Indonesian',
  印尼语: 'Indonesian',
  ms: 'Malay',
  malay: 'Malay',
  马来语: 'Malay',
  ru: 'Russian',
  russian: 'Russian',
  俄语: 'Russian',
  hi: 'Hindi',
  hindi: 'Hindi',
  印地语: 'Hindi',
};

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function pyRoundInt(n: number): number {
  // Python round() uses round-half-to-even; match it deterministically.
  const f = Math.floor(n);
  const diff = n - f;
  if (Math.abs(diff - 0.5) < 1e-12) {
    return f % 2 === 0 ? f : f + 1;
  }
  return Math.round(n);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rstripChars(str: string, chars: string): string {
  let end = str.length;
  while (end > 0 && chars.includes(str[end - 1])) {
    end -= 1;
  }
  return str.slice(0, end);
}

function stripChars(str: string, chars: string): string {
  let start = 0;
  let end = str.length;
  while (start < end && chars.includes(str[start])) {
    start += 1;
  }
  while (end > start && chars.includes(str[end - 1])) {
    end -= 1;
  }
  return str.slice(start, end);
}

export function normalizeLanguageTag(raw: string | undefined | null): string {
  const key = String(raw ?? '').trim();
  if (!key) return 'English';
  return LANG_NORMALIZE_MAP[key.toLowerCase()] ?? key;
}

export function parseMmss(tstr: unknown): number {
  const m = String(tstr ?? '').match(/^\s*(\d+):(\d+(?:\.\d+)?)\s*$/);
  if (!m) {
    const parsed = Number(tstr);
    return Number.isFinite(parsed) ? parsed : 0.0;
  }
  return Number.parseInt(m[1], 10) * 60 + Number.parseFloat(m[2]);
}

export function fmtMmssMs(secInput: number): string {
  const sec = Math.max(0.0, Number(secInput) || 0.0);
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  const remStr = rem.toFixed(3).padStart(6, '0');
  return `${String(mins).padStart(2, '0')}:${remStr}`;
}

function stripAudioAnnotations(s: string): string {
  const cleaned = String(s || '').replace(/\[[^\]]*\]|【[^】]*】|（[^）]*）|\([^)]*\)/g, ' ');
  return cleaned.replace(/\s+/g, ' ').trim();
}

function normText(s: string): string {
  const lower = s.toLowerCase();
  const cleaned = lower.replace(/[^\p{L}\p{N}_\u4e00-\u9fff]+/gu, ' ');
  return cleaned.replace(/\s+/g, ' ').trim();
}

export function extractSpeechCatalog(
  finalAnalysis: Record<string, unknown>,
  applyDialogueOverrides?: (text: string) => string,
): SpeechCatalogEntry[] {
  const catalog: SpeechCatalogEntry[] = [];
  let idx = 0;
  const timeline = Array.isArray(finalAnalysis?.audio_timeline)
    ? (finalAnalysis.audio_timeline as Array<Record<string, unknown>>)
    : [];

  for (const item of timeline) {
    const atype = String(item?.type ?? '');
    if (item.include_in_dialogue === false || /歌词|音乐|环境音|bgm|singing/i.test(atype) || !['口播', '画外音', '旁白', '对白'].some((k) => atype.includes(k))) {
      continue;
    }
    const raw = String(item?.content ?? '').trim();
    const cleaned = stripAudioAnnotations(raw);
    if (!normText(cleaned)) continue;

    const adapted = applyDialogueOverrides ? applyDialogueOverrides(cleaned) : cleaned;
    idx += 1;
    const startSec = parseMmss(item?.start_time);
    let endSec = parseMmss(item?.end_time);
    if (endSec <= startSec) endSec = startSec + 0.5;
    const isVo = ['画外音', '旁白'].some((k) => atype.includes(k));
    catalog.push({
      audio_id: `a${idx}`,
      start_time: String(item?.start_time || fmtMmssMs(startSec)),
      end_time: String(item?.end_time || fmtMmssMs(endSec)),
      start_sec: startSec,
      end_sec: endSec,
      type: atype,
      language: String(item.language || ''),
      default_mode: isVo ? 'vo' : 'sync',
      speaker: String(item?.speaker ?? ''),
      text: adapted,
      raw_text: cleaned,
    });
  }
  return catalog;
}

export function sanitizeSoundscape(text: string): string {
  let cleaned = String(text ?? '').trim();
  if (!cleaned) {
    return '自然实拍环境底噪、清晰物理操作声与真实同期人声。';
  }
  cleaned = cleaned.replace(
    /[，,；;。]?\s*(?:搭配|伴有|配以|加入)?[^，,；;。]*(?:背景音乐|轻快配乐|伴奏音乐|\bBGM\b|background\s+music)[^，,；;。]*/gi,
    '',
  );
  return stripChars(cleaned, ' ，,；;') || '自然实拍环境底噪、清晰物理操作声与真实同期人声。';
}

function replaceSubjectPlaceholders(text: string, subjNumById: Record<string, number>): string {
  let out = String(text ?? '');
  for (const [sid, num] of Object.entries(subjNumById)) {
    out = out.split(`{{${sid}}}`).join(`<Subject ${num}>`);
  }
  for (const [sid, num] of Object.entries(subjNumById)) {
    out = out.split(`{${sid}}`).join(`<Subject ${num}>`);
    if (sid.includes('_')) {
      const bare = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(sid)}(?![A-Za-z0-9_])`, 'g');
      out = out.replace(bare, `<Subject ${num}>`);
    }
  }
  out = out.replace(/\b(?:subtitles?|captions?|watermarks?)\b/gi, '');
  return out.replace(/\s{2,}/g, ' ').trim();
}

function stripLongEnglishQuotes(text: string): string {
  const parts = text.split(/(<d>[\s\S]*?<\/d>)/);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i].replace(/["“]([^"”]{12,})["”]/g, (full, inner: string) => {
      if (inner.length >= 12 && /[A-Za-z]{4,}/.test(inner)) {
        return inner;
      }
      return full;
    });
  }
  return parts.join('');
}

export function normalizeSegmentBounds(
  segments: SegmentItem[],
  totalDuration: number,
  firstRefs: number[],
  totalJobs: number,
): SegmentItem[] {
  const out: SegmentItem[] = structuredClone(segments);
  if (!out.length) return out;

  if (Math.abs(Number(out[0].source_start)) <= 0.05) {
    out[0].source_start = 0.0;
  }
  for (let i = 1; i < out.length; i += 1) {
    const prevEnd = round3(Number(out[i - 1].source_end));
    const curStart = round3(Number(out[i].source_start));
    if (Math.abs(curStart - prevEnd) <= 0.15) {
      out[i].source_start = prevEnd;
    }
  }
  if (Math.abs(Number(out[out.length - 1].source_end) - totalDuration) <= 0.2) {
    out[out.length - 1].source_end = round3(totalDuration);
  }

  for (let idx = 0; idx < out.length; idx += 1) {
    const seg = out[idx];
    const seen = new Set<number>();
    const cleanRefs: number[] = [];
    for (const r of seg.refs ?? []) {
      const ri = Math.trunc(Number(r));
      if (ri >= 1 && ri <= totalJobs && !seen.has(ri)) {
        seen.add(ri);
        cleanRefs.push(ri);
      }
    }
    if (idx === 0 && firstRefs.length > 0 && !firstRefs.some((fr) => cleanRefs.includes(fr))) {
      cleanRefs.unshift(firstRefs[0]);
    }
    if (cleanRefs.length === 0 && totalJobs >= 1) {
      cleanRefs.push(firstRefs.length > 0 ? firstRefs[0] : 1);
    }
    seg.refs = cleanRefs.slice(0, 9);
    const rawDur = Number(seg.duration || seg.source_end - seg.source_start);
    seg.duration = Math.max(4, Math.min(15, pyRoundInt(rawDur)));
  }
  return out;
}

export function reconcileSpeechOwnership(
  segments: SegmentItem[],
  speechCatalog: SpeechCatalogEntry[],
): void {
  if (!speechCatalog.length || !segments.length) return;
  const segBounds = segments.map((s) => [Number(s.source_start), Number(s.source_end)] as const);

  // 1. Canonical owner segment index for each audio_id (maximum overlap)
  const ownerSegByAid: Record<string, number> = {};
  for (const entry of speechCatalog) {
    const aid = entry.audio_id;
    const eStart = entry.start_sec;
    const eEnd = entry.end_sec;
    let bestIdx: number | null = null;
    let bestOv = 0.0;
    for (let si = 0; si < segBounds.length; si += 1) {
      const [ss, se] = segBounds[si];
      const ov = Math.max(0.0, Math.min(se, eEnd) - Math.max(ss, eStart));
      if (ov > bestOv + 1e-6) {
        bestOv = ov;
        bestIdx = si;
      }
    }
    if (bestIdx === null) {
      for (let si = 0; si < segBounds.length; si += 1) {
        const [ss, se] = segBounds[si];
        if (ss <= eStart && eStart < se) {
          bestIdx = si;
          break;
        }
      }
    }
    ownerSegByAid[aid] = bestIdx !== null ? bestIdx : segments.length - 1;
  }

  // Shift a crossing voice-over only when the next segment has a clear opening.
  for (const line of speechCatalog) {
    let i = ownerSegByAid[line.audio_id];
    const [start, end] = segBounds[i];
    const length = line.end_sec - line.start_sec;
    let needed = Math.max(0, line.start_sec - start) + length + 0.3;
    if (needed > 15.00001 && ['画外音', '旁白'].includes(line.type) &&
        line.start_sec < end && line.end_sec > end && length + 0.3 <= 15 &&
        i + 1 < segments.length && Math.abs(segBounds[i + 1][0] - end) < 0.001 &&
        !speechCatalog.some(other => other !== line && other.end_sec > end && other.start_sec < end + length + 0.3)) {
      i += 1;
      ownerSegByAid[line.audio_id] = i;
      needed = length + 0.3;
    }
    segments[i].duration = Math.min(15, Math.max(segments[i].duration, Math.ceil(needed - 1e-5)));
  }

  // 2. Gather metadata & strip misplaced / duplicate speech_refs
  const metaByAid: Record<string, SpeechRef> = {};
  const placedInOwner = new Set<string>();

  for (let si = 0; si < segments.length; si += 1) {
    const seg = segments[si];
    for (const sh of seg.shots) {
      const keptRefs: SpeechRef[] = [];
      const seenLocal = new Set<string>();
      for (const sr of sh.speech_refs ?? []) {
        const aid = String(sr.audio_id ?? '').trim();
        if (!(aid in ownerSegByAid) || seenLocal.has(aid)) continue;
        if (!(aid in metaByAid)) {
          metaByAid[aid] = { ...sr };
        }
        if (ownerSegByAid[aid] === si && !placedInOwner.has(aid)) {
          keptRefs.push({ ...sr });
          seenLocal.add(aid);
          placedInOwner.add(aid);
        } else {
          let act = String(sh.action ?? '');
          const colonTokenRe = new RegExp(`[：:]\\s*\\{\\{${escapeRegExp(aid)}\\}\\}`, 'g');
          act = act.replace(colonTokenRe, '');
          act = act.split(`{{${aid}}}`).join('').split(`{${aid}}`).join('');
          sh.action = act.replace(/\s{2,}/g, ' ').trim();
        }
      }
      sh.speech_refs = keptRefs;
    }
  }

  // 3. Auto-place moved / missed audio_ids into best-matching shot of rightful segment
  for (const entry of speechCatalog) {
    const aid = entry.audio_id;
    if (placedInOwner.has(aid)) continue;
    const si = ownerSegByAid[aid];
    const seg = segments[si];
    const segStart = Number(seg.source_start);
    const segDur = Number(seg.duration);
    const relStart = Math.max(0.0, entry.start_sec - segStart);
    const relEnd = Math.max(relStart + 0.1, Math.min(segDur, entry.end_sec - segStart));

    const shots = [...(seg.shots ?? [])].sort((a, b) => Number(a.cut_sec || 0) - Number(b.cut_sec || 0));
    if (!shots.length) continue;
    let bestSh: ShotItem = shots[0];
    let bestShOv = -1.0;
    for (let idxS = 0; idxS < shots.length; idxS += 1) {
      const sh = shots[idxS];
      const shS = Number(sh.cut_sec || 0.0);
      const shE = idxS + 1 < shots.length ? Number(shots[idxS + 1].cut_sec || segDur) : segDur;
      const ov = Math.max(0.0, Math.min(shE, relEnd) - Math.max(shS, relStart));
      if (ov > bestShOv) {
        bestShOv = ov;
        bestSh = sh;
      }
    }

    const srObj: SpeechRef = metaByAid[aid] ?? {
      audio_id: aid,
      mode: entry.default_mode,
      speaker_id: '',
      delivery: '',
    };
    bestSh.speech_refs.push(srObj);
    placedInOwner.add(aid);
  }
}

export function compileSegmentH3(
  seg: SegmentItem,
  segIdx: number,
  bundle: StoryboardBundle,
  options: {
    jobs: RefJob[];
    spec: AspectSpec;
    speechById: Record<string, SpeechCatalogEntry>;
    overrideAspect?: string;
  },
): string {
  const { jobs, spec, speechById, overrideAspect } = options;
  const effectiveSpec = resolveEffectiveSpec(spec, overrideAspect);
  const style = bundle.style_profile;
  const lang = normalizeLanguageTag(style?.speech_language || 'English');
  const visualStyle = String(style?.visual_style || 'iPhone 手机直拍写实商业短视频，自然日常照明').trim();
  const aspectLabel = effectiveSpec.zh_label;
  const duration = Math.trunc(Number(seg.duration));
  const segStart = Number(seg.source_start);

  const segRefs = [...seg.refs];
  const picByGlobalRef: Record<number, number> = {};
  segRefs.forEach((gRef, idx) => {
    picByGlobalRef[gRef] = idx + 1;
  });
  const segRefJobs = segRefs.map((gRef) => lookupRefJob(jobs, gRef) ?? {});
  const scenePics: string[] = [];
  const whitePics: string[] = [];
  segRefJobs.forEach((j, idx) => {
    if (j.is_scene_first_frame) scenePics.push(`<Picture ${idx + 1}>`);
    else whitePics.push(`<Picture ${idx + 1}>`);
  });

  const subjCatalog: Record<string, SubjectItem> = {};
  for (const s of bundle.subjects) subjCatalog[s.id] = s;

  const segSubjIds = seg.subject_ids.filter((sid) => sid in subjCatalog);
  for (const sh of seg.shots) {
    const matches = String(sh.action || sh.visual_action || '').matchAll(/\{\{([A-Za-z0-9_-]+)\}\}/g);
    for (const m of matches) {
      const found = m[1];
      if (found in subjCatalog && !segSubjIds.includes(found)) {
        segSubjIds.push(found);
      }
    }
    for (const sr of sh.speech_refs ?? []) {
      const spId = sr.speaker_id || '';
      if (spId in subjCatalog && !segSubjIds.includes(spId)) {
        segSubjIds.push(spId);
      }
    }
  }

  const subjNumById: Record<string, number> = {};
  segSubjIds.forEach((sid, idx) => {
    subjNumById[sid] = idx + 1;
  });

  // 1) subject_definitions
  const subjLines: string[] = [];
  const boundPics = new Set<number>();
  for (const sid of segSubjIds) {
    const s = subjCatalog[sid];
    const num = subjNumById[sid];
    const localPics = (s.ref_indices ?? [])
      .filter((r) => r in picByGlobalRef)
      .map((r) => picByGlobalRef[r]);
    localPics.forEach((p) => boundPics.add(p));
    const spTag = String(s.speaker_code ?? '').trim() ? `（${s.speaker_code}）` : '';
    const desc = replaceSubjectPlaceholders(s.description, subjNumById);
    if (localPics.length > 0) {
      const picStr = localPics.map((p) => `<Picture ${p}>`).join(' 与 ');
      subjLines.push(`<Subject ${num}>${spTag}：来自 ${picStr}，${desc}`);
    } else {
      subjLines.push(`<Subject ${num}>${spTag}：${desc}`);
    }
  }

  segRefs.forEach((gRef, idx) => {
    const localI = idx + 1;
    const j = lookupRefJob(jobs, gRef) ?? {};
    if (j.is_scene_first_frame && segIdx === 1) {
      subjLines.push(
        `<Picture ${localI}> 为 [Shot 1] 在 00:00.000 的${aspectLabel}开场首帧构图、人物与环境参考。`,
      );
    } else if (!boundPics.has(localI)) {
      const roleTxt = j.is_scene_first_frame ? '人物与实景环境一致性参考' : '主体与商品外观结构参考';
      subjLines.push(`<Picture ${localI}> 为本段${roleTxt}。`);
    }
  });

  // 2) summary
  let sumAction = rstripChars(
    replaceSubjectPlaceholders(seg.summary_action, subjNumById)
      .replace(/\{\{(a\d+)\}\}|\{(a\d+)\}/g, (token, a, b) => speechById[a || b] ? '' : token).trim(),
    '。.',
  );
  sumAction = sumAction.replace(
    /^(?:生成一段\s*\d+\s*秒\s*)?(?:(?:9:16|16:9|1:1|3:4|4:3)\s*)?(?:竖屏|横屏|方形)?\s*(?:实拍)?(?:短视频|视频)?[，,、\s]*/,
    '',
  );
  const summaryText =
    `[reference generation] 生成一段 ${duration} 秒 ${aspectLabel}实拍短视频，${sumAction}。` +
    'Strictly no subtitles, burnt-in captions, floating text, or watermarks.';

  // 3) retention_analysis
  const shotCnt = seg.shots.length;
  const shotSpan = shotCnt === 1 ? '[Shot 1]' : `[Shot 1]-[Shot ${shotCnt}]`;
  let guard: string;
  if (scenePics.length && whitePics.length) {
    guard =
      `实景首帧 ${scenePics.join('、')} 锁定开场实景、人物与预埋人群；` +
      `纯白底图 ${whitePics.join('、')} 仅锁主体与商品结构，呈真实环境、严禁纯白闪帧。`;
  } else if (scenePics.length) {
    guard = `实景首帧 ${scenePics.join('、')} 锁定真实环境、人物与预埋人群，严禁纯白闪帧。`;
  } else {
    const allP = segRefs.map((_, i) => `<Picture ${i + 1}>`).join('、');
    guard = `纯白底图 ${allP} 仅锁主体与商品结构，呈真实环境、严禁纯白闪帧。`;
  }

  const retLines: string[] = [guard];
  segRefJobs.forEach((j, idx) => {
    const localI = idx + 1;
    if (j.is_scene_first_frame) {
      if (segIdx === 1) {
        retLines.push(
          `<Picture ${localI}>：在 [Shot 1] 00:00.000 开场时 fully_preserved，完整保留首帧构图、人物穿搭与真实环境。`,
        );
      } else {
        retLines.push(
          `<Picture ${localI}>：在 ${shotSpan} partially_preserved，保持人物身份穿搭与环境光照质感一致。`,
        );
      }
    } else {
      retLines.push(
        `<Picture ${localI}>：在 ${shotSpan} fully_preserved，仅作为外观结构、配色与材质参考，严禁纯白底闪帧。`,
      );
    }
  });
  const allowance = replaceSubjectPlaceholders(seg.state_change_allowance || '', subjNumById).trim();
  if (allowance) {
    retLines.push(`状态变化豁免：${allowance}`);
  }

  // 4) detailed_description
  const sortedShots = [...seg.shots].sort((a, b) => Number(a.cut_sec || 0) - Number(b.cut_sec || 0));
  const shotBlocks: string[] = [];
  let prevCut = 0.0;

  sortedShots.forEach((sh, idx) => {
    const k = idx + 1;
    const cam = replaceSubjectPlaceholders(sh.camera || '', subjNumById).trim();
    let shotCut: number;
    let prefix: string;
    if (k === 1) {
      shotCut = 0.0;
      prefix = `[Shot 1] ${cam ? `${cam}，` : ''}`;
    } else {
      let ct = Number(sh.cut_sec || 0.0);
      if (ct <= prevCut) ct = round3(Math.min(duration - 0.3, prevCut + 0.5));
      if (ct >= duration) ct = round3(Math.max(prevCut + 0.2, duration - 0.3));
      prevCut = ct;
      shotCut = ct;
      prefix = `[Shot ${k}] 在 ${fmtMmssMs(ct)}，镜头硬切至${cam ? `${cam}，` : ''}`;
    }

    let act = replaceSubjectPlaceholders(sh.action || sh.visual_action || '', subjNumById);
    const trailingSpeeches: string[] = [];
    let shotHasVo = false;

    const orderedSrs = [...(sh.speech_refs ?? [])].sort((a, b) => {
      const sa = speechById[String(a.audio_id ?? '').trim()]?.start_sec ?? 0.0;
      const sb = speechById[String(b.audio_id ?? '').trim()]?.start_sec ?? 0.0;
      return sa - sb;
    });

    for (const sr of orderedSrs) {
      const aid = String(sr.audio_id ?? '').trim();
      const entry = speechById[aid];
      if (!entry) continue;
      const spoken = entry.text;
      const mode = sr.mode || entry.default_mode;
      if (mode === 'vo') shotHasVo = true;

      const spId = sr.speaker_id || '';
      const spLabel =
        spId in subjNumById ? `<Subject ${subjNumById[spId]}>` : entry.speaker || '说话人';
      const spCode =
        spId in subjCatalog && String(subjCatalog[spId].speaker_code ?? '').trim()
          ? `（${subjCatalog[spId].speaker_code}）`
          : '';
      const delivery = String(sr.delivery ?? '').trim();

      const relSec = Math.max(0.0, Math.min(duration - 0.1, Number(entry.start_sec) - segStart));
      const showTime = k === 1 ? relSec > 0.05 : relSec > shotCut + 0.15;
      const tTag = showTime ? `${fmtMmssMs(relSec)} ` : '';

      const dTag = `<d>[${entry.language ? normalizeLanguageTag(entry.language) : lang}] ${spoken}</d>`;
      const tokenDbl = `{{${aid}}}`;
      const tokenSgl = `{${aid}}`;

      if (act.includes(tokenDbl) || act.includes(tokenSgl)) {
        const inlineRepl = mode === 'vo' ? `${dTag}，同时嘴唇保持完全闭合` : dTag;
        if (act.includes(tokenDbl)) {
          act = act.replace(tokenDbl, () => inlineRepl);
        } else {
          act = act.replace(tokenSgl, () => inlineRepl);
        }
        act = act.split(tokenDbl).join('').split(tokenSgl).join('');
      } else if (mode === 'vo') {
        trailingSpeeches.push(`${tTag}${spLabel}${spCode}画外音${delivery}说道：${dTag}，同时嘴唇保持完全闭合。`);
      } else {
        trailingSpeeches.push(`${tTag}${spLabel}${spCode}${delivery}说道：${dTag}`);
      }
    }

    act = act.replace(/\{\{a\d+\}\}/g, '');
    act = stripLongEnglishQuotes(act).trim();

    let body =
      act && !['</d>', '闭合', '。', '！', '!'].some((suf) => act.endsWith(suf))
        ? `${rstripChars(act, '。')}。`
        : act;
    if (trailingSpeeches.length > 0) {
      body = `${body} ${trailingSpeeches.join(' ')}`.trim();
    }
    if (shotHasVo && !body.includes('嘴唇保持')) {
      body = `${rstripChars(body, '。')}，同时嘴唇保持完全闭合。`.trim();
    }
    shotBlocks.push(prefix + body);
  });

  const cleanStyle = stripChars(
    visualStyle.replace(/^(?:(?:9:16|16:9|1:1|3:4|4:3)\s*)?(?:竖屏|横屏|方形)?\s*/, ''),
    '，,、 ',
  );
  const detailHead = `生成一段 ${duration} 秒 ${aspectLabel}实拍短视频，${cleanStyle || visualStyle}，动作连贯自然、口型与原声精准同步。`;
  const detailedText = `${detailHead}\n${shotBlocks.join('\n')}`;

  // 5) overall_soundscape & 6) non_diegetic_music
  const soundscapeText = sanitizeSoundscape(
    replaceSubjectPlaceholders(seg.soundscape || '', subjNumById),
  );

  const rawOut =
    `subject_definitions:\n${subjLines.join('\n')}\n\n` +
    `summary:\n${summaryText}\n\n` +
    `retention_analysis:\n${retLines.join('\n')}\n\n` +
    `detailed_description:\n${detailedText}\n\n` +
    `overall_soundscape:\n${soundscapeText}\n\n` +
    `non_diegetic_music:\nN/A\n`;

  return applyAspectOverrideToPrompt(rawOut, overrideAspect);
}

export function compileSegmentSeedance20(
  seg: SegmentItem,
  bundle: StoryboardBundle,
  options: { spec: AspectSpec; speechById: Record<string, SpeechCatalogEntry>; overrideAspect?: string },
): string {
  const { spec, speechById, overrideAspect } = options;
  const effectiveSpec = resolveEffectiveSpec(spec, overrideAspect);
  const subjCatalog: Record<string, SubjectItem> = {};
  for (const s of bundle.subjects) subjCatalog[s.id] = s;

  const picByGlobalRef: Record<number, number> = {};
  seg.refs.forEach((gRef, idx) => {
    picByGlobalRef[gRef] = idx + 1;
  });

  const nameMap: Record<string, string> = {};
  const refDefs: string[] = [];
  for (const sid of seg.subject_ids) {
    if (!(sid in subjCatalog)) continue;
    const s = subjCatalog[sid];
    const pics = (s.ref_indices ?? [])
      .filter((r) => r in picByGlobalRef)
      .map((r) => `@图片${picByGlobalRef[r]}`);
    const tag = `【${s.kind}:${sid}】`;
    nameMap[sid] = tag;
    refDefs.push(`- ${tag}（参考 ${pics.length ? pics.join('、') : '剧情延续'}）：${s.description}`);
  }

  const subNames = (txt: string): string => {
    let out = String(txt ?? '');
    for (const [sid, tag] of Object.entries(nameMap)) {
      out = out.split(`{{${sid}}}`).join(tag).split(`{${sid}}`).join(tag);
    }
    return out;
  };

  const lines: string[] = [
    `画幅与时长：${effectiveSpec.zh_label}，${seg.duration} 秒；风格：${bundle.style_profile.visual_style}；严禁画面出现字幕或水印。`,
    '参考图职责：',
    ...refDefs,
    '逐镜画面与声音：',
  ];

  const sortedShots = [...seg.shots].sort((a, b) => Number(a.cut_sec || 0) - Number(b.cut_sec || 0));
  sortedShots.forEach((sh, idx) => {
    const k = idx + 1;
    const tS = fmtMmssMs(Number(sh.cut_sec || 0));
    let act = subNames(sh.action || sh.visual_action || '');
    const trailing: string[] = [];
    for (const sr of sh.speech_refs ?? []) {
      const aid = String(sr.audio_id ?? '').trim();
      const e = speechById[aid];
      if (!e) continue;
      const tag = sr.mode === 'vo' ? '画外音' : '口播';
      const snippet = `${tag}{${e.text}}`;
      if (act.includes(`{{${aid}}}`)) {
        act = act.replace(`{{${aid}}}`, () => snippet);
      } else {
        trailing.push(snippet);
      }
    }
    act = act.replace(/\{\{a\d+\}\}/g, '');
    const cam = subNames(sh.camera || '');
    lines.push(`${k}. [${tS}] ${cam}：${act} ${trailing.join(' ')}`.trim());
  });

  lines.push(`环境音效：<${sanitizeSoundscape(subNames(seg.soundscape || ''))}> (无背景配乐)`);
  return applyAspectOverrideToPrompt(`${lines.join('\n')}\n`, overrideAspect);
}

export function compileSegmentSeedance25(
  seg: SegmentItem,
  bundle: StoryboardBundle,
  options: { spec: AspectSpec; speechById: Record<string, SpeechCatalogEntry>; overrideAspect?: string },
): string {
  const { spec, speechById, overrideAspect } = options;
  const effectiveSpec = resolveEffectiveSpec(spec, overrideAspect);
  const subjCatalog: Record<string, SubjectItem> = {};
  for (const s of bundle.subjects) subjCatalog[s.id] = s;
  const dur = Math.trunc(Number(seg.duration));
  const shots = [...seg.shots].sort((a, b) => Number(a.cut_sec || 0) - Number(b.cut_sec || 0));

  const subDesc = (txt: string): string => {
    let out = String(txt ?? '');
    for (const sid of Object.keys(subjCatalog)) {
      out = out.split(`{{${sid}}}`).join(`[${sid}]`).split(`{${sid}}`).join(`[${sid}]`);
    }
    return out;
  };

  const rows: string[] = [
    `[Seedance 2.5 / Wan 3.0 连续时间轴 · ${dur}s · ${effectiveSpec.zh_label}]`,
    `整体质感：${bundle.style_profile.visual_style}（无字幕无水印）`,
  ];

  shots.forEach((sh, k) => {
    const sT = Number(sh.cut_sec || 0.0);
    const eT = k + 1 < shots.length ? Number(shots[k + 1].cut_sec || dur) : dur;
    let act = subDesc(sh.action || sh.visual_action || '');
    const trailing: string[] = [];
    for (const sr of sh.speech_refs ?? []) {
      const aid = String(sr.audio_id ?? '').trim();
      const e = speechById[aid];
      if (!e) continue;
      const snippet = `[${sr.mode === 'vo' ? '画外音' : '对白'}: "${e.text}"]`;
      if (act.includes(`{{${aid}}}`)) {
        act = act.replace(`{{${aid}}}`, () => snippet);
      } else {
        trailing.push(snippet);
      }
    }
    act = act.replace(/\{\{a\d+\}\}/g, '');
    const cam = subDesc(sh.camera || '');
    rows.push(`[${sT.toFixed(2)}s–${eT.toFixed(2)}s] ${cam} | ${act} ${trailing.join(' ')}`.trim());
  });

  rows.push(`声音设计：${sanitizeSoundscape(subDesc(seg.soundscape || ''))}`);
  return applyAspectOverrideToPrompt(`${rows.join('\n')}\n`, overrideAspect);
}

export function compileSegment(
  seg: SegmentItem,
  segIdx: number,
  bundle: StoryboardBundle,
  options: CompileSegmentOptions,
): CompiledSegmentPrompts {
  const { jobs, spec, speechById, overrideAspect } = options;
  const h3 = compileSegmentH3(seg, segIdx, bundle, { jobs, spec, speechById, overrideAspect });
  const s20 = compileSegmentSeedance20(seg, bundle, { spec, speechById, overrideAspect });
  const s25 = compileSegmentSeedance25(seg, bundle, { spec, speechById, overrideAspect });
  return {
    minimax_h3: h3,
    seedance_20: s20,
    seedance_25: s25,
    wan_30: s25,
  };
}

function dedupeSegmentIssues(items: PrecheckIssue[]): PrecheckIssue[] {
  const out: PrecheckIssue[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const key = `${item.code}::${item.segment_index ?? ''}::${item.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function compileBundle(options: {
  bundle: StoryboardBundle;
  totalDuration: number;
  jobs: RefJob[];
  firstRefs: number[];
  spec: AspectSpec;
  speechCatalog: SpeechCatalogEntry[];
  overrideAspect?: string;
}): CompileBundleResult {
  const { bundle, totalDuration, jobs, firstRefs, spec, speechCatalog, overrideAspect } = options;
  const effectiveSpec = resolveEffectiveSpec(spec, overrideAspect);
  const targetAspect = normalizeAspectRatio(effectiveSpec.ratio ?? effectiveSpec.zh_label);
  const speechById: Record<string, SpeechCatalogEntry> = {};
  const validAudioIds = new Set<string>();
  for (const c of speechCatalog) {
    speechById[c.audio_id] = c;
    validAudioIds.add(c.audio_id);
  }

  const rawInputSegments = bundle.segments ?? [];
  const normalized: StoryboardBundle = structuredClone(bundle);
  normalized.style_profile.speech_language = normalizeLanguageTag(
    normalized.style_profile?.speech_language || 'English',
  );
  if (normalizeAspectRatio(overrideAspect)) {
    normalized.style_profile.aspect_ratio = targetAspect;
    normalized.style_profile.visual_style = applyAspectOverrideToPrompt(
      normalized.style_profile.visual_style || '',
      overrideAspect,
    );
  }
  normalized.segments = normalizeSegmentBounds(
    normalized.segments ?? [],
    totalDuration,
    firstRefs,
    jobs.length,
  );
  reconcileSpeechOwnership(normalized.segments, speechCatalog);

  const segments: CompiledSegment[] = normalized.segments.map((seg, idx) => {
    const segIdx = idx + 1;
    const prompts = compileSegment(seg, segIdx, normalized, {
      jobs,
      spec: effectiveSpec,
      speechById,
      overrideAspect,
    });
    const expectedSpeeches: SpeechCatalogEntry[] = [];
    for (const sh of seg.shots) {
      for (const sr of sh.speech_refs ?? []) {
        const e = speechById[sr.audio_id];
        if (e) expectedSpeeches.push(e);
      }
    }
    const hasWhiteBgRef = seg.refs.some((refIdx) =>
      isWhiteBgRefJob(lookupRefJob(jobs, Number(refIdx))),
    );
    const basePrecheck = precheckCompiledH3(prompts.minimax_h3, {
      duration: seg.duration,
      expectedSpeeches,
      hasVo: seg.shots.some((sh) => (sh.speech_refs ?? []).some((sr) => sr.mode === 'vo')),
      refCount: seg.refs.length,
      targetAspect,
      hasWhiteBgRef,
      segmentIndex: segIdx,
    });

    const rawSeg = rawInputSegments[idx];
    const extraErrors: PrecheckIssue[] = [];
    const extraWarnings: PrecheckIssue[] = [];
    for (const e of expectedSpeeches) {
      const required = Math.max(0, e.start_sec - seg.source_start) + (e.end_sec - e.start_sec) + 0.3;
      if (required > seg.duration + 1e-5) {
        extraErrors.push({ code: 'SPEECH_OVERFLOW', severity: 'error', segment_index: segIdx,
          detail: `${e.audio_id} 含收尾需 ${required.toFixed(2)} 秒，超过本段 ${seg.duration} 秒，请重新分镜` });
      }
    }
    if (rawSeg) {
      extraErrors.push(...findUnknownAudioIdsInSegment(rawSeg, validAudioIds, segIdx));
      const rawVisualTexts: string[] = [];
      if (rawSeg.summary_action) rawVisualTexts.push(rawSeg.summary_action);
      if (rawSeg.visual_action) rawVisualTexts.push(rawSeg.visual_action);
      for (const sh of rawSeg.shots ?? []) {
        if (sh.camera) rawVisualTexts.push(sh.camera);
        if (sh.action) rawVisualTexts.push(sh.action);
        if (sh.visual_action) rawVisualTexts.push(sh.visual_action);
      }
      extraWarnings.push(...findPackagingTextLeaks(rawVisualTexts, segIdx));
    }

    const errors = dedupeSegmentIssues([...basePrecheck.errors, ...extraErrors]);
    const warnings = dedupeSegmentIssues([...basePrecheck.warnings, ...extraWarnings]);
    const precheck = {
      ok: errors.length === 0,
      errors,
      warnings,
    };

    return {
      index: segIdx,
      source_start: seg.source_start,
      source_end: seg.source_end,
      duration: seg.duration,
      refs: [...seg.refs],
      prompts,
      precheck,
    };
  });

  return {
    normalized_bundle: normalized,
    speech_catalog: speechCatalog,
    segments,
    all_prechecks_ok: segments.every((s) => s.precheck.ok),
  };
}

export function compilePack(
  pack: PackInput,
  options?: CompilePackOptions,
): CompileBundleResult {
  const rawBundle = pack?.storyboard_bundle;
  const bundle: StoryboardBundle = {
    style_profile: pack?.style_profile ?? rawBundle?.style_profile ?? {
      visual_style: '',
      speech_language: 'English',
    },
    subjects: rawBundle?.subjects ?? pack?.subjects ?? [],
    segments: rawBundle?.segments ?? pack?.segments ?? [],
  };

  const jobs: RefJob[] =
    options?.jobs ?? pack?.ref_image_jobs ?? pack?.ref_jobs ?? pack?.jobs ?? [];

  const firstRefs =
    options?.firstRefs ??
    (() => {
      const derived = jobs
        .map((j, idx) => (j.is_scene_first_frame ? Number(j.index ?? idx + 1) : -1))
        .filter((n) => n > 0);
      return derived.length ? derived : jobs.length ? [1] : [];
    })();

  const timelineSource: Record<string, unknown> = pack?.final_analysis
    ? pack.final_analysis
    : { audio_timeline: pack?.audio_timeline ?? [] };

  const speechCatalog =
    options?.speechCatalog ??
    pack?.speech_catalog ??
    extractSpeechCatalog(timelineSource, options?.applyDialogueOverrides);

  const derivedDuration = (() => {
    const metaDur = Number(pack?.video_meta?.duration_sec ?? pack?.video_meta?.duration);
    if (Number.isFinite(metaDur) && metaDur > 0) return metaDur;
    const maxEnd = Math.max(0, ...bundle.segments.map((s) => Number(s.source_end || 0)));
    if (maxEnd > 0) return maxEnd;
    const sumDur = bundle.segments.reduce((acc, s) => acc + Number(s.duration || 0), 0);
    return sumDur > 0 ? sumDur : 15;
  })();

  const baseSpec: AspectSpec =
    options?.spec ??
    aspectSpecFromRatio(
      pack?.video_meta?.aspect_ratio ??
        pack?.video_meta?.zh_label ??
        bundle.style_profile?.aspect_ratio ??
        '9:16 竖屏',
    );

  return compileBundle({
    bundle,
    totalDuration: options?.totalDuration ?? derivedDuration,
    jobs,
    firstRefs,
    spec: baseSpec,
    speechCatalog,
    overrideAspect: options?.overrideAspect,
  });
}

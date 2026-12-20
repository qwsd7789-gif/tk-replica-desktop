import type {
  AspectSpec,
  PackInput,
  PrecheckIssue,
  PrecheckPackOptions,
  PrecheckPackResult,
  PrecheckResult,
  RefJob,
  SegmentItem,
  SpeechCatalogEntry,
  StoryboardBundle,
} from './types.js';
import {
  aspectSpecFromRatio,
  extractDeclaredAspects,
  isWhiteBgRefJob,
  lookupRefJob,
  normalizeAspectRatio,
  stripDialogueBlocks,
} from './aspect.js';
import { compileSegmentH3, extractSpeechCatalog, parseMmss } from './compiler.js';

const REQUIRED_SECTIONS = [
  'subject_definitions:',
  'summary:',
  'retention_analysis:',
  'detailed_description:',
  'overall_soundscape:',
  'non_diegetic_music:',
];

const WHITE_BG_FLASH_GUARD_RE =
  /(?:(?:严禁|禁止|不得|避免)(?:出现)?(?:纯)?白(?:色)?(?:底)?(?:背景)?闪帧|pure\s+white\s+flash|white\s+background\s+flash|no\s+white\s+flash)/i;

const BGM_LEAK_RE = /(?:背景音乐|轻快配乐|伴奏音乐|\bBGM\b|background\s+music)/i;

const SUBTITLE_POSITIVE_LEAK_RE =
  /(?:添加字幕|加上字幕|配字幕|带字幕|加字幕|显示字幕|屏幕字幕|大字字幕|滚动字幕|底部字幕|屏幕花字|加花字|花字|弹幕|贴纸文字|add\s+subtitles?|burnt-in\s+captions?|show\s+captions?|with\s+subtitles?|display\s+subtitles?|screen\s+captions?)/i;

function makeIssue(
  code: string,
  detail: string,
  severity: 'error' | 'warning',
  segmentIndex?: number,
): PrecheckIssue {
  const issue: PrecheckIssue = { code, detail, severity };
  if (segmentIndex !== undefined) {
    issue.segment_index = segmentIndex;
  }
  return issue;
}

function stripBoilersAndDialogue(text: string): string {
  let out = stripDialogueBlocks(text);
  // Strip Seedance dialogue snippets if present
  out = out.replace(/(?:口播|画外音)\{[^}]*\}/g, ' ');
  out = out.replace(/\[(?:对白|画外音):\s*"[^"]*"\]/g, ' ');
  // Strip fixed guard lines and structural markers
  out = out.replace(/Strictly\s+no\s+[^.\n]+\.?/gi, ' ');
  out = out.replace(/\[reference\s+generation\]/gi, ' ');
  out = out.replace(/\[Seedance[^\]]*\]/gi, ' ');
  out = out.replace(/<(?:Subject|Picture)\s+-?\d+>/gi, ' ');
  out = out.replace(/\[Shot\s+\d+\]/gi, ' ');
  out = out.replace(/\b(?:fully_preserved|partially_preserved)\b/gi, ' ');
  out = out.replace(
    /^(?:subject_definitions|summary|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music):/gm,
    ' ',
  );
  return out;
}

export function findPictureOutOfBounds(
  texts: string[],
  refCount: number,
  segmentIndex?: number,
): PrecheckIssue[] {
  const issues: PrecheckIssue[] = [];
  const seen = new Set<number>();
  for (const raw of texts) {
    const str = String(raw ?? '');
    for (const m of str.matchAll(/<Picture\s+(-?\d+)>/gi)) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isNaN(n)) continue;
      if (n < 1 || n > refCount) {
        if (seen.has(n)) continue;
        seen.add(n);
        issues.push(
          makeIssue(
            'SYNTAX_PICTURE_OUT_OF_BOUNDS',
            `<Picture ${n}> out of bounds for seg.refs length ${refCount} (valid range: 1..${refCount})`,
            'error',
            segmentIndex,
          ),
        );
      }
    }
  }
  return issues;
}

export function hasWhiteBgFlashGuard(promptText: string): boolean {
  return WHITE_BG_FLASH_GUARD_RE.test(String(promptText ?? ''));
}

export function findPackagingTextLeaks(
  texts: string[],
  segmentIndex?: number,
): PrecheckIssue[] {
  const issues: PrecheckIssue[] = [];
  const seen = new Set<string>();

  const pushUnique = (snippet: string, reason: string): void => {
    const key = snippet.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!key || seen.has(key)) return;
    seen.add(key);
    issues.push(
      makeIssue(
        'SYNTAX_PACKAGING_TEXT_LEAK',
        `${reason}: "${snippet.trim().slice(0, 80)}"`,
        'warning',
        segmentIndex,
      ),
    );
  };

  for (const raw of texts) {
    const cleaned = stripBoilersAndDialogue(String(raw ?? ''));

    // 1. >= 4 consecutive ALL-CAPS English words (e.g. DEEP CLEANSING WHITENING SCRUB)
    const allCapsRe = /\b[A-Z]{2,}(?:-[A-Z]+)*(?:[ \t]+[A-Z]+(?:-[A-Z]+)*){3,}\b/g;
    for (const m of cleaned.matchAll(allCapsRe)) {
      const tokens = m[0].trim().split(/[ \t]+/);
      const multiLetterCount = tokens.filter((t) => t.replace(/-/g, '').length >= 2).length;
      if (tokens.length >= 4 && multiLetterCount >= 3) {
        pushUnique(m[0], 'Detected >=4 consecutive ALL-CAPS English words outside dialogue');
      }
    }

    // 2. Quoted long English packaging copy (double / smart quotes)
    const doubleQuoteRe = /["“]([^"”\n]{10,})["”]/g;
    for (const m of cleaned.matchAll(doubleQuoteRe)) {
      const inner = m[1].trim();
      if (/^Strictly\s+no\b/i.test(inner)) continue;
      const enWords = inner.match(/\b[A-Za-z]{2,}\b/g) ?? [];
      if (enWords.length >= 3 || (inner.length >= 12 && enWords.length >= 2)) {
        pushUnique(inner, 'Detected quoted long English packaging copy outside dialogue');
      }
    }

    // 3. Single / smart single quotes wrapping long English copy
    const singleQuoteRe =
      /(?:^|[\s（(：:，,])['‘]([^'’\n]{10,})['’](?=$|[\s）)，。,.；;！!])/g;
    for (const m of cleaned.matchAll(singleQuoteRe)) {
      const inner = m[1].trim();
      if (/^Strictly\s+no\b/i.test(inner)) continue;
      const enWords = inner.match(/\b[A-Za-z]{2,}\b/g) ?? [];
      if (enWords.length >= 3 || (inner.length >= 12 && enWords.length >= 2)) {
        pushUnique(inner, 'Detected quoted long English packaging copy outside dialogue');
      }
    }
  }

  return issues;
}

export function findSubtitleLeak(text: string): string | null {
  let cleaned = stripDialogueBlocks(text);
  // Strip negative guard statements forbidding subtitles/watermarks
  cleaned = cleaned.replace(/Strictly\s+no\s+[^.\n]+\.?/gi, ' ');
  cleaned = cleaned.replace(
    /(?:严禁|禁止|不得|不要|避免|无)[^\n。；;]*(?:字幕|花字|弹幕|水印|贴纸文字|floating\s+text|subtitles?|captions?|watermarks?)/gi,
    ' ',
  );
  cleaned = cleaned.replace(
    /\bno\s+(?:subtitles?|burnt-in\s+captions?|captions?|floating\s+text|watermarks?)\b/gi,
    ' ',
  );
  const m = cleaned.match(SUBTITLE_POSITIVE_LEAK_RE);
  return m ? m[0] : null;
}

export function precheckCompiledH3(
  promptText: string,
  options: {
    duration: number;
    expectedSpeeches?: SpeechCatalogEntry[];
    hasVo?: boolean;
    refCount?: number;
    targetAspect?: string;
    hasWhiteBgRef?: boolean;
    segmentIndex?: number;
  },
): PrecheckResult {
  const errors: PrecheckIssue[] = [];
  const warnings: PrecheckIssue[] = [];
  const text = String(promptText ?? '');
  const segIdx = options.segmentIndex;

  // 1. Required 6 sections
  for (const sec of REQUIRED_SECTIONS) {
    if (!text.includes(sec)) {
      errors.push(makeIssue('SYNTAX_MISSING_SECTION', `Missing section: ${sec}`, 'error', segIdx));
    }
  }

  // 2. Unresolved {{placeholder}}
  const unresolved = text.replace(/<d>[\s\S]*?<\/d>/g, '').match(/\{\{[A-Za-z0-9_-]+\}\}|(?<![A-Za-z0-9_])(?:char|prod|scene|prop|obj|person|product)_[A-Za-z0-9_]+/gi);
  if (unresolved) {
    errors.push(
      makeIssue(
        'SYNTAX_UNRESOLVED_PLACEHOLDER',
        `Unresolved placeholders: ${[...new Set(unresolved)].join(', ')}`,
        'error',
        segIdx,
      ),
    );
  }

  // 3. Duration range
  if (options.duration < 4 || options.duration > 15) {
    errors.push(
      makeIssue(
        'SYNTAX_DURATION_OUT_OF_RANGE',
        `Segment duration out of 4..15s range: ${options.duration}`,
        'error',
        segIdx,
      ),
    );
  }

  // 4. BGM leak in overall_soundscape
  const soundMatch = text.match(/overall_soundscape:\n([\s\S]*?)\n\nnon_diegetic_music:/);
  if (soundMatch && BGM_LEAK_RE.test(soundMatch[1])) {
    errors.push(
      makeIssue('SYNTAX_BGM_LEAK', 'BGM wording leaked into overall_soundscape', 'error', segIdx),
    );
  }

  // 4b. Subtitle / caption forbidden wording leak
  const subLeak = findSubtitleLeak(text);
  if (subLeak) {
    errors.push(
      makeIssue(
        'SYNTAX_SUBTITLE_LEAK',
        `Forbidden subtitle/caption wording detected: "${subLeak}"`,
        'error',
        segIdx,
      ),
    );
  }

  // 5. Absolute timestamp leak in detailed_description (any timestamp > duration + 0.15s)
  const detailMatch = text.match(/detailed_description:\n([\s\S]*?)\n\noverall_soundscape:/);
  if (detailMatch) {
    const timestamps = detailMatch[1].match(/\b\d{2}:\d{2}\.\d{3}\b/g) ?? [];
    for (const ts of timestamps) {
      const sec = parseMmss(ts);
      if (sec > options.duration + 0.15) {
        errors.push(
          makeIssue(
            'SYNTAX_ABS_TIMESTAMP_LEAK',
            `Timestamp ${ts} (${sec.toFixed(3)}s) exceeds segment duration ${options.duration}s`,
            'error',
            segIdx,
          ),
        );
      }
    }
  }

  // 6. All assigned speeches present inside <d>...</d> blocks
  const dialogueBlocks = [...text.matchAll(/<d>([\s\S]*?)<\/d>/g)].map((m) => m[1]);
  const dialogueCorpus = dialogueBlocks.join('\n');
  for (const sp of options.expectedSpeeches ?? []) {
    if (!dialogueCorpus.includes(sp.text)) {
      errors.push(
        makeIssue(
          'SYNTAX_MISSING_SPEECH',
          `Missing expected speech ${sp.audio_id} inside <d>...</d>: ${sp.text.slice(0, 40)}`,
          'error',
          segIdx,
        ),
      );
    }
  }

  // 7. VO closed-lips guard
  if (options.hasVo && !text.includes('嘴唇保持')) {
    errors.push(
      makeIssue(
        'SYNTAX_VO_LIPS_UNCLOSED',
        'VO segment missing closed-lips instruction',
        'error',
        segIdx,
      ),
    );
  }

  // 8. <Picture N> bounds check
  if (options.refCount !== undefined) {
    errors.push(...findPictureOutOfBounds([text], options.refCount, segIdx));
  }

  // 9. Target aspect mismatch check
  const normTargetAspect = normalizeAspectRatio(options.targetAspect);
  if (normTargetAspect) {
    for (const declared of extractDeclaredAspects(text)) {
      if (declared !== normTargetAspect) {
        errors.push(
          makeIssue(
            'SYNTAX_ASPECT_MISMATCH',
            `Prompt declares aspect ${declared} but targetAspect is ${normTargetAspect}`,
            'error',
            segIdx,
          ),
        );
      }
    }
  }

  // 10. White-bg reference image flash guard check
  if (options.hasWhiteBgRef && !hasWhiteBgFlashGuard(text)) {
    errors.push(
      makeIssue(
        'SYNTAX_WHITE_BG_GUARD_MISSING',
        'Segment binds white-background reference image(s) but prompt lacks white-bg flash guard (e.g. 严禁纯白闪帧 / pure white flash)',
        'error',
        segIdx,
      ),
    );
  }

  // 11. Packaging text leak warning
  warnings.push(...findPackagingTextLeaks([text], segIdx));

  return { ok: errors.length === 0, errors, warnings };
}

function collectAudioTimeline(pack: PackInput): Array<Record<string, unknown>> {
  if (Array.isArray(pack.audio_timeline)) {
    return pack.audio_timeline;
  }
  const fa = pack.final_analysis;
  if (fa && Array.isArray(fa.audio_timeline)) {
    return fa.audio_timeline as Array<Record<string, unknown>>;
  }
  return [];
}

export function collectValidAudioIds(pack: PackInput): Set<string> {
  const valid = new Set<string>();

  for (const entry of pack.speech_catalog ?? []) {
    const id = String(entry?.audio_id ?? '').trim();
    if (id) valid.add(id);
  }

  const timelines: Array<Array<Record<string, unknown>>> = [];
  if (Array.isArray(pack.audio_timeline)) {
    timelines.push(pack.audio_timeline);
  }
  if (pack.final_analysis && Array.isArray(pack.final_analysis.audio_timeline)) {
    timelines.push(pack.final_analysis.audio_timeline as Array<Record<string, unknown>>);
  }

  for (const timeline of timelines) {
    let implicitIdx = 0;
    for (const item of timeline) {
      const explicitId = String(item?.id ?? item?.audio_id ?? '').trim();
      if (explicitId) {
        valid.add(explicitId);
      }
      const atype = String(item?.type ?? '').trim();
      const rawText = String(item?.content ?? item?.text ?? '').trim();
      if (!atype && rawText) {
        implicitIdx += 1;
        valid.add(`a${implicitIdx}`);
      }
    }
    const catalog = extractSpeechCatalog({ audio_timeline: timeline });
    for (const c of catalog) {
      valid.add(c.audio_id);
    }
  }

  return valid;
}

export function findUnknownAudioIdsInSegment(
  seg: SegmentItem,
  validAudioIds: Set<string>,
  segmentIndex?: number,
): PrecheckIssue[] {
  const issues: PrecheckIssue[] = [];
  const referenced = new Set<string>();

  const scan = (txt: unknown): void => {
    const s = String(txt ?? '');
    for (const m of s.matchAll(/\{\{(a\d+)\}\}/g)) {
      referenced.add(m[1]);
    }
    for (const m of s.matchAll(/(?<!\{)\{(a\d+)\}(?!\})/g)) {
      referenced.add(m[1]);
    }
  };

  scan(seg.visual_action);
  for (const sh of seg.shots ?? []) {
    scan(sh.visual_action);
    scan(sh.action);
    scan(sh.camera);
    for (const sr of sh.speech_refs ?? []) {
      const aid = String(sr?.audio_id ?? '').trim();
      if (aid) referenced.add(aid);
    }
  }

  for (const aid of referenced) {
    if (!validAudioIds.has(aid)) {
      issues.push(
        makeIssue(
          'SYNTAX_UNKNOWN_AUDIO_ID',
          `Unknown audio_id {{${aid}}} not found in audio_timeline`,
          'error',
          segmentIndex,
        ),
      );
    }
  }

  return issues;
}

function dedupeIssues(items: PrecheckIssue[]): PrecheckIssue[] {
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

export function precheckPack(
  pack: PackInput,
  opts?: PrecheckPackOptions,
): PrecheckPackResult {
  const packErrors: PrecheckIssue[] = [];
  const packWarnings: PrecheckIssue[] = [];
  const bySegment: Record<number, PrecheckResult> = {};

  const rawBundle = pack?.storyboard_bundle;
  const styleProfile = pack?.style_profile ?? rawBundle?.style_profile ?? {
    visual_style: '',
    speech_language: 'English',
  };
  const subjects = rawBundle?.subjects ?? pack?.subjects ?? [];
  const rawSegments = rawBundle?.segments ?? pack?.segments ?? [];
  const segments: SegmentItem[] =
    rawSegments.length > 0
      ? rawSegments
      : (pack?.compiled_segments ?? []).map((cs) => ({
          source_start: 0,
          source_end: Number(cs.duration ?? 6),
          duration: Number(cs.duration ?? 6),
          refs: Array.isArray(cs.refs) ? cs.refs : [],
          subject_ids: [],
          summary_action: '',
          state_change_allowance: '',
          soundscape: '',
          shots: [],
          compiled_prompt: cs.compiled_prompt,
          prompt: cs.prompt,
          prompts: cs.prompts,
        }));
  const bundle: StoryboardBundle = {
    style_profile: styleProfile,
    subjects,
    segments,
  };

  const jobs: RefJob[] = pack?.ref_image_jobs ?? pack?.ref_jobs ?? pack?.jobs ?? [];
  const validAudioIds = collectValidAudioIds(pack ?? {});
  const timeline = collectAudioTimeline(pack ?? {});
  const speechCatalog =
    pack?.speech_catalog ?? extractSpeechCatalog({ audio_timeline: timeline });
  const speechById: Record<string, SpeechCatalogEntry> = {};
  for (const entry of speechCatalog) {
    speechById[entry.audio_id] = entry;
  }

  // Aspect ratio resolution & pack-level conflict checks
  const explicitTarget = normalizeAspectRatio(opts?.targetAspect);
  const videoAspect = normalizeAspectRatio(
    pack?.video_meta?.aspect_ratio ??
      (pack?.final_analysis?.aspect_ratio as string | undefined),
  );
  const styleAspect = normalizeAspectRatio(
    pack?.style_profile?.aspect_ratio ?? rawBundle?.style_profile?.aspect_ratio,
  );
  const hasAllExternalPrompts =
    segments.length > 0 &&
    Boolean(opts?.compiledPromptsBySegment) &&
    segments.every((_, idx) => Boolean(opts?.compiledPromptsBySegment?.[idx + 1]?.trim()));

  if (!explicitTarget && videoAspect && styleAspect && videoAspect !== styleAspect) {
    packErrors.push(
      makeIssue(
        'SYNTAX_ASPECT_MISMATCH',
        `pack.video_meta.aspect_ratio (${videoAspect}) conflicts with style_profile.aspect_ratio (${styleAspect})`,
        'error',
      ),
    );
  }

  const expectedAspect = explicitTarget ?? videoAspect ?? styleAspect;
  if (expectedAspect && !hasAllExternalPrompts) {
    if (explicitTarget && styleAspect && styleAspect !== explicitTarget) {
      packErrors.push(
        makeIssue(
          'SYNTAX_ASPECT_MISMATCH',
          `style_profile.aspect_ratio (${styleAspect}) mismatches targetAspect (${explicitTarget})`,
          'error',
        ),
      );
    }
    const visualStyleDeclared = extractDeclaredAspects(styleProfile?.visual_style ?? '');
    for (const declared of visualStyleDeclared) {
      if (declared !== expectedAspect) {
        packErrors.push(
          makeIssue(
            'SYNTAX_ASPECT_MISMATCH',
            `style_profile.visual_style declares aspect ${declared}, expected ${expectedAspect}`,
            'error',
          ),
        );
      }
    }
  }

  const fallbackCompileSpec: AspectSpec =
    opts?.spec ??
    (videoAspect
      ? aspectSpecFromRatio(videoAspect)
      : styleAspect
        ? aspectSpecFromRatio(styleAspect)
        : explicitTarget
          ? aspectSpecFromRatio(explicitTarget)
          : aspectSpecFromRatio(pack?.video_meta?.zh_label || '9:16 竖屏'));

  const subjectById = new Map(subjects.map((s) => [s.id, s]));

  segments.forEach((seg, idx) => {
    const segIdx = idx + 1;
    const segErrors: PrecheckIssue[] = [];
    const segWarnings: PrecheckIssue[] = [];
    const segRefs = Array.isArray(seg.refs) ? seg.refs : [];
    const refCount = segRefs.length;

    // 1. Unknown {{aN}} audio references in raw visual_action / shots
    segErrors.push(...findUnknownAudioIdsInSegment(seg, validAudioIds, segIdx));

    // 2. Collect raw text fields for direct inspection
    const rawVisualTexts: string[] = [];
    const rawPictureTexts: string[] = [];

    if (typeof seg.subject_definitions === 'string') {
      rawPictureTexts.push(seg.subject_definitions);
    } else if (Array.isArray(seg.subject_definitions)) {
      rawPictureTexts.push(...seg.subject_definitions);
    }
    if (seg.summary_action) {
      rawVisualTexts.push(seg.summary_action);
      rawPictureTexts.push(seg.summary_action);
    }
    if (seg.visual_action) {
      rawVisualTexts.push(seg.visual_action);
      rawPictureTexts.push(seg.visual_action);
    }
    if (seg.state_change_allowance) {
      rawPictureTexts.push(seg.state_change_allowance);
    }
    for (const sid of seg.subject_ids ?? []) {
      const subj = subjectById.get(sid);
      if (subj?.description) {
        rawVisualTexts.push(subj.description);
        rawPictureTexts.push(subj.description);
      }
    }
    for (const sh of seg.shots ?? []) {
      if (sh.camera) {
        rawVisualTexts.push(sh.camera);
        rawPictureTexts.push(sh.camera);
      }
      if (sh.action) {
        rawVisualTexts.push(sh.action);
        rawPictureTexts.push(sh.action);
      }
      if (sh.visual_action) {
        rawVisualTexts.push(sh.visual_action);
        rawPictureTexts.push(sh.visual_action);
      }
    }

    // Check raw <Picture N> bounds
    segErrors.push(...findPictureOutOfBounds(rawPictureTexts, refCount, segIdx));

    // Check raw aspect mismatch (skipped if caller supplied an already-overridden compiled prompt for this segment)
    const hasExternalSegPrompt = Boolean(opts?.compiledPromptsBySegment?.[segIdx]?.trim());
    if (expectedAspect && !hasExternalSegPrompt) {
      for (const txt of rawVisualTexts) {
        for (const declared of extractDeclaredAspects(txt)) {
          if (declared !== expectedAspect) {
            segErrors.push(
              makeIssue(
                'SYNTAX_ASPECT_MISMATCH',
                `Segment #${segIdx} declares aspect ${declared}, expected ${expectedAspect}`,
                'error',
                segIdx,
              ),
            );
          }
        }
      }
    }

    // Check raw subtitle leak (before compiler strips English subtitle words)
    for (const txt of rawVisualTexts) {
      const leak = findSubtitleLeak(txt);
      if (leak) {
        segErrors.push(
          makeIssue(
            'SYNTAX_SUBTITLE_LEAK',
            `Forbidden subtitle/caption wording detected: "${leak}"`,
            'error',
            segIdx,
          ),
        );
      }
    }

    // 3. Determine whether this segment binds any white-bg reference image
    const hasWhiteBgRef = segRefs.some((refIdx) =>
      isWhiteBgRefJob(lookupRefJob(jobs, Number(refIdx))),
    );

    // 4. Resolve or compile H3 prompt
    const compiledFromPack =
      opts?.compiledPromptsBySegment?.[segIdx] ??
      seg.compiled_prompt ??
      seg.prompt ??
      seg.prompts?.minimax_h3 ??
      pack?.compiled_segments?.[idx]?.prompts?.minimax_h3 ??
      pack?.compiled_segments?.[idx]?.compiled_prompt ??
      pack?.compiled_segments?.[idx]?.prompt;

    const segDuration =
      seg.duration !== undefined && Number.isFinite(Number(seg.duration))
        ? Number(seg.duration)
        : Number.isFinite(Number(seg.source_end)) && Number.isFinite(Number(seg.source_start))
          ? Math.round(Number(seg.source_end) - Number(seg.source_start))
          : 6;

    const promptText =
      typeof compiledFromPack === 'string' && compiledFromPack.trim().length > 0
        ? compiledFromPack
        : compileSegmentH3(
            {
              ...seg,
              duration: segDuration,
              refs: segRefs,
              subject_ids: seg.subject_ids ?? [],
              shots: seg.shots ?? [],
              summary_action: seg.summary_action ?? '',
              state_change_allowance: seg.state_change_allowance ?? '',
              soundscape: seg.soundscape ?? '',
              source_start: Number(seg.source_start ?? 0),
              source_end: Number(seg.source_end ?? segDuration),
            },
            segIdx,
            bundle,
            {
              jobs,
              spec: fallbackCompileSpec,
              speechById,
            },
          );

    // 5. Expected speeches & VO flag (only for known speech_refs so unknown ids don't double-error)
    const expectedSpeeches: SpeechCatalogEntry[] = [];
    for (const sh of seg.shots ?? []) {
      for (const sr of sh.speech_refs ?? []) {
        const entry = speechById[String(sr?.audio_id ?? '').trim()];
        if (entry) expectedSpeeches.push(entry);
      }
    }
    const hasVo = (seg.shots ?? []).some((sh) =>
      (sh.speech_refs ?? []).some((sr) => sr.mode === 'vo'),
    );

    const h3Res = precheckCompiledH3(promptText, {
      duration: segDuration,
      expectedSpeeches,
      hasVo,
      refCount,
      targetAspect: expectedAspect,
      hasWhiteBgRef,
      segmentIndex: segIdx,
    });
    segErrors.push(...h3Res.errors);
    segWarnings.push(...h3Res.warnings);

    // 6. Also check raw visual text for packaging text leaks (before quote stripping)
    segWarnings.push(...findPackagingTextLeaks(rawVisualTexts, segIdx));

    const cleanSegErrors = dedupeIssues(segErrors);
    const cleanSegWarnings = dedupeIssues(segWarnings);
    bySegment[segIdx] = {
      ok: cleanSegErrors.length === 0,
      errors: cleanSegErrors,
      warnings: cleanSegWarnings,
    };
  });

  const allErrors = dedupeIssues([
    ...packErrors,
    ...Object.values(bySegment).flatMap((r) => r.errors),
  ]);
  const allWarnings = dedupeIssues([
    ...packWarnings,
    ...Object.values(bySegment).flatMap((r) => r.warnings),
  ]);

  return {
    ok: allErrors.length === 0,
    errors: allErrors,
    warnings: allWarnings,
    issues: [...allErrors, ...allWarnings],
    by_segment: bySegment,
  };
}

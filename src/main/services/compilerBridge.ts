import {
  compileBundle,
  extractSpeechCatalog,
  precheckPack,
  type RefJob,
  type StoryboardBundle,
} from '../storyboard';
import { aspectToZhLabel } from './ffmpeg';

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 换品台词替换：与云端 apply_dialogue_replacements / 本地工作台一致（长句优先、英文词边界、忽略大小写） */
export function buildDialogueOverride(
  reps: Array<Record<string, unknown>>,
): ((text: string) => string) | undefined {
  const pairs = (reps || [])
    .map((r) => ({
      src: String(r?.original ?? r?.from ?? '').trim(),
      dst: String(r?.replacement ?? r?.to ?? '').trim(),
    }))
    .filter((p) => p.src && p.dst && p.src.toLowerCase() !== p.dst.toLowerCase())
    .sort((a, b) => b.src.length - a.src.length);
  if (!pairs.length) return undefined;
  return (text: string) => {
    let out = String(text || '');
    for (const { src, dst } of pairs) {
      const isAscii = /^[A-Za-z0-9]/.test(src) && /[A-Za-z0-9]$/.test(src);
      const pat = isAscii
        ? new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(src)}(?![A-Za-z0-9])`, 'gi')
        : new RegExp(escapeRegExp(src), 'gi');
      out = out.replace(pat, () => dst);
    }
    return out;
  };
}

export interface CompileAndPrecheckArgs {
  finalAnalysis: Record<string, unknown>;
  bundle: StoryboardBundle;
  totalDuration: number;
  jobs: RefJob[];
  aspectLabel: string;
  aspectRatio?: string;
  overrideAspect?: string;
  customPrompts?: Record<number, string>;
  swapAdaptation?: { dialogue_replacements?: Array<Record<string, unknown>> } | null;
}

/**
 * Compile multi-model storyboard prompts AND run pack-level precheckPack using the
 * post-replacement `speechCatalog` and `compiled.normalized_bundle` (so swapped dialogue
 * and J-cut speech reconciliation never trigger false-positive SYNTAX_MISSING_SPEECH errors).
 */
export function compileAndPrecheckStoryboard(args: CompileAndPrecheckArgs) {
  const speechCatalog = extractSpeechCatalog(
    args.finalAnalysis,
    buildDialogueOverride(args.swapAdaptation?.dialogue_replacements || []),
  );
  const firstRefs = args.jobs
    .map((j, idx) => (j.is_scene_first_frame ? idx + 1 : -1))
    .filter((n) => n > 0);
  const effectiveOverride =
    args.overrideAspect && args.overrideAspect !== 'follow' ? args.overrideAspect : undefined;
  const effectiveLabel = effectiveOverride ? aspectToZhLabel(effectiveOverride) : args.aspectLabel || '9:16 竖屏';

  const compiled = compileBundle({
    bundle: args.bundle,
    totalDuration: args.totalDuration,
    jobs: args.jobs,
    firstRefs: firstRefs.length ? firstRefs : [1],
    spec: { zh_label: effectiveLabel },
    speechCatalog,
    overrideAspect: effectiveOverride,
  });

  const compiledPromptsBySegment: Record<number, string> = {};
  for (const seg of compiled.segments) {
    const custom = args.customPrompts?.[seg.index];
    compiledPromptsBySegment[seg.index] =
      typeof custom === 'string' && custom.trim() ? custom : seg.prompts.minimax_h3 || '';
  }

  const targetAspect = effectiveOverride || args.aspectRatio || undefined;
  const packCheck = precheckPack(
    {
      storyboard_bundle: compiled.normalized_bundle,
      final_analysis: args.finalAnalysis,
      speech_catalog: speechCatalog,
      ref_jobs: args.jobs,
      video_meta: {
        duration_sec: args.totalDuration,
        aspect_ratio: args.aspectRatio,
      },
    },
    {
      targetAspect,
      compiledPromptsBySegment,
      spec: { zh_label: effectiveLabel },
    },
  );

  for (const seg of compiled.segments) {
    const segPack = packCheck.by_segment?.[seg.index];
    if (segPack) {
      const mergedErrors = [...(seg.precheck?.errors || [])];
      for (const err of segPack.errors || []) {
        if (!mergedErrors.some((x) => x.code === err.code && x.detail === err.detail)) {
          mergedErrors.push(err);
        }
      }
      const mergedWarnings = [...(seg.precheck?.warnings || [])];
      for (const warn of segPack.warnings || []) {
        if (!mergedWarnings.some((x) => x.code === warn.code && x.detail === warn.detail)) {
          mergedWarnings.push(warn);
        }
      }
      seg.precheck = {
        ok: mergedErrors.length === 0,
        errors: mergedErrors,
        warnings: mergedWarnings,
      };
    }
  }

  return {
    ...compiled,
    all_prechecks_ok: compiled.all_prechecks_ok && packCheck.ok,
    pack_precheck: {
      ok: packCheck.ok,
      errors: packCheck.errors,
      warnings: packCheck.warnings,
    },
  };
}

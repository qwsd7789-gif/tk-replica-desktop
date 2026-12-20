export type TargetVideoModel = 'minimax_h3' | 'seedance_20' | 'seedance_25' | 'wan_30';

export interface StyleProfile {
  visual_style: string;
  speech_language: string;
  aspect_ratio?: string;
}

export interface VideoMeta {
  aspect_ratio?: string;
  zh_label?: string;
  duration?: number;
  duration_sec?: number;
  width?: number;
  height?: number;
  fps?: number;
}

export interface SubjectItem {
  id: string;
  kind: 'person' | 'product' | 'scene' | 'prop';
  speaker_code: string;
  description: string;
  ref_indices: number[];
}

export interface SpeechRef {
  audio_id: string;
  mode: 'sync' | 'vo';
  speaker_id: string;
  delivery: string;
}

export interface ShotItem {
  source_shot_index: number;
  cut_sec: number;
  camera: string;
  action: string;
  visual_action?: string;
  speech_refs: SpeechRef[];
}

export interface SegmentItem {
  source_start: number;
  source_end: number;
  duration: number;
  refs: number[];
  subject_ids: string[];
  summary_action: string;
  state_change_allowance: string;
  soundscape: string;
  shots: ShotItem[];
  visual_action?: string;
  subject_definitions?: string | string[];
  compiled_prompt?: string;
  prompt?: string;
  prompts?: Partial<Record<TargetVideoModel, string>>;
}

export interface StoryboardBundle {
  style_profile: StyleProfile;
  subjects: SubjectItem[];
  segments: SegmentItem[];
}

export interface SpeechCatalogEntry {
  language?: string;
  audio_id: string;
  start_time: string;
  end_time: string;
  start_sec: number;
  end_sec: number;
  type: string;
  default_mode: 'sync' | 'vo';
  speaker: string;
  text: string;
  raw_text: string;
}

export interface RefJob {
  index?: number;
  output?: string;
  is_scene_first_frame?: boolean;
  type?: string;
  role?: string;
  mode?: string;
  prompt?: string;
  product_image_index?: number;
  angle_label?: string;
}

export interface AspectSpec {
  zh_label: string;
  ratio?: string;
}

export type PrecheckSeverity = 'error' | 'warning';

export interface PrecheckIssue {
  code: string;
  detail: string;
  severity?: PrecheckSeverity;
  segment_index?: number;
}

export interface PrecheckResult {
  ok: boolean;
  errors: PrecheckIssue[];
  warnings: PrecheckIssue[];
}

export interface PrecheckPackOptions {
  targetAspect?: string;
  compiledPromptsBySegment?: Record<number, string>;
  spec?: AspectSpec;
}

export interface PrecheckPackResult {
  ok: boolean;
  errors: PrecheckIssue[];
  warnings: PrecheckIssue[];
  issues: PrecheckIssue[];
  by_segment: Record<number, PrecheckResult>;
}

export interface PackInput {
  video_meta?: VideoMeta;
  style_profile?: StyleProfile;
  subjects?: SubjectItem[];
  segments?: SegmentItem[];
  storyboard_bundle?: StoryboardBundle;
  ref_image_jobs?: RefJob[];
  ref_jobs?: RefJob[];
  jobs?: RefJob[];
  final_analysis?: Record<string, unknown>;
  audio_timeline?: Array<Record<string, unknown>>;
  speech_catalog?: SpeechCatalogEntry[];
  swap_adaptation?: { dialogue_replacements?: Array<Record<string, unknown>> } | null;
  compiled_segments?: Array<{
    index?: number;
    refs?: number[];
    duration?: number;
    prompt?: string;
    compiled_prompt?: string;
    prompts?: Partial<Record<TargetVideoModel, string>>;
  }>;
}

export interface CompiledSegmentPrompts {
  minimax_h3: string;
  seedance_20: string;
  seedance_25: string;
  wan_30: string;
}

export interface CompiledSegment {
  index: number;
  source_start: number;
  source_end: number;
  duration: number;
  refs: number[];
  prompts: CompiledSegmentPrompts;
  precheck: PrecheckResult;
}

export interface CompileBundleResult {
  normalized_bundle: StoryboardBundle;
  speech_catalog: SpeechCatalogEntry[];
  segments: CompiledSegment[];
  all_prechecks_ok: boolean;
}

export interface CompileSegmentOptions {
  jobs: RefJob[];
  spec: AspectSpec;
  speechById: Record<string, SpeechCatalogEntry>;
  overrideAspect?: string;
}

export interface CompilePackOptions {
  overrideAspect?: string;
  totalDuration?: number;
  spec?: AspectSpec;
  jobs?: RefJob[];
  firstRefs?: number[];
  speechCatalog?: SpeechCatalogEntry[];
  applyDialogueOverrides?: (text: string) => string;
}

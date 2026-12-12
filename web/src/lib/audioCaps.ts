/**
 * 音频模型能力：协议 → 族（语音 / 音乐）与参数范围。
 *
 * 能力表与服务端共用 src/character_workflow/data/audio_caps.json；协议解析与参数归一
 * 与 audio_caps.py 逐条同义，由 tests/fixtures/audio_caps_cases.json 两端共同钉住。
 */
import raw from '@audio-caps';

interface RawAudioCaps {
  official_model_ids?: string[];
  family: string;
  voices?: { id: string; label: string }[];
  default_voice?: string;
  custom_voice?: boolean;
  speed?: number[];
  formats: string[];
  default_format: string;
  max_chars: number;
  instructions?: boolean;
  max_count?: number;
  max_lyrics_chars?: number;
  no_instrumental_models?: string[];
  tasks?: string[];
  max_reference_audios?: number;
  max_reference_images?: number;
  max_reference_videos?: number;
  loudness?: number[];
  pitch?: number[];
  subtitles?: boolean;
  dub_languages?: string[];
  price_unit?: AudioCaps['priceUnit'];
}

export interface AudioCaps {
  officialModelIds?: readonly string[];
  protocol: string;
  family: 'speech' | 'music';
  voices: readonly { id: string; label: string }[];
  defaultVoice: string;
  customVoice: boolean;
  speedMin: number;
  speedMax: number;
  formats: readonly string[];
  defaultFormat: string;
  /** 语音：朗读文本上限；音乐：描述上限。 */
  maxChars: number;
  instructions: boolean;
  /** 音乐：一次最多几首、歌词上限、哪些型号没有纯音乐。 */
  maxCount: number;
  maxLyricsChars: number;
  noInstrumentalModels: readonly string[];
  tasks: readonly string[];
  maxReferenceAudios: number;
  maxReferenceImages: number;
  maxReferenceVideos: number;
  loudnessRange: [number, number] | null;
  pitchRange: [number, number] | null;
  subtitles: boolean;
  dubLanguages: readonly string[];
  priceUnit: '1000_chars' | 'song' | 'minute';
  /** 自定义接口按模板声明：没声明的控件不出现；语速只有离散档位；可能没有纯音乐。 */
  controls: ReadonlySet<'voice' | 'speed' | 'format'>;
  speeds: readonly number[];
  instrumentalSupported: boolean;
}

const ALL_CONTROLS: ReadonlySet<'voice' | 'speed' | 'format'> = new Set(['voice', 'speed', 'format']);

export const AUDIO_CAPS: Readonly<Record<string, AudioCaps>> = Object.fromEntries(
  Object.entries(raw as Record<string, RawAudioCaps>).map(([protocol, caps]) => [protocol, {
    officialModelIds: caps.official_model_ids,
    protocol,
    family: caps.family === 'music' ? 'music' : 'speech',
    voices: caps.voices ?? [],
    defaultVoice: caps.default_voice ?? '',
    customVoice: caps.custom_voice ?? false,
    speedMin: caps.speed?.[0] ?? 1,
    speedMax: caps.speed?.[1] ?? 1,
    formats: caps.formats,
    defaultFormat: caps.default_format,
    maxChars: caps.max_chars,
    instructions: caps.instructions ?? false,
    maxCount: caps.max_count ?? 1,
    maxLyricsChars: caps.max_lyrics_chars ?? 0,
    noInstrumentalModels: caps.no_instrumental_models ?? [],
    tasks: caps.tasks ?? ['generate'],
    maxReferenceAudios: caps.max_reference_audios ?? 0,
    maxReferenceImages: caps.max_reference_images ?? 0,
    maxReferenceVideos: caps.max_reference_videos ?? 0,
    loudnessRange: caps.loudness ? [caps.loudness[0], caps.loudness[1]] : null,
    pitchRange: caps.pitch ? [caps.pitch[0], caps.pitch[1]] : null,
    subtitles: caps.subtitles ?? false,
    dubLanguages: caps.dub_languages ?? [],
    priceUnit: caps.price_unit ?? (caps.family === 'music' ? 'song' : '1000_chars'),
    controls: protocol === 'dashscope-tts' ? new Set<'voice' | 'format'>(['voice', 'format']) : ALL_CONTROLS,
    speeds: [],
    instrumentalSupported: true,
  }]),
);

const arkTts2Direct: AudioCaps = { ...AUDIO_CAPS['ark-tts'], customVoice: false };
const arkTts1Direct: AudioCaps = { ...arkTts2Direct, voices: raw['ark-tts'].v1_voices,
  defaultVoice: raw['ark-tts'].v1_voices[0].id };

/** 任何协议的内置音色：换协议时它们不能被当成「自定义音色 ID」带过去。 */
const BUILTIN_VOICES = new Set(Object.values(AUDIO_CAPS).flatMap(caps => caps.voices.map(voice => voice.id)));
const OPENAI_SPEECH_ALIASES = new Set(['openai', 'openai-speech', 'tts', 'speech']);
const NON_SPEECH_ID_HINTS = ['asr', 'speech-to-text', 'speech2text', 'whisper'];
export const CUSTOM_VOICE_MAX_LENGTH = 200;
export const AUDIO_SPEED_PRESETS = [0.75, 1, 1.25, 1.5] as const;

/** 模型实际可执行的音频协议；null 表示当前版本跑不了它。局域网网关由调用方按成员判断。 */
export function audioProtocolOf(
  modelId: string,
  provider: string | null | undefined,
  protocol: string | null | undefined,
): string | null {
  if (protocol && OPENAI_SPEECH_ALIASES.has(protocol)) return 'openai-speech';
  if (protocol && protocol in AUDIO_CAPS) return protocol;
  if (protocol != null || !['openai', 'custom'].includes(String(provider))) return null;
  const normalized = modelId.toLowerCase();
  if (NON_SPEECH_ID_HINTS.some(hint => normalized.includes(hint))) return null;
  return normalized.includes('tts') || normalized.includes('text-to-speech') ? 'openai-speech' : null;
}

export function audioCapsOf(
  modelId: string,
  provider: string | null | undefined,
  protocol: string | null | undefined,
): AudioCaps | null {
  const resolved = audioProtocolOf(modelId, provider, protocol);
  if (resolved === 'ark-tts' && provider === 'custom') {
    return modelId === 'seed-tts-1.0' ? arkTts1Direct : arkTts2Direct;
  }
  if (resolved === 'dashscope-tts' && modelId.startsWith('cosyvoice-v3.5-')) {
    return { ...AUDIO_CAPS[resolved], voices: [], defaultVoice: '', customVoice: true };
  }
  if (resolved === 'openrouter-seed-audio' && modelId.toLowerCase().includes('seed-audio-1-0')) {
    return { ...AUDIO_CAPS[resolved], tasks: ['generate'], maxReferenceVideos: 0 };
  }
  return resolved ? AUDIO_CAPS[resolved] : null;
}

function isPrintable(value: string) {
  // 与 Python str.isprintable 同义：除普通空格外，控制符与各类分隔符都不算。
  return [...value].every(ch => ch === ' ' || !/[\p{C}\p{Z}]/u.test(ch));
}

export function isCustomVoice(caps: AudioCaps, value: string) {
  return caps.customVoice
    && value.length > 0
    && value.length <= CUSTOM_VOICE_MAX_LENGTH
    && !BUILTIN_VOICES.has(value)
    && isPrintable(value);
}

export type SpeechParams = {
  audio_task?: 'separate' | 'dub';
  loudness?: number;
  pitch?: number;
  subtitles?: boolean;
  dub_video?: boolean;
  dub_language?: string;
  voice?: string;
  response_format?: string;
  speed?: number;
  instructions?: string;
};

/** 按协议能力收拢语音参数：内置音色或合法自定义 ID，语速夹到范围内，格式不认识回默认。 */
export function normalizeSpeechParams(caps: AudioCaps, params: Record<string, unknown>): SpeechParams {
  const rawVoice = String(params.voice ?? '').trim();
  const voice = caps.voices.some(item => item.id === rawVoice) || isCustomVoice(caps, rawVoice)
    ? rawVoice
    : caps.defaultVoice;
  const rawFormat = String(params.response_format ?? '').toLowerCase();
  const responseFormat = caps.formats.includes(rawFormat) ? rawFormat : caps.defaultFormat;
  const parsed = params.speed == null || params.speed === '' ? 1 : Number(params.speed);
  const speed = Number.isFinite(parsed) ? parsed : 1;
  let clamped = Number(Math.max(caps.speedMin, Math.min(caps.speedMax, speed)).toFixed(2));
  if (caps.speeds.length) {
    // 离散档位：吸附到最近一档（同距取较慢的那档）。
    clamped = caps.speeds.reduce((best, value) => {
      const gap = Math.abs(value - clamped) - Math.abs(best - clamped);
      return gap < 0 || (gap === 0 && value < best) ? value : best;
    });
  }
  const normalized = {} as SpeechParams;
  if (caps.controls.has('voice')) normalized.voice = voice;
  if (caps.controls.has('format')) normalized.response_format = responseFormat;
  if (caps.controls.has('speed')) normalized.speed = clamped;
  const task = params.audio_task;
  if ((task === 'separate' || task === 'dub') && caps.tasks.includes(task)) {
    normalized.audio_task = task;
    delete normalized.voice;
    delete normalized.speed;
    if (task === 'dub' && typeof params.dub_language === 'string' && caps.dubLanguages.includes(params.dub_language))
      normalized.dub_language = params.dub_language;
  } else {
    for (const field of ['loudness', 'pitch'] as const) {
      const range = caps[field === 'pitch' ? 'pitchRange' : 'loudnessRange'];
      const value = Number(params[field]);
      if (range && params[field] != null && params[field] !== '' && Number.isFinite(value))
        normalized[field] = Math.round(Math.max(range[0], Math.min(range[1], value)));
    }
  }
  if (caps.subtitles && normalized.audio_task !== 'separate') {
    if (typeof params.subtitles === 'boolean') normalized.subtitles = params.subtitles;
    if (typeof params.dub_video === 'boolean') normalized.dub_video = params.dub_video;
  }
  const instructions = String(params.instructions ?? '').trim();
  if (caps.instructions && instructions) normalized.instructions = instructions;
  return normalized;
}

export function audioVoiceLabel(caps: AudioCaps, voice: string) {
  return caps.voices.find(item => item.id === voice)?.label ?? voice;
}

const FORMAT_LABELS: Record<string, string> = {
  mp3: 'MP3', wav: 'WAV', opus: 'Opus', aac: 'AAC', flac: 'FLAC', pcm: 'PCM',
};

export function audioFormatLabel(format: string) {
  return FORMAT_LABELS[format] ?? format.toUpperCase();
}

const PRICE_UNIT_LABELS: Record<AudioCaps['priceUnit'], string> = {
  '1000_chars': '/千字', song: '/首', minute: '/分钟',
};

/** 模型菜单单价的单位：语音按千字、音乐按首、Seed Audio 按输出时长。 */
export function audioPriceUnitLabel(caps: AudioCaps | null | undefined) {
  return PRICE_UNIT_LABELS[caps?.priceUnit ?? '1000_chars'];
}

export function audioSpeedLabel(speed: number) {
  return `${speed}x`;
}

export function supportsInstrumental(caps: AudioCaps, modelId: string) {
  return caps.family === 'music' && caps.instrumentalSupported && !caps.noInstrumentalModels.includes(modelId);
}

export type MusicParams = { instrumental: boolean; n: number; lyrics?: string };

/** 音乐参数：纯音乐（型号不支持就关）、歌词（纯音乐时不发）、首数夹到 1..上限。与 audio_caps.normalize_music_params 同义。
 *  歌词超长这里不截断：输入框按上限限制，服务端拒绝超长内容。 */
export function normalizeMusicParams(caps: AudioCaps, modelId: string, params: Record<string, unknown>): MusicParams {
  const instrumental = params.instrumental === true && supportsInstrumental(caps, modelId);
  const parsed = Math.trunc(Number(params.n || 1));
  const count = Number.isFinite(parsed) ? parsed : 1;
  const normalized: MusicParams = { instrumental, n: Math.max(1, Math.min(caps.maxCount, count)) };
  const lyrics = String(params.lyrics ?? '').trim();
  if (lyrics && !instrumental && caps.maxLyricsChars > 0) normalized.lyrics = lyrics;
  return normalized;
}

/** 切到纯音乐时保留草稿里的歌词，切回歌曲还能接着写。提交任务时仍用 normalizeMusicParams。 */
export function musicDraftParams(caps: AudioCaps, modelId: string, params: Record<string, unknown>): MusicParams {
  const draft = normalizeMusicParams(caps, modelId, params);
  const lyrics = String(params.lyrics ?? '').trim();
  if (lyrics && draft.instrumental && caps.maxLyricsChars > 0) draft.lyrics = lyrics;
  return draft;
}

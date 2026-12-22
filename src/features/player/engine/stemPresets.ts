import type { StemModelId, StemName } from "../../../../electron/stems/types";

export { type StemModelId, type StemName };

export const MODEL_STEMS: Record<StemModelId, readonly StemName[]> = {
  htdemucs_6s: ["vocals", "drums", "bass", "guitar", "piano", "other"],
  htdemucs: ["vocals", "drums", "bass", "other"],
  hdemucs_mmi: ["vocals", "drums", "bass", "other"],
};

export const ALL_STEM_NAMES: readonly StemName[] = [
  "vocals",
  "drums",
  "bass",
  "guitar",
  "piano",
  "other",
];

export const STEM_MAX_GAIN = 1.5;
export const STEM_MIN_GAIN = 0;

export interface StemMixState {
  gains: Record<StemName, number>;
  muted: Record<StemName, boolean>;
  solo: StemName | null;
}

export interface StemPreset {
  id: string;
  requiresSixStem?: boolean;
  gains: Partial<Record<StemName, number>>;
}

export const DEFAULT_STEM_GAINS: Record<StemName, number> = {
  vocals: 1,
  drums: 1,
  bass: 1,
  guitar: 1,
  piano: 1,
  other: 1,
};

export const DEFAULT_STEM_MUTED: Record<StemName, boolean> = {
  vocals: false,
  drums: false,
  bass: false,
  guitar: false,
  piano: false,
  other: false,
};

export function createDefaultStemMix(): StemMixState {
  return {
    gains: { ...DEFAULT_STEM_GAINS },
    muted: { ...DEFAULT_STEM_MUTED },
    solo: null,
  };
}

export const STEM_PRESETS: StemPreset[] = [
  {
    id: "all",
    gains: {
      vocals: 1,
      drums: 1,
      bass: 1,
      guitar: 1,
      piano: 1,
      other: 1,
    },
  },
  {
    id: "instrumental",
    gains: {
      vocals: 0,
      drums: 1,
      bass: 1,
      guitar: 1,
      piano: 1,
      other: 1,
    },
  },
  {
    id: "vocals_only",
    gains: {
      vocals: 1,
      drums: 0,
      bass: 0,
      guitar: 0,
      piano: 0,
      other: 0,
    },
  },
  {
    id: "no_drums",
    gains: {
      vocals: 1,
      drums: 0,
      bass: 1,
      guitar: 1,
      piano: 1,
      other: 1,
    },
  },
  {
    id: "no_bass",
    gains: {
      vocals: 1,
      drums: 1,
      bass: 0,
      guitar: 1,
      piano: 1,
      other: 1,
    },
  },
  {
    id: "no_guitar",
    requiresSixStem: true,
    gains: {
      vocals: 1,
      drums: 1,
      bass: 1,
      guitar: 0,
      piano: 1,
      other: 1,
    },
  },
  {
    id: "no_piano",
    requiresSixStem: true,
    gains: {
      vocals: 1,
      drums: 1,
      bass: 1,
      guitar: 1,
      piano: 0,
      other: 1,
    },
  },
];

export function clampStemGain(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1;
  return Math.min(
    STEM_MAX_GAIN,
    Math.max(STEM_MIN_GAIN, Math.round(value * 100) / 100),
  );
}

export function normalizeStemMix(raw: unknown): StemMixState {
  const base = createDefaultStemMix();
  if (!raw || typeof raw !== "object") return base;
  const record = raw as Partial<StemMixState>;

  for (const stem of ALL_STEM_NAMES) {
    if (record.gains && stem in record.gains) {
      base.gains[stem] = clampStemGain(record.gains[stem]);
    }
    if (record.muted && typeof record.muted[stem] === "boolean") {
      base.muted[stem] = record.muted[stem];
    }
  }

  if (
    typeof record.solo === "string" &&
    (ALL_STEM_NAMES as readonly string[]).includes(record.solo)
  ) {
    base.solo = record.solo as StemName;
  }

  return base;
}

export function effectiveStemGain(stem: StemName, mix: StemMixState): number {
  if (mix.solo !== null) {
    if (stem !== mix.solo) return 0;
    return clampStemGain(mix.gains[stem]);
  }
  if (mix.muted[stem]) return 0;
  return clampStemGain(mix.gains[stem]);
}

export function effectiveStemGains(
  stems: readonly StemName[],
  mix: StemMixState,
): Record<StemName, number> {
  const out = { ...DEFAULT_STEM_GAINS };
  for (const stem of stems) {
    out[stem] = effectiveStemGain(stem, mix);
  }
  return out;
}

export function findMatchingStemPreset(
  mix: StemMixState,
  stems: readonly StemName[],
): StemPreset | null {
  for (const preset of STEM_PRESETS) {
    if (preset.requiresSixStem && stems.length < 6) continue;
    const matches = stems.every((stem) => {
      const target = preset.gains[stem] ?? 1;
      return Math.abs(effectiveStemGain(stem, mix) - target) < 0.015;
    });
    if (matches) return preset;
  }
  return null;
}

export function buildPresetMix(preset: StemPreset): StemMixState {
  const mix = createDefaultStemMix();
  for (const stem of ALL_STEM_NAMES) {
    const val = preset.gains[stem] ?? 1;
    mix.gains[stem] = clampStemGain(val);
    mix.muted[stem] = false;
  }
  mix.solo = null;
  return mix;
}

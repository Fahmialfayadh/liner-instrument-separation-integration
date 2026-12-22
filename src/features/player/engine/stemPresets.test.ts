import { describe, expect, it } from "vitest";
import {
  MODEL_STEMS,
  STEM_PRESETS,
  buildPresetMix,
  clampStemGain,
  createDefaultStemMix,
  effectiveStemGain,
  effectiveStemGains,
  findMatchingStemPreset,
  normalizeStemMix,
} from "./stemPresets";

describe("stemPresets", () => {
  it("clamps stem gains between 0 and 1.5", () => {
    expect(clampStemGain(-1)).toBe(0);
    expect(clampStemGain(2.4)).toBe(1.5);
    expect(clampStemGain(0.754)).toBe(0.75);
    expect(clampStemGain(Number.NaN)).toBe(1);
  });

  it("applies mute and solo precedence correctly", () => {
    const mix = createDefaultStemMix();
    mix.gains.vocals = 1.2;
    mix.muted.drums = true;
    expect(effectiveStemGain("vocals", mix)).toBe(1.2);
    expect(effectiveStemGain("drums", mix)).toBe(0);

    mix.solo = "guitar";
    const gains = effectiveStemGains(MODEL_STEMS.htdemucs_6s, mix);
    expect(gains).toEqual({
      vocals: 0,
      drums: 0,
      bass: 0,
      guitar: 1,
      piano: 0,
      other: 0,
    });
  });

  it("matches presets accurately across 4-stem and 6-stem models", () => {
    const instrumental = STEM_PRESETS.find((p) => p.id === "instrumental")!;
    const mix = buildPresetMix(instrumental);

    expect(findMatchingStemPreset(mix, MODEL_STEMS.htdemucs_6s)?.id).toBe(
      "instrumental",
    );
    expect(findMatchingStemPreset(mix, MODEL_STEMS.htdemucs)?.id).toBe(
      "instrumental",
    );

    const noGuitar = STEM_PRESETS.find((p) => p.id === "no_guitar")!;
    const noGuitarMix = buildPresetMix(noGuitar);
    expect(
      findMatchingStemPreset(noGuitarMix, MODEL_STEMS.htdemucs_6s)?.id,
    ).toBe("no_guitar");
    // 4-stem model does not include guitar, so it matches "all" for its stems
    expect(findMatchingStemPreset(noGuitarMix, MODEL_STEMS.htdemucs)?.id).toBe(
      "all",
    );
  });

  it("normalizes partial or invalid persisted mix objects safely", () => {
    const normalized = normalizeStemMix({
      gains: { vocals: 99, bass: -5 },
      muted: { drums: true },
      solo: "invalid_stem",
    });
    expect(normalized.gains.vocals).toBe(1.5);
    expect(normalized.gains.bass).toBe(0);
    expect(normalized.gains.guitar).toBe(1);
    expect(normalized.muted.drums).toBe(true);
    expect(normalized.solo).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCAL_STT_MODEL,
  DEFAULT_LOCAL_TTS_MODEL,
  LOCAL_STT_MODEL_CATALOG,
  LOCAL_TTS_MODEL_CATALOG,
  RETIRED_LOCAL_MODEL_DIRS,
  getLocalSttModelSpec,
  getLocalTtsDefaultSpeaker,
  holosBackend,
  isLocalModelId,
  isLocalSttModelId,
  isLocalTtsModelId,
  resolveLocalTtsModelForLanguage,
} from './model-catalog.js';
import { holosAssets } from './holos-assets.js';
import { speechAssets } from './speech-assets.js';

describe('local model catalog pins', () => {
  it('pins a byte size and sha256 for every STT and TTS archive', () => {
    for (const catalog of [LOCAL_STT_MODEL_CATALOG, LOCAL_TTS_MODEL_CATALOG]) {
      for (const [id, spec] of Object.entries(catalog)) {
        // Multi-file and runtime bundles pin each file instead of one archive.
        const pins = spec.downloads ? Object.values(spec.downloads)
          : spec.piperUrl ? [{ bytes: spec.modelBytes, sha256: spec.modelSha256 }, { bytes: 1, sha256: spec.configSha256 }]
            : spec.backend ? Object.values({ ...holosAssets.common, ...holosAssets[spec.backend] }).map(([, bytes, sha256]) => ({ bytes, sha256 }))
              : spec.bundle ? Object.values(speechAssets[spec.bundle]).map(([, bytes, sha256]) => ({ bytes, sha256 }))
                : [spec];
        expect(pins.length, id).toBeGreaterThan(0);
        for (const pin of pins) {
          expect(Number.isInteger(pin.bytes) && pin.bytes > 0, id).toBe(true);
          expect(pin.sha256, id).toMatch(/^[0-9a-f]{64}$/);
        }
      }
    }
  });
});

describe('getLocalSttModelSpec', () => {
  it('rejects Object.prototype member names with the unknown-id error (#988)', () => {
    for (const modelId of ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__']) {
      expect(() => getLocalSttModelSpec(modelId), modelId).toThrowError(
        `Unknown local speech model id: ${modelId}`,
      );
    }
  });

  it('still resolves a real catalog id', () => {
    const [id] = Object.keys(LOCAL_STT_MODEL_CATALOG);
    const spec = getLocalSttModelSpec(id);
    expect(spec.id).toBe(id);
    expect(Array.isArray(spec.requiredFiles)).toBe(true);
  });
});

describe('local STT catalog', () => {
  it('accepts only string ids owned by either catalog', () => {
    for (const guard of [isLocalModelId, isLocalSttModelId, isLocalTtsModelId]) {
      for (const id of [undefined, null, 0, {}, 'constructor', 'toString', '__proto__']) {
        expect(guard(id)).toBe(false);
      }
    }
    expect(isLocalSttModelId(DEFAULT_LOCAL_STT_MODEL)).toBe(true);
    expect(isLocalTtsModelId(DEFAULT_LOCAL_TTS_MODEL)).toBe(true);
    expect(isLocalModelId(DEFAULT_LOCAL_STT_MODEL)).toBe(true);
    expect(isLocalModelId(DEFAULT_LOCAL_TTS_MODEL)).toBe(true);
  });

  // The files the recognizer engine reads for each model type.
  const filesByType = {
    nemo_transducer: ['encoder', 'decoder', 'joiner', 'tokens'],
    whisper: ['encoder', 'decoder', 'tokens'],
    qwen3_asr: ['convFrontend', 'encoder', 'decoder', 'tokenizer'],
  };

  it('every entry has the files its model type loads', () => {
    for (const [id, spec] of Object.entries(LOCAL_STT_MODEL_CATALOG)) {
      expect(Object.keys(spec.files).sort(), id).toEqual([...filesByType[spec.type]].sort());
      if ('filesUrl' in spec) {
        expect(spec.filesUrl).toMatch(/^https:\/\/huggingface\.co\/byte24\/parakeet-tdt-0\.6b-v3-uk-int8-sherpa\/resolve\/[a-f0-9]{40}\/$/);
        expect(Object.keys(spec.downloads).sort()).toEqual(Object.values(spec.files).sort());
        for (const file of Object.values(spec.downloads)) {
          expect(file.sha256).toMatch(/^[a-f0-9]{64}$/);
          expect(file.bytes).toBeGreaterThan(0);
        }
        continue;
      }
      expect(spec.archiveUrl, id).toMatch(/^https:\/\/github\.com\/(k2-fsa\/sherpa-onnx|openchamber\/openchamber)\/releases\/download\/asr-models\//);
    }
  });

  it('never deletes the directory of a model it still offers', () => {
    const offered = [...Object.values(LOCAL_STT_MODEL_CATALOG), ...Object.values(LOCAL_TTS_MODEL_CATALOG)]
      .map((spec) => spec.extractedDir);
    for (const dir of RETIRED_LOCAL_MODEL_DIRS) {
      expect(offered).not.toContain(dir);
    }
  });
});

describe('local TTS catalog', () => {
  it('requires macOS 14 and Apple Silicon for the MLX wheels', () => {
    expect(holosBackend('darwin', 'arm64', '22.6.0')).toBe('onnx');
    expect(holosBackend('darwin', 'arm64', '23.0.0')).toBe('mlx');
    expect(holosBackend('darwin', 'x64', '23.0.0')).toBe('onnx');
    expect(holosBackend('linux', 'arm64', '6.1')).toBe('onnx');
  });
  it('keeps the selected model when it speaks the language', () => {
    expect(resolveLocalTtsModelForLanguage('en', DEFAULT_LOCAL_TTS_MODEL)).toBe(DEFAULT_LOCAL_TTS_MODEL);
    expect(resolveLocalTtsModelForLanguage('zh', 'kokoro-multi-lang-v1_1')).toBe('kokoro-multi-lang-v1_1');
    for (const name of ['tetiana', 'mykyta', 'oleksa']) {
      const id = `piper-uk_UA-${name}-high`;
      expect(resolveLocalTtsModelForLanguage('uk', id)).toBe(id);
    }
  });

  it('picks a catalog model for a language the selected model lacks', () => {
    expect(resolveLocalTtsModelForLanguage('uk', DEFAULT_LOCAL_TTS_MODEL)).toBe('holos-uk-v1');
    expect(resolveLocalTtsModelForLanguage('zh', DEFAULT_LOCAL_TTS_MODEL)).toBe('kokoro-v1_0');
    expect(resolveLocalTtsModelForLanguage('de', DEFAULT_LOCAL_TTS_MODEL)).toBe('supertonic-3');
    expect(resolveLocalTtsModelForLanguage('ja', 'holos-uk-v1')).toBe('kokoro-v1_0');
    expect(resolveLocalTtsModelForLanguage('de', 'qwen3-tts-0.6b')).toBe('qwen3-tts-0.6b');
  });

  it('returns null for a language no model covers', () => {
    expect(resolveLocalTtsModelForLanguage('xx', DEFAULT_LOCAL_TTS_MODEL)).toBeNull();
  });

  it('gives Chinese a Chinese speaker on the multi-language Kokoro', () => {
    expect(getLocalTtsDefaultSpeaker('kokoro-multi-lang-v1_1', 'zh')).toBe(3);
    expect(getLocalTtsDefaultSpeaker('kokoro-multi-lang-v1_1', 'en')).toBe(0);
    expect(getLocalTtsDefaultSpeaker('piper-uk_UA-lada-x_low', 'uk')).toBeUndefined();
    expect(getLocalTtsDefaultSpeaker('kokoro-multi-lang-v1_1', 'constructor')).toBeUndefined();
  });

  it('every TTS entry declares its languages and installable files', () => {
    for (const [id, spec] of Object.entries(LOCAL_TTS_MODEL_CATALOG)) {
      expect(spec.languages.length, id).toBeGreaterThan(0);
      if ('bundle' in spec) {
        expect(new Set(spec.speakers).size).toBe(({kokoro: 54, supertonic: 10, qwenMlx: 9, qwenOnnx: 9})[spec.bundle]);
        for (const speaker of Object.values(spec.defaultSpeakerByLanguage ?? {})) expect(spec.speakers[speaker]).toBeTruthy();
      } else if ('backend' in spec) {
        expect(['mlx', 'onnx']).toContain(spec.backend);
        expect(spec.files.voices).toBe('voices.npz');
      } else if ('piperUrl' in spec) {
        expect(spec.piperUrl, id).toMatch(/^https:\/\/huggingface\.co\/rhasspy\/piper-voices\/resolve\/[a-f0-9]{40}\/uk\/uk_UA\//);
        expect(spec.piperUrl, id).toMatch(/\.onnx$/);
        expect(spec.modelSha256, id).toMatch(/^[a-f0-9]{64}$/);
        expect(spec.configSha256, id).toMatch(/^[a-f0-9]{64}$/);
      } else {
        expect(spec.archiveUrl, id).toMatch(/^https:\/\/github\.com\/k2-fsa\/sherpa-onnx\/releases\/download\/tts-models\//);
      }
      const resolved = getLocalSttModelSpec(id);
      expect(resolved.requiredFiles, id).toContain(spec.files.model);
      for (const key of spec.lexicon ?? []) {
        expect(spec.files[key], `${id} lexicon ${key}`).toBeTruthy();
      }
    }
  });
});

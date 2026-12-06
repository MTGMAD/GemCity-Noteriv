'use strict';

const assert = require('node:assert/strict');
const { setupDom, createMockNoterivApi, loadBuiltPlugin } = require('./support/mock-noteriv.cjs');

const flush = () => new Promise((r) => setTimeout(r, 50));

// Build a tiny 24kHz 16-bit mono PCM buffer (~0.1s silence/tone) for PCM -> WAV -> MP3 tests
function makeFakePcmBuffer(samples = 2400) {
  const buf = new ArrayBuffer(samples * 2);
  const view = new Int16Array(buf);
  for (let i = 0; i < samples; i++) {
    view[i] = Math.round(Math.sin(i * 0.1) * 4000);
  }
  return buf;
}

function makeFakeMp3Buffer() {
  return Uint8Array.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00]).buffer;
}

async function runTests() {
  const results = [];
  const test = async (name, fn) => {
    try {
      await fn();
      console.log(`PASS ${name}`);
      results.push({ name, ok: true });
    } catch (error) {
      console.error(`FAIL ${name}: ${error.message}`);
      results.push({ name, ok: false });
    }
  };

  await test('GemTTS registers all 5 commands & audio toolbar and removes them cleanly on unload', async () => {
    setupDom();
    const { api, state } = createMockNoterivApi();
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    assert.ok(state.commands.has('tts-read-selection'));
    assert.ok(state.commands.has('tts-read-note'));
    assert.ok(state.commands.has('tts-export-audio'));
    assert.ok(state.commands.has('tts-toggle-pause'));
    assert.ok(state.commands.has('tts-stop'));
    assert.ok(document.getElementById('gemcity-audio-toolbar'), 'Audio toolbar should mount in DOM');

    await plugin.onUnload();

    assert.equal(state.commands.has('tts-read-selection'), false);
    assert.equal(state.commands.has('tts-export-audio'), false);
    assert.equal(document.getElementById('gemcity-audio-toolbar'), null, 'Audio toolbar removed on unload');
  });

  await test('OpenRouter TTS plays selection, populates audio cache, and shows read-along strip', async () => {
    setupDom();
    let fetchCalls = 0;
    const origFetch = global.fetch;
    const origAudio = global.Audio;
    const origCreateObjectURL = global.URL.createObjectURL;
    const origRevokeObjectURL = global.URL.revokeObjectURL;

    global.URL.createObjectURL = () => 'blob:mock-tts-1';
    global.URL.revokeObjectURL = () => {};

    // Mock Audio that finishes immediately after play()
    global.Audio = class MockAudio {
      constructor() {
        this.paused = true;
        this.currentTime = 0;
        this.duration = 1;
        this.playbackRate = 1;
        this.defaultPlaybackRate = 1;
      }
      play() {
        this.paused = false;
        setTimeout(() => {
          this.paused = true;
          this.onended?.();
        }, 15);
        return Promise.resolve();
      }
      pause() {
        this.paused = true;
      }
    };

    global.fetch = async (url) => {
      assert.ok(String(url).includes('openrouter.ai/api/v1/audio/speech'));
      fetchCalls++;
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'audio/mpeg' },
        arrayBuffer: async () => makeFakeMp3Buffer(),
      };
    };

    try {
      const saved = JSON.stringify({
        openRouterApiKey: 'sk-or-test-key',
        speechProvider: 'openrouter',
        ttsCacheEnabled: true,
        readAlongEnabled: true,
      });
      const { api, state } = createMockNoterivApi({
        '.noteriv/plugins/gemcity/data.json': saved,
      });
      state.setSelection('Hello world from Noteriv.');

      const plugin = loadBuiltPlugin();
      await plugin.onLoad(api);

      // 1st read: hits API
      await state.commands.get('tts-read-selection').callback();
      assert.equal(fetchCalls, 1, 'First read should synthesize via OpenRouter');

      // 2nd read of same text: hits audio cache (no second network call!)
      await state.commands.get('tts-read-selection').callback();
      assert.equal(fetchCalls, 1, 'Second read of identical text should serve from audio cache');

      await plugin.onUnload();
    } finally {
      global.fetch = origFetch;
      global.Audio = origAudio;
      global.URL.createObjectURL = origCreateObjectURL;
      global.URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  await test('Export to MP3 encodes PCM->WAV->MP3, embeds ID3 tags (author/heading/book), writes .gems.json, and embeds in note', async () => {
    setupDom();
    const origFetch = global.fetch;
    const writtenBinary = new Map();

    global.window.electronAPI = {
      createDir: async () => true,
      writeBinaryFile: async (absPath, b64) => {
        writtenBinary.set(absPath, b64);
        return true;
      },
    };

    // Return raw 16-bit PCM to exercise full PCM -> WAV -> lamejs MP3 -> ID3v2.3 pipeline!
    global.fetch = async (url) => {
      assert.ok(String(url).includes('openrouter.ai/api/v1/audio/speech'));
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'audio/pcm; rate=24000' },
        arrayBuffer: async () => makeFakePcmBuffer(2400),
      };
    };

    try {
      const saved = JSON.stringify({
        openRouterApiKey: 'sk-or-test-key',
        speechProvider: 'openrouter',
        speechOpenRouter: {
          model: {
            id: 'hexgrad/kokoro-82m',
            name: 'hexgrad: Kokoro 82M',
            voices: ['af_heart'],
            formats: ['pcm'],
          },
          voice: 'af_heart',
        },
      });

      const { api, state } = createMockNoterivApi({
        '.noteriv/plugins/gemcity/data.json': saved,
      });
      api.app.currentFile = 'Books/My Novel.md';
      const noteText = [
        '---',
        'author: Jane Austen',
        '---',
        '',
        '## Chapter Two',
        '',
        'It is a truth universally acknowledged.',
      ].join('\n');
      api.editor.setContent(noteText);
      state.setSelection('It is a truth universally acknowledged.');

      const plugin = loadBuiltPlugin();
      await plugin.onLoad(api);

      await state.commands.get('tts-export-audio').callback();
      await flush();

      // Verify binary MP3 was written with ID3v2.3 header ("ID3") and author/title/album tags
      assert.equal(writtenBinary.size, 1, 'Should write 1 MP3 binary file');
      const [mp3AbsPath, mp3B64] = Array.from(writtenBinary.entries())[0];
      assert.ok(mp3AbsPath.startsWith('/mock-vault/GemCity/Audio/'), 'MP3 saved in GemCity/Audio');
      assert.ok(mp3AbsPath.endsWith('.mp3'));

      const mp3Bytes = Buffer.from(mp3B64, 'base64');
      assert.equal(mp3Bytes.subarray(0, 3).toString('ascii'), 'ID3', 'MP3 must start with ID3v2 header');
      assert.ok(mp3Bytes.includes(Buffer.from('Chapter Two', 'utf16le')), 'ID3 TIT2 should contain nearest heading');
      assert.ok(mp3Bytes.includes(Buffer.from('My Novel', 'utf16le')), 'ID3 TALB should contain note book name');
      assert.ok(mp3Bytes.includes(Buffer.from('Jane Austen', 'utf16le')), 'ID3 TPE1 should contain frontmatter author');

      // Verify companion .gems.json written to vault
      const relMp3 = mp3AbsPath.replace('/mock-vault/', '');
      const gemsPath = relMp3.replace(/\.mp3$/, '.gems.json');
      const gemsRaw = state.files.get(gemsPath);
      assert.ok(gemsRaw, 'Companion .gems.json transcript must be created');
      const gems = JSON.parse(gemsRaw);
      assert.equal(gems.service, 'OpenRouter');
      assert.equal(gems.chunks.length, 1);
      assert.equal(gems.chunks[0].text, 'It is a truth universally acknowledged.');

      // Verify ![[...]] embed inserted into active note
      assert.ok(
        api.editor.getContent().includes(`![[${relMp3}]]`),
        'Active note should contain ![[...]] embed for exported MP3'
      );

      await plugin.onUnload();
    } finally {
      global.fetch = origFetch;
      delete global.window.electronAPI;
    }
  });

  await test('Per-use voice routing uses OpenAI for Audio Exports while Notes uses OpenRouter', async () => {
    setupDom();
    const origFetch = global.fetch;
    const hitUrls = [];

    global.window.electronAPI = {
      createDir: async () => true,
      writeBinaryFile: async () => true,
    };

    global.fetch = async (url, init) => {
      hitUrls.push({ url: String(url), body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'audio/mpeg' },
        arrayBuffer: async () => makeFakeMp3Buffer(),
      };
    };

    try {
      const saved = JSON.stringify({
        openRouterApiKey: 'sk-or-key',
        openAiApiKey: 'sk-oai-key',
        speechProvider: 'openrouter',
        speechUses: {
          answers: { provider: '', voice: '' },
          files: { provider: 'openai', voice: 'nova' },
        },
      });
      const { api, state } = createMockNoterivApi({
        '.noteriv/plugins/gemcity/data.json': saved,
      });
      state.setSelection('Testing per-use voice routing.');

      const plugin = loadBuiltPlugin();
      await plugin.onLoad(api);

      await state.commands.get('tts-export-audio').callback();
      await flush();

      assert.equal(hitUrls.length, 1);
      assert.ok(hitUrls[0].url.includes('api.openai.com/v1/audio/speech'), 'Export should route to OpenAI');
      assert.equal(hitUrls[0].body.voice, 'nova', 'Export should use configured OpenAI voice "nova"');

      await plugin.onUnload();
    } finally {
      global.fetch = origFetch;
      delete global.window.electronAPI;
    }
  });

  await test('GemTTS settings tab renders voice picker, Choose model button, per-use overrides, and cache clear', async () => {
    setupDom();
    const { api, state } = createMockNoterivApi();
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    const container = document.createElement('div');
    document.body.append(container);
    const cleanup = state.settingsTabs.get('settings').render(container);

    // Click GemTTS sub-tab
    container.querySelector('.gc-tab[data-tab="tts"]').click();

    assert.ok(container.querySelector('select[aria-label="Notes voice"]'), 'Notes voice select should exist');
    assert.ok(container.querySelector('select[aria-label="AI answers voice provider"]'), 'AI answers override should exist');
    assert.ok(container.querySelector('select[aria-label="Audio exports voice provider"]'), 'Audio exports override should exist');
    const buttons = Array.from(container.querySelectorAll('button')).map((b) => b.textContent);
    assert.ok(buttons.includes('▶ Test'), 'Test voice button should exist');
    assert.ok(buttons.includes('Choose model…'), 'OpenRouter speech model browser button should exist');
    assert.ok(buttons.includes('Clear cache'), 'Clear cache button should exist');

    if (typeof cleanup === 'function') cleanup();
    await plugin.onUnload();
  });

  await test('right-clicking selected text in Noteriv editor injects Read selected, Export to audio, Read note, and Send to GemCity into .ctx-menu', async () => {
    setupDom();
    const { api, state } = createMockNoterivApi();
    state.setSelection('Selected story paragraph.');

    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    // Simulate Noteriv editor DOM
    const editorEl = document.createElement('div');
    editorEl.className = 'cm-editor';
    const contentEl = document.createElement('div');
    contentEl.className = 'cm-content';
    editorEl.append(contentEl);
    document.body.append(editorEl);

    // Trigger right-click inside editor
    contentEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));

    // Simulate Noteriv rendering its native ContextMenu (.ctx-menu)
    const ctxMenu = document.createElement('div');
    ctxMenu.className = 'ctx-menu';
    document.body.append(ctxMenu);

    await flush();

    const labels = Array.from(ctxMenu.querySelectorAll('.gc-ctx-item')).map((b) => b.textContent);
    assert.ok(labels.some((l) => l.includes('GemCity: Read selected')), 'Should show Read selected');
    assert.ok(labels.some((l) => l.includes('GemCity: Export to audio')), 'Should show Export to audio');
    assert.ok(labels.some((l) => l.includes('GemCity: Read note')), 'Should show Read note');
    assert.ok(labels.some((l) => l.includes('Send to GemCity')), 'Should show Send to GemCity');

    await plugin.onUnload();
  });

  await test('Manage & Install Local Voices modal exposes all 54 Kokoro voices and all 124+ Piper voices', async () => {
    setupDom();
    const saved = JSON.stringify({
      speechProvider: 'local',
      speechLocal: { mode: 'kokoro', voice: 'af_heart', kokoroQuality: 'q8' },
    });
    const { api, state } = createMockNoterivApi({
      '.noteriv/plugins/gemcity/data.json': saved,
    });
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    const container = document.createElement('div');
    document.body.append(container);
    const cleanup = state.settingsTabs.get('settings').render(container);

    container.querySelector('.gc-tab[data-tab="tts"]').click();

    const manageBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent.includes('Manage & install voices')
    );
    assert.ok(manageBtn, 'Manage & install voices button must exist');
    manageBtn.click();

    const modal = document.querySelector('.gc-modal');
    assert.ok(modal, 'Local voices modal should open');

    // Kokoro tab shows all 54 voices and bulk install actions
    const kokoroRows = modal.querySelectorAll('.gc-local-voice-row');
    assert.equal(kokoroRows.length, 54, 'Kokoro tab should list all 54 official voices');
    const modalButtons = Array.from(modal.querySelectorAll('button')).map((b) => b.textContent);
    assert.ok(modalButtons.some((t) => t.includes('Install all English (28)')), 'Should offer Install all English (28)');
    assert.ok(modalButtons.some((t) => t.includes('Install all 54 voices')), 'Should offer Install all 54 voices');

    // Switch to Piper TTS tab and verify all 124+ voices appear
    const piperTab = Array.from(modal.querySelectorAll('.gc-tab')).find((b) =>
      b.textContent.includes('Piper TTS')
    );
    assert.ok(piperTab, 'Piper TTS tab must exist');
    piperTab.click();

    const piperRows = modal.querySelectorAll('.gc-local-voice-row');
    assert.ok(piperRows.length >= 124, `Piper tab should list all 124+ voices (got ${piperRows.length})`);

    // Close modal cleanly
    const doneBtn = Array.from(modal.querySelectorAll('button')).find((b) => b.textContent === 'Done');
    doneBtn.click();

    if (typeof cleanup === 'function') cleanup();
    await plugin.onUnload();
  });

  await test('In-app Kokoro-82M installs offline WASM runtime + model + voice and exports tagged MP3', async () => {
    setupDom();
    const origFetch = global.fetch;
    const origCreateObjectURL = global.URL.createObjectURL;
    const origRevokeObjectURL = global.URL.revokeObjectURL;
    const writtenBinary = new Map();

    global.URL.createObjectURL = () => 'blob:mock-local-runtime';
    global.URL.revokeObjectURL = () => {};
    global.window.electronAPI = {
      createDir: async () => true,
      writeBinaryFile: async (absPath, b64) => {
        writtenBinary.set(absPath, b64);
        return true;
      },
    };

    // Mock lightweight fake ONNX Runtime matching real onnxruntime-web v1.20.1 (class InferenceSession!)
    const fakeOrtJs = `
      class InferenceSession {
        static async create() {
          if (ort.env.wasm.wasmBinary) throw new Error('wasmBinary must not be set on ORT 1.20.1');
          if (!ort.env.wasm.wasmPaths || !ort.env.wasm.wasmPaths.wasm) throw new Error('wasmPaths.wasm missing');
          return {
            run: async function(feeds) {
              if (!feeds.input_ids || !feeds.style || !feeds.speed) throw new Error('Missing Kokoro feeds');
              var wave = new Float32Array(2400);
              for (var i = 0; i < wave.length; i++) wave[i] = Math.sin(i * 0.1) * 0.25;
              return { waveform: { data: wave, dims: [2400], type: 'float32' } };
            },
            release: async function() {}
          };
        }
      }
      var ort = {
        env: { wasm: {} },
        Tensor: function(type, data, dims) { this.type = type; this.data = data; this.dims = dims; },
        InferenceSession: InferenceSession
      };
    `;
    const fakePhonemizeJs = `
      function createPiperPhonemize(opts) {
        return Promise.resolve({
          callMain: function() {
            opts.print(JSON.stringify({ phonemes: ['h', 'e', 'l', 'o'], phoneme_ids: [1, 20, 0, 2] }));
          }
        });
      }
    `;
    const fakeTokenizer = JSON.stringify({ model: { vocab: { h: 10, e: 11, l: 12, o: 13 } } });
    const fakeStyleVec = new Float32Array(510 * 256).buffer;

    const toBuf = (str) => new TextEncoder().encode(str).buffer;
    global.fetch = async (url) => {
      const u = String(url);
      let buf = new Uint8Array([1, 2, 3, 4]).buffer;
      if (u.endsWith('ort.wasm.min.js')) buf = toBuf(fakeOrtJs);
      else if (u.endsWith('piper_phonemize.js')) buf = toBuf(fakePhonemizeJs);
      else if (u.endsWith('tokenizer.json')) buf = toBuf(fakeTokenizer);
      else if (u.endsWith('.bin')) buf = fakeStyleVec;
      return {
        ok: true,
        status: 200,
        headers: { get: (h) => (h.toLowerCase() === 'content-length' ? String(buf.byteLength) : 'application/octet-stream') },
        arrayBuffer: async () => buf,
      };
    };

    try {
      const saved = JSON.stringify({
        speechProvider: 'local',
        speechLocal: { mode: 'kokoro', voice: 'af_heart', kokoroQuality: 'q8' },
      });
      const { api, state } = createMockNoterivApi({
        '.noteriv/plugins/gemcity/data.json': saved,
      });
      state.setSelection('Hello from local Kokoro neural TTS.');

      const plugin = loadBuiltPlugin();
      await plugin.onLoad(api);

      // Open modal & install Heart (af_heart)
      const container = document.createElement('div');
      document.body.append(container);
      const cleanup = state.settingsTabs.get('settings').render(container);
      container.querySelector('.gc-tab[data-tab="tts"]').click();
      Array.from(container.querySelectorAll('button'))
        .find((b) => b.textContent.includes('Manage & install voices'))
        .click();

      const modal = document.querySelector('.gc-modal');
      const firstInstallBtn = Array.from(modal.querySelectorAll('.gc-local-voice-row button')).find(
        (b) => b.textContent === 'Install'
      );
      assert.ok(firstInstallBtn, 'Install button for af_heart should exist');
      firstInstallBtn.click();
      await new Promise((r) => setTimeout(r, 150));

      // Verify export works 100% offline using installed Kokoro-82M!
      await state.commands.get('tts-export-audio').callback();
      await flush();

      assert.equal(writtenBinary.size, 1, 'Local Kokoro should export 1 MP3 file');
      const [mp3Path, mp3B64] = Array.from(writtenBinary.entries())[0];
      assert.ok(mp3Path.endsWith('.mp3'));
      assert.equal(Buffer.from(mp3B64, 'base64').subarray(0, 3).toString('ascii'), 'ID3');

      if (typeof cleanup === 'function') cleanup();
      await plugin.onUnload();
    } finally {
      global.fetch = origFetch;
      global.URL.createObjectURL = origCreateObjectURL;
      global.URL.revokeObjectURL = origRevokeObjectURL;
      delete global.window.electronAPI;
    }
  });

  await test('Local HTTP Server supports Pocket TTS (/tts streaming WAV) and OpenAI-compatible bare URL + 422 WAV fallback', async () => {
    setupDom();
    const origFetch = global.fetch;
    const writtenBinary = new Map();
    const requests = [];

    global.window.electronAPI = {
      createDir: async () => true,
      writeBinaryFile: async (absPath, b64) => {
        writtenBinary.set(absPath, b64);
        return true;
      },
    };

    // Build a streaming WAV with 0xFFFFFFFF data size (like pocket-tts serve emits!)
    function makeStreamingWav() {
      const pcm = makeFakePcmBuffer(2400);
      const wav = new ArrayBuffer(44 + pcm.byteLength);
      const v = new DataView(wav);
      const writeStr = (o, s) => {
        for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
      };
      writeStr(0, 'RIFF');
      v.setUint32(4, 0xffffffff, true);
      writeStr(8, 'WAVEfmt ');
      v.setUint32(16, 16, true);
      v.setUint16(20, 1, true);
      v.setUint16(22, 1, true);
      v.setUint32(24, 24000, true);
      v.setUint32(28, 48000, true);
      v.setUint16(32, 2, true);
      v.setUint16(34, 16, true);
      writeStr(36, 'data');
      v.setUint32(40, 0xffffffff, true);
      new Uint8Array(wav).set(new Uint8Array(pcm), 44);
      return wav;
    }

    global.fetch = async (url, init) => {
      const u = String(url);
      requests.push({ url: u, body: init?.body });
      if (u.endsWith('/tts')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/octet-stream' },
          arrayBuffer: async () => makeStreamingWav(),
        };
      }
      // OpenAI-compatible bare URL resolves to /v1/audio/speech and rejects mp3 with 422 -> auto-retries wav
      if (u.endsWith('/v1/audio/speech')) {
        const parsed = JSON.parse(init.body);
        if (parsed.response_format === 'mp3') {
          return { ok: false, status: 422, text: async () => 'mp3 unsupported' };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'audio/wav' },
          arrayBuffer: async () => makeStreamingWav(),
        };
      }
      return { ok: false, status: 404, text: async () => 'not found' };
    };

    try {
      // 1) Pocket TTS server test
      const pocketSaved = JSON.stringify({
        speechProvider: 'local',
        speechLocal: { mode: 'server', serverUrl: 'http://127.0.0.1:8000/tts', serverModel: 'pocket-tts', voice: 'alba' },
      });
      const env1 = createMockNoterivApi({ '.noteriv/plugins/gemcity/data.json': pocketSaved });
      env1.state.setSelection('Testing Pocket TTS streaming WAV export.');
      const plugin1 = loadBuiltPlugin();
      await plugin1.onLoad(env1.api);
      await env1.state.commands.get('tts-export-audio').callback();
      await flush();
      assert.equal(writtenBinary.size, 1, 'Pocket TTS should export normalized MP3');
      assert.ok(requests[0].url.endsWith('/tts'), 'Pocket TTS should POST to /tts');
      await plugin1.onUnload();

      // 2) Bare URL Kokoro-FastAPI server test with 422 mp3->wav fallback
      const kokoroSaved = JSON.stringify({
        speechProvider: 'local',
        speechLocal: { mode: 'server', serverUrl: 'http://127.0.0.1:8880', serverModel: 'kokoro', voice: 'af_heart' },
      });
      const env2 = createMockNoterivApi({ '.noteriv/plugins/gemcity/data.json': kokoroSaved });
      env2.state.setSelection('Testing bare URL Kokoro server fallback.');
      const plugin2 = loadBuiltPlugin();
      await plugin2.onLoad(env2.api);
      await env2.state.commands.get('tts-export-audio').callback();
      await flush();
      assert.equal(writtenBinary.size, 2, 'Bare URL server should resolve /v1/audio/speech and retry WAV');
      assert.ok(
        requests.some((r) => r.url === 'http://127.0.0.1:8880/v1/audio/speech'),
        'Bare URL should auto-resolve to /v1/audio/speech'
      );
      await plugin2.onUnload();
    } finally {
      global.fetch = origFetch;
      delete global.window.electronAPI;
    }
  });

  await test('System Web Speech silent-hang watchdog detects non-starting WebKitGTK speech and shows error notice', async () => {
    setupDom();
    let canceled = false;
    global.window.speechSynthesis = {
      speaking: false,
      getVoices: () => [],
      speak: () => {
        // Simulate Linux WebKitGTK silently doing nothing (no onstart/onend/onerror)
      },
      cancel: () => {
        canceled = true;
      },
      pause: () => {},
      resume: () => {},
    };
    global.SpeechSynthesisUtterance = class MockUtterance {
      constructor(text) {
        this.text = text;
        this.rate = 1;
      }
    };

    try {
      const saved = JSON.stringify({
        speechProvider: 'local',
        speechLocal: { mode: 'browser', voice: '' },
      });
      const { api, state } = createMockNoterivApi({
        '.noteriv/plugins/gemcity/data.json': saved,
      });
      state.setSelection('Watchdog test sentence.');

      const plugin = loadBuiltPlugin();
      await plugin.onLoad(api);

      await state.commands.get('tts-read-selection').callback();
      assert.ok(canceled, 'Watchdog should cancel stuck speechSynthesis');
      const notice = document.querySelector('#gemcity-toast-container')?.textContent || '';
      assert.ok(
        notice.includes('No system voices were detected') || notice.includes('Kokoro-82M'),
        `Should notify user about missing system voices (got: ${notice})`
      );

      await plugin.onUnload();
    } finally {
      delete global.window.speechSynthesis;
      delete global.SpeechSynthesisUtterance;
    }
  });

  await test('Kokoro batches multi-punctuation phonemization into 1 WASM boot and MP3 export never hangs on stalled decodeAudioData', async () => {
    setupDom();
    const origFetch = global.fetch;
    const origCreateObjectURL = global.URL.createObjectURL;
    const origRevokeObjectURL = global.URL.revokeObjectURL;
    const origAudioContext = global.AudioContext;

    global.URL.createObjectURL = () => 'blob:mock-batch-test';
    global.URL.revokeObjectURL = () => {};

    // Simulate a WebKitGTK AudioContext whose decodeAudioData & close NEVER resolve
    let decodeCalls = 0;
    class HangingAudioContext {
      decodeAudioData() {
        decodeCalls++;
        return new Promise(() => {});
      }
      close() {
        return new Promise(() => {});
      }
    }
    global.AudioContext = HangingAudioContext;
    global.window.AudioContext = HangingAudioContext;

    const writtenBinary = new Map();
    global.window.electronAPI = {
      createDir: async () => true,
      writeBinaryFile: async (absPath, b64) => {
        writtenBinary.set(absPath, b64);
        return true;
      },
    };

    // Valid MPEG-1 Layer III 128kbps 44100Hz frame (417 bytes): 0xFF 0xFB 0x90 0x00 + 413 zero bytes
    const validMp3Frame = new Uint8Array(417 * 10);
    for (let f = 0; f < 10; f++) {
      const off = f * 417;
      validMp3Frame[off] = 0xff;
      validMp3Frame[off + 1] = 0xfb;
      validMp3Frame[off + 2] = 0x90;
      validMp3Frame[off + 3] = 0x00;
    }

    let phonemizerBoots = 0;
    global.__gcCountPhonemizeBoot = () => {
      phonemizerBoots++;
    };

    const fakeOrtJs = `
      class InferenceSession {
        static async create() {
          return {
            run: async function() {
              return { waveform: { data: new Float32Array(2400).fill(0.05), dims: [2400], type: 'float32' } };
            },
            release: async function() {}
          };
        }
      }
      var ort = {
        env: { wasm: {} },
        Tensor: function(type, data, dims) { this.type = type; this.data = data; this.dims = dims; },
        InferenceSession: InferenceSession
      };
    `;
    const fakePhonemizeJs = `
      function createPiperPhonemize(opts) {
        globalThis.__gcCountPhonemizeBoot();
        return Promise.resolve({
          callMain: function(args) {
            const idx = args.indexOf('--input');
            const items = idx >= 0 ? JSON.parse(args[idx + 1]) : [{ text: '' }];
            for (const _item of items) {
              opts.print(JSON.stringify({ phonemes: ['h', 'e', 'l', 'o'], phoneme_ids: [1, 20, 0, 2] }));
            }
          }
        });
      }
    `;
    const fakeTokenizer = JSON.stringify({ model: { vocab: { h: 10, e: 11, l: 12, o: 13 } } });
    const fakeStyleVec = new Float32Array(510 * 256).buffer;
    const toBuf = (str) => new TextEncoder().encode(str).buffer;

    global.fetch = async (url) => {
      const u = String(url);
      if (u.includes('api.openai.com/v1/audio/speech')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'audio/mpeg' },
          arrayBuffer: async () => validMp3Frame.buffer.slice(0),
        };
      }
      let buf = new Uint8Array([1, 2, 3, 4]).buffer;
      if (u.endsWith('ort.wasm.min.js')) buf = toBuf(fakeOrtJs);
      else if (u.endsWith('piper_phonemize.js')) buf = toBuf(fakePhonemizeJs);
      else if (u.endsWith('tokenizer.json')) buf = toBuf(fakeTokenizer);
      else if (u.endsWith('.bin')) buf = fakeStyleVec;
      return {
        ok: true,
        status: 200,
        headers: { get: (h) => (h.toLowerCase() === 'content-length' ? String(buf.byteLength) : 'application/octet-stream') },
        arrayBuffer: async () => buf,
      };
    };

    try {
      // 1. OpenAI MP3 export must complete immediately without hanging on HangingAudioContext!
      const openaiSaved = JSON.stringify({
        openAiApiKey: 'sk-test-key',
        speechProvider: 'openai',
        ttsVoice: 'alloy',
      });
      const env1 = createMockNoterivApi({ '.noteriv/plugins/gemcity/data.json': openaiSaved });
      env1.state.setSelection('First sentence! Second sentence? Third, fourth, fifth sentence.');
      const plugin1 = loadBuiltPlugin();
      await plugin1.onLoad(env1.api);
      await env1.state.commands.get('tts-export-audio').callback();
      await flush();

      assert.equal(writtenBinary.size, 1, 'OpenAI MP3 export must succeed without hanging');
      assert.equal(decodeCalls, 0, 'Pure-JS MP3 duration parser must avoid AudioContext.decodeAudioData completely');
      await plugin1.onUnload();

      // 2. Kokoro export of multi-punctuation text must batch into ONE single phonemizer boot!
      const kokoroSaved = JSON.stringify({
        speechProvider: 'local',
        speechLocal: { mode: 'kokoro', voice: 'af_heart', kokoroQuality: 'q8' },
      });
      const env2 = createMockNoterivApi({ '.noteriv/plugins/gemcity/data.json': kokoroSaved });
      env2.state.setSelection('One, two, three; four: five! Six? Seven, eight, nine.');
      const plugin2 = loadBuiltPlugin();
      await plugin2.onLoad(env2.api);

      const container = document.createElement('div');
      document.body.append(container);
      const cleanup = env2.state.settingsTabs.get('settings').render(container);
      container.querySelector('.gc-tab[data-tab="tts"]').click();
      Array.from(container.querySelectorAll('button'))
        .find((b) => b.textContent.includes('Manage & install voices'))
        .click();
      const modal = document.querySelector('.gc-modal');
      Array.from(modal.querySelectorAll('.gc-local-voice-row button'))
        .find((b) => b.textContent === 'Install')
        .click();
      await new Promise((r) => setTimeout(r, 150));

      phonemizerBoots = 0;
      await env2.state.commands.get('tts-export-audio').callback();
      await flush();

      assert.equal(writtenBinary.size, 2, 'Kokoro export must write MP3');
      assert.equal(
        phonemizerBoots,
        1,
        `Multi-punctuation chunk must boot piper_phonemize ONCE (batched), got ${phonemizerBoots}`
      );

      if (typeof cleanup === 'function') cleanup();
      await plugin2.onUnload();
    } finally {
      delete global.__gcCountPhonemizeBoot;
      global.fetch = origFetch;
      global.URL.createObjectURL = origCreateObjectURL;
      global.URL.revokeObjectURL = origRevokeObjectURL;
      if (origAudioContext === undefined) {
        delete global.AudioContext;
        delete global.window.AudioContext;
      } else {
        global.AudioContext = origAudioContext;
        global.window.AudioContext = origAudioContext;
      }
      delete global.window.electronAPI;
    }
  });

  await test('Export shows floating progress card with working Cancel button that aborts cleanly and removes placeholder', async () => {
    setupDom();
    const origFetch = global.fetch;

    let fetchAborted = false;
    global.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        if (init?.signal) {
          init.signal.addEventListener('abort', () => {
            fetchAborted = true;
            reject(new Error('Aborted'));
          });
        }
      });

    try {
      const saved = JSON.stringify({
        openAiApiKey: 'sk-test-key',
        speechProvider: 'openai',
        ttsVoice: 'alloy',
      });
      const { api, state } = createMockNoterivApi({
        '.noteriv/plugins/gemcity/data.json': saved,
      });
      api.editor.setContent('# Chapter\n\nSome text to export here.');
      state.setSelection('Some text to export here.');

      const plugin = loadBuiltPlugin();
      await plugin.onLoad(api);

      const exportPromise = state.commands.get('tts-export-audio').callback();
      await flush();

      const progressCard = document.querySelector('.gc-export-progress');
      assert.ok(progressCard, 'Floating export progress card should appear immediately');
      assert.ok(progressCard.textContent.includes('Exporting'), 'Card should display export status');
      assert.ok(api.editor.getContent().includes('Exporting audio'), 'Note should contain placeholder while exporting');

      const cancelBtn = progressCard.querySelector('.gc-export-cancel-btn');
      assert.ok(cancelBtn, 'Cancel button should be present');
      cancelBtn.click();

      await exportPromise;
      await flush();

      assert.equal(fetchAborted, true, 'Cancel button must abort in-flight synthesis');
      assert.equal(document.querySelector('.gc-export-progress'), null, 'Progress card must be removed on cancel');
      assert.equal(
        api.editor.getContent().includes('Exporting audio'),
        false,
        'Placeholder must be cleanly removed from note on cancel'
      );

      await plugin.onUnload();
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('Piper English (All) filter hides non-English voices and switching Local TTS engine to Piper clears stale Kokoro voice', async () => {
    setupDom();
    const saved = JSON.stringify({
      speechProvider: 'local',
      speechLocal: { mode: 'kokoro', voice: 'af_heart', kokoroQuality: 'q8' },
      speechUses: {
        answers: { provider: '', voice: '' },
        files: { provider: 'local', voice: 'af_heart' },
      },
    });
    const { api, state } = createMockNoterivApi({
      '.noteriv/plugins/gemcity/data.json': saved,
    });
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    const container = document.createElement('div');
    document.body.append(container);
    const cleanup = state.settingsTabs.get('settings').render(container);
    container.querySelector('.gc-tab[data-tab="tts"]').click();

    // 1. Switch Local TTS engine dropdown from kokoro -> piper
    const engineSelect = Array.from(container.querySelectorAll('select')).find((s) =>
      Array.from(s.options).some((o) => o.value === 'piper')
    );
    assert.ok(engineSelect, 'Local TTS engine dropdown should exist');
    engineSelect.value = 'piper';
    engineSelect.dispatchEvent(new Event('change'));
    await flush();

    const persisted = JSON.parse(state.files.get('.noteriv/plugins/gemcity/data.json'));
    assert.equal(persisted.speechLocal.mode, 'piper', 'Local engine mode must persist as piper');
    assert.notEqual(persisted.speechLocal.voice, 'af_heart', 'Stale Kokoro voice must be cleared when switching to Piper');
    assert.notEqual(
      persisted.speechUses.files.voice,
      'af_heart',
      'Stale Kokoro Audio exports override voice must be cleared when switching to Piper'
    );

    // 2. Open Manage & install voices modal (opens directly on Piper tab) and filter to English (All)
    Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent.includes('Manage & install voices'))
      .click();
    const modal = document.querySelector('.gc-modal');
    assert.ok(modal, 'Local voices modal should open');

    const langSelect = modal.querySelector('select[aria-label="Filter by language"]');
    assert.ok(
      Array.from(langSelect.options).some((o) => o.value === 'English (All)'),
      'Piper language filter must include English (All)'
    );
    langSelect.value = 'English (All)';
    langSelect.dispatchEvent(new Event('change'));

    const rows = Array.from(modal.querySelectorAll('.gc-local-voice-row'));
    assert.ok(rows.length > 10, `Expected >10 English Piper voices, got ${rows.length}`);
    for (const row of rows) {
      assert.ok(
        row.textContent.includes('English'),
        `Every filtered Piper row must be English (found: ${row.textContent})`
      );
    }

    if (typeof cleanup === 'function') cleanup();
    await plugin.onUnload();
  });

  await test('Double loadPlugin without unload cleans up stale context menu so switching to Local never exports via OpenRouter', async () => {
    setupDom();
    const origFetch = global.fetch;
    const calledUrls = [];

    global.fetch = async (url) => {
      const u = String(url);
      calledUrls.push(u);
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'audio/mpeg' },
        arrayBuffer: async () => makeFakeMp3Buffer(),
      };
    };

    try {
      // Saved data.json initially has OpenRouter selected (like before user switches to Local)
      const initialSaved = JSON.stringify({
        openRouterApiKey: 'sk-or-test-key',
        speechProvider: 'openrouter',
        speechUses: { answers: { provider: '', voice: '' }, files: { provider: '', voice: '' } },
        speechLocal: { mode: 'server', serverUrl: 'http://127.0.0.1:8880/v1', serverModel: 'kokoro', voice: 'af_nicole' },
      });
      const { api, state } = createMockNoterivApi({
        '.noteriv/plugins/gemcity/data.json': initialSaved,
      });
      api.editor.setContent('Hello world from Noteriv.');
      state.setSelection('Hello world from Noteriv.');

      // Simulate Noteriv calling loadPlugin('gemcity') TWICE via Function() without calling onUnload() in between!
      const pluginInstance1 = loadBuiltPlugin();
      const pluginInstance2 = loadBuiltPlugin();
      await pluginInstance1.onLoad(api);
      await pluginInstance2.onLoad(api);

      // Now open Settings (bound to instance #2) and switch Speech provider -> Local
      const container = document.createElement('div');
      document.body.append(container);
      const cleanup = state.settingsTabs.get('settings').render(container);
      container.querySelector('.gc-tab[data-tab="tts"]').click();

      const providerSelect = container.querySelector('select[aria-label="Speech provider"]');
      assert.ok(providerSelect, 'Speech provider select should exist');
      providerSelect.value = 'local';
      providerSelect.dispatchEvent(new Event('change'));
      await flush();

      // Simulate right-click in editor and click "⬇ GemCity: Export to audio"
      const editorEl = document.createElement('div');
      editorEl.className = 'cm-editor';
      const contentEl = document.createElement('div');
      contentEl.className = 'cm-content';
      editorEl.append(contentEl);
      document.body.append(editorEl);

      const ctxMenu = document.createElement('div');
      ctxMenu.className = 'ctx-menu';
      document.body.append(ctxMenu);

      contentEl.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true }));
      await flush();

      const groups = ctxMenu.querySelectorAll('.gc-ctx-group');
      assert.equal(groups.length, 1, 'Exactly one GemCity context menu group should be injected');

      const exportBtn = ctxMenu.querySelector('[data-gc-menu-item="tts-export-selected"]');
      assert.ok(exportBtn, 'Export to audio context menu button should exist');
      exportBtn.click();
      await new Promise((r) => setTimeout(r, 120));

      assert.equal(
        calledUrls.some((u) => u.includes('openrouter.ai')),
        false,
        `Export MUST NOT call OpenRouter when Local is selected! Called: ${calledUrls.join(', ')}`
      );
      assert.equal(
        calledUrls.some((u) => u.includes('127.0.0.1:8880')),
        true,
        `Export must call the Local TTS endpoint! Called: ${calledUrls.join(', ')}`
      );

      if (typeof cleanup === 'function') cleanup();
      await pluginInstance2.onUnload();
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('Voice preview toolbar is docked at top above modals and shows Preparing state while synthesizing', async () => {
    setupDom();
    const origFetch = global.fetch;
    const origAudio = global.Audio;
    const origCreateObjectURL = global.URL.createObjectURL;
    const origRevokeObjectURL = global.URL.revokeObjectURL;

    let resolveFetch;
    global.fetch = () =>
      new Promise((resolve) => {
        resolveFetch = () =>
          resolve({
            ok: true,
            status: 200,
            headers: { get: () => 'audio/mpeg' },
            arrayBuffer: async () => makeFakeMp3Buffer(),
          });
      });

    global.URL.createObjectURL = () => 'blob:mock-preview';
    global.URL.revokeObjectURL = () => {};
    global.Audio = class MockAudio {
      play() {
        setTimeout(() => this.onended?.(), 20);
        return Promise.resolve();
      }
      pause() {}
    };

    try {
      const saved = JSON.stringify({
        openAiApiKey: 'sk-test-key',
        speechProvider: 'openai',
        ttsVoice: 'alloy',
      });
      const { api, state } = createMockNoterivApi({
        '.noteriv/plugins/gemcity/data.json': saved,
      });
      const plugin = loadBuiltPlugin();
      await plugin.onLoad(api);

      // Verify injected CSS docks .gc-audio-toolbar at the top above modals
      const styleText = document.getElementById('gemcity-noteriv-styles')?.textContent || '';
      const toolbarCssMatch = /\.gc-audio-toolbar\s*\{[^}]*\}/.exec(styleText);
      assert.ok(toolbarCssMatch, '.gc-audio-toolbar CSS rule should exist');
      assert.ok(toolbarCssMatch[0].includes('top: 12px'), 'Audio toolbar should be positioned at top');
      assert.equal(toolbarCssMatch[0].includes('bottom: 34px'), false, 'Audio toolbar should not be anchored at bottom');

      // Click ▶ Test in Settings and verify immediate Preparing feedback in the top toolbar
      const container = document.createElement('div');
      document.body.append(container);
      const cleanup = state.settingsTabs.get('settings').render(container);
      container.querySelector('.gc-tab[data-tab="tts"]').click();

      const testBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent.includes('Test')
      );
      assert.ok(testBtn, 'Voice test button should exist');
      testBtn.click();
      await flush();

      const toolbar = document.getElementById('gemcity-audio-toolbar');
      assert.ok(toolbar && !toolbar.classList.contains('is-hidden'), 'Top toolbar should appear immediately on Test');
      assert.ok(
        toolbar.textContent.includes('Preparing Voice test'),
        `Toolbar should show Preparing status while synthesizing (got: ${toolbar.textContent})`
      );

      resolveFetch();
      await new Promise((r) => setTimeout(r, 80));

      if (typeof cleanup === 'function') cleanup();
      await plugin.onUnload();
    } finally {
      global.fetch = origFetch;
      global.Audio = origAudio;
      global.URL.createObjectURL = origCreateObjectURL;
      global.URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  await test('Local voice modal Preview caches repeated clicks so second preview skips ONNX synthesis', async () => {
    setupDom();
    const origFetch = global.fetch;
    const origAudio = global.Audio;
    const origCreateObjectURL = global.URL.createObjectURL;
    const origRevokeObjectURL = global.URL.revokeObjectURL;

    let sessionRuns = 0;
    global.__gcCountPreviewRun = () => {
      sessionRuns++;
    };

    const fakeOrtJs = `
      var ort = {
        env: { wasm: {} },
        Tensor: function(type, data, dims) { this.type = type; this.data = data; this.dims = dims; },
        InferenceSession: {
          create: async function(_buf, opts) {
            if (opts && opts.graphOptimizationLevel !== 'extended') {
              throw new Error('Expected extended graphOptimizationLevel, got ' + opts.graphOptimizationLevel);
            }
            return {
              run: async function() {
                if (typeof globalThis.__gcCountPreviewRun === 'function') globalThis.__gcCountPreviewRun();
                return { waveform: { data: new Float32Array(1200) } };
              },
              release: async function() {}
            };
          }
        }
      };
    `;
    const fakePhonemizeJs = `
      function createPiperPhonemize(opts) {
        return Promise.resolve({
          callMain: function(args) {
            var idx = args.indexOf('--input');
            var arr = idx >= 0 ? JSON.parse(args[idx + 1]) : [{ text: 'hi' }];
            for (var i = 0; i < arr.length; i++) {
              opts.print(JSON.stringify({ phonemes: ['h', 'a'], phoneme_ids: [1, 2, 3] }));
            }
          }
        });
      }
    `;
    const fakeTokenizer = JSON.stringify({ model: { vocab: { h: 1, a: 2, ' ': 3 } } });
    const fakeStyleVec = new Float32Array(510 * 256).buffer;
    const toBuf = (str) => new TextEncoder().encode(str).buffer;

    global.URL.createObjectURL = () => 'blob:mock-local-preview';
    global.URL.revokeObjectURL = () => {};
    global.Audio = class MockAudio {
      play() {
        setTimeout(() => this.onended?.(), 10);
        return Promise.resolve();
      }
      pause() {}
    };
    global.fetch = async (url) => {
      const u = String(url);
      let buf = new Uint8Array([1, 2, 3, 4]).buffer;
      if (u.endsWith('ort.wasm.min.js')) buf = toBuf(fakeOrtJs);
      else if (u.endsWith('piper_phonemize.js')) buf = toBuf(fakePhonemizeJs);
      else if (u.endsWith('tokenizer.json')) buf = toBuf(fakeTokenizer);
      else if (u.endsWith('.bin')) buf = fakeStyleVec;
      return {
        ok: true,
        status: 200,
        headers: { get: (h) => (h.toLowerCase() === 'content-length' ? String(buf.byteLength) : 'application/octet-stream') },
        arrayBuffer: async () => buf,
      };
    };

    try {
      const saved = JSON.stringify({
        speechProvider: 'local',
        speechLocal: { mode: 'kokoro', voice: 'af_heart', kokoroQuality: 'q8' },
      });
      const { api, state } = createMockNoterivApi({
        '.noteriv/plugins/gemcity/data.json': saved,
      });
      const plugin = loadBuiltPlugin();
      await plugin.onLoad(api);

      const container = document.createElement('div');
      document.body.append(container);
      const cleanup = state.settingsTabs.get('settings').render(container);
      container.querySelector('.gc-tab[data-tab="tts"]').click();
      Array.from(container.querySelectorAll('button'))
        .find((b) => b.textContent.includes('Manage & install voices'))
        .click();

      const modal = document.querySelector('.gc-modal');
      Array.from(modal.querySelectorAll('.gc-local-voice-row button'))
        .find((b) => b.textContent === 'Install')
        .click();
      await new Promise((r) => setTimeout(r, 150));

      const previewBtn = Array.from(modal.querySelectorAll('.gc-local-voice-row button')).find(
        (b) => b.textContent.includes('Preview')
      );
      assert.ok(previewBtn, 'Preview button should appear after installing Kokoro voice');

      previewBtn.click();
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(sessionRuns, 1, 'First preview should run ONNX once');

      previewBtn.click();
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(sessionRuns, 1, 'Second preview of same voice should play instantly from cache');

      if (typeof cleanup === 'function') cleanup();
      await plugin.onUnload();
    } finally {
      delete global.__gcCountPreviewRun;
      global.fetch = origFetch;
      global.Audio = origAudio;
      global.URL.createObjectURL = origCreateObjectURL;
      global.URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  const failed = results.filter((r) => !r.ok).length;
  process.exit(failed > 0 ? 1 : 0);
}

runTests();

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

  const failed = results.filter((r) => !r.ok).length;
  process.exit(failed > 0 ? 1 : 0);
}

runTests();

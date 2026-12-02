'use strict';

const assert = require('node:assert/strict');
const { setupDom, createMockNoterivApi, loadBuiltPlugin } = require('./support/mock-noteriv.cjs');

const flush = () => new Promise((r) => setTimeout(r, 40));

// Minimal valid ID3v2.3 tagged MP3 header (TIT2="Chapter 1", TALB="My Book", TPE1="Jane Doe", TCOM="Alba")
function buildTestTaggedMp3Base64() {
  const utf16 = (str) => {
    const out = [0xff, 0xfe];
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      out.push(c & 0xff, c >> 8);
    }
    return out;
  };
  const frame = (id, text) => {
    const payload = [1, ...utf16(text)];
    const len = payload.length;
    return [
      ...Array.from(id, (c) => c.charCodeAt(0)),
      (len >> 24) & 0xff,
      (len >> 16) & 0xff,
      (len >> 8) & 0xff,
      len & 0xff,
      0,
      0,
      ...payload,
    ];
  };
  const body = [
    ...frame('TIT2', 'Chapter 1'),
    ...frame('TALB', 'My Book'),
    ...frame('TPE1', 'Jane Doe'),
    ...frame('TCOM', 'Alba'),
  ];
  const n = body.length;
  const header = [
    0x49, 0x44, 0x33, 3, 0, 0,
    (n >> 21) & 0x7f,
    (n >> 14) & 0x7f,
    (n >> 7) & 0x7f,
    n & 0x7f,
  ];
  const bytes = Uint8Array.from([...header, ...body, 0xff, 0xfb, 0x90, 0x00]);
  return `data:audio/mpeg;base64,${Buffer.from(bytes).toString('base64')}`;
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

  await test('gemplayer displays ID3 tags, .gems.json details, transcript toggle, speed & gain controls', async () => {
    setupDom();
    const timings = {
      version: 1,
      voice: 'af_heart',
      voiceName: 'Heart',
      service: 'OpenRouter',
      model: 'hexgrad/kokoro-82m',
      modelLabel: 'hexgrad: Kokoro 82M',
      speed: 1.25,
      chunks: [
        { text: 'First sentence.', startTime: 0, duration: 2.5 },
        { text: 'Second sentence.', startTime: 2.5, duration: 3.0 },
      ],
      totalDuration: 5.5,
    };

    const { api, state } = createMockNoterivApi({
      'GemCity/Audio/chapter1.mp3': buildTestTaggedMp3Base64(),
      'GemCity/Audio/chapter1.gems.json': JSON.stringify(timings),
    });

    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    const el = document.createElement('div');
    document.body.append(el);
    const cleanup = state.codeBlockProcessors.get('gemplayer')('path: GemCity/Audio/chapter1.mp3', el, {
      source: 'path: GemCity/Audio/chapter1.mp3',
      language: 'gemplayer',
      sourcePath: 'Book.md',
    });

    await flush();

    assert.ok(el.classList.contains('gc-player'));
    assert.ok(el.textContent.includes('My Book · Chapter 1 · Jane Doe'), 'ID3 tags should render in details');
    assert.ok(el.textContent.includes('Read by Heart · OpenRouter · hexgrad: Kokoro 82M · 1.25×'), 'Speech details should render');

    // Transcript starts hidden, toggles visible on click
    const transcriptBtn = el.querySelector('.gc-player-transcript-btn');
    const transcript = el.querySelector('.gc-player-transcript');
    assert.equal(transcriptBtn.disabled, false);
    assert.ok(transcript.classList.contains('is-hidden'));
    transcriptBtn.click();
    assert.equal(transcript.classList.contains('is-hidden'), false);
    assert.equal(transcript.querySelectorAll('.gc-player-chunk').length, 2);

    // Custom speed popover changes speed cleanly without native <select>
    const speedBtn = el.querySelector('.gc-player-speed-btn');
    assert.ok(speedBtn.textContent.includes('1.0x'));
    speedBtn.click();
    const speed125 = el.querySelector('.gc-player-speed-option[data-speed="1.25"]');
    assert.ok(speed125, '1.25x speed option should exist');
    speed125.click();
    assert.ok(speedBtn.textContent.includes('1.25x'), 'Speed button should update to 1.25x');
    assert.equal(speedBtn.dataset.currentSpeed, '1.25');

    const gainSlider = el.querySelector('.gc-player-gain-slider');
    assert.equal(gainSlider.min, '50');
    assert.equal(gainSlider.max, '300');
    gainSlider.value = '220';
    gainSlider.dispatchEvent(new Event('input'));
    assert.equal(el.querySelector('.gc-player-gain-value').textContent, '220%');

    if (typeof cleanup === 'function') cleanup();
    await plugin.onUnload();
  });

  await test('native Noteriv <audio class="md-embed-audio-player"> is hidden (not removed) and restored on unload', async () => {
    setupDom();
    const { api } = createMockNoterivApi({
      'GemCity/Audio/voice.mp3': buildTestTaggedMp3Base64(),
    });
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    const wrapper = document.createElement('div');
    const audio = document.createElement('audio');
    audio.className = 'md-embed-media md-embed-audio-player';
    audio.setAttribute('data-local-media', '/mock-vault/GemCity/Audio/voice.mp3');
    audio.setAttribute('title', 'voice.mp3');
    wrapper.append(audio);
    document.body.append(wrapper);

    await new Promise((r) => setTimeout(r, 120));

    assert.ok(wrapper.querySelector('.gc-player'), 'GemPlayer should be mounted as sibling');
    assert.equal(wrapper.querySelectorAll('.gc-player-embed-host').length, 1, 'Should mount exactly once');
    assert.ok(audio.classList.contains('gc-hidden-native-audio'), 'Native audio should be hidden, not removed');

    // Clicking inside GemPlayer must NOT bubble to parent editor (which collapses Live Preview widgets)
    let bubbled = 0;
    wrapper.addEventListener('mousedown', () => { bubbled++; });
    wrapper.addEventListener('click', () => { bubbled++; });
    const playBtn = wrapper.querySelector('.gc-player-play-btn');
    playBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    playBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    assert.equal(bubbled, 0, 'Mouse/click events inside GemPlayer must not bubble to CodeMirror');

    await plugin.onUnload();

    assert.equal(wrapper.querySelector('.gc-player-embed-host'), null, 'Sibling host should be removed on unload');
    assert.equal(audio.classList.contains('gc-hidden-native-audio'), false, 'Native audio should be visible again');
  });

  await test('file-delete event marks active GemPlayer as deleted immediately', async () => {
    setupDom();
    const { api, state } = createMockNoterivApi({
      'GemCity/Audio/temp.mp3': buildTestTaggedMp3Base64(),
    });
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    const el = document.createElement('div');
    document.body.append(el);
    state.codeBlockProcessors.get('gemplayer')('GemCity/Audio/temp.mp3', el, {
      source: 'GemCity/Audio/temp.mp3',
      language: 'gemplayer',
      sourcePath: 'Note.md',
    });

    await flush();
    assert.ok(el.classList.contains('gc-player'));

    api.events.emit('file-delete', 'GemCity/Audio/temp.mp3');

    assert.ok(el.querySelector('.gc-player-deleted'), 'Should show deleted banner immediately');
    assert.ok(el.textContent.includes('temp.mp3 was deleted.'));

    await plugin.onUnload();
  });

  await test('startup creates GemCity/Chats, GemCity/Audio, GemCity/Prompts and Download uses Save As + WebDAV fallback', async () => {
    setupDom();
    const createdDirs = [];
    const writtenBinary = [];
    let dialogDefaultPath = null;

    global.window.electronAPI = {
      createDir: async (dirPath) => {
        createdDirs.push(dirPath);
        return true;
      },
      saveFileDialog: async (defaultPath) => {
        dialogDefaultPath = defaultPath;
        return '/run/user/1000/gvfs/dav/my-exported-copy.mp3';
      },
      // Simulate WebDAV/GVFS where fs::copy returns false
      copyFile: async () => false,
      writeBinaryFile: async (filePath, base64) => {
        writtenBinary.push({ filePath, base64 });
        return true;
      },
    };

    const { api, state } = createMockNoterivApi({
      'GemCity/Audio/clip.mp3': buildTestTaggedMp3Base64(),
    });
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    assert.ok(createdDirs.includes('/mock-vault/GemCity/Chats'), 'Should create GemCity/Chats');
    assert.ok(createdDirs.includes('/mock-vault/GemCity/Audio'), 'Should create GemCity/Audio');
    assert.ok(createdDirs.includes('/mock-vault/GemCity/Prompts'), 'Should create GemCity/Prompts');

    const el = document.createElement('div');
    document.body.append(el);
    state.codeBlockProcessors.get('gemplayer')('GemCity/Audio/clip.mp3', el, {
      source: 'GemCity/Audio/clip.mp3',
      language: 'gemplayer',
      sourcePath: 'Note.md',
    });
    await flush();

    const dlBtn = el.querySelector('button[aria-label="Save copy as…"]');
    assert.ok(dlBtn, 'Save copy as button should exist');
    dlBtn.click();
    await flush();

    assert.equal(dialogDefaultPath, 'clip.mp3');
    assert.equal(writtenBinary.length, 1, 'Should fall back to writeBinaryFile when copyFile returns false');
    assert.equal(writtenBinary[0].filePath, '/run/user/1000/gvfs/dav/my-exported-copy.mp3');
    assert.ok(writtenBinary[0].base64.length > 0);

    delete global.window.electronAPI;
    await plugin.onUnload();
  });

  const failed = results.filter((r) => !r.ok).length;
  process.exit(failed > 0 ? 1 : 0);
}

runTests();

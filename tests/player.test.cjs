'use strict';

const assert = require('node:assert/strict');
const { setupDom, createMockNoterivApi, loadBuiltPlugin } = require('./support/mock-noteriv.cjs');

const flush = () => new Promise((r) => setTimeout(r, 45));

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

  await test('gemplayer displays ID3 tags, splits long chunks for follow-along, and portals speed/gain popovers onto body', async () => {
    setupDom();
    const longChunk =
      'First sentence of the audiobook chapter. Second sentence continues the scene clearly! Third sentence wraps up the opening paragraph with plenty of detail.';
    const timings = {
      version: 1,
      voice: 'af_heart',
      voiceName: 'Heart',
      service: 'OpenRouter',
      model: 'hexgrad/kokoro-82m',
      modelLabel: 'hexgrad: Kokoro 82M',
      speed: 1.25,
      chunks: [{ text: longChunk, startTime: 0, duration: 15.0 }],
      totalDuration: 15.0,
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
    assert.ok(el.classList.contains('md-img-wrapper'), 'Must carry md-img-wrapper so Noteriv Live Preview ignores clicks');
    assert.ok(el.textContent.includes('My Book · Chapter 1 · Jane Doe'));
    assert.ok(el.textContent.includes('Read by Heart · OpenRouter · hexgrad: Kokoro 82M · 1.25×'));

    // Long chunk subdivided into 3 sentence segments so only 1 highlights at t=0
    const transcriptBtn = el.querySelector('.gc-player-transcript-btn');
    const transcript = el.querySelector('.gc-player-transcript');
    transcriptBtn.click();
    assert.equal(transcript.classList.contains('is-hidden'), false);
    const chunks = transcript.querySelectorAll('.gc-player-chunk');
    assert.equal(chunks.length, 3, 'Long chunk should be subdivided into 3 follow-along sentences');
    assert.equal(transcript.querySelectorAll('.gc-player-chunk.is-active').length, 1, 'Only 1 active segment should highlight at a time');

    // Speed menu portals onto document.body so it stays on top of everything
    const speedBtn = el.querySelector('.gc-player-speed-btn');
    speedBtn.click();
    const portalSpeed = document.body.querySelector('.gc-portal-speed');
    assert.ok(portalSpeed, 'Speed menu should portal onto document.body');
    const speed125 = portalSpeed.querySelector('.gc-player-speed-option[data-speed="1.25"]');
    speed125.click();
    assert.ok(speedBtn.textContent.includes('1.25x'));
    assert.equal(speedBtn.dataset.currentSpeed, '1.25');
    assert.equal(document.body.querySelector('.gc-portal-speed'), null, 'Speed portal closes after selection');

    // Gain popover portals onto document.body
    const gainBtn = el.querySelector('.gc-player-gain-btn');
    gainBtn.click();
    const portalGain = document.body.querySelector('.gc-portal-gain');
    assert.ok(portalGain, 'Gain popover should portal onto document.body');
    const slider = portalGain.querySelector('.gc-player-gain-slider');
    slider.value = '220';
    slider.dispatchEvent(new Event('input'));
    assert.equal(portalGain.querySelector('.gc-player-gain-value').textContent, '220%');

    if (typeof cleanup === 'function') cleanup();
    await plugin.onUnload();
  });

  await test('native audio embed uses md-img-wrapper, blocks all clicks/focus from CodeMirror, and restores on unload', async () => {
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

    const host = wrapper.querySelector('.gc-player-embed-host');
    assert.ok(host, 'GemPlayer host should be mounted');
    assert.ok(host.classList.contains('md-img-wrapper'), 'Host must carry md-img-wrapper');

    let bubbled = 0;
    wrapper.addEventListener('mousedown', () => { bubbled++; });
    wrapper.addEventListener('click', () => { bubbled++; });
    // Click on non-button filename area
    const titleEl = host.querySelector('.gc-player-filename');
    const mousedownEvt = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    titleEl.dispatchEvent(mousedownEvt);
    titleEl.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    assert.equal(bubbled, 0, 'Clicks on non-button player areas must not bubble to CodeMirror');
    assert.equal(mousedownEvt.defaultPrevented, true, 'Non-control mousedown must preventDefault so caret does not enter CodeMirror');

    await plugin.onUnload();
    assert.equal(wrapper.querySelector('.gc-player-embed-host'), null);
    assert.equal(audio.classList.contains('gc-hidden-native-audio'), false);
  });

  await test('Delete button uses OS trashSystem, trashes .gems.json, and removes embed line from note (Ctrl+Z undoable)', async () => {
    setupDom();
    const trashed = [];
    global.window.electronAPI = {
      trashSystem: async (absPath) => {
        trashed.push(absPath);
      },
    };

    const { api, state } = createMockNoterivApi({
      'GemCity/Audio/clip.mp3': buildTestTaggedMp3Base64(),
      'GemCity/Audio/clip.gems.json': JSON.stringify({ version: 1, voice: 'a', model: 'm', chunks: [], totalDuration: 1 }),
    });
    api.editor.setContent('# Story\n\n![[GemCity/Audio/clip.mp3]]\n\nFirst paragraph.');

    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    const el = document.createElement('div');
    document.body.append(el);
    state.codeBlockProcessors.get('gemplayer')('GemCity/Audio/clip.mp3', el, {
      source: 'GemCity/Audio/clip.mp3',
      language: 'gemplayer',
      sourcePath: 'Story.md',
    });
    await flush();

    // Click Delete -> click Move to Trash in confirm modal
    el.querySelector('.gc-player-delete-btn').click();
    await flush();
    const confirmBtn = document.querySelector('.gc-modal .gc-btn-danger');
    assert.ok(confirmBtn, 'Delete confirmation modal should open');
    confirmBtn.click();
    await flush();

    assert.ok(trashed.includes('/mock-vault/GemCity/Audio/clip.mp3'), 'MP3 must go to OS Trash via trashSystem');
    assert.ok(trashed.includes('/mock-vault/GemCity/Audio/clip.gems.json'), '.gems.json must go to OS Trash too');
    assert.equal(
      api.editor.getContent(),
      '# Story\n\nFirst paragraph.',
      'Embed line and extra blank line should be removed cleanly from the note'
    );

    delete global.window.electronAPI;
    await plugin.onUnload();
  });

  await test('Rename modal provides Browse folder picker defaulting to GemCity/Audio', async () => {
    setupDom();
    let openDialogOpts = null;
    const renamed = [];
    global.window.electronAPI = {
      listVaultFiles: async () => ['GemCity/Audio/clip.mp3', 'Books/Chapter1.md'],
      showOpenDialog: async (opts) => {
        openDialogOpts = opts;
        return { canceled: false, filePaths: ['/mock-vault/Books'] };
      },
      renameUpdatingLinks: async (_vp, oldP, newP) => {
        renamed.push({ oldP, newP });
        return true;
      },
    };

    const { api, state } = createMockNoterivApi({
      'GemCity/Audio/clip.mp3': buildTestTaggedMp3Base64(),
    });
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    const el = document.createElement('div');
    document.body.append(el);
    state.codeBlockProcessors.get('gemplayer')('GemCity/Audio/clip.mp3', el, {
      source: 'GemCity/Audio/clip.mp3',
      language: 'gemplayer',
      sourcePath: 'Note.md',
    });
    await flush();

    el.querySelector('button[aria-label="Rename or move"]').click();
    await flush();

    const browseBtn = Array.from(document.querySelectorAll('.gc-modal button')).find(
      (b) => b.textContent === 'Browse…'
    );
    assert.ok(browseBtn, 'Rename modal must include Browse… folder picker button');
    browseBtn.click();
    await flush();

    assert.equal(openDialogOpts.defaultPath, '/mock-vault/GemCity/Audio');
    const folderInput = document.querySelector('.gc-modal input[aria-label="Vault folder"]');
    assert.equal(folderInput.value, 'Books');

    const saveBtn = document.querySelector('.gc-modal .gc-btn-primary');
    saveBtn.click();
    await flush();

    assert.equal(renamed.length, 1);
    assert.equal(renamed[0].newP, '/mock-vault/Books/clip.mp3');

    delete global.window.electronAPI;
    await plugin.onUnload();
  });

  await test('external deletion via Noteriv onVaultChanged marks player as deleted immediately', async () => {
    setupDom();
    let vaultChangeCb = null;
    global.window.electronAPI = {
      onVaultChanged: (cb) => {
        vaultChangeCb = cb;
        return () => { vaultChangeCb = null; };
      },
    };

    const { api, state } = createMockNoterivApi({
      'GemCity/Audio/ext.mp3': buildTestTaggedMp3Base64(),
    });
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    const el = document.createElement('div');
    document.body.append(el);
    state.codeBlockProcessors.get('gemplayer')('GemCity/Audio/ext.mp3', el, {
      source: 'GemCity/Audio/ext.mp3',
      language: 'gemplayer',
      sourcePath: 'Note.md',
    });
    await flush();
    assert.ok(el.classList.contains('gc-player'));

    // Simulate user deleting the MP3 from Noteriv's left sidebar file picker
    state.files.delete('GemCity/Audio/ext.mp3');
    vaultChangeCb('/mock-vault/GemCity/Audio/ext.mp3');
    await flush();

    assert.ok(el.querySelector('.gc-player-deleted'), 'Player should immediately show deleted notice');
    assert.ok(el.textContent.includes('ext.mp3 was deleted.'));

    delete global.window.electronAPI;
    await plugin.onUnload();
  });

  await test('startup creates GemCity folders and Download uses Save As + WebDAV fallback', async () => {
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

    assert.ok(createdDirs.includes('/mock-vault/GemCity/Chats'));
    assert.ok(createdDirs.includes('/mock-vault/GemCity/Audio'));
    assert.ok(createdDirs.includes('/mock-vault/GemCity/Prompts'));

    const el = document.createElement('div');
    document.body.append(el);
    state.codeBlockProcessors.get('gemplayer')('GemCity/Audio/clip.mp3', el, {
      source: 'GemCity/Audio/clip.mp3',
      language: 'gemplayer',
      sourcePath: 'Note.md',
    });
    await flush();

    el.querySelector('button[aria-label="Save copy as…"]').click();
    await flush();

    assert.equal(dialogDefaultPath, 'clip.mp3');
    assert.equal(writtenBinary.length, 1);
    assert.equal(writtenBinary[0].filePath, '/run/user/1000/gvfs/dav/my-exported-copy.mp3');

    delete global.window.electronAPI;
    await plugin.onUnload();
  });

  await test('Play -> Pause -> Play resumes cleanly without stopping itself or resetting currentTime', async () => {
    setupDom();
    const { api, state } = createMockNoterivApi({
      'GemCity/Audio/resume.mp3': buildTestTaggedMp3Base64(),
    });
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    const el = document.createElement('div');
    document.body.append(el);
    state.codeBlockProcessors.get('gemplayer')('GemCity/Audio/resume.mp3', el, {
      source: 'GemCity/Audio/resume.mp3',
      language: 'gemplayer',
      sourcePath: 'Note.md',
    });
    await flush();

    const audio = document.querySelector('#gemcity-audio-sink audio');
    assert.ok(audio, 'Audio element should be mounted inside #gemcity-audio-sink');

    // Simulate real HTMLMediaElement play/pause state machine in jsdom
    let isPaused = true;
    let time = 0;
    Object.defineProperty(audio, 'paused', { get: () => isPaused, configurable: true });
    Object.defineProperty(audio, 'currentTime', {
      get: () => time,
      set: (v) => { time = v; },
      configurable: true,
    });
    audio.play = () => {
      isPaused = false;
      audio.dispatchEvent(new Event('play'));
      return Promise.resolve();
    };
    audio.pause = () => {
      isPaused = true;
      audio.dispatchEvent(new Event('pause'));
    };

    const playBtn = el.querySelector('.gc-player-play-btn');

    // 1. First Play
    playBtn.click();
    assert.equal(isPaused, false, 'First click should play');
    assert.equal(playBtn.textContent, '⏸');

    // Advance playback position
    time = 12.5;

    // 2. Pause
    playBtn.click();
    assert.equal(isPaused, true, 'Second click should pause');
    assert.equal(time, 12.5, 'Pause must preserve currentTime');
    assert.equal(playBtn.textContent, '▶');

    // 3. Play again (resume) — MUST NOT stop itself or reset currentTime to 0!
    playBtn.click();
    assert.equal(isPaused, false, 'Third click (resume) MUST stay playing and never stop itself');
    assert.equal(time, 12.5, 'Resume must keep currentTime at 12.5s (not reset to 0)');
    assert.equal(playBtn.textContent, '⏸');

    // 4. Switch speed to 1.25x while playing — MUST stay playing without pausing and apply 1.25x!
    const speedBtn = el.querySelector('.gc-player-speed-btn');
    speedBtn.click();
    const opt125 = document.body.querySelector('.gc-portal-speed .gc-player-speed-option[data-speed="1.25"]');
    opt125.click();
    assert.equal(isPaused, false, 'Changing speed while playing must NOT pause or stop audio');
    assert.equal(audio.playbackRate, 1.25, 'Audio playbackRate must be updated to 1.25');
    assert.equal(time, 12.5, 'Changing speed must not reset or jump currentTime');

    await plugin.onUnload();
    assert.equal(document.getElementById('gemcity-audio-sink'), null, 'Audio sink cleaned up on unload');
  });

  await test('CodeMirror keystroke widget rebuilds synchronously recycle the exact same GemPlayer card with zero flash', async () => {
    setupDom();
    const { api } = createMockNoterivApi({
      'GemCity/Audio/typing.mp3': buildTestTaggedMp3Base64(),
    });
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    assert.ok(document.body.classList.contains('gc-player-enabled'), 'body.gc-player-enabled suppresses native audio flash via CSS');

    const lineEl = document.createElement('div');
    lineEl.className = 'cm-line';
    document.body.append(lineEl);

    const makeNoterivEmbed = () => {
      const span = document.createElement('span');
      span.className = 'md-embed-wrapper md-embed-audio';
      const audio = document.createElement('audio');
      audio.className = 'md-embed-media md-embed-audio-player';
      audio.setAttribute('data-local-media', '/mock-vault/GemCity/Audio/typing.mp3');
      audio.setAttribute('title', 'typing.mp3');
      span.append(audio);
      return span;
    };

    // Initial render
    lineEl.replaceChildren(makeNoterivEmbed());
    await flush();

    const originalHost = lineEl.querySelector('.gc-player-embed-host');
    const originalAudio = document.querySelector('#gemcity-audio-sink audio');
    assert.ok(originalHost, 'Initial GemPlayer host should mount');
    assert.ok(originalAudio, 'Audio element should be in body sink');

    // Simulate 5 rapid keystrokes where CodeMirror destroys and replaces the embed span each time
    for (let k = 0; k < 5; k++) {
      lineEl.replaceChildren(makeNoterivEmbed());
      // Wait only a single microtask (MutationObserver callback — before paint, no setTimeout!)
      await Promise.resolve();
      await Promise.resolve();

      const currentHost = lineEl.querySelector('.gc-player-embed-host');
      assert.equal(currentHost, originalHost, `Keystroke ${k + 1}: must synchronously recycle exact same GemPlayer host (zero flash!)`);
      assert.equal(document.querySelectorAll('#gemcity-audio-sink audio').length, 1, 'Must never spawn duplicate audio elements');
      assert.equal(document.querySelector('#gemcity-audio-sink audio'), originalAudio, 'Audio element must remain untouched in sink');
    }

    await plugin.onUnload();
    assert.equal(document.body.classList.contains('gc-player-enabled'), false, 'body.gc-player-enabled removed on unload');
  });

  await test('Moving cursor onto ![[...mp3]] line keeps exact live GemPlayer visible above cursor at bottom edge and recycles back seamlessly', async () => {
    setupDom();
    const { api } = createMockNoterivApi();
    const mp3Bytes = Uint8Array.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    global.window.electronAPI = {
      createDir: async () => true,
      readBinaryFile: async () => Buffer.from(mp3Bytes).toString('base64'),
    };
    const origCreateObjectURL = global.URL.createObjectURL;
    global.URL.createObjectURL = () => 'blob:mock-cursor-persist';

    try {
      const plugin = loadBuiltPlugin();
      await plugin.onLoad(api);

      const editor = document.createElement('div');
      editor.className = 'cm-editor';
      const scroller = document.createElement('div');
      scroller.className = 'cm-scroller';
      const content = document.createElement('div');
      content.className = 'cm-content';
      const lineEl = document.createElement('div');
      lineEl.className = 'cm-line';
      content.append(lineEl);
      scroller.append(content);
      editor.append(scroller);
      document.body.append(editor);

      const makeEmbed = () => {
        const span = document.createElement('span');
        span.className = 'md-embed-wrapper md-embed-audio';
        const audio = document.createElement('audio');
        audio.className = 'md-embed-media md-embed-audio-player';
        audio.setAttribute('data-local-media', '/mock-vault/GemCity/Audio/chapter.mp3');
        span.append(audio);
        return span;
      };

      // 1. Render audio embed normally
      lineEl.replaceChildren(makeEmbed());
      await flush();

      const originalHost = lineEl.querySelector('.gc-player-embed-host');
      assert.ok(originalHost, 'Initial GemPlayer host should mount');

      // 2. Simulate cursor moving UP onto the audio embed line -> Noteriv replaces widget with raw markdown text
      lineEl.replaceChildren(document.createTextNode('![[GemCity/Audio/chapter.mp3]]'));
      await Promise.resolve();
      await Promise.resolve();

      const overlaySlot = scroller.querySelector('.gc-player-overlay-layer .gc-player-overlay-slot');
      assert.ok(overlaySlot, 'Overlay slot must appear on .cm-scroller when cursor enters embed line');
      assert.equal(
        overlaySlot.querySelector('.gc-player-embed-host'),
        originalHost,
        'Exact same live GemPlayer host must move into overlay without disappearing'
      );
      assert.ok(
        lineEl.classList.contains('gc-active-audio-line'),
        'Active audio line must reserve top space so cursor sits cleanly at bottom of player'
      );

      // 3. Simulate cursor moving OFF the line -> Noteriv restores audio widget
      lineEl.replaceChildren(makeEmbed());
      await Promise.resolve();
      await Promise.resolve();

      assert.equal(
        lineEl.querySelector('.gc-player-embed-host'),
        originalHost,
        'Exact same live GemPlayer host must snap back into widget when cursor leaves'
      );
      assert.equal(lineEl.classList.contains('gc-active-audio-line'), false, 'Active line class cleared');
      assert.equal(scroller.querySelector('.gc-player-overlay-slot'), null, 'Overlay slot removed');

      await plugin.onUnload();
    } finally {
      global.URL.createObjectURL = origCreateObjectURL;
      delete global.window.electronAPI;
    }
  });

  await test('Cold-start Play wakes audio sink with independent pulse before audio.play(), warm resume is instant, and Pause cancels wake', async () => {
    setupDom();
    const events = [];
    let wakeStarts = 0;

    class MockAudioContext {
      constructor() {
        this.state = 'suspended';
        this.sampleRate = 48000;
        this.destination = { kind: 'destination' };
      }
      async resume() {
        this.state = 'running';
        events.push('ctx.resume');
      }
      createBuffer(_channels, length) {
        const data = new Float32Array(length);
        return { getChannelData: () => data };
      }
      createBufferSource() {
        return {
          buffer: null,
          connect() {},
          start() {
            wakeStarts++;
            events.push('wake.start');
          },
        };
      }
      async close() {
        this.state = 'closed';
      }
    }

    const origAudioContext = global.AudioContext;
    global.AudioContext = MockAudioContext;
    global.window.AudioContext = MockAudioContext;

    try {
      const { api, state } = createMockNoterivApi({
        'GemCity/Audio/wake.mp3': buildTestTaggedMp3Base64(),
      });
      const plugin = loadBuiltPlugin();
      await plugin.onLoad(api);

      const el = document.createElement('div');
      document.body.append(el);
      state.codeBlockProcessors.get('gemplayer')('GemCity/Audio/wake.mp3', el, {
        source: 'GemCity/Audio/wake.mp3',
        language: 'gemplayer',
        sourcePath: 'Note.md',
      });
      await flush();

      const audio = document.querySelector('#gemcity-audio-sink audio');
      let isPaused = true;
      let playCalls = 0;
      Object.defineProperty(audio, 'paused', { get: () => isPaused, configurable: true });
      audio.play = () => {
        playCalls++;
        isPaused = false;
        events.push('audio.play');
        audio.dispatchEvent(new Event('play'));
        return Promise.resolve();
      };
      audio.pause = () => {
        isPaused = true;
        audio.dispatchEvent(new Event('pause'));
      };

      const playBtn = el.querySelector('.gc-player-play-btn');

      // 1. Cold start: button switches to Pause immediately, wake pulse fires first, audio.play() waits
      playBtn.click();
      assert.equal(playBtn.textContent, '⏸', 'Button should show Pause immediately while waking sink');
      assert.equal(playCalls, 0, 'audio.play() must wait for wake pulse on cold start');

      await new Promise((r) => setTimeout(r, 390));
      assert.equal(wakeStarts, 1, 'Independent AudioContext wake pulse should fire once');
      assert.equal(playCalls, 1, 'audio.play() must run once wake pulse completes');
      assert.deepEqual(events, ['ctx.resume', 'wake.start', 'audio.play']);

      // 2. Warm restart: Pause then Play immediately -> 0ms delay, no second wake pulse
      playBtn.click();
      assert.equal(isPaused, true);
      playBtn.click();
      assert.equal(playCalls, 2, 'Warm restart must invoke audio.play() synchronously without waiting');
      assert.equal(wakeStarts, 1, 'Warm restart must not emit a redundant wake pulse');

      await plugin.onUnload();

      // 3. Pause clicked during cold-start wake must cancel pending audio.play()
      const plugin2 = loadBuiltPlugin();
      await plugin2.onLoad(api);
      const el2 = document.createElement('div');
      document.body.append(el2);
      state.codeBlockProcessors.get('gemplayer')('GemCity/Audio/wake.mp3', el2, {
        source: 'GemCity/Audio/wake.mp3',
        language: 'gemplayer',
        sourcePath: 'Note.md',
      });
      await flush();

      const audio2 = document.querySelector('#gemcity-audio-sink audio');
      let playCalls2 = 0;
      let paused2 = true;
      Object.defineProperty(audio2, 'paused', { get: () => paused2, configurable: true });
      audio2.play = () => {
        playCalls2++;
        paused2 = false;
        return Promise.resolve();
      };
      audio2.pause = () => {
        paused2 = true;
      };

      const playBtn2 = el2.querySelector('.gc-player-play-btn');
      playBtn2.click();
      assert.equal(playBtn2.textContent, '⏸');
      // Immediately cancel before wake finishes
      playBtn2.click();
      assert.equal(playBtn2.textContent, '▶', 'Cancelling during wake must restore Play icon');

      await new Promise((r) => setTimeout(r, 390));
      assert.equal(playCalls2, 0, 'Cancelled wake must never start audio.play()');

      await plugin2.onUnload();
    } finally {
      if (origAudioContext === undefined) {
        delete global.AudioContext;
        delete global.window.AudioContext;
      } else {
        global.AudioContext = origAudioContext;
        global.window.AudioContext = origAudioContext;
      }
    }
  });

  await test('Rename/Move rewrites ![[...]] and gemplayer embeds in active editor + other vault notes and guards watcher against trashing .gems.json', async () => {
    setupDom();
    const trashed = [];
    let vaultChangeCb = null;

    const { api, state } = createMockNoterivApi({
      'GemCity/Audio/draft-123.mp3': buildTestTaggedMp3Base64(),
      'GemCity/Audio/draft-123.gems.json': JSON.stringify({
        version: 1,
        voice: 'af_heart',
        model: 'kokoro',
        chunks: [{ text: 'Hello.', startTime: 0, duration: 1 }],
        totalDuration: 1,
      }),
      'Notes/Story.md': '# Story\n\n![[GemCity/Audio/draft-123.mp3]]\n\nBody text.',
      'Notes/Index.md':
        'Links:\n![[GemCity/Audio/draft-123.mp3|Chapter 1]]\n```gemplayer\npath: GemCity/Audio/draft-123.mp3\n```\n',
    });
    api.app.currentFile = '/mock-vault/Notes/Story.md';
    api.editor.setContent(state.files.get('Notes/Story.md'));

    global.window.electronAPI = {
      listVaultFiles: async () => Array.from(state.files.keys()),
      onVaultChanged: (cb) => {
        vaultChangeCb = cb;
        return () => { vaultChangeCb = null; };
      },
      trashSystem: async (absPath) => {
        trashed.push(absPath);
      },
      renameUpdatingLinks: async (_vp, oldAbs, newAbs) => {
        const oldRel = oldAbs.replace('/mock-vault/', '');
        const newRel = newAbs.replace('/mock-vault/', '');
        const data = state.files.get(oldRel);
        if (data === undefined) return false;
        state.files.delete(oldRel);
        state.files.set(newRel, data);
        // Simulate Noteriv's filesystem watcher firing immediately when old file disappears!
        if (vaultChangeCb) vaultChangeCb(oldAbs);
        return true;
      },
    };

    try {
      const plugin = loadBuiltPlugin();
      await plugin.onLoad(api);

      const el = document.createElement('div');
      document.body.append(el);
      state.codeBlockProcessors.get('gemplayer')('GemCity/Audio/draft-123.mp3', el, {
        source: 'GemCity/Audio/draft-123.mp3',
        language: 'gemplayer',
        sourcePath: 'Notes/Story.md',
      });
      await flush();

      // Open Rename/Move modal and move to a new folder + new filename with spaces
      el.querySelector('button[aria-label="Rename or move"]').click();
      await flush();

      const nameInput = document.querySelector('.gc-modal input[aria-label="Audio file name"]');
      const folderInput = document.querySelector('.gc-modal input[aria-label="Vault folder"]');
      nameInput.value = 'Chapter 1 Final';
      folderInput.value = 'Audio Stories/My Book';

      document.querySelector('.gc-modal .gc-btn-primary').click();
      await flush();
      await flush();

      // 1. Both MP3 and .gems.json moved cleanly (and watcher did NOT trash .gems.json!)
      assert.equal(trashed.length, 0, 'Rename must NEVER trigger watcher to trash .gems.json');
      assert.equal(state.files.has('Audio Stories/My Book/Chapter 1 Final.mp3'), true);
      assert.equal(state.files.has('Audio Stories/My Book/Chapter 1 Final.gems.json'), true);
      assert.equal(el.querySelector('.gc-player-deleted'), null, 'Player must NOT show deleted after rename');

      // 2. Active open note in CodeMirror has the new path so it survives app restart!
      assert.equal(
        api.editor.getContent(),
        '# Story\n\n![[Audio Stories/My Book/Chapter 1 Final.mp3]]\n\nBody text.',
        'Active editor content must be rewritten to the new audio path'
      );

      // 3. Other vault notes (both ![[...|alias]] and ```gemplayer blocks) were updated too!
      const indexNote = state.files.get('Notes/Index.md');
      assert.ok(
        indexNote.includes('![[Audio Stories/My Book/Chapter 1 Final.mp3|Chapter 1]]'),
        'Other vault notes must rewrite ![[...]] preserving alias'
      );
      assert.ok(
        indexNote.includes('path: Audio Stories/My Book/Chapter 1 Final.mp3'),
        'Other vault notes must rewrite ```gemplayer path lines'
      );

      await plugin.onUnload();
    } finally {
      delete global.window.electronAPI;
    }
  });

  await test('Stale Noteriv .md-embed-missing audio chip immediately mounts GemPlayer when file exists on disk (bypasses 30s cache)', async () => {
    setupDom();
    const { api } = createMockNoterivApi({
      'GemCity/Audio/fresh-export.mp3': buildTestTaggedMp3Base64(),
    });
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    // Simulate Noteriv rendering a struck-through missing chip right after export/move
    // because Noteriv's ATTACHMENT_LIST_TTL is 30 seconds!
    const wrapper = document.createElement('span');
    wrapper.className = 'md-embed-wrapper';
    const chip = document.createElement('span');
    chip.className = 'md-embed md-embed-missing';
    chip.textContent = 'GemCity/Audio/fresh-export.mp3';
    wrapper.append(chip);
    document.body.append(wrapper);

    await flush();
    await flush();

    assert.ok(
      wrapper.querySelector('.gc-player-embed-host .gc-player-play-btn'),
      'GemPlayer must mount immediately over stale .md-embed-missing chip when file exists on disk'
    );
    assert.ok(chip.classList.contains('gc-hidden-native-audio'), 'Stale struck-through chip must be hidden');
    assert.equal(wrapper.querySelector('.gc-missing-audio-tag'), null, 'Must NOT show (missing audio file)');

    await plugin.onUnload();
  });

  await test('VaultAdapter.rename falls back to bridge.rename when Noteriv renameUpdatingLinks returns { ok: false }', async () => {
    setupDom();
    let plainRenameCalls = 0;
    const { api, state } = createMockNoterivApi({
      'GemCity/Audio/fallback.mp3': buildTestTaggedMp3Base64(),
      'Notes/Doc.md': '![[GemCity/Audio/fallback.mp3]]',
    });
    api.editor.setContent('![[GemCity/Audio/fallback.mp3]]');

    global.window.electronAPI = {
      listVaultFiles: async () => Array.from(state.files.keys()),
      // Real Noteriv Rust RenameUpdateLinksResult returns an object { ok: false, error: ... }!
      renameUpdatingLinks: async () => ({ ok: false, error: 'Simulated link-updater failure' }),
      rename: async (oldAbs, newAbs) => {
        plainRenameCalls++;
        const oldRel = oldAbs.replace('/mock-vault/', '');
        const newRel = newAbs.replace('/mock-vault/', '');
        const data = state.files.get(oldRel);
        if (data === undefined) return false;
        state.files.delete(oldRel);
        state.files.set(newRel, data);
        return true;
      },
    };

    try {
      const plugin = loadBuiltPlugin();
      await plugin.onLoad(api);

      const el = document.createElement('div');
      document.body.append(el);
      state.codeBlockProcessors.get('gemplayer')('GemCity/Audio/fallback.mp3', el, {
        source: 'GemCity/Audio/fallback.mp3',
        language: 'gemplayer',
        sourcePath: 'Notes/Doc.md',
      });
      await flush();

      el.querySelector('button[aria-label="Rename or move"]').click();
      await flush();
      document.querySelector('.gc-modal input[aria-label="Vault folder"]').value = 'Moved';
      document.querySelector('.gc-modal .gc-btn-primary').click();
      await flush();

      assert.equal(plainRenameCalls, 1, 'Must fall back to bridge.rename when renameUpdatingLinks returns { ok: false }');
      assert.equal(state.files.has('Moved/fallback.mp3'), true, 'File must actually be moved on disk');
      assert.equal(api.editor.getContent(), '![[Moved/fallback.mp3]]', 'Active note link must update');
      assert.equal(document.querySelector('.gc-modal'), null, 'Modal must close immediately');

      await plugin.onUnload();
    } finally {
      delete global.window.electronAPI;
    }
  });

  const failed = results.filter((r) => !r.ok).length;
  process.exit(failed > 0 ? 1 : 0);
}

runTests();

'use strict';

const assert = require('node:assert/strict');
const { setupDom, createMockNoterivApi, loadBuiltPlugin } = require('./support/mock-noteriv.cjs');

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

  await test('plugin loads via Noteriv Function() sandbox and registers core UI + all 3 modules', async () => {
    setupDom();
    const { api, state } = createMockNoterivApi();
    const plugin = loadBuiltPlugin();

    assert.equal(typeof plugin.onLoad, 'function');
    assert.equal(typeof plugin.onUnload, 'function');

    await plugin.onLoad(api);

    assert.ok(document.getElementById('gemcity-noteriv-styles'), 'CSS style tag should be injected');
    assert.ok(state.settingsTabs.has('settings'), 'Settings tab should be registered');
    assert.ok(state.statusBarItems.has('status'), 'Status bar item should be registered');
    assert.ok(state.statusBarItems.get('status').text.includes('3/3'), 'All 3 modules should be active');
    assert.ok(state.sidebarPanels.has('ai-chat'), 'AI sidebar panel should be registered');
    assert.ok(state.codeBlockProcessors.has('gemplayer'), 'GemAudio Player code block processor should be registered');
    assert.ok(state.commands.has('tts-read-selection'), 'GemTTS command should be registered');
    assert.ok(state.commands.has('ai-send-selection'), 'AI command should be registered');

    await plugin.onUnload();

    assert.equal(document.getElementById('gemcity-noteriv-styles'), null, 'CSS style tag should be removed on unload');
    assert.equal(state.settingsTabs.size, 0, 'Settings tabs should be cleared');
    assert.equal(state.statusBarItems.size, 0, 'Status bar items should be cleared');
    assert.equal(state.sidebarPanels.size, 0, 'Sidebar panels should be cleared');
    assert.equal(state.codeBlockProcessors.size, 0, 'Code block processors should be cleared');
    assert.equal(state.commands.size, 0, 'Commands should be cleared');
  });

  await test('corrupt data.json falls back cleanly to defaults without crashing', async () => {
    setupDom();
    const { api, state } = createMockNoterivApi({
      '.noteriv/plugins/gemcity/data.json': '{not-valid-json',
    });
    const plugin = loadBuiltPlugin();

    await plugin.onLoad(api);
    assert.ok(state.statusBarItems.get('status').text.includes('3/3'));
    await plugin.onUnload();
  });

  await test('disabled modules in saved data.json do not load on startup', async () => {
    setupDom();
    const saved = JSON.stringify({
      modules: {
        gemAudioPlayer: false,
        gemTts: true,
        ai: false,
      },
    });
    const { api, state } = createMockNoterivApi({
      '.noteriv/plugins/gemcity/data.json': saved,
    });
    const plugin = loadBuiltPlugin();

    await plugin.onLoad(api);

    assert.equal(state.codeBlockProcessors.has('gemplayer'), false, 'Player should not load when disabled');
    assert.equal(state.sidebarPanels.has('ai-chat'), false, 'AI panel should not load when disabled');
    assert.equal(state.commands.has('tts-read-selection'), true, 'GemTTS should load when enabled');
    assert.ok(state.statusBarItems.get('status').text.includes('1/3'), 'Status bar should reflect 1/3 active');

    await plugin.onUnload();
  });

  await test('gemplayer code block processor renders player and status toast works', async () => {
    setupDom();
    const fakeAudioDataUrl = 'data:audio/mpeg;base64,SUQzAwAAAAA=';
    const { api, state } = createMockNoterivApi({
      'GemCity/Audio/sample.mp3': fakeAudioDataUrl,
    });
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    // Status bar click renders toast notice
    state.statusBarItems.get('status').onClick();
    const toast = document.querySelector('.gc-toast');
    assert.ok(toast, 'Clicking status bar should show a toast notice');
    assert.ok(toast.textContent.includes('GemAudio Player: Active'));

    const processor = state.codeBlockProcessors.get('gemplayer');
    const el = document.createElement('div');
    processor('GemCity/Audio/sample.mp3', el, {
      source: 'GemCity/Audio/sample.mp3',
      language: 'gemplayer',
      sourcePath: 'Note.md',
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.ok(el.classList.contains('gc-player'), 'Container should mount GemPlayer');
    assert.ok(el.textContent.includes('sample.mp3'));

    await plugin.onUnload();
    assert.equal(document.getElementById('gemcity-toast-container'), null, 'Toasts cleared on unload');
  });

  const failed = results.filter((r) => !r.ok).length;
  process.exit(failed > 0 ? 1 : 0);
}

runTests();

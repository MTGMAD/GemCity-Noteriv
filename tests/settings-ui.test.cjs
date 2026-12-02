'use strict';

const assert = require('node:assert/strict');
const { setupDom, createMockNoterivApi, loadBuiltPlugin } = require('./support/mock-noteriv.cjs');

const flush = () => new Promise((r) => setTimeout(r, 20));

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

  await test('settings tab renders all 5 tabs and toggles modules live with persistence', async () => {
    setupDom();
    const { api, state } = createMockNoterivApi();
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    const tab = state.settingsTabs.get('settings');
    const container = document.createElement('div');
    document.body.append(container);
    const cleanup = tab.render(container);

    const tabButtons = container.querySelectorAll('.gc-tab');
    assert.equal(tabButtons.length, 5, 'Should render 5 settings sub-tabs');

    // Toggle AI module off
    const aiToggle = container.querySelector('[data-module-id="ai"] input[type="checkbox"]');
    assert.ok(aiToggle, 'AI toggle should exist');
    assert.equal(aiToggle.checked, true);

    aiToggle.checked = false;
    aiToggle.dispatchEvent(new Event('change'));
    await flush();

    assert.equal(state.sidebarPanels.has('ai-chat'), false, 'AI sidebar panel should be removed immediately');
    assert.ok(state.statusBarItems.get('status').text.includes('2/3'), 'Status bar should update to 2/3');

    const persistedRaw = state.files.get('.noteriv/plugins/gemcity/data.json');
    assert.ok(persistedRaw, 'Settings should be persisted to data.json');
    const persisted = JSON.parse(persistedRaw);
    assert.equal(persisted.modules.ai, false, 'Persisted data.json should record ai=false');

    // Toggle AI module back on
    const aiToggleAgain = container.querySelector('[data-module-id="ai"] input[type="checkbox"]');
    aiToggleAgain.checked = true;
    aiToggleAgain.dispatchEvent(new Event('change'));
    await flush();

    assert.equal(state.sidebarPanels.has('ai-chat'), true, 'AI sidebar panel should re-register immediately');
    assert.ok(state.statusBarItems.get('status').text.includes('3/3'), 'Status bar should return to 3/3');

    // Switch through all tabs without errors
    for (const tabId of ['player', 'tts', 'ai', 'prompts', 'general']) {
      const btn = container.querySelector(`.gc-tab[data-tab="${tabId}"]`);
      assert.ok(btn, `Tab button "${tabId}" should exist`);
      btn.click();
      assert.equal(btn.getAttribute('aria-selected'), 'false'); // re-rendered button replaces DOM node
      const activeBtn = container.querySelector(`.gc-tab[data-tab="${tabId}"]`);
      assert.equal(activeBtn.getAttribute('aria-selected'), 'true');
    }

    if (typeof cleanup === 'function') cleanup();
    await plugin.onUnload();
  });

  await test('settings changes persist to data.json and survive reload', async () => {
    setupDom();
    const { api, state } = createMockNoterivApi();
    const plugin = loadBuiltPlugin();
    await plugin.onLoad(api);

    const tab = state.settingsTabs.get('settings');
    const container = document.createElement('div');
    document.body.append(container);
    const cleanup = tab.render(container);

    const chatFolderInput = container.querySelector('input[aria-label="Chat save folder"]');
    assert.ok(chatFolderInput);
    chatFolderInput.value = 'Custom/Chats';
    chatFolderInput.dispatchEvent(new Event('change'));
    await flush();

    if (typeof cleanup === 'function') cleanup();
    await plugin.onUnload();

    // Reload fresh plugin instance against same vault
    const plugin2 = loadBuiltPlugin();
    await plugin2.onLoad(api);
    const container2 = document.createElement('div');
    const cleanup2 = state.settingsTabs.get('settings').render(container2);
    const reloadedInput = container2.querySelector('input[aria-label="Chat save folder"]');
    assert.equal(reloadedInput.value, 'Custom/Chats', 'Saved folder path should survive reload');

    if (typeof cleanup2 === 'function') cleanup2();
    await plugin2.onUnload();
  });

  const failed = results.filter((r) => !r.ok).length;
  process.exit(failed > 0 ? 1 : 0);
}

runTests();

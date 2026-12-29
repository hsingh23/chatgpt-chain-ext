const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const REPLY_MS = 1000;
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

// Runs the real content scripts against a page that answers every prompt after
// REPLY_MS, on a clock that only moves through advance().
async function openChat({ settings = {}, saved, messages = [] } = {}) {
  const page = { sent: [], repliesAt: 0, now: Date.UTC(2026, 0, 1), messages };
  const textarea = { value: '', dispatchEvent() {} };
  const sendButton = {
    disabled: false,
    click() {
      page.sent.push(textarea.value);
      page.messages.push(textarea.value);
      textarea.value = '';
      page.repliesAt = page.now + REPLY_MS;
    }
  };
  let timers = [];
  let nextId = 1;
  const addTimer = (fn, ms, repeat) => {
    timers.push({ id: nextId, fn, at: page.now + ms, repeat: repeat && ms });
    return nextId++;
  };
  const clear = (id) => { timers = timers.filter((t) => t.id !== id); };
  const store = saved ? { 'chatgpt-chain-states': JSON.stringify(saved(page.now)) } : {};
  const stored = {
    extensionSettings: {
      defaultDelayMs: 5000,
      enableSleepIndicator: false,
      enableFloatingProgress: false,
      ...settings
    }
  };
  let onMessage;
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    location: { hostname: 'chatgpt.com', href: 'https://chatgpt.com/c/abc-1' },
    addEventListener() {},
    Event: class {},
    Date: class extends Date {
      static now() { return page.now; }
    },
    setTimeout: (fn, ms) => addTimer(fn, ms, false),
    setInterval: (fn, ms) => addTimer(fn, ms, true),
    clearTimeout: clear,
    clearInterval: clear,
    localStorage: {
      getItem: (key) => store[key] || null,
      setItem: (key, value) => { store[key] = value; }
    },
    chrome: {
      runtime: { onMessage: { addListener: (fn) => { onMessage = fn; } } },
      storage: {
        sync: {
          get: (key, done) => done(JSON.parse(JSON.stringify(stored))),
          set: (values, done) => { Object.assign(stored, values); if (done) done(); }
        }
      }
    },
    document: {
      querySelectorAll: () => page.messages.map((textContent) => ({ textContent })),
      querySelector(selector) {
        if (selector === '#prompt-textarea') return textarea;
        if (selector.includes('send-button')) return textarea.value && page.now >= page.repliesAt ? sendButton : null;
        if (selector.includes('speech-button')) return page.now >= page.repliesAt ? {} : null;
        return null;
      }
    }
  });
  context.window = context;
  for (const file of ['siteAdapters.js', 'parseCommand.js', 'content.js']) {
    vm.runInContext(read(file), context, { filename: file });
  }

  async function advance(ms) {
    const end = page.now + ms;
    for (;;) {
      await flush();
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      page.now = Math.max(page.now, due.at);
      if (due.repeat) due.at += due.repeat;
      else clear(due.id);
      due.fn();
    }
    page.now = end;
  }

  function play(prompt) {
    let response;
    onMessage({ action: 'usePrompt', prompt, separator: '~' }, null, (r) => { response = r; });
    return response.status;
  }

  await flush();
  return { page, stored, advance, play, run: (code) => vm.runInContext(code, context) };
}

describe('chain engine', function() {
  it('sends each step once, waiting for the reply and the delay', async function() {
    const chat = await openChat();
    assert.strictEqual(chat.play('one~two~three'), 'started');
    await chat.advance(3000);
    assert.deepStrictEqual(chat.page.sent, ['one']);
    await chat.advance(20000);
    assert.deepStrictEqual(chat.page.sent, ['one', 'two', 'three']);
    assert.strictEqual(chat.run('isChainRunning'), false);
  });

  it('is not moved by the restore that polls for messages after page load', async function() {
    const chat = await openChat({ settings: { defaultDelayMs: 0 } });
    chat.play('one~two~three~four');
    await chat.advance(60000);
    assert.deepStrictEqual(chat.page.sent, ['one', 'two', 'three', 'four']);
  });

  it('runs the README example, where a step is only a wait', async function() {
    const chat = await openChat({ settings: { defaultDelayMs: 0 } });
    chat.play('one~$wait 10s$~two');
    await chat.advance(9000);
    assert.deepStrictEqual(chat.page.sent, ['one']);
    await chat.advance(5000);
    assert.deepStrictEqual(chat.page.sent, ['one', 'two']);
  });

  it('halts at $pause$ and carries on when resumed', async function() {
    const chat = await openChat();
    chat.play('one~$pause$~two');
    await chat.advance(60000);
    assert.deepStrictEqual(chat.page.sent, ['one']);
    chat.run('resumeSequence()');
    await chat.advance(1000);
    assert.deepStrictEqual(chat.page.sent, ['one', 'two']);
  });

  it('does not send a prompt after Stop', async function() {
    const chat = await openChat();
    chat.page.repliesAt = chat.page.now + 30000;
    chat.play('one~two');
    await chat.advance(1000);
    chat.run('stopSequence()');
    await chat.advance(60000);
    assert.deepStrictEqual(chat.page.sent, []);
  });

  it('starts a new chain cleanly while the stopped one still awaits a reply', async function() {
    const chat = await openChat();
    chat.play('old one~old two');
    await chat.advance(500);
    chat.run('stopSequence()');
    chat.play('new one~new two');
    await chat.advance(60000);
    assert.deepStrictEqual(chat.page.sent, ['old one', 'new one', 'new two']);
  });

  it('keeps the delay between steps when paused and resumed during it', async function() {
    const chat = await openChat({ settings: { defaultDelayMs: 10000 } });
    chat.play('one~two~three');
    await chat.advance(3000);
    chat.run('pauseSequence()');
    await chat.advance(1000);
    chat.run('resumeSequence()');
    await chat.advance(2000);
    assert.deepStrictEqual(chat.page.sent, ['one']);
    await chat.advance(8000);
    assert.deepStrictEqual(chat.page.sent, ['one', 'two']);
    await chat.advance(5000);
    assert.deepStrictEqual(chat.page.sent, ['one', 'two']);
    await chat.advance(10000);
    assert.deepStrictEqual(chat.page.sent, ['one', 'two', 'three']);
  });

  it('adds an inserted wait before the next step, then continues by itself', async function() {
    const chat = await openChat();
    chat.play('one~two');
    await chat.advance(500);
    chat.run('insertQuickWait(30000)');
    await chat.advance(30000);
    assert.deepStrictEqual(chat.page.sent, ['one']);
    await chat.advance(10000);
    assert.deepStrictEqual(chat.page.sent, ['one', 'two']);
  });

  it('skipping the image wait does not start a second loop', async function() {
    const chat = await openChat({ settings: { imageThrottleCount: 1, imageThrottleDelayMs: 20000, defaultDelayMs: 15000 } });
    chat.play('create image a~b~c');
    await chat.advance(3000);
    chat.run('skipImageThrottle()');
    await chat.advance(16000);
    assert.deepStrictEqual(chat.page.sent, ['create image a', 'b']);
    await chat.advance(10000);
    assert.deepStrictEqual(chat.page.sent, ['create image a', 'b']);
    await chat.advance(10000);
    assert.deepStrictEqual(chat.page.sent, ['create image a', 'b', 'c']);
  });

  it('resumes at the right step after a reload when steps repeat', async function() {
    const chat = await openChat({
      messages: ['write', 'continue', 'continue'],
      saved: (now) => ({
        'abc-1': { chain: ['write', 'continue', 'continue', 'continue'], isRunning: true, isPaused: false, currentIndex: 3, imageCounter: 0, timestamp: now }
      })
    });
    await chat.advance(60000);
    assert.deepStrictEqual(chat.page.sent, ['continue']);
  });

  it('saving the panel position keeps settings changed elsewhere', async function() {
    const chat = await openChat();
    chat.stored.extensionSettings.defaultDelayMs = 9000;
    chat.run(`
      controlPanelElement = {
        style: {}, offsetWidth: 280, offsetHeight: 200,
        getBoundingClientRect: () => ({ left: 900, top: 100, right: 1180, bottom: 300 })
      };
      window.innerWidth = 1000; window.innerHeight = 800;
      ensureControlPanelInView();
    `);
    assert.strictEqual(chat.stored.extensionSettings.defaultDelayMs, 9000);
    assert.deepStrictEqual({ ...chat.stored.extensionSettings.controlPanelPosition }, { x: 700, y: 100 });
  });
});

describe('script loading', function() {
  const contentScripts = JSON.parse(read('manifest.json')).content_scripts[0].js;

  it('injects the same scripts by hand as the manifest does', function() {
    const files = read('popup.js').match(/files: (\[.*\])/)[1];
    assert.deepStrictEqual(JSON.parse(files), contentScripts);
  });

  it('loads the shared parser before the popup script in both pages', function() {
    for (const page of ['popup.html', 'sidepanel.html']) {
      const scripts = [...read(page).matchAll(/<script src="(.*?)"/g)].map((m) => m[1]);
      assert.deepStrictEqual(scripts, ['parseCommand.js', 'popup.js'], page);
    }
  });
});

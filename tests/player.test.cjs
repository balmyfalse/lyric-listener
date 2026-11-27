const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const flush = () => new Promise(resolve => setImmediate(resolve));
const file = (name, text) => ({
  name,
  arrayBuffer: async () => new TextEncoder().encode(text).buffer
});

async function setup(fetchResponse = async () => ({
  ok: true, json: async () => []
})) {
  class Element {
    constructor() {
      this.value = '';
      this.disabled = false;
      this.textContent = '';
      this.children = [];
      this.events = {};
      this.selectedOptions = [];
    }
    addEventListener(name, callback) { this.events[name] = callback; }
    replaceChildren(...children) {
      this.children = children;
      this.value = children[0]?.value || '';
      this.selectedOptions = [];
    }
    add(child) {
      this.children.push(child);
      if (!this.value) this.value = child.value;
    }
    append(child) { this.children.push(child); }
  }
  const elements = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)]
    .map(match => [match[1], new Element()]));
  elements.pause.value = '5';
  elements['chunk-size'].value = '6';
  elements['split-lines'].checked = true;
  elements['test-blocks'].checked = false;
  elements['block-size'].value = '2';
  elements['start-line'].value = '1';
  elements['show-lyrics'].checked = true;
  elements['show-context'].checked = true;
  elements.rate.value = '1';
  const utterances = [];
  const timers = new Map();
  const requests = [];
  let nextTimer = 0;
  const voices = [
    { name: 'Swedish local', lang: 'sv-SE', voiceURI: 'local', localService: true },
    { name: 'Swedish network', lang: 'sv-SE', voiceURI: 'network', localService: false }
  ];
  const synth = {
    getVoices: () => voices,
    addEventListener() {},
    cancel() {},
    speak: utterance => utterances.push(utterance)
  };
  class Utterance {
    constructor(text) { this.text = text; }
  }
  vm.runInNewContext(script, {
    document: {
      getElementById: id => elements[id],
      createElement: () => new Element()
    },
    window: { speechSynthesis: synth, SpeechSynthesisUtterance: Utterance },
    SpeechSynthesisUtterance: Utterance,
    Option: class {
      constructor(text, value) { this.text = text; this.value = value; }
    },
    TextDecoder,
    fetch: async (url, options) => { requests.push(url); return fetchResponse(url, options); },
    setTimeout: (callback, delay) => {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout: id => timers.delete(id)
  });
  await flush();
  const fire = async (id, event = 'click', target = elements[id]) => {
    await elements[id].events[event]({ target });
    await flush();
  };
  return {
    elements, utterances, timers, requests, fire,
    current: () => utterances.at(-1),
    upload: (...files) => fire('file-input', 'change', { files, value: 'files' }),
    tick() {
      assert.equal(timers.size, 1);
      const [id, timer] = timers.entries().next().value;
      timers.delete(id);
      timer.callback();
      return timer.delay;
    }
  };
}

test('long lines repeat balanced parts indefinitely; only Next advances through songs', async () => {
  const app = await setup();
  await app.upload(
    file('one.txt', 'one two three four five six seven eight nine ten\n\nshort line'),
    file('two.txt', 'last phrase')
  );
  await app.fire('start');
  assert.equal(app.current().text, 'one two three four five');
  assert.match(app.elements.status.textContent, /part 1 of 2/);
  for (let count = 0; count < 25; count++) {
    app.current().onend();
    assert.equal(app.tick(), 5000);
    assert.equal(app.current().text, 'one two three four five');
  }
  const old = app.current();
  await app.fire('next');
  assert.equal(app.current().text, 'six seven eight nine ten');
  old.onend();
  old.onerror({ error: 'canceled' });
  assert.equal(app.timers.size, 0);
  assert.equal(app.elements.error.textContent, '');
  app.current().onend();
  await app.fire('next');
  assert.equal(app.timers.size, 0);
  assert.equal(app.current().text, 'short line');
  await app.fire('next');
  assert.equal(app.current().text, 'last phrase');
  await app.fire('next');
  assert.match(app.elements.status.textContent, /Finished/);
  assert.equal(app.elements.next.disabled, true);
  await app.fire('start');
  assert.equal(app.current().text, 'one two three four five');
});

test('very long lines stay within the phrase limit without losing words', async () => {
  const app = await setup();
  const words = Array.from({ length: 19 }, (_, index) => `word${index}`);
  await app.upload(file('long.txt', words.join(' \t ')));
  await app.fire('start');
  const parts = [];
  for (let part = 0; part < 4; part++) {
    parts.push(app.current().text.split(' '));
    await app.fire('next');
  }
  assert.deepEqual(parts.map(part => part.length), [5, 5, 5, 4]);
  assert.deepEqual(parts.flat(), words);
});

test('Previous retraces split phrases and songs, cancels old speech and pauses, and stops at the beginning', async () => {
  const app = await setup();
  await app.upload(file('one.txt', 'one two three four five six seven eight'), file('two.txt', 'last'));
  await app.fire('start');
  assert.equal(app.elements.previous.disabled, true);
  assert.equal(app.elements['current-line-number'].textContent, 'Line 1: ');
  await app.fire('next');
  const old = app.current();
  assert.equal(app.current().text, 'five six seven eight');
  assert.equal(app.elements['current-line-number'].textContent, 'Line 1: ');
  await app.fire('previous');
  assert.equal(app.current().text, 'one two three four');
  old.onend();
  old.onerror({ error: 'canceled' });
  assert.equal(app.timers.size, 0);
  assert.equal(app.elements.error.textContent, '');
  await app.fire('next');
  await app.fire('next');
  assert.equal(app.current().text, 'last');
  app.current().onend();
  await app.fire('previous');
  assert.equal(app.timers.size, 0);
  assert.equal(app.current().text, 'five six seven eight');
  await app.fire('pause-button');
  const count = app.utterances.length;
  await app.fire('previous');
  assert.equal(app.utterances.length, count);
  assert.equal(app.elements.previous.disabled, true);
  await app.fire('start');
  assert.equal(app.current().text, 'one two three four');
});

test('Previous can go earlier than the selected start, including the last phrase of the preceding song', async () => {
  const app = await setup();
  await app.upload(file('one.txt', 'first\none two three four five six seven eight'), file('two.txt', 'third\nfourth'));
  app.elements['start-song'].value = '1';
  await app.fire('start-song', 'change');
  app.elements['start-line'].value = '2';
  await app.fire('start');
  assert.equal(app.elements['current-line-number'].textContent, 'Line 2: ');
  await app.fire('previous');
  assert.equal(app.current().text, 'third');
  await app.fire('previous');
  assert.equal(app.current().text, 'five six seven eight');
  assert.equal(app.elements['current-line-number'].textContent, 'Line 2: ');
});

test('Previous block retraces arbitrary starting lines, partial blocks and song boundaries while preserving paused mode', async () => {
  const app = await setup();
  await app.upload(file('one.txt', 'first\nsecond\nthird\nfourth\nfifth\nsixth'), file('two.txt', 'seventh'));
  app.elements['test-blocks'].checked = true;
  app.elements['block-size'].value = '3';
  app.elements['start-line'].value = '2';
  await app.fire('start');
  assert.equal(app.elements['current-line-number'].textContent, 'Lines 2-4: ');
  await app.fire('next');
  assert.equal(app.current().text, 'fifth\nsixth');
  assert.equal(app.elements['current-line-number'].textContent, 'Lines 5-6: ');
  await app.fire('next');
  assert.equal(app.current().text, 'seventh');
  app.current().onend();
  await app.fire('previous');
  assert.equal(app.elements.previous.textContent, 'Previous block');
  assert.equal(app.current().text, 'fifth\nsixth');
  app.current().onend();
  assert.equal(app.elements.start.textContent, 'Replay block');
  assert.equal(app.timers.size, 0);
  await app.fire('previous');
  assert.equal(app.current().text, 'second\nthird\nfourth');
  await app.fire('pause-button');
  const count = app.utterances.length;
  await app.fire('previous');
  assert.equal(app.utterances.length, count);
  assert.equal(app.elements['current-line-number'].textContent, 'Lines 1-3: ');
  assert.equal(app.elements.previous.disabled, true);
});

test('line splitting can be disabled for full-line repetition and enabled again after stopping', async () => {
  const app = await setup();
  const line = 'one two three four five six seven eight';
  await app.upload(file('song.txt', `${line}\nlast line`));
  app.elements['split-lines'].checked = false;
  await app.fire('split-lines', 'change');
  assert.equal(app.elements['chunk-size'].disabled, true);
  app.elements['chunk-size'].value = '';
  await app.fire('start');
  assert.equal(app.elements.error.textContent, '');
  assert.equal(app.elements['split-lines'].disabled, true);
  assert.equal(app.current().text, line);
  app.current().onend();
  app.tick();
  assert.equal(app.current().text, line);
  await app.fire('next');
  assert.equal(app.current().text, 'last line');
  await app.fire('stop');
  assert.equal(app.elements['split-lines'].disabled, false);
  app.elements['split-lines'].checked = true;
  app.elements['chunk-size'].value = '6';
  await app.fire('split-lines', 'change');
  assert.equal(app.elements['chunk-size'].disabled, false);
  await app.fire('start');
  assert.equal(app.current().text, 'one two three four');
  await app.fire('next');
  assert.equal(app.current().text, 'five six seven eight');
});

test('test blocks read whole lines once, wait without timers, replay and advance only on request', async () => {
  const app = await setup();
  const longLine = 'one two three four five six seven eight';
  await app.upload(file('song.txt', `${longLine}\n\nsecond\nthird\nfourth\nfifth`));
  app.elements['test-blocks'].checked = true;
  await app.fire('test-blocks', 'change');
  assert.equal(app.elements['split-lines'].disabled, true);
  assert.equal(app.elements.pause.disabled, true);
  assert.equal(app.elements['block-size'].disabled, false);
  app.elements.pause.value = '';
  app.elements['chunk-size'].value = '';
  await app.fire('start');
  assert.equal(app.elements.error.textContent, '');
  assert.equal(app.current().text, `${longLine}\nsecond`);
  assert.equal(app.elements['current-line'].textContent, `${longLine}\nsecond`);
  assert.equal(app.elements['next-line'].textContent, 'third');
  const first = app.current();
  first.onend();
  assert.equal(app.timers.size, 0);
  assert.equal(app.utterances.length, 1);
  assert.equal(app.elements.start.textContent, 'Replay block');
  assert.equal(app.elements.start.disabled, false);
  assert.equal(app.elements.next.textContent, 'Next block');
  assert.equal(app.elements['pause-button'].disabled, true);
  assert.equal(app.elements['test-blocks'].disabled, true);
  await app.fire('start');
  assert.equal(app.current().text, `${longLine}\nsecond`);
  await app.fire('next');
  assert.equal(app.current().text, 'third\nfourth');
  first.onend();
  assert.equal(app.timers.size, 0);
  assert.equal(app.elements.start.disabled, true);
  app.current().onend();
  await app.fire('next');
  assert.equal(app.current().text, 'fifth');
  assert.equal(app.elements['previous-line'].textContent, 'fourth');
  assert.equal(app.elements['next-line'].textContent, '');
  app.current().onend();
  assert.equal(app.elements.start.textContent, 'Replay block');
  await app.fire('next');
  assert.match(app.elements.status.textContent, /Finished/);
  assert.equal(app.elements.next.disabled, true);
});

test('chosen block sizes respect song boundaries, paused navigation and returning to phrase mode', async () => {
  const app = await setup();
  await app.upload(file('one.txt', 'first\nsecond'), file('two.txt', 'third\nfourth\nfifth\nsixth'));
  app.elements['test-blocks'].checked = true;
  app.elements['block-size'].value = '3';
  await app.fire('test-blocks', 'change');
  await app.fire('start');
  assert.equal(app.current().text, 'first\nsecond');
  const old = app.current();
  await app.fire('pause-button');
  const count = app.utterances.length;
  await app.fire('next');
  assert.equal(app.utterances.length, count);
  assert.equal(app.elements['current-line'].textContent, 'third\nfourth\nfifth');
  assert.equal(app.elements['previous-line'].textContent, '');
  await app.fire('start');
  assert.equal(app.current().text, 'third\nfourth\nfifth');
  old.onerror({ error: 'canceled' });
  assert.equal(app.elements.error.textContent, '');
  app.current().onend();
  await app.fire('stop');
  app.elements['test-blocks'].checked = false;
  await app.fire('test-blocks', 'change');
  assert.equal(app.elements['split-lines'].disabled, false);
  assert.equal(app.elements['block-size'].disabled, true);
  assert.equal(app.elements['current-line'].textContent, 'first');
  await app.fire('start');
  assert.equal(app.current().text, 'first');
  app.current().onend();
  assert.equal(app.tick(), 5000);
  assert.equal(app.current().text, 'first');
});

test('invalid block sizes stop before speaking', async () => {
  const app = await setup();
  await app.upload(file('song.txt', 'first\nsecond'));
  app.elements['test-blocks'].checked = true;
  for (const value of ['', '0', '2.5', '99']) {
    app.elements['block-size'].value = value;
    await app.fire('start');
    assert.match(app.elements.error.textContent, /number of lines per block/);
    assert.equal(app.utterances.length, 0);
  }
});

test('starting song and line skip earlier material, preview context and keep paused position', async () => {
  const app = await setup();
  await app.upload(file('one.txt', 'first\nsecond'), file('two.txt', 'third\n\nfourth\nfifth'));
  app.elements['start-song'].value = '1';
  await app.fire('start-song', 'change');
  assert.equal(app.elements['start-line'].max, '3');
  assert.match(app.elements['start-hint'].textContent, /3 lines/);
  app.elements['start-line'].value = '2';
  await app.fire('start-line', 'change');
  assert.equal(app.elements['previous-line'].textContent, 'third');
  assert.equal(app.elements['current-line'].textContent, 'fourth');
  assert.equal(app.elements['next-line'].textContent, 'fifth');
  await app.fire('start');
  assert.equal(app.current().text, 'fourth');
  assert.match(app.elements.status.textContent, /two.txt.*line 2 of 3/);
  assert.equal(app.elements['start-line'].disabled, true);
  await app.fire('pause-button');
  await app.fire('start');
  assert.equal(app.current().text, 'fourth');
  await app.fire('next');
  assert.equal(app.current().text, 'fifth');
  await app.fire('stop');
  assert.equal(app.elements['start-line'].disabled, false);
  assert.equal(app.elements['start-line'].value, '1');
  assert.equal(app.elements['start-song'].value, '0');
});

test('block tests can start at any chosen line, including a partial final block', async () => {
  const app = await setup();
  await app.upload(file('song.txt', 'first\nsecond\nthird\nfourth\nfifth'));
  app.elements['test-blocks'].checked = true;
  app.elements['block-size'].value = '3';
  app.elements['start-line'].value = '2';
  await app.fire('start');
  assert.equal(app.current().text, 'second\nthird\nfourth');
  assert.match(app.elements.status.textContent, /lines 2-4 of 5/);
  app.current().onend();
  await app.fire('next');
  assert.equal(app.current().text, 'fifth');
  assert.match(app.elements.status.textContent, /lines 5-5 of 5/);
});

test('starting line validation rejects out of range values and new playlists reset the range', async () => {
  const app = await setup();
  await app.upload(file('song.txt', 'first\nsecond\nthird'));
  for (const value of ['', '0', '4', '1.5']) {
    app.elements['start-line'].value = value;
    await app.fire('start');
    assert.match(app.elements.error.textContent, /starting line from 1 to 3/);
    assert.equal(app.utterances.length, 0);
  }
  await app.upload(file('replacement.txt', 'only line'));
  assert.equal(app.elements['start-line'].max, '1');
  assert.equal(app.elements['start-line'].value, '1');
  await app.fire('start');
  assert.equal(app.current().text, 'only line');
});

test('Pause, Next while paused, Resume and Stop preserve their intended positions', async () => {
  const app = await setup();
  await app.upload(file('song.txt', 'first\nsecond\nthird'));
  await app.fire('start');
  app.current().onend();
  await app.fire('pause-button');
  assert.equal(app.timers.size, 0);
  assert.equal(app.elements.rate.disabled, true);
  const count = app.utterances.length;
  await app.fire('next');
  assert.equal(app.utterances.length, count);
  assert.match(app.elements.status.textContent, /line 2 of 3.*paused/);
  await app.fire('start');
  assert.equal(app.current().text, 'second');
  await app.fire('stop');
  assert.equal(app.elements.rate.disabled, false);
  await app.fire('start');
  assert.equal(app.current().text, 'first');
});

test('lyrics show neighboring original lines and follow split phrases, paused Next and song boundaries', async () => {
  const app = await setup();
  const longLine = 'one two three four five six seven eight';
  const visibleLines = () => ['previous-line', 'current-line', 'next-line']
    .map(id => app.elements[id].textContent);
  assert.equal(app.elements.lyrics.hidden, true);
  await app.upload(
    file('one.txt', `first\n${longLine}\nlast`),
    file('two.txt', 'other first\nother last')
  );
  assert.equal(app.elements.lyrics.hidden, false);
  assert.deepEqual(visibleLines(), ['', 'first', longLine]);
  await app.fire('start');
  await app.fire('next');
  assert.deepEqual(visibleLines(), ['first', longLine, 'last']);
  await app.fire('next');
  assert.equal(app.current().text, 'five six seven eight');
  assert.deepEqual(visibleLines(), ['first', longLine, 'last']);
  await app.fire('pause-button');
  await app.fire('next');
  assert.deepEqual(visibleLines(), [longLine, 'last', '']);
  await app.fire('next');
  assert.deepEqual(visibleLines(), ['', 'other first', 'other last']);
  await app.fire('start');
  assert.equal(app.current().text, 'other first');
  await app.fire('stop');
  assert.deepEqual(visibleLines(), ['', 'first', longLine]);
  await app.upload(file('replacement.txt', 'replacement'));
  assert.deepEqual(visibleLines(), ['', 'replacement', '']);
  await app.upload(file('empty.txt', ''));
  assert.equal(app.elements.lyrics.hidden, true);
  assert.deepEqual(visibleLines(), ['', '', '']);
});

test('context and audio-only display switches do not alter speech or lose playback position', async () => {
  const app = await setup();
  await app.upload(file('song.txt', 'first\nsecond\nthird'));
  await app.fire('start');
  await app.fire('next');
  const count = app.utterances.length;
  app.elements['show-context'].checked = false;
  await app.fire('show-context', 'change');
  assert.equal(app.elements['previous-line'].hidden, true);
  assert.equal(app.elements['next-line'].hidden, true);
  assert.equal(app.elements.lyrics.hidden, false);
  app.elements['show-lyrics'].checked = false;
  await app.fire('show-lyrics', 'change');
  assert.equal(app.elements.lyrics.hidden, true);
  assert.equal(app.elements['show-context'].disabled, true);
  assert.equal(app.utterances.length, count);
  await app.fire('next');
  assert.equal(app.current().text, 'third');
  app.elements['show-lyrics'].checked = true;
  app.elements['show-context'].checked = true;
  await app.fire('show-lyrics', 'change');
  assert.equal(app.elements['current-line'].textContent, 'third');
  assert.equal(app.elements['previous-line'].hidden, false);
  assert.deepEqual(app.requests, ['/lyrics/']);
});

test('voice preview uses selected voice and speed; its canceled errors are ignored', async () => {
  const app = await setup();
  app.elements.voice.value = '2';
  app.elements.rate.value = '0.85';
  await app.fire('preview');
  const preview = app.current();
  assert.equal(preview.voice.voiceURI, 'network');
  assert.equal(preview.lang, 'sv-SE');
  assert.equal(preview.rate, 0.85);
  preview.onerror({ error: 'network' });
  assert.match(app.elements.error.textContent, /Voice preview failed/);
  await app.upload(file('song.txt', 'practice'));
  await app.fire('start');
  preview.onerror({ error: 'canceled' });
  assert.equal(app.elements.error.textContent, '');
  app.current().onerror({ error: 'network' });
  assert.match(app.elements.error.textContent, /Speech could not be played/);
  assert.equal(app.elements.next.disabled, true);
});

test('server listing filters files; encoded filenames load and uploads replace server songs', async () => {
  const name = '01 \u00e5 & #?.txt';
  const app = await setup(async url => url === '/lyrics/' ? {
    ok: true,
    json: async () => [
      { type: 'directory', name: 'folder.txt' },
      { type: 'file', name: 'ignore.pdf' },
      { type: 'file', name }
    ]
  } : { ok: true, arrayBuffer: file(name, 'server phrase').arrayBuffer });
  assert.deepEqual(app.elements['server-files'].children.map(child => child.value), [name]);
  app.elements['server-files'].selectedOptions = [{ value: name }];
  await app.fire('server-files', 'change');
  assert.equal(app.elements['load-server'].disabled, false);
  await app.fire('load-server');
  assert.equal(app.requests[1], `/lyrics/${encodeURIComponent(name)}`);
  assert.equal(app.elements['current-line'].textContent, 'server phrase');
  await app.fire('start');
  assert.equal(app.current().text, 'server phrase');
  await app.upload(file('phone.txt', 'phone phrase'));
  await app.fire('start');
  assert.equal(app.current().text, 'phone phrase');
  assert.equal(app.elements.files.children.length, 1);
});

test('library and file errors are explicit, and library failure does not block phone uploads', async () => {
  const app = await setup(async () => ({ ok: false, status: 503 }));
  assert.match(app.elements['library-error'].textContent, /HTTP 503/);
  await app.upload(file('phone.txt', 'still works'));
  assert.equal(app.elements.start.disabled, false);
  await app.upload({ name: 'bad.txt', arrayBuffer: async () => Uint8Array.of(255).buffer });
  assert.match(app.elements.error.textContent, /UTF-8/);
  assert.equal(app.elements.start.disabled, true);
  await app.upload(file('empty.txt', ' \n '));
  assert.match(app.elements.error.textContent, /contains no text/);
});

test('missing server files report HTTP failure and cannot leave a partial playlist', async () => {
  const app = await setup(async url => url === '/lyrics/' ? {
    ok: true, json: async () => [{ type: 'file', name: 'gone.txt' }]
  } : { ok: false, status: 404 });
  app.elements['server-files'].selectedOptions = [{ value: 'gone.txt' }];
  await app.fire('load-server');
  assert.match(app.elements.error.textContent, /gone.txt: HTTP 404/);
  assert.equal(app.elements.start.disabled, true);
});

test('invalid phrase settings cannot start speech', async () => {
  const app = await setup();
  await app.upload(file('song.txt', 'some words'));
  for (const value of ['0', '21', '2.5', '']) {
    app.elements['chunk-size'].value = value;
    await app.fire('start');
    assert.match(app.elements.error.textContent, /2 to 20 words/);
    assert.equal(app.utterances.length, 0);
  }
});

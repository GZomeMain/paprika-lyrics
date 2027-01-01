const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');

console.log('=== TEST SUITE: Unison Mandatory Attribution Rendering ===');

const jsPath = path.join(__dirname, '..', 'frontend', 'src', 'legacy-app.js');
const js = fs.readFileSync(jsPath, 'utf8').replace(/\r\n/g, '\n');

function extractFunction(src, fnName) {
  const marker = `function ${fnName}(`;
  const start = src.indexOf(marker);
  assert(start >= 0, `Could not find ${fnName} in legacy-app.js`);
  let depth = 0;
  let inBrace = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') {
      depth++;
      inBrace = true;
    } else if (ch === '}') {
      depth--;
      if (inBrace && depth === 0) {
        return src.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unterminated function ${fnName}`);
}

function makeEl(tag, id) {
  return {
    tagName: tag.toUpperCase(),
    id: id || '',
    className: '',
    textContent: '',
    innerHTML: '',
    style: {},
    children: [],
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    remove() {},
  };
}

const elements = {
  'sp-credits-provider-badge': makeEl('span', 'sp-credits-provider-badge'),
  'sp-credits-writers-row': makeEl('div', 'sp-credits-writers-row'),
  'sp-credits-writers': makeEl('span', 'sp-credits-writers'),
  'sp-credits-maker-row': makeEl('div', 'sp-credits-maker-row'),
  'sp-credits-maker': makeEl('span', 'sp-credits-maker'),
  'sp-credits-uploader-row': makeEl('div', 'sp-credits-uploader-row'),
  'sp-credits-uploader': makeEl('span', 'sp-credits-uploader'),
  'sp-credits-empty-hint': makeEl('div', 'sp-credits-empty-hint'),
};

const attrFixture = {
  provider: 'unison',
  provider_label: 'Unison',
  url: 'https://unison.betterlyrics.org/song/J7p4bzqLvCw',
  submitter_name: 'omnyx',
  submitter_url: 'https://unison.betterlyrics.org/curator/abc123',
  songwriters: ['Abel Tesfaye'],
  maker: {
    id: 'abc123',
    username: 'omnyx',
    url: 'https://unison.betterlyrics.org/curator/abc123',
    avatar: null,
  },
  uploader: null,
};

const sandbox = {
  console,
  URL,
  window: {},
  document: {
    getElementById: (id) => elements[id] || null,
    createElement: (tag) => makeEl(tag),
  },
  currentAttribution: attrFixture,
  diagnostics: { source: 'Unison', attribution: attrFixture },
  currentLyricsSource: 'Unison',
  lyrics: [{ text: 'Hello' }],
  escapeHtml: (s) =>
    String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;'),
  formatCreditUsername: (s) => {
    const t = String(s || '').trim();
    return t.startsWith('@') ? t : '@' + t;
  },
};

vm.createContext(sandbox);
vm.runInContext(
  [
    extractFunction(js, 'safeHttpUrl'),
    extractFunction(js, 'resolveAttributionProvider'),
    extractFunction(js, 'renderCreditsInSettings'),
    extractFunction(js, 'appendLyricsCredits'),
  ].join('\n\n'),
  sandbox
);

// 1. Verify #sp-credits-card (Diagnostics tab) renders Unison song link + submitter link
sandbox.renderCreditsInSettings();
assert(
  elements['sp-credits-provider-badge'].innerHTML.includes('Lyrics from Unison'),
  '#sp-credits-provider-badge must display "Lyrics from Unison"'
);
assert(
  elements['sp-credits-provider-badge'].innerHTML.includes(
    'https://unison.betterlyrics.org/song/J7p4bzqLvCw'
  ),
  '#sp-credits-provider-badge must link to Unison song URL'
);
assert(
  elements['sp-credits-provider-badge'].innerHTML.includes('openExternalUrl(this.href)'),
  '#sp-credits-provider-badge link must use openExternalUrl'
);
assert(
  elements['sp-credits-maker'].innerHTML.includes('submitted by'),
  '#sp-credits-maker must include "submitted by"'
);
assert(
  elements['sp-credits-maker'].innerHTML.includes(
    'https://unison.betterlyrics.org/curator/abc123'
  ),
  '#sp-credits-maker must link to Unison curator URL'
);
assert(
  elements['sp-credits-maker'].innerHTML.includes('@omnyx'),
  '#sp-credits-maker must render submitter displayName'
);
assert.strictEqual(elements['sp-credits-empty-hint'].style.display, 'none');

// 2. Verify bottom-of-lyrics #lyrics-credits renders Unison song link + submitter link
const container = makeEl('div', 'lyrics-container');
sandbox.appendLyricsCredits(container, attrFixture, 'Unison');
assert.strictEqual(container.children.length, 1);
const creditsEl = container.children[0];
assert.strictEqual(creditsEl.id, 'lyrics-credits');
const rowEl = creditsEl.children.find((c) => c.className === 'lyrics-credits-attribution');
assert(rowEl, 'lyrics-credits-attribution row must exist');
const rowHtml = rowEl.children.map((c) => c.innerHTML || c.textContent).join(' ');
assert(rowHtml.includes('Lyrics from Unison'), 'bottom credits must include "Lyrics from Unison"');
assert(
  rowHtml.includes('https://unison.betterlyrics.org/song/J7p4bzqLvCw'),
  'bottom credits must link to Unison song URL'
);
assert(rowHtml.includes('submitted by'), 'bottom credits must include "submitted by"');
assert(
  rowHtml.includes('https://unison.betterlyrics.org/curator/abc123'),
  'bottom credits must link to Unison curator URL'
);
assert(rowHtml.includes('openExternalUrl(this.href)'), 'bottom credits links must call openExternalUrl');

console.log('[PASS] Unison song link and submitter link verified in #sp-credits-card and #lyrics-credits');

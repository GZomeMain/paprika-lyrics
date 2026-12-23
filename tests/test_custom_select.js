const assert = require('assert');
const { pathToFileURL } = require('url');
const path = require('path');

console.log('=== TEST SUITE: Custom Dark Glass Select Popovers ===');

function createClassList(initial = []) {
  const set = new Set(initial.filter(Boolean));
  return {
    add: (...names) => names.forEach((n) => n && set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    toggle: (name, force) => {
      if (force === undefined) {
        if (set.has(name)) {
          set.delete(name);
          return false;
        }
        set.add(name);
        return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return !!force;
    },
    contains: (name) => set.has(name),
    toArray: () => Array.from(set),
    get value() {
      return Array.from(set).join(' ');
    },
  };
}

function createMockElement(tagName, ownerDoc) {
  const listeners = new Map();
  const attrs = new Map();
  const children = [];
  const dataset = {};
  let _textContent = '';
  let _value = '';
  let _classList = createClassList();

  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    parentNode: null,
    children,
    dataset,
    style: {},
    hidden: false,
    disabled: false,
    tabIndex: 0,
    isConnected: true,
    scrollHeight: 0,
    rect: { left: 100, top: 100, right: 280, bottom: 132, width: 180, height: 32 },
    get className() {
      return _classList.value;
    },
    set className(val) {
      _classList = createClassList(String(val || '').split(/\s+/));
    },
    get classList() {
      return _classList;
    },
    get nextSibling() {
      if (!el.parentNode) return null;
      const idx = el.parentNode.children.indexOf(el);
      return idx >= 0 ? (el.parentNode.children[idx + 1] || null) : null;
    },
    get id() {
      return attrs.get('id') || '';
    },
    set id(val) {
      attrs.set('id', String(val));
    },
    get textContent() {
      if (children.length && !_textContent) {
        return children.map((c) => c.textContent || '').join('');
      }
      return _textContent;
    },
    set textContent(val) {
      _textContent = String(val ?? '');
      if (_textContent === '') {
        children.length = 0;
      }
    },
    get options() {
      if (el.tagName !== 'SELECT') return [];
      return children.filter((c) => c.tagName === 'OPTION');
    },
    get selectedIndex() {
      if (el.tagName !== 'SELECT') return -1;
      const opts = el.options;
      const byVal = opts.findIndex((o) => o.value === _value);
      if (byVal >= 0) return byVal;
      const bySel = opts.findIndex((o) => o.selected);
      return bySel >= 0 ? bySel : (opts.length ? 0 : -1);
    },
    get value() {
      if (el.tagName === 'SELECT') {
        const opts = el.options;
        if (_value !== '' && opts.some((o) => o.value === _value)) return _value;
        const sel = opts.find((o) => o.selected);
        return sel ? sel.value : (opts[0] ? opts[0].value : _value);
      }
      return _value;
    },
    set value(v) {
      _value = String(v ?? '');
      if (el.tagName === 'SELECT') {
        el.options.forEach((o) => {
          o.selected = o.value === _value;
        });
      }
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = el;
      children.push(child);
      if (el.tagName === 'SELECT' && child.tagName === 'OPTION' && child.selected) {
        _value = child.value;
      }
      el._notifyMutation();
      return child;
    },
    insertBefore(newNode, refNode) {
      if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
      newNode.parentNode = el;
      if (!refNode) {
        children.push(newNode);
      } else {
        const idx = children.indexOf(refNode);
        if (idx >= 0) children.splice(idx, 0, newNode);
        else children.push(newNode);
      }
      el._notifyMutation();
      return newNode;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) {
        children.splice(idx, 1);
        child.parentNode = null;
        el._notifyMutation();
      }
      return child;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      const evt = event || { type: '' };
      if (!evt.target) evt.target = el;
      if (!evt.preventDefault) evt.preventDefault = () => { evt.defaultPrevented = true; };
      if (!evt.stopPropagation) evt.stopPropagation = () => { evt.stopped = true; };
      const list = listeners.get(evt.type) || [];
      list.slice().forEach((fn) => fn(evt));
      if (evt.bubbles && el.parentNode && !evt.stopped) {
        el.parentNode.dispatchEvent(evt);
      }
      return true;
    },
    click() {
      el.dispatchEvent({ type: 'click', bubbles: true, target: el });
    },
    focus() {
      ownerDoc.activeElement = el;
    },
    scrollIntoView() {},
    getBoundingClientRect() {
      return el.rect;
    },
    contains(node) {
      if (node === el) return true;
      return children.some((c) => c.contains && c.contains(node));
    },
    closest(selector) {
      let cur = el;
      while (cur) {
        if (matchesSimple(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelectorAll(selector) {
      const out = [];
      const visit = (node) => {
        for (const ch of node.children || []) {
          if (matchesSimple(ch, selector)) out.push(ch);
          visit(ch);
        }
      };
      visit(el);
      return out;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] || null;
    },
    _mutationObservers: [],
    _notifyMutation() {
      el._mutationObservers.forEach((cb) => cb());
    },
  };
  return el;
}

function matchesSimple(el, selector) {
  if (!el || !el.tagName) return false;
  return selector.split(',').some((part) => {
    const s = part.trim();
    if (!s) return false;
    const tagMatch = s.match(/^([a-zA-Z0-9-]+)/);
    if (tagMatch && el.tagName !== tagMatch[1].toUpperCase()) return false;
    const classMatches = s.match(/\.[a-zA-Z0-9_-]+/g) || [];
    for (const c of classMatches) {
      if (!el.classList.contains(c.slice(1))) return false;
    }
    const idMatch = s.match(/#([a-zA-Z0-9_-]+)/);
    if (idMatch && el.id !== idMatch[1]) return false;
    return true;
  });
}

function createMockDom() {
  const winListeners = new Map();
  const doc = {
    readyState: 'complete',
    activeElement: null,
    createElement(tag) {
      return createMockElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return createMockElement(tag, doc);
    },
    addEventListener() {},
    querySelectorAll(selector) {
      return doc.body.querySelectorAll(selector);
    },
    querySelector(selector) {
      return doc.body.querySelector(selector);
    },
  };
  doc.documentElement = createMockElement('html', doc);
  doc.body = createMockElement('body', doc);
  doc.documentElement.appendChild(doc.body);
  // Enable reduced motion class so close() finalizes synchronously in tests
  doc.body.classList.add('reduce-motion');

  const win = {
    innerWidth: 1024,
    innerHeight: 600,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchEvent(evt) {
      (winListeners.get(evt.type) || []).forEach((fn) => fn(evt));
    },
    matchMedia() {
      return { matches: false };
    },
  };

  class MockMutationObserver {
    constructor(cb) {
      this._cb = cb;
      this._target = null;
    }
    observe(target) {
      this._target = target;
      if (target && target._mutationObservers) {
        target._mutationObservers.push(this._cb);
      }
    }
    disconnect() {
      if (this._target && this._target._mutationObservers) {
        const idx = this._target._mutationObservers.indexOf(this._cb);
        if (idx >= 0) this._target._mutationObservers.splice(idx, 1);
      }
    }
  }

  class MockEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
    }
  }

  global.document = doc;
  global.window = win;
  global.MutationObserver = MockMutationObserver;
  global.Event = MockEvent;
  return { doc, win };
}

(async () => {
  const { doc, win } = createMockDom();
  const modUrl = pathToFileURL(path.join(__dirname, '..', 'frontend', 'src', 'custom-select.js')).href;
  const {
    upgradeCustomSelects,
    syncCustomSelects,
    closeAllCustomSelects,
    computeMenuPlacement,
  } = await import(modUrl);

  // Build test fixture containing all 3 classes
  const providerSel = doc.createElement('select');
  providerSel.id = 'provider-preferred-select';
  providerSel.className = 'provider-select';
  const pOpt1 = doc.createElement('option');
  pOpt1.value = '';
  pOpt1.textContent = 'Auto (follow priority order)';
  pOpt1.selected = true;
  const pOpt2 = doc.createElement('option');
  pOpt2.value = 'spicy';
  pOpt2.textContent = 'Spicy Lyrics';
  providerSel.appendChild(pOpt1);
  providerSel.appendChild(pOpt2);
  doc.body.appendChild(providerSel);

  const custSel = doc.createElement('select');
  custSel.id = 'cust-adlib-style';
  custSel.className = 'cust-select cust-select-sm';
  for (const [val, label] of [['italic', 'Italic'], ['normal', 'Normal'], ['oblique', 'Oblique']]) {
    const o = doc.createElement('option');
    o.value = val;
    o.textContent = label;
    if (val === 'italic') o.selected = true;
    custSel.appendChild(o);
  }
  doc.body.appendChild(custSel);

  const spWrap = doc.createElement('div');
  spWrap.className = 'sp-select-wrap';
  const spSel = doc.createElement('select');
  spSel.id = 'profile-select';
  spSel.className = 'sp-select';
  for (const [val, label] of [['default', 'Default'], ['studio', 'Studio']]) {
    const o = doc.createElement('option');
    o.value = val;
    o.textContent = label;
    if (val === 'default') o.selected = true;
    spSel.appendChild(o);
  }
  spWrap.appendChild(spSel);
  doc.body.appendChild(spWrap);

  // 1. Upgrade preserves native selects and hides them from accessibility/focus
  const upgradedCount = upgradeCustomSelects(doc);
  assert.strictEqual(upgradedCount, 3, 'Should upgrade all 3 selects (.provider-select, .cust-select, .sp-select)');
  assert(spWrap.classList.contains('has-paprika-select'), '.sp-select-wrap should get has-paprika-select class');
  for (const sel of [providerSel, custSel, spSel]) {
    assert(sel.classList.contains('paprika-select-native'), `${sel.id} should be marked paprika-select-native`);
    assert.strictEqual(sel.getAttribute('aria-hidden'), 'true', `${sel.id} should be aria-hidden`);
    assert.strictEqual(sel.tabIndex, -1, `${sel.id} should have tabIndex -1`);
  }
  console.log('[PASS] Upgrades .provider-select, .cust-select, and .sp-select while preserving native selects');

  // 2. Trigger label sync on initial upgrade, programmatic change event, and syncCustomSelects()
  const custTrigger = custSel.parentNode.children[custSel.parentNode.children.indexOf(custSel) + 1];
  assert(custTrigger.classList.contains('paprika-select-trigger'), 'Trigger should follow native select');
  assert.strictEqual(custTrigger.textContent, 'Italic', 'Initial trigger label should match selected option');

  custSel.value = 'oblique';
  custSel.dispatchEvent(new Event('change', { bubbles: true }));
  assert.strictEqual(custTrigger.textContent, 'Oblique', 'Trigger label should sync on native change event');

  custSel.value = 'normal';
  syncCustomSelects(doc);
  assert.strictEqual(custTrigger.textContent, 'Normal', 'Trigger label should sync via syncCustomSelects()');
  console.log('[PASS] Trigger label syncs on initial upgrade, native change, and syncCustomSelects()');

  // 3. Option selection updates select.value and dispatches bubbling native change event
  let changeFired = 0;
  let lastValue = '';
  custSel.addEventListener('change', () => {
    changeFired++;
    lastValue = custSel.value;
  });
  custTrigger.click();
  const openMenu = doc.body.querySelector('.paprika-select-menu');
  assert(openMenu && !openMenu.hidden, 'Portal menu should be mounted on document.body and visible');
  assert.strictEqual(custTrigger.getAttribute('aria-expanded'), 'true', 'Trigger aria-expanded should be true when open');

  const options = openMenu.querySelectorAll('.paprika-select-option');
  assert.strictEqual(options.length, 3, 'Menu should render all 3 options');
  options[2].dispatchEvent({ type: 'click', bubbles: true, target: options[2] });
  assert.strictEqual(custSel.value, 'oblique', 'Clicking option should update native select.value');
  assert.strictEqual(changeFired, 1, 'Clicking option should dispatch native change event');
  assert.strictEqual(lastValue, 'oblique', 'Change handler should observe new select.value');
  assert.strictEqual(custTrigger.getAttribute('aria-expanded'), 'false', 'Menu should close after selection');
  assert.strictEqual(custTrigger.textContent, 'Oblique', 'Trigger label should update after selection');
  console.log('[PASS] Option selection updates select.value and dispatches native change event');

  // 4. Keyboard navigation: ArrowDown opens, ArrowDown moves focus, Enter selects, Escape closes
  let spChanges = 0;
  spSel.addEventListener('change', () => { spChanges++; });
  const spTrigger = spWrap.querySelector('.paprika-select-trigger');
  spTrigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  const spMenu = doc.body.querySelector('.paprika-select-menu');
  assert(spMenu && !spMenu.hidden, 'ArrowDown should open closed menu');
  spTrigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  const spOpts = spMenu.querySelectorAll('.paprika-select-option');
  assert(spOpts[1].classList.contains('is-focused'), 'Second ArrowDown should move focus to next option');
  spTrigger.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.strictEqual(spSel.value, 'studio', 'Enter should select focused option');
  assert.strictEqual(spChanges, 1, 'Enter selection should dispatch change event');
  assert.strictEqual(spTrigger.getAttribute('aria-expanded'), 'false', 'Enter should close menu');

  spTrigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  assert.strictEqual(spTrigger.getAttribute('aria-expanded'), 'true', 'Menu should reopen');
  spTrigger.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.strictEqual(spTrigger.getAttribute('aria-expanded'), 'false', 'Escape should close menu');
  assert.strictEqual(doc.activeElement, spTrigger, 'Escape should restore focus to trigger');
  console.log('[PASS] Keyboard navigation (ArrowDown / Enter / Escape) works correctly');

  // 5. MutationObserver syncs dynamically repopulated options
  const pTrigger = doc.body.children[doc.body.children.indexOf(providerSel) + 1];
  assert.strictEqual(pTrigger.textContent, 'Auto (follow priority order)');
  providerSel.textContent = '';
  const pNew = doc.createElement('option');
  pNew.value = 'unison';
  pNew.textContent = 'Unison Community';
  pNew.selected = true;
  providerSel.appendChild(pNew);
  assert.strictEqual(pTrigger.textContent, 'Unison Community', 'MutationObserver should sync newly populated options');
  console.log('[PASS] MutationObserver syncs dynamic option mutations');

  // 6. Viewport flip logic (flips upward when space below is insufficient)
  const nearBottom = computeMenuPlacement(
    { left: 100, top: 520, right: 280, bottom: 552, width: 180, height: 32 },
    { width: 1024, height: 600 },
    220,
    180,
  );
  assert.strictEqual(nearBottom.placement, 'top', 'Menu near viewport bottom should flip upward');
  assert(nearBottom.bottom !== null && nearBottom.top === null, 'Flipped menu should anchor via bottom');

  const nearTop = computeMenuPlacement(
    { left: 100, top: 40, right: 280, bottom: 72, width: 180, height: 32 },
    { width: 1024, height: 600 },
    220,
    180,
  );
  assert.strictEqual(nearTop.placement, 'bottom', 'Menu near viewport top should open downward');
  assert(nearTop.top !== null && nearTop.bottom === null, 'Downward menu should anchor via top');
  console.log('[PASS] Viewport flip logic opens downward near top and flips upward near bottom');

  closeAllCustomSelects();
  console.log('>>> ALL CUSTOM SELECT TESTS PASSED! <<<');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

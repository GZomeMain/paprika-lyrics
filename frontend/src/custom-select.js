// @ts-check
/**
 * Progressive-enhancement dark glass custom select popovers with
 * Dynamic Island spring physics.
 *
 * Upgrades `.provider-select`, `.cust-select`, and `.sp-select` `<select>`
 * elements in place while keeping the native `<select>` intact in the DOM
 * (visually hidden, `tabIndex = -1`, `aria-hidden="true"`) so existing callers
 * and tests reading/writing `select.value` or listening to `change` continue
 * working unchanged.
 */

import { prefersReducedMotion } from './ui-motion.js';

export const SELECT_SELECTOR = 'select.provider-select, select.cust-select, select.sp-select';
const CLOSE_DURATION_MS = 150;
const MENU_OFFSET_PX = 6;
const VIEWPORT_MARGIN_PX = 10;
const MIN_MENU_HEIGHT_PX = 120;
const MAX_MENU_HEIGHT_PX = 260;

/** @type {WeakMap<HTMLSelectElement, SelectController>} */
const controllers = new WeakMap();
/** @type {Set<SelectController>} */
const activeControllers = new Set();
/** @type {SelectController | null} */
let openController = null;
let globalListenersBound = false;
let autoInitBound = false;
let menuIdCounter = 0;

/**
 * Computes fixed viewport placement for a portal-mounted popover menu.
 * Auto-flips upward when there isn't enough room below the trigger.
 *
 * @param {{ left: number, top: number, right: number, bottom: number, width: number, height: number }} rect
 * @param {{ width: number, height: number }} viewport
 * @param {number} desiredHeight
 * @param {number} [desiredWidth]
 * @returns {{ placement: 'top' | 'bottom', left: number, top: number | null, bottom: number | null, width: number, maxHeight: number }}
 */
export function computeMenuPlacement(rect, viewport, desiredHeight, desiredWidth) {
  const vw = Math.max(200, viewport.width || 800);
  const vh = Math.max(200, viewport.height || 600);
  const spaceBelow = vh - rect.bottom - MENU_OFFSET_PX - VIEWPORT_MARGIN_PX;
  const spaceAbove = rect.top - MENU_OFFSET_PX - VIEWPORT_MARGIN_PX;
  const needed = Math.min(Math.max(desiredHeight || 160, 48), MAX_MENU_HEIGHT_PX);

  /** @type {'top' | 'bottom'} */
  let placement = 'bottom';
  if (spaceBelow < needed && spaceAbove > spaceBelow) {
    placement = 'top';
  }

  const available = placement === 'bottom' ? spaceBelow : spaceAbove;
  const maxHeight = Math.max(
    Math.min(MIN_MENU_HEIGHT_PX, Math.max(48, available)),
    Math.min(MAX_MENU_HEIGHT_PX, Math.max(48, available)),
  );

  const width = Math.min(
    Math.max(rect.width || 160, desiredWidth || rect.width || 160),
    Math.min(320, vw - VIEWPORT_MARGIN_PX * 2),
  );

  let left = rect.left;
  if (left + width > vw - VIEWPORT_MARGIN_PX) {
    left = rect.right - width;
  }
  if (left < VIEWPORT_MARGIN_PX) {
    left = VIEWPORT_MARGIN_PX;
  }

  if (placement === 'bottom') {
    return {
      placement,
      left: Math.round(left),
      top: Math.round(rect.bottom + MENU_OFFSET_PX),
      bottom: null,
      width: Math.round(width),
      maxHeight: Math.round(maxHeight),
    };
  }
  return {
    placement,
    left: Math.round(left),
    top: null,
    bottom: Math.round(vh - rect.top + MENU_OFFSET_PX),
    width: Math.round(width),
    maxHeight: Math.round(maxHeight),
  };
}

/**
 * @returns {SVGElement}
 */
function createChevronSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'paprika-select-chevron');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const poly = document.createElementNS(ns, 'polyline');
  poly.setAttribute('points', '6 9 12 15 18 9');
  svg.appendChild(poly);
  return svg;
}

/**
 * @returns {SVGElement}
 */
function createCheckSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'paprika-select-check');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const poly = document.createElementNS(ns, 'polyline');
  poly.setAttribute('points', '3.5 8.5 6.5 11.5 12.5 4.5');
  svg.appendChild(poly);
  return svg;
}

/**
 * @param {HTMLSelectElement} select
 * @returns {HTMLOptionElement | null}
 */
function getSelectedOption(select) {
  const options = select.options;
  if (!options || options.length === 0) return null;
  if (typeof select.selectedIndex === 'number' && select.selectedIndex >= 0 && options[select.selectedIndex]) {
    return options[select.selectedIndex];
  }
  const val = select.value;
  for (let i = 0; i < options.length; i++) {
    if (options[i].value === val) return options[i];
  }
  return options[0] || null;
}

/**
 * @param {HTMLSelectElement} select
 */
function applyTriggerClasses(select, trigger) {
  trigger.classList.toggle('paprika-select-trigger--provider', select.classList.contains('provider-select'));
  trigger.classList.toggle('paprika-select-trigger--cust', select.classList.contains('cust-select'));
  trigger.classList.toggle('paprika-select-trigger--sm', select.classList.contains('cust-select-sm'));
  trigger.classList.toggle('paprika-select-trigger--sp', select.classList.contains('sp-select'));
}

/**
 * @param {HTMLSelectElement} select
 */
function findAriaLabel(select) {
  const explicit = select.getAttribute && select.getAttribute('aria-label');
  if (explicit) return explicit;
  if (select.id && typeof document.querySelector === 'function') {
    const label = document.querySelector(`label[for="${select.id}"]`);
    if (label && label.textContent) return label.textContent.trim();
  }
  return '';
}

class SelectController {
  /**
   * @param {HTMLSelectElement} select
   */
  constructor(select) {
    this.select = select;
    this.menuId = `paprika-select-menu-${++menuIdCounter}`;
    this.isOpen = false;
    this.focusedIndex = -1;
    /** @type {number | ReturnType<typeof setTimeout> | null} */
    this.closeTimer = null;
    /** @type {number | null} */
    this.openRaf = null;
    /** @type {MutationObserver | null} */
    this.observer = null;
    /** @type {HTMLElement[]} */
    this.optionNodes = [];

    // Hide the native select while preserving it in the DOM
    select.classList.add('paprika-select-native');
    select.setAttribute('aria-hidden', 'true');
    select.tabIndex = -1;

    const wrap = select.closest ? select.closest('.sp-select-wrap') : null;
    if (wrap) wrap.classList.add('has-paprika-select');

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'paprika-select-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', this.menuId);
    applyTriggerClasses(select, trigger);

    const ariaLabel = findAriaLabel(select);
    if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel);

    const labelSpan = document.createElement('span');
    labelSpan.className = 'paprika-select-label';
    trigger.appendChild(labelSpan);
    trigger.appendChild(createChevronSvg());

    this.trigger = trigger;
    this.labelSpan = labelSpan;

    // Insert trigger immediately after the native select
    if (select.parentNode) {
      select.parentNode.insertBefore(trigger, select.nextSibling);
    }

    // Create portal menu element (mounted lazily on document.body when opened)
    const menu = document.createElement('div');
    menu.id = this.menuId;
    menu.className = 'paprika-select-menu';
    menu.setAttribute('role', 'listbox');
    if (ariaLabel) menu.setAttribute('aria-label', ariaLabel);
    menu.hidden = true;
    this.menu = menu;

    this.onTriggerClick = this.handleTriggerClick.bind(this);
    this.onTriggerKeyDown = this.handleTriggerKeyDown.bind(this);
    this.onNativeChange = this.handleNativeChange.bind(this);
    this.onMenuClick = this.handleMenuClick.bind(this);

    trigger.addEventListener('click', this.onTriggerClick);
    trigger.addEventListener('keydown', this.onTriggerKeyDown);
    select.addEventListener('change', this.onNativeChange);
    menu.addEventListener('click', this.onMenuClick);

    if (typeof MutationObserver !== 'undefined') {
      this.observer = new MutationObserver(() => {
        this.sync();
      });
      this.observer.observe(select, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['selected', 'disabled', 'label'],
      });
    }

    this.sync();
  }

  sync() {
    const sel = this.select;
    const isDisabled = Boolean(sel.disabled);
    this.trigger.disabled = isDisabled;
    this.trigger.classList.toggle('is-disabled', isDisabled);
    applyTriggerClasses(sel, this.trigger);

    const selectedOpt = getSelectedOption(sel);
    this.labelSpan.textContent = selectedOpt ? (selectedOpt.textContent || '') : '';
    if (this.isOpen) {
      this.renderOptions();
    }
  }

  renderOptions() {
    const menu = this.menu;
    menu.textContent = '';
    this.optionNodes = [];

    const sel = this.select;
    const options = Array.from(sel.options || []);
    const currentValue = sel.value;
    let lastGroupLabel = null;

    options.forEach((opt, index) => {
      const parent = opt.parentElement;
      const groupLabel = (parent && parent.tagName === 'OPTGROUP')
        ? (parent.getAttribute('label') || null)
        : null;
      if (groupLabel && groupLabel !== lastGroupLabel) {
        const hdr = document.createElement('div');
        hdr.className = 'paprika-select-group-label';
        hdr.setAttribute('role', 'presentation');
        hdr.textContent = groupLabel;
        menu.appendChild(hdr);
        lastGroupLabel = groupLabel;
      } else if (!groupLabel && lastGroupLabel !== null) {
        const sep = document.createElement('div');
        sep.className = 'paprika-select-group-sep';
        sep.setAttribute('role', 'presentation');
        menu.appendChild(sep);
        lastGroupLabel = null;
      }
      const isSelected = opt.value === currentValue || (currentValue === '' && opt.selected);
      const isDisabled = Boolean(opt.disabled);

      const item = document.createElement('div');
      item.className = 'paprika-select-option';
      if (isSelected) item.classList.add('is-selected');
      if (isDisabled) item.classList.add('is-disabled');
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      if (isDisabled) item.setAttribute('aria-disabled', 'true');
      item.dataset.value = opt.value;
      item.dataset.index = String(index);

      const text = document.createElement('span');
      text.className = 'paprika-select-option-label';
      text.textContent = opt.textContent || '';
      item.appendChild(text);

      if (isSelected) {
        item.appendChild(createCheckSvg());
      }

      item.addEventListener('mouseenter', () => {
        if (!isDisabled) this.setFocusedIndex(index, false);
      });

      menu.appendChild(item);
      this.optionNodes.push(item);
    });
  }

  /**
   * @param {number} index
   * @param {boolean} [scrollIntoView=true]
   */
  setFocusedIndex(index, scrollIntoView = true) {
    if (!this.optionNodes.length) {
      this.focusedIndex = -1;
      return;
    }
    const clamped = Math.max(0, Math.min(this.optionNodes.length - 1, index));
    this.focusedIndex = clamped;
    this.optionNodes.forEach((node, i) => {
      node.classList.toggle('is-focused', i === clamped);
    });
    if (scrollIntoView) {
      const target = this.optionNodes[clamped];
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  /**
   * @param {number} startIndex
   * @param {1 | -1} delta
   * @returns {number}
   */
  findNextEnabledIndex(startIndex, delta) {
    const opts = this.select.options;
    if (!opts || !opts.length) return -1;
    let idx = startIndex;
    for (let i = 0; i < opts.length; i++) {
      idx += delta;
      if (idx < 0 || idx >= opts.length) return startIndex >= 0 ? startIndex : 0;
      if (!opts[idx].disabled) return idx;
    }
    return startIndex >= 0 ? startIndex : 0;
  }

  positionMenu() {
    if (!this.trigger.getBoundingClientRect) return;
    const rect = this.trigger.getBoundingClientRect();
    const viewport = {
      width: typeof window !== 'undefined' ? window.innerWidth : 1024,
      height: typeof window !== 'undefined' ? window.innerHeight : 768,
    };

    const optionCount = this.select.options ? this.select.options.length : 0;
    const estimatedHeight = Math.min(MAX_MENU_HEIGHT_PX, Math.max(44, optionCount * 34 + 12));
    const measuredHeight = this.menu.scrollHeight > 0 ? this.menu.scrollHeight : estimatedHeight;
    const placement = computeMenuPlacement(rect, viewport, measuredHeight, Math.max(rect.width, 160));

    this.menu.dataset.placement = placement.placement;
    this.menu.style.left = `${placement.left}px`;
    this.menu.style.minWidth = `${placement.width}px`;
    this.menu.style.maxHeight = `${placement.maxHeight}px`;
    if (placement.placement === 'bottom') {
      this.menu.style.top = `${placement.top}px`;
      this.menu.style.bottom = 'auto';
    } else {
      this.menu.style.top = 'auto';
      this.menu.style.bottom = `${placement.bottom}px`;
    }
  }

  open() {
    if (this.select.disabled) return;
    if (openController && openController !== this) {
      openController.close(false);
    }
    if (this.closeTimer !== null) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    if (this.openRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.openRaf);
      this.openRaf = null;
    }

    // Re-sync label and options from live select state before displaying
    this.isOpen = true;
    openController = this;
    this.sync();
    this.renderOptions();

    const menu = this.menu;
    if (document.body && menu.parentNode !== document.body) {
      document.body.appendChild(menu);
    }
    menu.hidden = false;
    menu.classList.remove('is-closing');
    menu.classList.remove('is-open');
    this.positionMenu();

    this.trigger.classList.add('is-open');
    this.trigger.setAttribute('aria-expanded', 'true');

    // Focus currently selected option
    const selectedIdx = Math.max(0, this.optionNodes.findIndex((n) => n.classList.contains('is-selected')));
    this.setFocusedIndex(selectedIdx, true);

    if (prefersReducedMotion()) {
      menu.classList.add('is-open');
    } else if (typeof requestAnimationFrame === 'function') {
      this.openRaf = requestAnimationFrame(() => {
        this.openRaf = null;
        if (this.isOpen) menu.classList.add('is-open');
      });
    } else {
      menu.classList.add('is-open');
    }
  }

  /**
   * @param {boolean} [restoreFocus=false]
   */
  close(restoreFocus = false) {
    if (!this.isOpen && this.menu.hidden) return;
    this.isOpen = false;
    if (openController === this) openController = null;

    if (this.openRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.openRaf);
      this.openRaf = null;
    }

    this.trigger.classList.remove('is-open');
    this.trigger.setAttribute('aria-expanded', 'false');

    const menu = this.menu;
    menu.classList.remove('is-open');

    const finalize = () => {
      this.closeTimer = null;
      if (this.isOpen) return;
      menu.classList.remove('is-closing');
      menu.hidden = true;
      if (menu.parentNode) {
        menu.parentNode.removeChild(menu);
      }
    };

    if (prefersReducedMotion()) {
      finalize();
    } else {
      menu.classList.add('is-closing');
      if (this.closeTimer !== null) clearTimeout(this.closeTimer);
      this.closeTimer = setTimeout(finalize, CLOSE_DURATION_MS);
    }

    if (restoreFocus && typeof this.trigger.focus === 'function') {
      this.trigger.focus();
    }
  }

  /**
   * @param {number} index
   */
  selectIndex(index) {
    const opts = this.select.options;
    if (!opts || !opts[index] || opts[index].disabled) return;
    const opt = opts[index];
    this.select.value = opt.value;
    this.labelSpan.textContent = opt.textContent || '';
    this.close(true);
    this.select.dispatchEvent(new Event('change', { bubbles: true }));
    this.sync();
  }

  /**
   * @param {MouseEvent} e
   */
  handleTriggerClick(e) {
    e.stopPropagation();
    if (this.isOpen) {
      this.close(false);
    } else {
      this.open();
    }
  }

  /**
   * @param {KeyboardEvent} e
   */
  handleTriggerKeyDown(e) {
    if (this.select.disabled) return;
    const opts = this.select.options;
    if (!opts || !opts.length) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!this.isOpen) {
        this.open();
        return;
      }
      this.setFocusedIndex(this.findNextEnabledIndex(this.focusedIndex, 1), true);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!this.isOpen) {
        this.open();
        return;
      }
      this.setFocusedIndex(this.findNextEnabledIndex(this.focusedIndex, -1), true);
    } else if (e.key === 'Home' && this.isOpen) {
      e.preventDefault();
      const first = this.findNextEnabledIndex(-1, 1);
      this.setFocusedIndex(first, true);
    } else if (e.key === 'End' && this.isOpen) {
      e.preventDefault();
      const last = this.findNextEnabledIndex(opts.length, -1);
      this.setFocusedIndex(last, true);
    } else if (e.key === 'Enter' || e.key === ' ') {
      if (this.isOpen) {
        e.preventDefault();
        if (this.focusedIndex >= 0) {
          this.selectIndex(this.focusedIndex);
        }
      }
    } else if (e.key === 'Escape' && this.isOpen) {
      e.preventDefault();
      e.stopPropagation();
      this.close(true);
    } else if (e.key === 'Tab' && this.isOpen) {
      this.close(false);
    }
  }

  handleNativeChange() {
    this.sync();
  }

  /**
   * @param {MouseEvent} e
   */
  handleMenuClick(e) {
    e.stopPropagation();
    const target = /** @type {HTMLElement | null} */ (e.target);
    const item = /** @type {HTMLElement | null} */ (target && target.closest ? target.closest('.paprika-select-option') : null);
    if (!item || item.classList.contains('is-disabled')) return;
    const idx = parseInt(item.dataset.index || '-1', 10);
    if (idx >= 0) {
      this.selectIndex(idx);
    }
  }

  destroy() {
    if (this.closeTimer !== null) clearTimeout(this.closeTimer);
    if (this.openRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.openRaf);
    }
    if (this.observer) this.observer.disconnect();
    this.trigger.removeEventListener('click', this.onTriggerClick);
    this.trigger.removeEventListener('keydown', this.onTriggerKeyDown);
    this.select.removeEventListener('change', this.onNativeChange);
    this.menu.removeEventListener('click', this.onMenuClick);
    if (this.menu.parentNode) this.menu.parentNode.removeChild(this.menu);
    if (this.trigger.parentNode) this.trigger.parentNode.removeChild(this.trigger);
    this.select.classList.remove('paprika-select-native');
    this.select.removeAttribute('aria-hidden');
    if (openController === this) openController = null;
    activeControllers.delete(this);
    controllers.delete(this.select);
  }
}

function bindGlobalListeners() {
  if (globalListenersBound || typeof window === 'undefined' || typeof document === 'undefined') return;
  globalListenersBound = true;

  // Outside click closes the open menu
  window.addEventListener('pointerdown', (e) => {
    if (!openController) return;
    const target = /** @type {Node | null} */ (e.target);
    if (!target) return;
    if (openController.trigger.contains(target) || openController.menu.contains(target)) {
      return;
    }
    openController.close(false);
  }, true);

  // Close on ancestor scroll (ignore scrolls inside the menu itself)
  window.addEventListener('scroll', (e) => {
    if (!openController) return;
    const target = /** @type {Node | null} */ (e.target);
    if (target && (target === openController.menu || (openController.menu.contains && openController.menu.contains(target)))) {
      return;
    }
    openController.close(false);
  }, true);

  // Close on resize so coordinates never go stale
  window.addEventListener('resize', () => {
    if (openController) openController.close(false);
  });
}

/**
 * Closes any currently open custom select popover.
 * @param {{ restoreFocus?: boolean }} [opts]
 * @returns {boolean} True if a menu was open and closed.
 */
export function closeAllCustomSelects(opts = {}) {
  if (!openController) return false;
  openController.close(Boolean(opts.restoreFocus));
  return true;
}

/**
 * Upgrades all matching `<select>` elements inside `root` (defaults to `document`)
 * and syncs any that are already upgraded.
 *
 * @param {ParentNode} [root]
 * @returns {number} Number of controls upgraded or synced.
 */
export function upgradeCustomSelects(root) {
  if (typeof document === 'undefined') return 0;
  bindGlobalListeners();
  const scope = root || document;
  if (typeof scope.querySelectorAll !== 'function') return 0;

  // Prune detached controllers so WeakMap/Set don't retain removed rows
  activeControllers.forEach((ctrl) => {
    if (ctrl.select.isConnected === false) {
      ctrl.destroy();
    }
  });

  const nodes = scope.querySelectorAll(SELECT_SELECTOR);
  let count = 0;
  nodes.forEach((node) => {
    const sel = /** @type {HTMLSelectElement} */ (node);
    const existing = controllers.get(sel);
    if (existing) {
      existing.sync();
    } else {
      const ctrl = new SelectController(sel);
      controllers.set(sel, ctrl);
      activeControllers.add(ctrl);
    }
    count++;
  });
  return count;
}

/**
 * Syncs trigger labels and active option states for all upgraded `<select>` elements,
 * upgrading any newly inserted selects automatically.
 *
 * @param {ParentNode} [root]
 * @returns {number}
 */
export function syncCustomSelects(root) {
  return upgradeCustomSelects(root);
}

/**
 * Schedules automatic initial upgrade once the DOM is ready.
 */
export function initCustomSelectAutoUpgrade() {
  if (autoInitBound || typeof document === 'undefined') return;
  autoInitBound = true;
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      syncCustomSelects();
    }, { once: true });
  } else {
    syncCustomSelects();
  }
}

export const CustomSelect = {
  upgradeCustomSelects,
  syncCustomSelects,
  closeAllCustomSelects,
  computeMenuPlacement,
  initCustomSelectAutoUpgrade,
};

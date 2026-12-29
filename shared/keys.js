// Physical key-binding helpers shared across Web, Chrome Extension, and Desktop.
// Stores canonical physical `event.code` combos (e.g. "Alt+Shift+Digit1") so
// bindings keep working across Shift/Option symbols and non-Latin keyboard layouts.

const MODIFIER_CODES = new Set([
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
  'OSLeft',
  'OSRight',
  'AltGraph',
  'CapsLock',
  'NumLock',
  'ScrollLock',
]);

const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'];

const CODE_LABEL_MAP = {
  Space: 'Space',
  Enter: 'Enter',
  NumpadEnter: 'NumEnter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Del',
  Insert: 'Ins',
  Home: 'Home',
  End: 'End',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Comma: ',',
  Period: '.',
  Slash: '/',
  NumpadAdd: 'Num+',
  NumpadSubtract: 'Num-',
  NumpadMultiply: 'Num*',
  NumpadDivide: 'Num/',
  NumpadDecimal: 'Num.',
};

const RESERVED_COMBOS = new Set([
  'Ctrl+KeyT',
  'Ctrl+KeyW',
  'Ctrl+KeyN',
  'Ctrl+KeyR',
  'Ctrl+KeyL',
  'Ctrl+KeyQ',
  'Ctrl+KeyH',
  'Ctrl+KeyJ',
  'Ctrl+Shift+KeyT',
  'Ctrl+Shift+KeyN',
  'Ctrl+Shift+KeyI',
  'Ctrl+Tab',
  'Alt+F4',
  'Alt+Tab',
  'Meta+KeyT',
  'Meta+KeyW',
  'Meta+KeyN',
  'Meta+KeyR',
  'Meta+KeyL',
  'Meta+KeyQ',
  'Meta+Space',
]);

/**
 * Returns true if the event target is an editable field where typing should
 * never fire soundboard shortcuts.
 */
export function isEditableTarget(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = String(target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (target.isContentEditable) return true;
  if (typeof target.closest === 'function') {
    const editable = target.closest(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]'
    );
    if (editable) return true;
  }
  return false;
}

/**
 * Converts a KeyboardEvent into a canonical physical combo string such as
 * "Alt+Shift+Digit1", or returns null for bare modifier presses / Escape.
 */
export function eventToCombo(event) {
  if (!event || !event.code) return null;
  const code = event.code;
  if (MODIFIER_CODES.has(code) || code === 'Escape') return null;

  const altGraph =
    typeof event.getModifierState === 'function' && event.getModifierState('AltGraph');

  const mods = [];
  if (event.ctrlKey && !altGraph) mods.push('Ctrl');
  if (event.altKey || altGraph) mods.push('Alt');
  if (event.shiftKey) mods.push('Shift');
  if (event.metaKey) mods.push('Meta');

  return mods.length ? `${mods.join('+')}+${code}` : code;
}

/**
 * Normalizes a combo string by ordering modifiers canonically.
 */
export function normalizeCombo(combo) {
  if (!combo || typeof combo !== 'string') return '';
  const parts = combo
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return '';

  const key = parts[parts.length - 1];
  const modSet = new Set(parts.slice(0, -1));
  const orderedMods = MODIFIER_ORDER.filter((m) => modSet.has(m));
  return orderedMods.length ? `${orderedMods.join('+')}+${key}` : key;
}

/**
 * Formats a physical combo string (e.g. "Alt+Shift+Digit1") into a concise
 * human-readable label (e.g. "Alt+Shift+1").
 */
export function formatCombo(combo, { isMac = detectMac() } = {}) {
  const normalized = normalizeCombo(combo);
  if (!normalized) return '';
  const parts = normalized.split('+');
  const code = parts.pop();

  const modLabels = parts.map((m) => {
    if (isMac) {
      if (m === 'Meta') return 'Cmd';
      if (m === 'Alt') return 'Opt';
    }
    return m;
  });

  let keyLabel = CODE_LABEL_MAP[code] || code;
  if (/^Digit[0-9]$/.test(code)) keyLabel = code.slice(5);
  else if (/^Key[A-Z]$/.test(code)) keyLabel = code.slice(3);
  else if (/^Numpad[0-9]$/.test(code)) keyLabel = `Num${code.slice(6)}`;

  return modLabels.length ? `${modLabels.join('+')}+${keyLabel}` : keyLabel;
}

/**
 * Returns true if the combo clashes with common browser or OS shortcuts.
 */
export function isReservedCombo(combo) {
  return RESERVED_COMBOS.has(normalizeCombo(combo));
}

/**
 * Checks whether another sound already uses the given combo.
 */
export function findConflict(bindings, combo, excludeSoundId = null) {
  const target = normalizeCombo(combo);
  if (!target || !bindings) return null;
  for (const [soundId, boundCombo] of Object.entries(bindings)) {
    if (soundId === excludeSoundId) continue;
    if (normalizeCombo(boundCombo) === target) return soundId;
  }
  return null;
}

/**
 * Returns a soundId bound to `combo`, or null if unbound.
 */
export function findSoundByCombo(bindings, combo) {
  const target = normalizeCombo(combo);
  if (!target || !bindings) return null;
  for (const [soundId, boundCombo] of Object.entries(bindings)) {
    if (normalizeCombo(boundCombo) === target) return soundId;
  }
  return null;
}

/**
 * Returns true for single unmodified keys that can easily trigger by accident.
 */
export function isSingleKeyCombo(combo) {
  const normalized = normalizeCombo(combo);
  return Boolean(normalized) && !normalized.includes('+');
}

export function detectMac() {
  if (typeof navigator === 'undefined') return false;
  const plat = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '';
  return /mac/i.test(plat);
}

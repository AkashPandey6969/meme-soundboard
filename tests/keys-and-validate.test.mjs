import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  eventToCombo,
  findConflict,
  findSoundByCombo,
  formatCombo,
  isEditableTarget,
  isReservedCombo,
  isSingleKeyCombo,
  normalizeCombo,
} from '../shared/keys.js';
import { validateCatalog } from '../scripts/validate-sounds.mjs';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');

test('eventToCombo uses physical event.code and orders modifiers', () => {
  assert.equal(
    eventToCombo({ code: 'Digit1', shiftKey: true, altKey: true, ctrlKey: false, metaKey: false }),
    'Alt+Shift+Digit1'
  );
  assert.equal(
    eventToCombo({ code: 'KeyA', shiftKey: false, altKey: false, ctrlKey: true, metaKey: true }),
    'Ctrl+Meta+KeyA'
  );
  assert.equal(
    eventToCombo({ code: 'ShiftLeft', shiftKey: true, altKey: false, ctrlKey: false, metaKey: false }),
    null
  );
  assert.equal(
    eventToCombo({ code: 'Escape', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }),
    null
  );
  // AltGraph should map to Alt rather than sticking Ctrl+Alt.
  assert.equal(
    eventToCombo({
      code: 'KeyE',
      ctrlKey: true,
      altKey: true,
      shiftKey: false,
      metaKey: false,
      getModifierState: (m) => m === 'AltGraph',
    }),
    'Alt+KeyE'
  );
});

test('normalizeCombo & formatCombo produce clean cross-platform labels', () => {
  assert.equal(normalizeCombo('Shift+Alt+Digit2'), 'Alt+Shift+Digit2');
  assert.equal(formatCombo('Alt+Shift+Digit1', { isMac: false }), 'Alt+Shift+1');
  assert.equal(formatCombo('Meta+Alt+KeyM', { isMac: true }), 'Opt+Cmd+M');
  assert.equal(formatCombo('Numpad7', { isMac: false }), 'Num7');
});

test('conflict, lookup, reserved, and single-key helpers', () => {
  const bindings = {
    'air-horn': 'Alt+Shift+Digit1',
    'bass-boom': 'Ctrl+Alt+KeyB',
  };
  assert.equal(findConflict(bindings, 'Shift+Alt+Digit1'), 'air-horn');
  assert.equal(findConflict(bindings, 'Alt+Shift+Digit1', 'air-horn'), null);
  assert.equal(findSoundByCombo(bindings, 'Alt+Ctrl+KeyB'), 'bass-boom');
  assert.equal(isReservedCombo('Ctrl+KeyT'), true);
  assert.equal(isReservedCombo('Alt+Shift+Digit1'), false);
  assert.equal(isSingleKeyCombo('KeyZ'), true);
  assert.equal(isSingleKeyCombo('Alt+KeyZ'), false);
});

test('isEditableTarget detects form inputs and contenteditable ancestors', () => {
  assert.equal(isEditableTarget({ tagName: 'INPUT' }), true);
  assert.equal(isEditableTarget({ tagName: 'textarea' }), true);
  assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(
    isEditableTarget({
      tagName: 'SPAN',
      isContentEditable: false,
      closest: (sel) => (sel.includes('contenteditable') ? {} : null),
    }),
    true
  );
  assert.equal(isEditableTarget({ tagName: 'BUTTON', isContentEditable: false }), false);
});

test('shared/sounds.json passes catalog validation', () => {
  const catalogPath = path.join(ROOT, 'shared', 'sounds.json');
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const { errors, warnings } = validateCatalog(catalog, {
    sharedDir: path.join(ROOT, 'shared'),
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test('validateCatalog rejects duplicate IDs, missing CC-BY attribution, and bad presets', () => {
  const bad = {
    version: 1,
    packs: [{ id: 'global', name: 'Global' }],
    sounds: [
      {
        id: 'clip-one',
        name: 'One',
        pack: 'global',
        synth: 'not-real',
        source: 'test',
        license: 'CC-BY-4.0',
        attribution: '',
      },
      {
        id: 'clip-one',
        name: 'Dup',
        pack: 'missing-pack',
        file: '../secret.mp3',
        source: '',
        license: '',
      },
    ],
  };
  const { errors } = validateCatalog(bad, { sharedDir: path.join(ROOT, 'shared') });
  assert.ok(errors.some((e) => e.includes('unknown synth preset')));
  assert.ok(errors.some((e) => e.includes('attribution is required')));
  assert.ok(errors.some((e) => e.includes('Duplicate sound id')));
  assert.ok(errors.some((e) => e.includes('unknown pack')));
  assert.ok(errors.some((e) => e.includes('must start with "sounds/"')));
});

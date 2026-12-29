import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SYNTH_PRESETS } from '../shared/player.js';

const MAX_BUILTIN_FILE_BYTES = 500 * 1024; // 500 KB per built-in clip
const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PRESET_SET = new Set(SYNTH_PRESETS);

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const DEFAULT_CATALOG_PATH = path.join(ROOT, 'shared', 'sounds.json');
const DEFAULT_SHARED_DIR = path.join(ROOT, 'shared');

export function validateCatalog(catalog, { sharedDir = DEFAULT_SHARED_DIR } = {}) {
  const errors = [];
  const warnings = [];

  if (!catalog || typeof catalog !== 'object') {
    return { errors: ['Catalog must be a JSON object.'], warnings };
  }

  if (catalog.version !== 1) {
    errors.push(`Unsupported catalog version: ${catalog.version} (expected 1).`);
  }

  const packIds = new Set();
  if (!Array.isArray(catalog.packs) || catalog.packs.length === 0) {
    errors.push('Catalog "packs" must be a non-empty array.');
  } else {
    for (const [idx, pack] of catalog.packs.entries()) {
      if (!pack || typeof pack !== 'object') {
        errors.push(`packs[${idx}] must be an object.`);
        continue;
      }
      if (!KEBAB_RE.test(pack.id || '')) {
        errors.push(`packs[${idx}].id "${pack.id}" must be lowercase kebab-case.`);
      } else if (packIds.has(pack.id)) {
        errors.push(`Duplicate pack id: "${pack.id}".`);
      } else {
        packIds.add(pack.id);
      }
      if (!pack.name || typeof pack.name !== 'string') {
        errors.push(`packs[${idx}].name is required.`);
      }
    }
  }

  if (!Array.isArray(catalog.sounds)) {
    errors.push('Catalog "sounds" must be an array.');
    return { errors, warnings };
  }

  const soundIds = new Set();
  const resolvedSoundsRoot = path.resolve(sharedDir, 'sounds');

  for (const [idx, sound] of catalog.sounds.entries()) {
    const label = sound?.id || `sounds[${idx}]`;
    if (!sound || typeof sound !== 'object') {
      errors.push(`${label} must be an object.`);
      continue;
    }

    if (!KEBAB_RE.test(sound.id || '')) {
      errors.push(`${label}: id must be lowercase kebab-case.`);
    } else if (soundIds.has(sound.id)) {
      errors.push(`Duplicate sound id: "${sound.id}".`);
    } else {
      soundIds.add(sound.id);
    }

    if (!sound.name || typeof sound.name !== 'string') {
      errors.push(`${label}: name is required.`);
    }
    if (!packIds.has(sound.pack)) {
      errors.push(`${label}: unknown pack "${sound.pack}".`);
    }
    if (!sound.source || typeof sound.source !== 'string') {
      errors.push(`${label}: source is required.`);
    }
    if (!sound.license || typeof sound.license !== 'string') {
      errors.push(`${label}: license is required.`);
    } else if (/^cc-by/i.test(sound.license) && !String(sound.attribution || '').trim()) {
      errors.push(`${label}: attribution is required for ${sound.license} clips.`);
    }

    const hasFile = Boolean(sound.file);
    const hasSynth = Boolean(sound.synth);
    if (!hasFile && !hasSynth) {
      errors.push(`${label}: must define either "file" or "synth".`);
    }

    if (hasSynth && !PRESET_SET.has(sound.synth)) {
      errors.push(`${label}: unknown synth preset "${sound.synth}".`);
    }

    if (hasFile) {
      if (typeof sound.file !== 'string' || !sound.file.startsWith('sounds/')) {
        errors.push(`${label}: file path "${sound.file}" must start with "sounds/".`);
      } else {
        const targetPath = path.resolve(sharedDir, sound.file);
        if (!targetPath.startsWith(resolvedSoundsRoot + path.sep)) {
          errors.push(`${label}: invalid file path traversal "${sound.file}".`);
        } else if (!fs.existsSync(targetPath)) {
          errors.push(`${label}: missing audio file "${sound.file}".`);
        } else {
          const stat = fs.statSync(targetPath);
          if (stat.size > MAX_BUILTIN_FILE_BYTES) {
            errors.push(
              `${label}: "${sound.file}" is ${(stat.size / 1024).toFixed(0)} KB (max 500 KB).`
            );
          }
          if (/\.ogg$/i.test(sound.file)) {
            warnings.push(`${label}: .ogg does not play in Safari/iOS — prefer .mp3.`);
          }
        }
      }
    }

    if (sound.volume !== undefined && (typeof sound.volume !== 'number' || sound.volume < 0 || sound.volume > 2)) {
      errors.push(`${label}: volume must be between 0 and 2.`);
    }
    if (sound.durationMs !== undefined && (typeof sound.durationMs !== 'number' || sound.durationMs <= 0)) {
      errors.push(`${label}: durationMs must be a positive number.`);
    }
    if (sound.tags !== undefined && (!Array.isArray(sound.tags) || sound.tags.some((t) => typeof t !== 'string'))) {
      errors.push(`${label}: tags must be an array of strings.`);
    }
  }

  return { errors, warnings };
}

function main() {
  if (!fs.existsSync(DEFAULT_CATALOG_PATH)) {
    console.error(`Missing catalog: ${DEFAULT_CATALOG_PATH}`);
    process.exit(1);
  }
  const catalog = JSON.parse(fs.readFileSync(DEFAULT_CATALOG_PATH, 'utf8'));
  const { errors, warnings } = validateCatalog(catalog, { sharedDir: DEFAULT_SHARED_DIR });

  for (const w of warnings) console.warn(`WARN: ${w}`);
  if (errors.length > 0) {
    for (const e of errors) console.error(`ERROR: ${e}`);
    console.error(`\nValidation failed with ${errors.length} error(s).`);
    process.exit(1);
  }

  console.log(
    `OK: validated ${catalog.packs.length} pack(s) and ${catalog.sounds.length} sound(s) in shared/sounds.json.`
  );
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main();
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LANGUAGE_OPTIONS,
  SUPPORTED_LANGUAGE_CODES,
  TRANSLATIONS,
  normalizeLanguageCode,
  translate,
  type TranslationKey,
} from './translations.ts';

function extractPlaceholders(str: string): string[] {
  const matches = str.match(/\{[a-zA-Z0-9_]+\}/g) || [];
  return Array.from(new Set(matches)).sort();
}

test('all 12 supported languages have 100% key coverage and matching placeholders', () => {
  assert.equal(SUPPORTED_LANGUAGE_CODES.length, 12);
  assert.equal(LANGUAGE_OPTIONS.length, 12);

  const baseDict = TRANSLATIONS['en-US'];
  const baseKeys = Object.keys(baseDict).sort() as TranslationKey[];
  assert.ok(baseKeys.length > 100);

  for (const lang of SUPPORTED_LANGUAGE_CODES) {
    const dict = TRANSLATIONS[lang];
    assert.ok(dict, `Missing dictionary for ${lang}`);
    const keys = Object.keys(dict).sort();
    assert.deepEqual(keys, baseKeys, `Key mismatch in ${lang}`);

    for (const key of baseKeys) {
      const val = dict[key];
      assert.equal(typeof val, 'string', `Expected string for ${lang}.${key}`);
      assert.ok(val.trim().length > 0, `Empty translation for ${lang}.${key}`);

      const expectedVars = extractPlaceholders(baseDict[key]);
      const actualVars = extractPlaceholders(val);
      assert.deepEqual(
        actualVars,
        expectedVars,
        `Placeholder mismatch in ${lang}.${key}: expected ${expectedVars.join(',')}, got ${actualVars.join(',')}`
      );
    }
  }
});

test('normalizeLanguageCode and translate interpolate variables properly', () => {
  assert.equal(normalizeLanguageCode('id'), 'id');
  assert.equal(normalizeLanguageCode('en-GB'), 'en-US');
  assert.equal(normalizeLanguageCode('ja-JP'), 'ja');
  assert.equal(normalizeLanguageCode('unknown'), 'en-US');

  assert.equal(translate('id', 'app.finder'), 'Pengelola File');
  assert.equal(translate('fr', 'shell.aboutNas', { name: 'MONOLITH' }), 'À propos de MONOLITH OS');
  assert.equal(translate('ja', 'finder.free', { size: '12 GB' }), '12 GB 空き');
});

import assert from 'node:assert/strict';
import test from 'node:test';

import { catalogs, errorText, t } from '../src/i18n';
import { en } from '../src/i18n/en';
import { zh } from '../src/i18n/zh';

test('English and Chinese catalogs have exactly the same keys', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
});

test('UI catalog never exposes device/agent/MAS/relay selectors or memory content', () => {
  const banned = [/\bdevices?\b/i, /\bagents?\b/i, /\brelays?\b/i, /\bMAS\b/, /设备/, /代理/, /中继/];
  for (const [locale, catalog] of Object.entries(catalogs)) {
    for (const [key, value] of Object.entries(catalog)) {
      for (const pattern of banned) {
        assert.equal(
          pattern.test(value),
          false,
          `${locale}.${key} contains banned concept: ${value}`,
        );
      }
      assert.equal(value.includes('Expo Go'), false, `${locale}.${key} mentions Expo Go`);
    }
  }
});

test('translation interpolation and error fallback', () => {
  assert.equal(t('en', 'pairing.successBody', { name: 'Home' }), 'Home is ready.');
  assert.equal(t('zh', 'pairing.successBody', { name: 'Home' }), 'Home 已就绪。');
  assert.equal(
    errorText('en', 'NETWORK_UNREACHABLE'),
    'The network can’t be reached. This action sends when it’s back.',
  );
  assert.equal(errorText('en', 'NOT_A_CODE'), 'Something went wrong. Try again.');
  assert.equal(errorText('zh', 'CLOCK_SKEW'), '手机时间不准确，请校准时间后重试。');
});

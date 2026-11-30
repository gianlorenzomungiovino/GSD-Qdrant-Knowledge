'use strict';

/*
 * Creation-time TurboQuant bits guard contract.
 *
 * Why this exists: --turbo-bits/env were free-form passthrough, so extreme legacy
 * bits (< 4 bits/dim, degraded recall, retired by M004) could silently create a
 * degraded collection — the docs recommend bits8/bits4 only. buildCollectionConfig
 * is the single choke for ALL creation paths (404 branch + dimension-mismatch
 * recreate), so the rejection is asserted here against the pure method: no Qdrant
 * import, no server, no fixtures — repo text + constructor state only.
 *
 * Existing legacy collections must stay untouched: the align path reads the
 * server's stored bits and never calls buildCollectionConfig — asserted below by
 * checking that quantizationEnabled=false config has no quantization_config.
 *
 * Run: node --test test/turbo-bits-guard-contract.test.js
 */

const nodeTest = require('node:test');
const assert = require('node:assert');

const { GSDKnowledgeSync } = require('../src/gsd-qdrant-template.js');

function syncWithBits(bits) {
  return new GSDKnowledgeSync({
    COLLECTION_NAME: 'gsd_test_guard_unused',
    QDRANT_QUANTIZATION: 'turbo',
    QDRANT_TURBO_BITS: bits,
    QDRANT_URL: 'http://localhost:6333', // never contacted: config is pure
  });
}

nodeTest.test('bits8 and bits4 build a valid turbo quantization_config', () => {
  for (const bits of ['bits8', 'bits4']) {
    const cfg = syncWithBits(bits).buildCollectionConfig();
    assert.deepStrictEqual(cfg.quantization_config.turbo.bits, bits,
      `${bits} must pass through unchanged`);
    assert.strictEqual(cfg.vectors['bge-m3-1024'].size, 1024, 'vector config intact');
  }
});

nodeTest.test('extreme legacy bits are rejected loudly at creation', () => {
  for (const bits of ['bits2', 'bits1_5', 'bits1']) {
    assert.throws(
      () => syncWithBits(bits).buildCollectionConfig(),
      (err) => err instanceof Error
        && err.message.includes(`Unsupported TurboQuant bits value '${bits}'`)
        && err.message.includes('bits8') && err.message.includes('bits4'),
      `${bits} must throw a named unsupported-bits error naming the supported pair`,
    );
  }
});

nodeTest.test('unknown junk bits also rejected (never a silent passthrough)', () => {
  assert.throws(() => syncWithBits('bits9').buildCollectionConfig(),
    /Unsupported TurboQuant bits value 'bits9'/);
});

nodeTest.test('quantization none builds config with no quantization_config', () => {
  const sync = new GSDKnowledgeSync({
    COLLECTION_NAME: 'gsd_test_guard_unused',
    QDRANT_QUANTIZATION: 'none',
    QDRANT_URL: 'http://localhost:6333',
  });
  const cfg = sync.buildCollectionConfig();
  assert.strictEqual(cfg.quantization_config, undefined,
    'none must build no quantization_config — legacy existing collections keep working via align path');
});

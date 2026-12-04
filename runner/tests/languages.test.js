const test = require('node:test');
const assert = require('node:assert/strict');
const {
  LANGUAGES,
  SUPPORTED_LANGUAGES,
  getLanguageConfig,
} = require('../src/languages');

test('getLanguageConfig defines explicit argument arrays and artifacts for all 5 languages', () => {
  assert.deepEqual(SUPPORTED_LANGUAGES, ['c', 'cpp', 'python', 'java', 'javascript']);

  assert.equal(LANGUAGES.c.sourceFilename, 'main.c');
  assert.equal(LANGUAGES.c.requiresCompile, true);
  assert.deepEqual(LANGUAGES.c.expectedBuildArtifacts, ['main']);
  assert.equal(LANGUAGES.c.executeBuildMode, 'ro');

  assert.equal(LANGUAGES.cpp.sourceFilename, 'main.cpp');
  assert.equal(LANGUAGES.cpp.requiresCompile, true);
  assert.deepEqual(LANGUAGES.cpp.expectedBuildArtifacts, ['main']);
  assert.equal(LANGUAGES.cpp.executeBuildMode, 'ro');

  assert.equal(LANGUAGES.java.sourceFilename, 'Main.java');
  assert.equal(LANGUAGES.java.requiresCompile, true);
  assert.deepEqual(LANGUAGES.java.expectedBuildArtifacts, ['Main.class']);
  assert.equal(LANGUAGES.java.executeBuildMode, 'ro');

  assert.equal(LANGUAGES.python.sourceFilename, 'main.py');
  assert.equal(LANGUAGES.python.requiresCompile, false);
  assert.equal(LANGUAGES.python.compileCommand, null);
  assert.equal(LANGUAGES.python.executeBuildMode, 'none');

  assert.equal(LANGUAGES.javascript.sourceFilename, 'main.js');
  assert.equal(LANGUAGES.javascript.requiresCompile, false);
  assert.equal(LANGUAGES.javascript.compileCommand, null);
  assert.equal(LANGUAGES.javascript.executeBuildMode, 'none');

  for (const lang of SUPPORTED_LANGUAGES) {
    const cfg = getLanguageConfig(lang);
    assert.ok(Array.isArray(cfg.executeCommand) && cfg.executeCommand.length > 0);
    if (cfg.requiresCompile) {
      assert.ok(Array.isArray(cfg.compileCommand) && cfg.compileCommand.length > 0);
    }
  }
});

test('getLanguageConfig rejects unsupported languages', () => {
  assert.throws(() => getLanguageConfig('rust'), /Unsupported language/);
  assert.throws(() => getLanguageConfig(''), /Unsupported language/);
  assert.throws(() => getLanguageConfig(null), /Unsupported language/);
});

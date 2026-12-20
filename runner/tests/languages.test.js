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

test('getLanguageConfig returns standard Java commands by default and azure-small Java commands when azure-small is active', () => {
  const stdJava = getLanguageConfig('java', { resourceProfile: 'standard' });
  assert.deepEqual(stdJava.compileCommand, [
    '/opt/toolchain/bin/javac',
    '-J-Xmx256m',
    '-d',
    '/sandbox/build',
    '/sandbox/src/Main.java',
  ]);
  assert.deepEqual(stdJava.executeCommand, [
    '/opt/toolchain/bin/java',
    '-Xmx256m',
    '-Djava.io.tmpdir=/sandbox/tmp',
    '-cp',
    '/sandbox/build',
    'Main',
  ]);

  const azJava = getLanguageConfig('java', { resourceProfile: 'azure-small' });
  assert.deepEqual(azJava.compileCommand, [
    '/opt/toolchain/bin/javac',
    '-J-Xmx192m',
    '-J-Xms32m',
    '-J-XX:ActiveProcessorCount=1',
    '-d',
    '/sandbox/build',
    '/sandbox/src/Main.java',
  ]);
  assert.deepEqual(azJava.executeCommand, [
    '/opt/toolchain/bin/java',
    '-Xmx192m',
    '-Xms32m',
    '-XX:ActiveProcessorCount=1',
    '-Djava.io.tmpdir=/sandbox/tmp',
    '-cp',
    '/sandbox/build',
    'Main',
  ]);
  assert.deepEqual(azJava.expectedBuildArtifacts, ['Main.class']);
  assert.equal(azJava.executeBuildMode, 'ro');

  // Non-Java language commands remain identical under azure-small
  for (const lang of ['c', 'cpp', 'python', 'javascript']) {
    assert.deepEqual(getLanguageConfig(lang, { resourceProfile: 'azure-small' }), LANGUAGES[lang]);
  }
});

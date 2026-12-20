const { RESOURCE_PROFILES, resolveResourceProfile } = require('./resourceLimits');

const LANGUAGES = Object.freeze({
  c: Object.freeze({
    language: 'c',
    sourceFilename: 'main.c',
    requiresCompile: true,
    compileCommand: Object.freeze([
      '/opt/toolchain/bin/gcc',
      '-O2',
      '-std=c11',
      '/sandbox/src/main.c',
      '-lm',
      '-o',
      '/sandbox/build/main',
    ]),
    expectedBuildArtifacts: Object.freeze(['main']),
    executeCommand: Object.freeze(['/sandbox/build/main']),
    executeBuildMode: 'ro',
  }),
  cpp: Object.freeze({
    language: 'cpp',
    sourceFilename: 'main.cpp',
    requiresCompile: true,
    compileCommand: Object.freeze([
      '/opt/toolchain/bin/g++',
      '-O2',
      '-std=c++17',
      '/sandbox/src/main.cpp',
      '-o',
      '/sandbox/build/main',
    ]),
    expectedBuildArtifacts: Object.freeze(['main']),
    executeCommand: Object.freeze(['/sandbox/build/main']),
    executeBuildMode: 'ro',
  }),
  python: Object.freeze({
    language: 'python',
    sourceFilename: 'main.py',
    requiresCompile: false,
    compileCommand: null,
    expectedBuildArtifacts: Object.freeze([]),
    executeCommand: Object.freeze([
      '/opt/toolchain/bin/python3',
      '/sandbox/src/main.py',
    ]),
    executeBuildMode: 'none',
  }),
  java: Object.freeze({
    language: 'java',
    sourceFilename: 'Main.java',
    requiresCompile: true,
    compileCommand: Object.freeze([
      '/opt/toolchain/bin/javac',
      '-J-Xmx256m',
      '-d',
      '/sandbox/build',
      '/sandbox/src/Main.java',
    ]),
    expectedBuildArtifacts: Object.freeze(['Main.class']),
    executeCommand: Object.freeze([
      '/opt/toolchain/bin/java',
      '-Xmx256m',
      '-Djava.io.tmpdir=/sandbox/tmp',
      '-cp',
      '/sandbox/build',
      'Main',
    ]),
    executeBuildMode: 'ro',
  }),
  javascript: Object.freeze({
    language: 'javascript',
    sourceFilename: 'main.js',
    requiresCompile: false,
    compileCommand: null,
    expectedBuildArtifacts: Object.freeze([]),
    executeCommand: Object.freeze([
      '/opt/toolchain/bin/node',
      '/sandbox/src/main.js',
    ]),
    executeBuildMode: 'none',
  }),
});

const AZURE_SMALL_JAVA_OVERRIDES = Object.freeze({
  compileCommand: Object.freeze([
    '/opt/toolchain/bin/javac',
    '-J-Xmx192m',
    '-J-Xms32m',
    '-J-XX:ActiveProcessorCount=1',
    '-d',
    '/sandbox/build',
    '/sandbox/src/Main.java',
  ]),
  executeCommand: Object.freeze([
    '/opt/toolchain/bin/java',
    '-Xmx192m',
    '-Xms32m',
    '-XX:ActiveProcessorCount=1',
    '-Djava.io.tmpdir=/sandbox/tmp',
    '-cp',
    '/sandbox/build',
    'Main',
  ]),
});

const SUPPORTED_LANGUAGES = Object.freeze(Object.keys(LANGUAGES));

function getLanguageConfig(language, options = {}) {
  const profile = resolveResourceProfile(options.resourceProfile);
  if (typeof language !== 'string' || !Object.prototype.hasOwnProperty.call(LANGUAGES, language)) {
    throw new Error(`Unsupported language: "${language}"`);
  }
  const base = LANGUAGES[language];
  if (language === 'java' && profile === RESOURCE_PROFILES.AZURE_SMALL) {
    return Object.freeze({
      ...base,
      ...AZURE_SMALL_JAVA_OVERRIDES,
    });
  }
  return base;
}

module.exports = {
  LANGUAGES,
  AZURE_SMALL_JAVA_OVERRIDES,
  SUPPORTED_LANGUAGES,
  getLanguageConfig,
};

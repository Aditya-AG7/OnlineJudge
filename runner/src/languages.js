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

const SUPPORTED_LANGUAGES = Object.freeze(Object.keys(LANGUAGES));

function getLanguageConfig(language) {
  if (typeof language !== 'string' || !Object.prototype.hasOwnProperty.call(LANGUAGES, language)) {
    throw new Error(`Unsupported language: "${language}"`);
  }
  return LANGUAGES[language];
}

module.exports = {
  LANGUAGES,
  SUPPORTED_LANGUAGES,
  getLanguageConfig,
};

const LANGUAGES = Object.freeze({
  cpp: Object.freeze({
    name: 'C++',
    extension: '.cpp',
    runnerLanguage: 'cpp',
    requiresCompile: true,
    timeoutOffsetMs: 0,
    maxTimeoutMs: 5000,
    compileTimeoutMs: 15000,
  }),
  c: Object.freeze({
    name: 'C',
    extension: '.c',
    runnerLanguage: 'c',
    requiresCompile: true,
    timeoutOffsetMs: 0,
    maxTimeoutMs: 5000,
    compileTimeoutMs: 15000,
  }),
  java: Object.freeze({
    name: 'Java',
    extension: '.java',
    runnerLanguage: 'java',
    requiresCompile: true,
    fixedFilename: 'Main.java',
    // JVM cold-start (classloading + JIT warmup) adds 150-400ms before user code begins.
    // Add +1000ms offset up to runner's 10,000ms Java ceiling so JVM startup doesn't cause false TLEs.
    timeoutOffsetMs: 1000,
    maxTimeoutMs: 10000,
    compileTimeoutMs: 15000,
  }),
  python: Object.freeze({
    name: 'Python',
    extension: '.py',
    runnerLanguage: 'python',
    requiresCompile: false,
    timeoutOffsetMs: 0,
    maxTimeoutMs: 5000,
    compileTimeoutMs: 0,
  }),
  js: Object.freeze({
    name: 'JavaScript',
    extension: '.js',
    runnerLanguage: 'javascript',
    requiresCompile: false,
    timeoutOffsetMs: 0,
    maxTimeoutMs: 5000,
    compileTimeoutMs: 0,
  }),
  javascript: Object.freeze({
    name: 'JavaScript',
    extension: '.js',
    runnerLanguage: 'javascript',
    requiresCompile: false,
    timeoutOffsetMs: 0,
    maxTimeoutMs: 5000,
    compileTimeoutMs: 0,
  }),
});

function getSupportedLanguageConfig(language) {
  if (typeof language !== 'string' || !Object.hasOwn(LANGUAGES, language)) {
    return null;
  }
  return LANGUAGES[language];
}

module.exports = {
  LANGUAGES,
  getSupportedLanguageConfig,
};

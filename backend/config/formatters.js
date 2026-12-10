const fs = require('node:fs');
const path = require('node:path');
const clangFormat = require('clang-format');

const MAX_FORMAT_SOURCE_CHARS = 100_000;
const MAX_FORMAT_INPUT_BYTES = 256 * 1024; // 256 KiB
const MAX_FORMAT_OUTPUT_BYTES = 512 * 1024; // 512 KiB
const FORMAT_TIMEOUT_MS = 5000;

const PYTHON_AST_FORMAT_SCRIPT = [
  'import sys, ast',
  'with open(sys.argv[1], "r", encoding="utf-8") as f:',
  '    tree = ast.parse(f.read())',
  'print(ast.unparse(tree))',
].join('\n');

function resolveExecutableOnPath(commandName) {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];

  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${commandName}${ext}`);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          return candidate;
        }
      } catch {
        // continue searching PATH
      }
    }
  }
  return commandName;
}

function resolvePythonExecutable() {
  if (process.env.PYTHON_FORMAT_BIN && process.env.PYTHON_FORMAT_BIN.trim()) {
    return process.env.PYTHON_FORMAT_BIN.trim();
  }
  const cmd = process.platform === 'win32' ? 'python' : 'python3';
  return resolveExecutableOnPath(cmd);
}

function resolveClangFormatBinary() {
  if (process.env.CLANG_FORMAT_BIN && process.env.CLANG_FORMAT_BIN.trim()) {
    return process.env.CLANG_FORMAT_BIN.trim();
  }
  return clangFormat.getNativeBinary();
}

function buildSanitizedChildEnv() {
  if (process.platform === 'win32') {
    return {
      SystemRoot: process.env.SystemRoot || 'C:\\Windows',
      PATH: '',
    };
  }
  return {
    PATH: '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
  };
}

const FORMATTERS = Object.freeze(
  Object.assign(Object.create(null), {
    cpp: Object.freeze({
      kind: 'clang-format',
      extension: '.cpp',
      args: (filePath) => ['-style={BasedOnStyle: Google, IndentWidth: 4}', filePath],
    }),
    c: Object.freeze({
      kind: 'clang-format',
      extension: '.c',
      args: (filePath) => ['-style={BasedOnStyle: Google, IndentWidth: 4}', filePath],
    }),
    java: Object.freeze({
      kind: 'clang-format',
      extension: '.java',
      args: (filePath) => ['-style={BasedOnStyle: Google, IndentWidth: 4}', filePath],
    }),
    python: Object.freeze({
      kind: 'python-ast',
      extension: '.py',
      args: (filePath) => ['-I', '-c', PYTHON_AST_FORMAT_SCRIPT, filePath],
    }),
    javascript: Object.freeze({
      kind: 'prettier',
      extension: '.js',
      parser: 'babel',
    }),
    js: Object.freeze({
      kind: 'prettier',
      extension: '.js',
      parser: 'babel',
    }),
  })
);

const SUPPORTED_FORMAT_LANGUAGES = Object.freeze(Object.keys(FORMATTERS));

module.exports = {
  FORMATTERS,
  SUPPORTED_FORMAT_LANGUAGES,
  MAX_FORMAT_SOURCE_CHARS,
  MAX_FORMAT_INPUT_BYTES,
  MAX_FORMAT_OUTPUT_BYTES,
  FORMAT_TIMEOUT_MS,
  PYTHON_AST_FORMAT_SCRIPT,
  resolvePythonExecutable,
  resolveClangFormatBinary,
  buildSanitizedChildEnv,
};

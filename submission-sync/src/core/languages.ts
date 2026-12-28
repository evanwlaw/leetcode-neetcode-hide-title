// NeetCode's own language-to-extension map, plus the LeetCode spellings of the
// same languages. NeetCode files anything it does not know as .txt.
const EXTENSIONS: Record<string, string> = {
  javascript: "js",
  typescript: "ts",
  python: "py",
  java: "java",
  cpp: "cpp",
  c: "c",
  csharp: "cs",
  go: "go",
  rust: "rs",
  kotlin: "kt",
  swift: "swift",
  ruby: "rb",
  php: "php",
  scala: "scala",
  dart: "dart",
  r: "r",
  sql: "sql",
  mysql: "sql",
  postgresql: "sql",
  // LeetCode spellings.
  python3: "py",
  pythondata: "py",
  golang: "go",
  mssql: "sql",
  oraclesql: "sql",
};

export function extensionFor(language: string): string {
  const key = language.toLowerCase();
  return Object.hasOwn(EXTENSIONS, key) ? EXTENSIONS[key]! : "txt";
}

// Replaces `shiki/langs` (see vite.config.js): the build ships the grammars a
// workspace's files are mostly written in (Rust and JavaScript modules,
// Markdown notes, and what the Files view opens besides: manifests, shaders,
// scripts), not every Shiki language; others show as plain text (see
// `languageOf`).
export const bundledLanguages = {
  rust: () => import("@shikijs/langs/rust"),
  javascript: () => import("@shikijs/langs/javascript"),
  jsx: () => import("@shikijs/langs/jsx"),
  typescript: () => import("@shikijs/langs/typescript"),
  tsx: () => import("@shikijs/langs/tsx"),
  markdown: () => import("@shikijs/langs/markdown"),
  toml: () => import("@shikijs/langs/toml"),
  json: () => import("@shikijs/langs/json"),
  yaml: () => import("@shikijs/langs/yaml"),
  wgsl: () => import("@shikijs/langs/wgsl"),
  glsl: () => import("@shikijs/langs/glsl"),
  css: () => import("@shikijs/langs/css"),
  html: () => import("@shikijs/langs/html"),
  shellscript: () => import("@shikijs/langs/shellscript"),
  python: () => import("@shikijs/langs/python"),
  lean: () => import("@shikijs/langs/lean"),
  ini: () => import("@shikijs/langs/ini"),
};

// The language a file is shown in, by its name: one shipped above, else
// plain text (which needs no grammar), so no file shows blank.
const EXTENSIONS = {
  rs: "rust", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx", ts: "typescript", tsx: "tsx",
  md: "markdown", toml: "toml", json: "json", lock: "toml", yml: "yaml", yaml: "yaml", wgsl: "wgsl",
  glsl: "glsl", vert: "glsl", frag: "glsl", css: "css", html: "html", sh: "shellscript", bash: "shellscript",
  zsh: "shellscript", py: "python", lean: "lean", ini: "ini", cfg: "ini",
};
export function languageOf(name) {
  const extension = (name ?? "").split("/").pop().split(".").pop().toLowerCase();
  return EXTENSIONS[extension] ?? "text";
}

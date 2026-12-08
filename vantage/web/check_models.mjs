// Model-checks every Quint state model of the crate and this package: each
// `.qnt` file in their `spec/` folders defines `invariant`, which random runs
// must never violate.
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";

const folders = ["../spec", "spec"].map((folder) => new URL(folder, import.meta.url).pathname);
const models = folders
  .flatMap((folder) => readdirSync(folder, { recursive: true })
    .filter((path) => path.endsWith(".qnt"))
    .map((path) => join(folder, path)))
  .sort();
for (const model of models) {
  console.log(`checking ${relative(process.cwd(), model)}`);
  execFileSync("npx", ["--no-install", "quint", "run", model, "--invariant=invariant", "--max-steps=30", "--max-samples=50000", "--verbosity=1"], { stdio: "inherit" });
}

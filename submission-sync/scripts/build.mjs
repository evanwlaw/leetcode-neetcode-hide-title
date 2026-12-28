import { cp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const outdir = `${root}dist`;

await rm(outdir, { recursive: true, force: true });
await build({
  absWorkingDir: root,
  entryPoints: {
    background: "src/background/index.ts",
    "neetcode-page": "src/page/neetcode.ts",
    "leetcode-page": "src/page/leetcode.ts",
    "site-bridge": "src/content/bridge.ts",
    popup: "src/ui/popup.ts",
    options: "src/ui/options.ts",
  },
  outdir,
  bundle: true,
  format: "iife",
  target: "chrome123",
  charset: "utf8",
  logLevel: "warning",
});
await cp(`${root}static`, outdir, { recursive: true });
console.log("Built dist/. Load that folder as an unpacked extension.");

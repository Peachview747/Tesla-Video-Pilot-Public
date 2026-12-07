import { build } from "esbuild";
import { fileURLToPath } from "node:url";
const here = new URL("./", import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL("src/entry.ts", here))],
  outfile: fileURLToPath(new URL("../../ios/Web/xbox/player.js", here)),
  bundle: true, format: "iife", target: "chrome110", minify: true, legalComments: "none",
  banner: { js: "/* Greenlight player (c) 2019 UnknownSKL (Jim Kroon), MIT. See /xbox/LICENSE.greenlight. Bundled by pi-host/xbox-player. */" },
});

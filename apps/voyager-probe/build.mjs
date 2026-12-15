import { build } from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const outFile = path.resolve(here, "..", "..", "src", "apps", "voyager-probe.html");

const result = await build({
  entryPoints: [path.join(here, "src", "main.js")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2020",
  minify: true,
  write: false,
  legalComments: "none",
});

const js = result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const template = await fs.readFile(path.join(here, "src", "index.html"), "utf8");
const html = template.replace("/*__APP_JS__*/", () => js);

await fs.mkdir(path.dirname(outFile), { recursive: true });
await fs.writeFile(outFile, html, "utf8");
console.log(`Built ${outFile} (${Buffer.byteLength(html)} bytes)`);

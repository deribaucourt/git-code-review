// Assembles the installable plugin in dist/, in the layout the awesome-copilot marketplace publishes.
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const name = "commit-review";
const source = join(root, "plugins", name);
const out = join(root, "dist", name);
const isShipped = (path) => !/\.test\.mjs$/.test(path) && basename(path) !== "fixtures.mjs";

const manifest = JSON.parse(await readFile(join(source, "plugin.json"), "utf8"));
const { extensions: extensionDirs, skills } = manifest.extensions["com.github.awesome-copilot"];
delete manifest.extensions["com.github.awesome-copilot"];

await rm(out, { recursive: true, force: true });
for (const dir of extensionDirs) {
    await cp(join(root, dir), join(out, "com.github.copilot", "extensions", basename(dir)), { recursive: true, filter: isShipped });
}
for (const dir of skills) {
    await cp(join(root, dir), join(out, "skills", basename(dir)), { recursive: true });
}
await cp(join(source, "README.md"), join(out, "README.md"));
await writeFile(join(out, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(`Built ${out}\n`);

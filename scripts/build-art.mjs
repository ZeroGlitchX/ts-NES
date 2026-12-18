// Only this explicit command replaces a hand-optimized WebP.
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";

const master = "assets/standby.png";
const output = "assets/standby.webp";
const size = execFileSync("magick", ["identify", "-format", "%m %wx%h", master], { encoding: "utf8" });
if (size !== "PNG 256x240") throw new Error("Expected a 256 × 240 PNG.");

const webp = execFileSync("magick", [
    master, "-strip", "-define", "webp:lossless=true", "-define", "webp:method=6", "-quality", "100", "webp:-"
]);
// Check decoded pixels before overwriting the runtime asset.
execFileSync("magick", ["compare", "-metric", "AE", master, "webp:-", "null:"], { input: webp, stdio: "pipe" });
await writeFile(output, webp);
console.log(`Exported ${output} (${webp.length} bytes, 256 × 240, lossless)`);

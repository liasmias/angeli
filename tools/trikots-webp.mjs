// Erzeugt aus public/jerseys/*.png die ausgelieferten WebP-Dateien.
// Nach jedem Tausch eines Trikots ausführen: node tools/trikots-webp.mjs
//
// 192 px = grösste Anzeige (64 px) auf einem Handy mit dreifacher Dichte.
import { readdirSync } from "node:fs";
import sharp from "sharp";

const ordner = new URL("../public/jerseys/", import.meta.url).pathname;
for (const datei of readdirSync(ordner).filter((d) => d.endsWith(".png"))) {
  const ziel = ordner + datei.replace(/\.png$/, ".webp");
  const { size } = await sharp(ordner + datei).resize(192).webp({ quality: 85 }).toFile(ziel);
  console.log(datei, "→", Math.round(size / 1024), "KB");
}

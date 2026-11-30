/**
 * One-off: turn the flat-white background of the trimmed logo lockup into
 * real transparency.
 *
 * A hard threshold (pixel is white -> alpha 0, else alpha 255) leaves jagged,
 * fringed edges around every curve, because the anti-aliased pixels between
 * the icon and the background are a blend of icon-colour and white — cutting
 * them out cleanly loses that blend entirely. Two things fix it:
 *   1. A smooth ramp between LOW and HIGH distance-from-white, so edge pixels
 *      get a graded alpha instead of a binary one.
 *   2. De-mattes those partial pixels — recovers the true foreground colour
 *      the blend was hiding, so it looks right on ANY background colour, not
 *      only on something close to white.
 */
const sharp = require("sharp");

const SRC = "public/geolytics-logo-lockup.png";
const OUT = "public/geolytics-logo-lockup.png"; // overwrite the trimmed version in place
const LOW = 8;   // distance-from-white at/under this -> fully transparent
const HIGH = 55; // distance-from-white at/over this -> fully opaque

async function main() {
  const { data, info } = await sharp(SRC).raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const out = Buffer.alloc(width * height * 4);

  for (let i = 0; i < width * height; i++) {
    const r = data[i * channels], g = data[i * channels + 1], b = data[i * channels + 2];
    const dist = 255 - Math.min(r, g, b);

    let alpha;
    if (dist <= LOW) alpha = 0;
    else if (dist >= HIGH) alpha = 255;
    else alpha = Math.round((255 * (dist - LOW)) / (HIGH - LOW));

    const a = alpha / 255;
    let outR = r, outG = g, outB = b;
    if (a > 0 && a < 1) {
      // original = a*fg + (1-a)*255  =>  fg = (original - (1-a)*255) / a
      outR = Math.min(255, Math.max(0, Math.round((r - (1 - a) * 255) / a)));
      outG = Math.min(255, Math.max(0, Math.round((g - (1 - a) * 255) / a)));
      outB = Math.min(255, Math.max(0, Math.round((b - (1 - a) * 255) / a)));
    }

    out[i * 4] = outR;
    out[i * 4 + 1] = outG;
    out[i * 4 + 2] = outB;
    out[i * 4 + 3] = alpha;
  }

  await sharp(out, { raw: { width, height, channels: 4 } }).png().toFile(OUT + ".tmp");
  const fs = require("fs");
  fs.renameSync(OUT + ".tmp", OUT);
  console.log("done:", width, "x", height);
}

main().catch((err) => {
  console.error("FAILED:", err.message);
  process.exit(1);
});

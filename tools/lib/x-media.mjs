/**
 * x-media.mjs — X に付ける画像のアップロード
 *
 * シートの「画像」列（J列）に、リポジトリ直下からの相対パスを書く（例: images/aisan/a-san-01.jpg）。
 * 画像は最初のツイートに1枚だけ付く。
 */
import { readFileSync } from "fs";
import { join, dirname, extname, resolve, sep } from "path";
import { fileURLToPath } from "url";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const IMAGES_ROOT = resolve(PROJECT_ROOT, "images");
const MIME = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };
const MAX_BYTES = 5 * 1024 * 1024;

export async function uploadImage(client, relPath) {
  const file = resolve(PROJECT_ROOT, relPath.trim());
  if (!file.startsWith(IMAGES_ROOT + sep)) throw new Error(`画像は images/ の中に置いてください: ${relPath}`);
  const mime = MIME[extname(file).toLowerCase()];
  if (!mime) throw new Error(`使えない画像の形式です: ${relPath}`);
  const buf = readFileSync(file);
  if (buf.length > MAX_BYTES) throw new Error(`画像が5MBを超えています: ${relPath}`);
  return client.v2.uploadMedia(buf, { media_type: mime, media_category: "tweet_image" });
}

/**
 * 最初のツイートに渡す payload を返す。画像が無ければ空。
 * 画像が送れない時は、投稿を止めずに文字だけで出し、remarks に理由を残す。
 */
export async function buildMediaPayload(client, relPath, remarks) {
  if (!relPath || !relPath.trim()) return {};
  let lastErr;
  for (let n = 0; n < 2; n++) {
    try {
      const id = await uploadImage(client, relPath);
      remarks.push("画像つき");
      return { media: { media_ids: [id] } };
    } catch (err) {
      lastErr = err;
      if (n === 0) await new Promise((r) => setTimeout(r, 3000));
    }
  }
  const msg = `画像エラー（文字だけで投稿）: ${(lastErr.message || String(lastErr)).slice(0, 100)}`;
  remarks.push(msg);
  console.error(`  → ${msg}`);
  return {};
}

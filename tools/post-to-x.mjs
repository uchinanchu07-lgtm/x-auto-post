#!/usr/bin/env node

/**
 * post-to-x.mjs — スプシから「承認済み」投稿を取得し X API で投稿する
 *
 * スレッド対応: 投稿文に "---" 区切りがある場合、自動的にスレッド（連鎖リプライ）として投稿。
 * Threads 連携: THREADS_ACCESS_TOKEN / THREADS_USER_ID / THREADS_HANDLE が .env にあれば
 *               X と同時に Threads にも投稿する。
 *
 * Usage:
 *   node tools/post-to-x.mjs              # 承認済みの投稿を1件投稿
 *   node tools/post-to-x.mjs --all        # 承認済みの投稿を全件投稿
 *   node tools/post-to-x.mjs --dry-run    # 投稿せずに対象を表示
 */

import { TwitterApi } from "twitter-api-v2";
import { readSheet, updateRange, SHEET_NAME } from "./lib/sheets.mjs";
import { buildMediaPayload } from "./lib/x-media.mjs";
import { postSingleToThreads, postThreadChainToThreads, buildThreadsUrl, getThreadsConfig } from "./lib/threads.mjs";
import dotenv from "dotenv";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: join(PROJECT_ROOT, ".env"), override: true });

const HANDLE = process.env.X_HANDLE;
if (!HANDLE) {
  console.error("Error: X_HANDLE が .env に設定されていません");
  process.exit(1);
}
const THREAD_SEPARATOR = "---";
// Threads の1投稿の上限。スレッド形式でもこの字数に収まれば、1本にまとめて投稿する。
// （返信の連鎖には threads_manage_replies 権限が要り、今のアプリ・トークンには無いため）
const THREADS_MAX_CHARS = 500;

function getClient() {
  const { X_API_KEY, X_API_KEY_SECRET, X_ACCESS_TOKEN, X_ACCESS_TOKEN_SECRET } = process.env;
  if (!X_API_KEY || !X_API_KEY_SECRET || !X_ACCESS_TOKEN || !X_ACCESS_TOKEN_SECRET) {
    console.error("Error: X API キーが .env に設定されていません");
    process.exit(1);
  }
  return new TwitterApi({
    appKey: X_API_KEY,
    appSecret: X_API_KEY_SECRET,
    accessToken: X_ACCESS_TOKEN,
    accessSecret: X_ACCESS_TOKEN_SECRET,
  });
}

function parseThreadParts(text) {
  return text
    .split(THREAD_SEPARATOR)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

async function postSingle(client, text, media = {}) {
  const result = await client.v2.tweet(text, media);
  return result.data;
}

async function postThread(client, parts, media = {}) {
  const results = [];

  const first = await client.v2.tweet(parts[0], media);
  results.push(first.data);

  let lastId = first.data.id;
  for (let i = 1; i < parts.length; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const reply = await client.v2.tweet(parts[i], {
      reply: { in_reply_to_tweet_id: lastId },
    });
    results.push(reply.data);
    lastId = reply.data.id;
  }

  return results;
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const postAll = args.includes("--all");

  const rows = await readSheet(SHEET_NAME);
  if (rows.length <= 1) {
    console.log("投稿管理シートにデータがありません");
    return;
  }

  const headerRow = rows[0];
  const statusCol = headerRow.indexOf("ステータス");
  const textCol = headerRow.indexOf("投稿文");
  const idCol = headerRow.indexOf("ID");
  const threadsTextCol = headerRow.indexOf("Threads文");
  const imageCol = headerRow.indexOf("画像");

  const approved = [];
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][statusCol] === "承認済み") {
      approved.push({ rowIndex: i + 1, row: rows[i] });
    }
  }

  if (approved.length === 0) {
    console.log("「承認済み」の投稿がありません");
    return;
  }

  const targets = postAll ? approved : [approved[0]];
  const client = getClient();
  const threadsConfig = getThreadsConfig();

  console.log(`投稿対象: ${targets.length}件${dryRun ? "（ドライラン）" : ""}`);
  if (!dryRun && threadsConfig) console.log(`Threads 連携: 有効 (@${threadsConfig.handle})`);
  console.log("");

  for (const { rowIndex, row } of targets) {
    const id = row[idCol];
    const text = row[textCol];
    const parts = parseThreadParts(text);
    const isThread = parts.length > 1;

    if (isThread) {
      console.log(`[ID: ${id}] スレッド（${parts.length}ツイート）`);
      parts.forEach((p, i) => console.log(`  ${i + 1}/${parts.length}: ${p.slice(0, 50)}${p.length > 50 ? "..." : ""}`));
    } else {
      console.log(`[ID: ${id}] ${text.slice(0, 50)}${text.length > 50 ? "..." : ""}`);
    }

    if (dryRun) {
      console.log("  → スキップ（ドライラン）");
      continue;
    }

    try {
      const now = new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
      const remarks = [];

      // --- X 投稿 ---
      const media = await buildMediaPayload(client, imageCol >= 0 ? row[imageCol] : "", remarks);
      let xLink;
      if (isThread) {
        const results = await postThread(client, parts, media);
        const firstTweetId = results[0].id;
        xLink = `https://x.com/${HANDLE}/status/${firstTweetId}`;
        remarks.push(`スレッド ${results.length}件`);
        console.log(`  → X スレッド投稿成功（${results.length}ツイート）: ${xLink}`);
      } else {
        const result = await postSingle(client, text, media);
        xLink = `https://x.com/${HANDLE}/status/${result.id}`;
        console.log(`  → X 投稿成功: ${xLink}`);
      }

      await updateRange(SHEET_NAME, `B${rowIndex}`, [["投稿済み"]]);
      await updateRange(SHEET_NAME, `F${rowIndex}:G${rowIndex}`, [[xLink, now]]);

      // --- Threads 投稿（認証情報がある場合） ---
      if (threadsConfig) {
        try {
          const threadsSource =
            threadsTextCol >= 0 && row[threadsTextCol] && row[threadsTextCol].trim()
              ? row[threadsTextCol]
              : text;
          const threadsParts = parseThreadParts(threadsSource);
          const joinedThreadsText = threadsParts.join("\n\n");
          const isThreadsThread =
            threadsParts.length > 1 && [...joinedThreadsText].length > THREADS_MAX_CHARS;
          let threadsPostId;
          if (threadsParts.length > 1 && !isThreadsThread) {
            threadsPostId = await postSingleToThreads(threadsConfig.userId, threadsConfig.token, joinedThreadsText);
          } else if (isThreadsThread) {
            threadsPostId = await postThreadChainToThreads(threadsConfig.userId, threadsConfig.token, threadsParts);
          } else {
            threadsPostId = await postSingleToThreads(threadsConfig.userId, threadsConfig.token, threadsSource);
          }
          const threadsLink = buildThreadsUrl(threadsConfig.handle, threadsPostId);
          remarks.push(`Threads: ${threadsLink}`);
          console.log(`  → Threads 投稿成功: ${threadsLink}`);
        } catch (threadsErr) {
          const msg = `Threads エラー: ${(threadsErr.message || String(threadsErr)).slice(0, 100)}`;
          remarks.push(msg);
          console.error(`  → ${msg}`);
        }
      }

      if (remarks.length > 0) {
        try {
          await updateRange(SHEET_NAME, `H${rowIndex}`, [[remarks.join(" | ")]]);
        } catch (remarkErr) {
          console.error(`  → 備考書き込み失敗: ${remarkErr.message}`);
        }
      }
    } catch (err) {
      const errorMsg = err.message || String(err);
      const errorDetail = err.data ? JSON.stringify(err.data) : "";
      console.error(`  → エラー (ID ${id}): ${errorMsg}`);
      if (errorDetail) console.error(`  → 詳細: ${errorDetail}`);
      try {
        await updateRange(SHEET_NAME, `B${rowIndex}`, [["エラー"]]);
        const remark = errorDetail ? `${errorMsg} | ${errorDetail}` : errorMsg;
        await updateRange(SHEET_NAME, `H${rowIndex}`, [[remark.slice(0, 500)]]);
      } catch (sheetErr) {
        console.error(`  → スプシ更新失敗: ${sheetErr.message}`);
      }
    }

    if (targets.length > 1) {
      await new Promise((r) => setTimeout(r, 3000));
    }
  }

  console.log("");
  console.log("完了");
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});

#!/usr/bin/env node

/**
 * schedule.mjs — 投稿予定日時に基づいて自動投稿する cron スケジューラ
 *
 * スプシの「承認済み」投稿の中から、投稿予定日時が過ぎたものを順次投稿する。
 * 1分ごとにチェックし、該当があれば投稿 → ステータス更新。
 *
 * Usage:
 *   node tools/schedule.mjs           # スケジューラ起動（フォアグラウンド）
 *   node tools/schedule.mjs --once    # 1回だけチェックして終了
 */

import cron from "node-cron";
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
// 500字に収まるスレッドは、Threads では1本にまとめる（返信の連鎖に要る権限が無いため）
const THREADS_MAX_CHARS = 500;

/**
 * スプシの投稿予定日時を JST として安全にパースする。
 * 正常形式: "2026/04/16 07:30"
 * 異常形式: "2026/4/8/7:30", "2026/04/16 /07:30", "2026/04/17/ 19:00" なども許容。
 */
function parseJstDate(str) {
  if (!str) return null;
  // 日付部分(YYYY/M/D)と時刻部分(H:mm)を、スラッシュ・スペースの混在を無視して抽出
  const match = str.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})[\s/]+(\d{1,2}):(\d{2})$/);
  if (match) {
    const [, y, mo, dd, h, mi] = match;
    return new Date(
      `${y}-${mo.padStart(2, "0")}-${dd.padStart(2, "0")}T${h.padStart(2, "0")}:${mi}:00+09:00`
    );
  }
  // フォールバック（元のロジック）
  return new Date(str.replace(/\//g, "-").replace(" ", "T") + "+09:00");
}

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

async function checkAndPost() {
  const now = new Date();
  const rows = await readSheet(SHEET_NAME);
  if (rows.length <= 1) return;

  const headerRow = rows[0];
  const statusCol = headerRow.indexOf("ステータス");
  const dateCol = headerRow.indexOf("投稿予定日時");
  const textCol = headerRow.indexOf("投稿文");
  const idCol = headerRow.indexOf("ID");
  const threadsTextCol = headerRow.indexOf("Threads文");
  const imageCol = headerRow.indexOf("画像");

  const client = getClient();
  let posted = 0;

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (row[statusCol] !== "承認済み") continue;

    const scheduledStr = row[dateCol];
    if (!scheduledStr) continue;

    const scheduled = parseJstDate(scheduledStr);
    if (!scheduled || isNaN(scheduled.getTime())) continue;
    if (scheduled > now) continue;

    const id = row[idCol];
    const text = row[textCol];
    const rowIndex = i + 1;

    const jstNow = () => new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
    console.log(`[${jstNow()}] 投稿中: ID ${id}`);

    // 他の実行（GitHub / PC）が同じ行を二重に投稿しないよう、投稿前に印を付ける
    await updateRange(SHEET_NAME, `B${rowIndex}`, [["投稿中"]]);

    try {
      const parts = text.split(THREAD_SEPARATOR).map((s) => s.trim()).filter((s) => s.length > 0);
      const isThread = parts.length > 1;
      const remarks = [];

      // --- X 投稿 ---
      const media = await buildMediaPayload(client, imageCol >= 0 ? row[imageCol] : "", remarks);
      let firstTweetId;
      if (isThread) {
        const first = await client.v2.tweet(parts[0], media);
        firstTweetId = first.data.id;
        let lastId = firstTweetId;
        for (let p = 1; p < parts.length; p++) {
          await new Promise((r) => setTimeout(r, 1500));
          const reply = await client.v2.tweet(parts[p], { reply: { in_reply_to_tweet_id: lastId } });
          lastId = reply.data.id;
        }
        remarks.push(`スレッド ${parts.length}件`);
      } else {
        const result = await client.v2.tweet(text, media);
        firstTweetId = result.data.id;
      }

      const xLink = `https://x.com/${HANDLE}/status/${firstTweetId}`;
      const postTime = jstNow();

      await updateRange(SHEET_NAME, `B${rowIndex}`, [["投稿済み"]]);
      await updateRange(SHEET_NAME, `F${rowIndex}:G${rowIndex}`, [[xLink, postTime]]);

      console.log(`  → X 成功${isThread ? `（スレッド ${parts.length}件）` : ""}: ${xLink}`);

      // --- Threads 投稿（認証情報がある場合） ---
      const threadsConfig = getThreadsConfig();
      if (threadsConfig) {
        try {
          const threadsSource =
            threadsTextCol >= 0 && row[threadsTextCol] && row[threadsTextCol].trim()
              ? row[threadsTextCol]
              : text;
          const threadsParts = threadsSource.split(THREAD_SEPARATOR).map((s) => s.trim()).filter((s) => s.length > 0);
          const joinedThreadsText = threadsParts.join("\n\n");
          const isThreadsThread =
            threadsParts.length > 1 && [...joinedThreadsText].length > THREADS_MAX_CHARS;
          let threadsPostId;
          if (isThreadsThread) {
            threadsPostId = await postThreadChainToThreads(threadsConfig.userId, threadsConfig.token, threadsParts);
          } else {
            threadsPostId = await postSingleToThreads(threadsConfig.userId, threadsConfig.token, joinedThreadsText);
          }
          const threadsLink = buildThreadsUrl(threadsConfig.handle, threadsPostId);
          remarks.push(`Threads: ${threadsLink}`);
          console.log(`  → Threads 成功: ${threadsLink}`);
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

      posted++;

      await new Promise((r) => setTimeout(r, 3000));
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
  }

  if (posted > 0) {
    console.log(`[${new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}] ${posted}件を投稿しました`);
  }
}

async function main() {
  const once = process.argv.includes("--once");

  if (once) {
    console.log("1回チェックモード");
    await checkAndPost();
    console.log("完了");
    return;
  }

  console.log("=== X自動投稿スケジューラ ===");
  console.log(`アカウント: @${HANDLE}`);
  console.log("1分ごとにスプシをチェックし、投稿予定日時が過ぎた「承認済み」投稿を自動で投稿します。");
  console.log("停止: Ctrl+C");
  console.log("");

  // 起動時に1回チェック
  await checkAndPost();

  // 1分ごとにチェック
  cron.schedule("* * * * *", async () => {
    try {
      await checkAndPost();
    } catch (err) {
      console.error(`[${new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}] チェックエラー:`, err.message);
    }
  });
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});

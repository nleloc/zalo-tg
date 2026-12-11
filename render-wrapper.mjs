import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

const PORT = process.env.PORT || 10000;
const GIST_ID = process.env.GH_GIST_ID;
const GIST_TOKEN = process.env.GH_GIST_TOKEN;
const BACKUP_SECRET = process.env.BACKUP_SECRET;
const DATA_DIR = "./data";
const CRED_FILE = "./credentials.json";

const CIPHER_KEY = BACKUP_SECRET
  ? crypto.createHash("sha256").update(BACKUP_SECRET).digest()
  : null;

function encryptText(plainText) {
  if (!CIPHER_KEY) return plainText;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", CIPHER_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

function decryptText(storedText) {
  if (!storedText.startsWith("enc:")) return storedText; // Hỗ trợ đọc file cũ chưa mã hóa
  if (!CIPHER_KEY) throw new Error("Missing BACKUP_SECRET to decrypt Gist data");
  const [, ivHex, tagHex, dataHex] = storedText.split(":");
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    CIPHER_KEY,
    Buffer.from(ivHex, "hex")
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final()
  ]);
  return decrypted.toString("utf8");
}

http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("zalo-tg bridge alive\n");
}).listen(PORT, () => console.log(`[Render] HTTP server listening on ${PORT}`));

async function restoreState() {
  if (!GIST_ID || !GIST_TOKEN) return;
  try {
    const res = await fetch(`https://api.github.com/gists/${GIST_ID}`, {
      headers: { Authorization: `Bearer ${GIST_TOKEN}`, Accept: "application/vnd.github+json" }
    });
    if (!res.ok) throw new Error(`Gist fetch failed: ${res.status}`);
    const gist = await res.json();
    fs.mkdirSync(DATA_DIR, { recursive: true });

    for (const [filename, fileObj] of Object.entries(gist.files || {})) {
      if (!fileObj?.content || filename === "init.txt") continue;
      const plainContent = decryptText(fileObj.content);
      if (filename === "credentials.json") {
        fs.writeFileSync(CRED_FILE, plainContent, "utf8");
      } else if (filename.startsWith("data__")) {
        const realName = filename.replace(/^data__/, "");
        fs.writeFileSync(path.join(DATA_DIR, realName), plainContent, "utf8");
      }
    }
    console.log("[Render] Restored & decrypted state from Gist.");
  } catch (err) {
    console.error("[Render] Restore error:", err.message);
  }
}

let syncTimer = null;
function scheduleBackup() {
  if (!GIST_ID || !GIST_TOKEN) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(async () => {
    try {
      const files = {};
      if (fs.existsSync(CRED_FILE)) {
        const content = fs.readFileSync(CRED_FILE, "utf8").trim();
        if (content) files["credentials.json"] = { content: encryptText(content) };
      }
      if (fs.existsSync(DATA_DIR)) {
        for (const f of fs.readdirSync(DATA_DIR)) {
          const fullPath = path.join(DATA_DIR, f);
          if (fs.statSync(fullPath).isFile()) {
            const content = fs.readFileSync(fullPath, "utf8").trim();
            if (content) files[`data__${f}`] = { content: encryptText(content) };
          }
        }
      }
      if (Object.keys(files).length === 0) return;
      await fetch(`https://api.github.com/gists/${GIST_ID}`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${GIST_TOKEN}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ files })
      });
      console.log("[Render] Encrypted & synced state to Gist.");
    } catch (err) {
      console.error("[Render] Backup error:", err.message);
    }
  }, 5000);
}

await restoreState();

const child = spawn("node", ["dist/index.js"], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 1));

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.watch(DATA_DIR, scheduleBackup);
fs.watch(".", (event, filename) => {
  if (filename === "credentials.json") scheduleBackup();
});

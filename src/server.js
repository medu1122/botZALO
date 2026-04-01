const crypto = require("crypto");
const express = require("express");

const PORT = Number(process.env.PORT) || 8989;
const ZALO_BOT_TOKEN = process.env.ZALO_BOT_TOKEN;
const ZALO_CHAT_ID = process.env.ZALO_CHAT_ID;
const GIT_WEBHOOK_SECRET = process.env.GIT_WEBHOOK_SECRET || "";

const DEFAULT_NOTIFY_TEMPLATE =
  "@all {username} vừa {method} có tên {method_name} lên repo {repo_host}/{reponame}";

/** Tiền tố mỗi thông báo (vd. "@All "). Hoặc bật ZALO_MENTION_ALL=true */
function zaloTextPrefix() {
  if (process.env.ZALO_MESSAGE_PREFIX !== undefined) {
    return process.env.ZALO_MESSAGE_PREFIX;
  }
  const v = process.env.ZALO_MENTION_ALL;
  if (v === "1" || v === "true") return "@All ";
  return "";
}

function notifyTemplate() {
  return (process.env.ZALO_NOTIFY_TEMPLATE || "").trim() || DEFAULT_NOTIFY_TEMPLATE;
}

function applyNotifyTemplate(template, vars) {
  let s = template;
  for (const [k, v] of Object.entries(vars)) {
    s = s.split(`{${k}}`).join(String(v ?? "?"));
  }
  return s;
}

/** Không thêm tiền tố @All nếu nội dung đã bắt đầu bằng @all (tránh trùng với template) */
function shouldPrependZaloPrefix(text, prefix) {
  if (!prefix) return false;
  const t = text.trimStart();
  return !/^@all\b/i.test(t);
}

const ZALO_SEND_URL = (token) =>
  `https://bot-api.zaloplatforms.com/bot${token}/sendMessage`;

function requireEnv() {
  const missing = [];
  if (!ZALO_BOT_TOKEN) missing.push("ZALO_BOT_TOKEN");
  if (!ZALO_CHAT_ID) missing.push("ZALO_CHAT_ID");
  if (missing.length) {
    console.error(
      `[fatal] Thiếu biến môi trường: ${missing.join(", ")}. Xem .env.example`
    );
    process.exit(1);
  }
}

async function sendZalo(text) {
  const prefix = zaloTextPrefix();
  const combined = (
    shouldPrependZaloPrefix(text, prefix) ? prefix + text : text
  ).slice(0, 2000);
  const body = JSON.stringify({
    chat_id: ZALO_CHAT_ID,
    text: combined,
  });
  const res = await fetch(ZALO_SEND_URL(ZALO_BOT_TOKEN), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    console.error("[zalo] sendMessage failed", res.status, data);
    throw new Error(`Zalo API: ${res.status}`);
  }
  return data;
}

function verifyGitHubSignature(rawBody, signatureHeader) {
  if (!GIT_WEBHOOK_SECRET) return true;
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const expected = crypto
    .createHmac("sha256", GIT_WEBHOOK_SECRET)
    .update(rawBody)
    .digest("hex");
  const received = signatureHeader.slice("sha256=".length);
  if (expected.length !== received.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(received));
}

function verifyGitLabToken(headerToken) {
  if (!GIT_WEBHOOK_SECRET) return true;
  return headerToken === GIT_WEBHOOK_SECRET;
}

function formatGitHub(body, event) {
  const tpl = notifyTemplate();
  const reponame = body.repository?.full_name || "?";

  if (event === "push") {
    const ref = body.ref || "";
    const branch = ref.replace(/^refs\/heads\//, "") || ref;
    const pusher = body.pusher?.name || body.pusher?.email || "?";
    return applyNotifyTemplate(tpl, {
      username: pusher,
      method: "đẩy code",
      method_name: branch,
      reponame,
      repo_host: "github",
    });
  }

  if (event === "pull_request") {
    const pr = body.pull_request;
    const merged = pr?.merged === true;
    const action = body.action;
    if (action === "closed" && merged) {
      const merger = pr.merged_by?.login || pr.merged_by?.name || "?";
      return applyNotifyTemplate(tpl, {
        username: merger,
        method: "gộp PR",
        method_name: pr.title || `PR #${pr.number}`,
        reponame,
        repo_host: "github",
      });
    }
    return null;
  }

  return null;
}

function formatGitHubPing(body) {
  const tpl = notifyTemplate();
  const reponame = body.repository?.full_name || "?";
  return applyNotifyTemplate(tpl, {
    username: "GitHub",
    method: "ping",
    method_name: "kiểm tra webhook",
    reponame,
    repo_host: "github",
  });
}

function formatGitLab(body) {
  const tpl = notifyTemplate();
  const kind = body.object_kind;

  if (kind === "push") {
    const ref = body.ref || "";
    const branch = ref.replace(/^refs\/heads\//, "") || ref;
    const user = body.user_name || body.user_username || "?";
    const reponame = body.project?.path_with_namespace || "?";
    return applyNotifyTemplate(tpl, {
      username: user,
      method: "đẩy code",
      method_name: branch,
      reponame,
      repo_host: "gitlab",
    });
  }

  if (kind === "merge_request") {
    const mr = body.object_attributes;
    if (!mr) return null;
    if (mr.action === "merge" || mr.state === "merged") {
      const reponame = body.project?.path_with_namespace || "?";
      const user =
        body.user?.name ||
        body.user?.username ||
        mr.merge_user?.name ||
        mr.merge_user?.username ||
        "?";
      return applyNotifyTemplate(tpl, {
        username: user,
        method: "gộp MR",
        method_name: mr.title || `MR !${mr.iid}`,
        reponame,
        repo_host: "gitlab",
      });
    }
  }

  return null;
}

function detectProvider(req) {
  if (req.get("X-Gitlab-Event") || req.get("X-Gitlab-Token") !== undefined)
    return "gitlab";
  if (req.get("X-GitHub-Event")) return "github";
  return "unknown";
}

async function main() {
  requireEnv();

  const app = express();

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "zalobot-git-notify" });
  });

  const gitRouter = express.Router();
  gitRouter.use(
    express.raw({ type: "application/json", limit: "2mb" }),
    (req, res, next) => {
      try {
        req.gitJson = JSON.parse(req.body.toString("utf8"));
      } catch {
        return res.status(400).json({ ok: false, error: "invalid_json" });
      }
      next();
    }
  );

  gitRouter.post("/webhook", async (req, res) => {
    const raw = req.body;
    const provider = detectProvider(req);

    if (provider === "github") {
      const sig = req.get("X-Hub-Signature-256");
      if (!verifyGitHubSignature(raw, sig)) {
        return res.status(401).json({ ok: false, error: "bad_signature" });
      }
      const event = req.get("X-GitHub-Event") || "";
      let text = formatGitHub(req.gitJson, event);
      if (!text && event === "ping") {
        text = formatGitHubPing(req.gitJson);
      }
      if (!text) {
        return res.status(200).json({ ok: true, ignored: true });
      }
      try {
        await sendZalo(text);
        return res.json({ ok: true });
      } catch {
        return res.status(502).json({ ok: false, error: "zalo_send_failed" });
      }
    }

    if (provider === "gitlab") {
      const token = req.get("X-Gitlab-Token") || "";
      if (!verifyGitLabToken(token)) {
        return res.status(401).json({ ok: false, error: "bad_token" });
      }
      const text = formatGitLab(req.gitJson);
      if (!text) {
        return res.status(200).json({ ok: true, ignored: true });
      }
      try {
        await sendZalo(text);
        return res.json({ ok: true });
      } catch {
        return res.status(502).json({ ok: false, error: "zalo_send_failed" });
      }
    }

    return res.status(400).json({ ok: false, error: "unknown_provider" });
  });

  app.use("/git", gitRouter);

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`listening on 0.0.0.0:${PORT}`);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

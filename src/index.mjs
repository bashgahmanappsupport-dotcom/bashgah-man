
const WINDOW_MS = 60 * 1000;
const MAX_REQUESTS = 8;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_IMAGES = 3;
const localHits = new Map();

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  },
});

function originAllowed(request, url) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try {
    return new URL(origin).origin === url.origin;
  } catch {
    return false;
  }
}

function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  const headers = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "600",
    "Vary": "Origin",
  };
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function localThrottle(key) {
  const now = Date.now();
  const entry = localHits.get(key);
  if (!entry || now - entry.start >= WINDOW_MS) {
    localHits.set(key, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > MAX_REQUESTS;
}

async function isRateLimited(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (env.RATE_LIMITER) {
    try {
      const result = await env.RATE_LIMITER.limit({ key: ip });
      return !result.success;
    } catch {
      // Local fallback
    }
  }
  return localThrottle(ip);
}

function normalizeInput(input) {
  if (typeof input === "string") {
    return [{ role: "user", content: input.slice(0, 80000) }];
  }
  if (!Array.isArray(input) || input.length === 0 || input.length > 12) {
    throw new Error("invalid_input");
  }
  const messages = input.map((message) => {
    if (!message || !["user", "assistant"].includes(message.role) || typeof message.content !== "string") {
      throw new Error("invalid_input");
    }
    return { role: message.role, content: message.content.slice(0, 80000) };
  });
  if (messages[0].role !== "user") throw new Error("invalid_input");
  return messages;
}

function imageContent(dataUrl) {
  if (typeof dataUrl !== "string") throw new Error("invalid_image");
  const match = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw new Error("invalid_image");
  const byteLength = Math.floor(match[2].length * 3 / 4);
  if (byteLength > MAX_IMAGE_BYTES) throw new Error("image_too_large");
  return {
    type: "image_url",
    image_url: { url: `data:${match[1]};base64,${match[2]}` },
  };
}

async function callGroq(env, messages, jsonMode = false) {
  const payload = {
    model: "qwen/qwen3.8-27b",
    messages,
    max_completion_tokens: jsonMode ? 3500 : 1400,
    temperature: 0.55,
  };

  const upstream = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${env.GROQ_API_KEY}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(65000),
  });

  const data = await upstream.json().catch(() => ({}));

  if (!upstream.ok) {
    const status = upstream.status === 429 ? 429 : upstream.status === 413 ? 413 : 503;
    const code = status === 429 ? "rate_limited" : status === 413 ? "too_large" : "provider_error";
    throw Object.assign(new Error(code), { status });
  }

  const content = data.choices?.[0]?.message?.content;
  const answer = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.filter((part) => part?.type === "text").map((part) => part.text || "").join("\n")
      : "";

  if (!answer.trim()) throw Object.assign(new Error("provider_error"), { status: 502 });
  return answer.trim();
}

async function handleCoach(request, env, url) {
  const headers = corsHeaders(request);

  if (!originAllowed(request, url)) return json({ code: "unauthorized" }, 403);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "POST") return json({ code: "method_not_allowed" }, 405, headers);
  if (!env.GROQ_API_KEY) return json({ code: "not_configured" }, 503, headers);

  if (await isRateLimited(request, env)) {
    return json({ code: "rate_limited" }, 429, { ...headers, "Retry-After": "60" });
  }

  try {
    const contentLength = Number(request.headers.get("Content-Length") || 0);
    if (contentLength > MAX_BODY_BYTES) return json({ code: "too_large" }, 413, headers);

    const raw = await request.text();
    if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
      return json({ code: "too_large" }, 413, headers);
    }

    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return json({ code: "invalid_request" }, 400, headers);
    }

    const messages = normalizeInput(body.input);
    const images = Array.isArray(body.images) ? body.images : [];

    if (images.length > 4) {
      return json({ code: "too_large", message: "Maximum four images are supported." }, 413, headers);
    }

    const convertedImages = images.map(imageContent);
    let answer;

    if (convertedImages.length <= MAX_IMAGES) {
      if (convertedImages.length) {
        const last = messages.length - 1;
        messages[last].content = [
          { type: "text", text: messages[last].content },
          ...convertedImages,
        ];
      }
      answer = await callGroq(env, messages, !!body.json);
    } else {
      // First request: analyze the first three images.
      const firstMessages = messages.map(m => ({ ...m }));
      const last = firstMessages.length - 1;
      firstMessages[last].content = [
        { type: "text", text: messages[last].content },
        ...convertedImages.slice(0, 3),
      ];

      const firstResult = await callGroq(env, firstMessages, !!body.json);

      // Second request: analyze the fourth image separately.
      const secondMessages = messages.map(m => ({ ...m }));
      const secondLast = secondMessages.length - 1;
      secondMessages[secondLast].content = [
        {
          type: "text",
          text: "این تصویر چهارم از همان مجموعه تصاویر است. آن را با توجه به دستور اصلی تحلیل کن و فقط یافته‌های مربوط به همین تصویر را گزارش بده.\n\nدستور اصلی:\n" + messages[messages.length - 1].content,
        },
        convertedImages[3],
      ];

      const secondResult = await callGroq(env, secondMessages, !!body.json);

      // Third request: combine the two analyses without images.
      const mergeMessages = [
        {
          role: "user",
          content:
            "دو تحلیل زیر مربوط به یک مجموعه چهارعکسی هستند. آن‌ها را با هم ترکیب کن، تناقض‌ها را با احتیاط حل کن و پاسخ نهایی را دقیقاً مطابق دستور اصلی و قالب خروجی درخواستی تولید کن.\n\n" +
            "دستور اصلی:\n" + messages[messages.length - 1].content +
            "\n\nتحلیل سه عکس اول:\n" + firstResult +
            "\n\nتحلیل عکس چهارم:\n" + secondResult,
        },
      ];

      answer = await callGroq(env, mergeMessages, !!body.json);
    }

    return json({ text: answer }, 200, headers);

  } catch (error) {
    const code = error.message === "image_too_large"
      ? "too_large"
      : ["invalid_input", "invalid_image"].includes(error.message)
        ? "invalid_request"
        : error.message === "rate_limited"
          ? "rate_limited"
          : "provider_error";

    const status = code === "too_large" ? 413
      : code === "invalid_request" ? 400
      : code === "rate_limited" ? 429
      : error.status || 502;

    return json({ code }, status, headers);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/.netlify/functions/coach" || url.pathname === "/api/coach") {
      return handleCoach(request, env, url);
    }

    if (url.pathname === "/api/health") {
      return json({
        ok: true,
        service: "BODIQ Cloudflare Worker",
        configured: Boolean(env.GROQ_API_KEY),
      });
    }

    return env.ASSETS.fetch(request);
  },
};

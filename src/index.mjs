/* BODIQ Cloudflare Worker — سرور هوش مصنوعی (Groq)
   کلید فقط به‌صورت Secret با نام GROQ_API_KEY در Cloudflare ذخیره می‌شود؛ هرگز داخل کد یا GitHub نگذار.
   آزمایش اتصال: آدرس سایت + /api/health */
const PATHS = ['/.netlify/functions/coach', '/api/coach'];
const PER_MINUTE = 8;        // سقف درخواست هر کاربر (IP) در دقیقه
const hits = new Map();
const API = 'https://api.groq.com/openai/v1';
const TEXT_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
const VISION_MODELS = ['qwen/qwen3.8-27b'];

async function limited(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (env.RATE_LIMITER) { try { return !(await env.RATE_LIMITER.limit({ key: ip })).success; } catch (e) {} }
  const now = Date.now(), h = hits.get(ip);
  if (!h || now - h.start >= 60000) { hits.set(ip, { start: now, count: 1 }); return false; }
  return ++h.count > PER_MINUTE;
}
const TPM = 7800;          // سقف توکن در دقیقه در پلن رایگان (۸۰۰۰) با کمی حاشیه
const MAX_WAIT = 65;       // حداکثر ثانیه انتظار برای باز شدن سهمیه

const keyOf = env => String(env.GROQ_API_KEY || env.GROQ_TOKEN || env.GROQ_KEY || '').trim();
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const fail = (code, status, message = code) => reply({ code, message }, status);
const sleep = s => new Promise(r => setTimeout(r, s * 1000));
export const estimate = s => { let a = 0, n = 0; for (const c of String(s)) c.charCodeAt(0) < 128 ? a++ : n++; return Math.ceil(a / 3.6 + n / 2.2); };

/* اگر متن از سقف پلن بزرگ‌تر بود، فقط داده‌های داخل <data> کوتاه می‌شود؛ دستورها و فهرست‌ها سالم می‌مانند */
export function fit(text, limit) {
  let t = String(text);
  for (let i = 0; i < 12 && estimate(t) > limit; i++) {
    const a = t.indexOf('<data>'), b = t.lastIndexOf('</data>');
    if (a >= 0 && b > a + 800) { const d = t.slice(a + 6, b); t = t.slice(0, a + 6) + d.slice(0, Math.floor(d.length * 0.75)) + '…\n' + t.slice(b); }
    else t = t.slice(0, Math.floor(t.length * 0.4)) + '\n…\n' + t.slice(-Math.floor(t.length * 0.45));
  }
  return t;
}

function params(model, json) {
  if (model.startsWith('openai/gpt-oss')) return { reasoning_effort: 'low', include_reasoning: false };
  if (model.startsWith('qwen/')) return { reasoning_effort: 'none', ...(json ? { reasoning_format: 'hidden' } : {}) };
  return {};
}

async function groq(env, models, messages, json, inputTokens, wanted) {
  let last = { code: 'provider_error', status: 502 }, waited = 0;
  for (let round = 0; round < 3; round++) {
    let soonest = Infinity;
    for (const model of models) {
      const max = Math.max(700, Math.min(wanted, TPM - inputTokens));
      const res = await fetch(API + '/chat/completions', {
        signal: AbortSignal.timeout(65000),
        method: 'POST', headers: { Authorization: 'Bearer ' + keyOf(env), 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages, temperature: 0.4, max_completion_tokens: max, ...(json ? { response_format: { type: 'json_object' } } : {}), ...params(model, json) })
      });
      const data = await res.json().catch(() => ({}));
      const text = String(data?.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      if (res.ok && text) return { text };
      console.log('groq', model, res.status, data?.error?.code || '', String(data?.error?.message || '').slice(0, 200));
      if (res.status === 401) return { code: 'not_configured', status: 503 };
      if (res.status === 429) { soonest = Math.min(soonest, Number(res.headers.get('retry-after')) || 20); last = { code: 'rate_limited', status: 429 }; }
      else if (res.status === 413) last = { code: 'too_large', status: 413 };
      else last = { code: 'provider_error', status: 502 };
    }
    if (soonest === Infinity || waited + soonest > MAX_WAIT) break;
    await sleep(soonest + 1); waited += soonest + 1;
  }
  return last;
}

const splitList = (v, d) => v ? [String(v).trim(), ...d] : d;

export async function ask(env, body) {
  const json = !!body.json;
  const textModels = splitList(env.GROQ_TEXT_MODEL, TEXT_MODELS), visionModels = splitList(env.GROQ_VISION_MODEL, VISION_MODELS);
  /* input یا یک متن است یا گفت‌وگوی چندپیامی */
  const turns = Array.isArray(body.input)
    ? body.input.slice(-10).map(m => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', content: String(m?.content || '') }))
    : [{ role: 'user', content: String(body.input || '') }];
  if (!turns.some(m => m.content.trim())) return { code: 'provider_error', status: 400 };
  const images = (Array.isArray(body.images) ? body.images : []).filter(x => /^data:image\/(jpeg|png|webp|gif);base64,/.test(x)).slice(0, 8);
  if (images.some(x => x.length > 5_500_000)) return { code: 'too_large', status: 413 };
  const wanted = json ? 4096 : 2500;
  const share = Math.floor(5600 / turns.length);
  turns.forEach(m => m.content = fit(m.content, turns.length > 1 ? Math.max(share, 600) : 5600));
  const tokens = () => turns.reduce((s, m) => s + estimate(m.content) + 8, 60);
  const withSystem = list => [{ role: 'system', content: json ? 'Reply with one valid JSON object only.' : 'Answer directly, without showing your reasoning.' }, ...list];
  if (!images.length) return groq(env, textModels, withSystem(turns), json, tokens(), wanted);

  const withImages = (text, imgs) => [{ role: 'user', content: [{ type: 'text', text }, ...imgs.map(u => ({ type: 'image_url', image_url: { url: u } }))] }];
  const prompt = turns.at(-1).content;
  if (images.length <= 2 && tokens() + images.length * 2048 + 900 <= TPM)
    return groq(env, visionModels, [...withSystem([]), ...withImages(prompt, images)], json, tokens() + images.length * 2048, wanted);

  /* مدل بینایی حداکثر ۳ تصویر و سهمیه محدود دارد: تصاویر دوتا دوتا دیده می‌شوند و نتیجه در پایان جمع‌بندی می‌شود */
  const notes = [];
  for (let i = 0; i < images.length; i += 2) {
    const pair = images.slice(i, i + 2);
    const ask1 = `این ${pair.length} تصویر، شماره‌های ${i + 1} تا ${i + pair.length} از ${images.length} تصویر کاربر است. برای کار زیر، هر چه در تصویرها دیده می‌شود را دقیق و کوتاه بنویس (عددهای برگه، وضعیت بدن، تقارن). هرچه معلوم نیست را بگو و حدس نزن.\nکار: ${fit(prompt, 700)}`;
    const r = await groq(env, visionModels, withImages(ask1, pair), false, estimate(ask1) + pair.length * 2048, 900);
    if (!r.text) return r;
    notes.push(`تصویر ${i + 1} تا ${i + pair.length}: ${r.text.slice(0, 1500)}`);
  }
  turns[turns.length - 1].content = `${prompt}\n\n[مشاهده‌ی تصاویر پیوست، به ترتیب؛ تو تصاویر را از طریق این متن می‌بینی]\n${notes.join('\n')}`;
  return groq(env, textModels, withSystem(turns), json, tokens(), wanted);
}

/* آزمایش واقعی: آدرس /api/health?test=1 یک درخواست کوچک به هر مدل می‌فرستد و متن خطا را نشان می‌دهد */
async function selfTest(env) {
  const clean = s => String(s || '').replace(/org_\w+|gsk_\w+|proj\w*_\w+/g, '***').slice(0, 300);
  const out = { test: true, models: {} };
  for (const model of [...new Set([...TEXT_MODELS, ...VISION_MODELS])]) {
    try {
      const res = await fetch(API + '/chat/completions', {
        method: 'POST', signal: AbortSignal.timeout(30000), headers: { Authorization: 'Bearer ' + keyOf(env), 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'سلام. فقط بنویس: باشه' }], max_completion_tokens: 700, ...params(model, false) })
      });
      const data = await res.json().catch(() => ({}));
      out.models[model] = res.ok ? { status: res.status, answer: clean(data?.choices?.[0]?.message?.content) } : { status: res.status, error: clean(data?.error?.message) };
    } catch (e) { out.models[model] = { error: clean(e) }; }
  }
  /* همان مسیری که «از مربی بپرس» استفاده می‌کند */
  try {
    const r = await ask(env, { input: [{ role: 'user', content: 'برای تقویت پا چه کنم؟ کوتاه بگو.' }] });
    out.coach = r.text ? { ok: true, answer: r.text.slice(0, 200) } : { ok: false, code: r.code, status: r.status };
  } catch (e) { out.coach = { ok: false, error: clean(e) }; }
  return reply(out);
}

async function health(env) {
  const out = { ok: false, server: 'BODIQ coach', keySet: !!keyOf(env) };
  if (!out.keySet) return reply({ ...out, problem: 'کلید GROQ_API_KEY در تنظیمات Worker ثبت نشده است.' });
  try {
    const res = await fetch(API + '/models', { headers: { Authorization: 'Bearer ' + keyOf(env) } });
    out.groqStatus = res.status;
    if (!res.ok) return reply({ ...out, problem: res.status === 401 ? 'کلید Groq نادرست یا باطل شده است.' : 'Groq پاسخ نداد.' });
    const ids = ((await res.json()).data || []).map(m => m.id);
    out.textModels = Object.fromEntries(TEXT_MODELS.map(m => [m, ids.includes(m)]));
    out.visionModels = Object.fromEntries(VISION_MODELS.map(m => [m, ids.includes(m)]));
    out.ok = TEXT_MODELS.some(m => ids.includes(m)) && VISION_MODELS.some(m => ids.includes(m));
    return reply(out);
  } catch (e) { return reply({ ...out, problem: 'ارتباط با Groq برقرار نشد.' }); }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/health') return (await limited(request, env)) ? fail('rate_limited', 429) : url.searchParams.has('test') && keyOf(env) ? selfTest(env) : health(env);
    if (!PATHS.includes(url.pathname)) return env.ASSETS.fetch(request);
    if (request.method !== 'POST') return fail('provider_error', 405);
    /* فقط خود سایت اجازه‌ی مصرف سهمیه را دارد */
    /* برنامه سیاست no-referrer دارد، پس مرورگر در درخواست خود سایت Origin را null می‌فرستد؛
       سرآیند Sec-Fetch-Site را خود مرورگر می‌گذارد و سایت دیگر نمی‌تواند جعلش کند */
    let from = ''; try { from = new URL(request.headers.get('Origin')).host; } catch (e) {}
    if (request.headers.get('Sec-Fetch-Site') !== 'same-origin' && from !== url.host) return fail('provider_error', 403, 'forbidden');
    if (!keyOf(env)) return fail('not_configured', 503);
    if (await limited(request, env)) return fail('rate_limited', 429);
    if (Number(request.headers.get('content-length') || 0) > 14_000_000) return fail('too_large', 413);
    let body; try { body = await request.json(); } catch (e) { return fail('provider_error', 400); }
    try {
      const r = await ask(env, body || {});
      return r.text ? reply({ text: r.text }) : fail(r.code, r.status);
    } catch (e) { console.log('coach', String(e)); return fail('provider_error', 502); }
  }
};

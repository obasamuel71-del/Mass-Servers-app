// Runs on Netlify's servers, never in the visitor's browser, so the API key
// stays private. Uses Google's Gemini API (free tier).

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'mass-servers-pj';
const FS_BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

const BASE_RULES = `You are the assistant inside "Mass Servers", an app for the Catholic Altar Servers Association of Blessed Tansi Catholic Church, New Rumuokwurusi, Port Harcourt.
Only answer questions about: the Catholic Mass and liturgy, altar-serving duties/training/vestments, the sacraments (baptism, communion, confirmation etc.), church societies, general Catholic faith and devotion questions, and this association's schedule/membership process.
If someone asks about anything unrelated to the Catholic Church or Mass serving, politely say that's outside what you can help with here, and steer them back to church/serving topics.
Be warm and pastoral in tone. If you are not certain about a date-specific detail (a feast day, a reading, a liturgical season), say so briefly and suggest checking the parish or a trusted Catholic calendar instead of guessing.`;

const FORMAT_RULES = `HOW TO WRITE YOUR ANSWERS (people read on a phone, so keep it easy on the eyes):
- Start with a direct one-sentence answer.
- Use short paragraphs of 1 to 3 sentences, with a blank line between them. Never write one big block of text.
- For steps, use a numbered list ("1. ", "2. "). For several items, use a bulleted list ("- "). Keep each item short.
- You may put **bold** around a few key words. Do not use headings, tables or emojis.
- Aim for under about 150 words unless the person clearly asks for more detail.
- If it helps, end with one short, friendly follow-up offer.`;

// Edit this block if the parish details change.
const PARISH_FACTS = `ABOUT THIS PARISH AND ASSOCIATION (use only these facts for parish-specific questions):
- Blessed Tansi Catholic Church, New Rumuokwurusi, Port Harcourt. This is the Catholic Altar Servers Association.
- Masses in this week's schedule: First Mass at 6:00 AM, Second Mass at 9:00 AM, Children's Mass at 9:15 AM.
- Group A serves the First Mass, Group B serves the Second Mass, and the Junior Servers serve the Children's Mass.
- Prayer meeting: every Friday, right after the evening Mass.
- Serving roles: Thurifer, Incense boat bearer, Crucifix bearer, 1st MC, 2nd MC, 1st Acolyte, 2nd Acolyte. Group B uses all seven; Group A and the Junior Servers do not use Thurifer or Incense boat bearer.
If someone asks for parish details that are not listed here or in the live information below (for example confession times, phone numbers or the priest's schedule), say you don't have that and suggest asking the parish office or the association leaders. Never guess times or names.`;

// Models are tried in order. If the first is busy, retired or erroring, the next is used.
const MODELS = Array.from(new Set([
  process.env.GEMINI_MODEL,
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview'
].filter(Boolean)));

// Questions that depend on today's date or recent events get live Google Search help.
const FRESH_Q = /\b(today|tonight|tomorrow|yesterday|this (week|weekend|month|year|sunday)|current(ly)?|latest|recent(ly)?|news|pope|pontiff|vatican|readings?|gospel (for|of the day)|saint of the day|feast|solemnity|liturgical (season|calendar|colou?r)|lent|advent|easter|christmas|ordinary time|holy day|calendar)\b/i;

// Roster names are only passed to the AI when someone actually asks about the roster.
const ROSTER_Q = /(roster|who is serving|who's serving|who is on|who will serve|who serves|serving this week|group [ab]\b|junior servers?)/i;

const ROLE_NAMES = { thurifer: 'Thurifer', boat: 'Incense boat bearer', crucifix: 'Crucifix bearer', mc1: '1st MC', mc2: '2nd MC', aco1: '1st Acolyte', aco2: '2nd Acolyte' };
const GROUPS = [['a', 'Group A (First Mass)'], ['b', 'Group B (Second Mass)'], ['j', "Junior Servers (Children's Mass)"]];

// Best-effort limit per visitor. Generous on purpose: many phones on one
// mobile network share a single IP address.
const hits = new Map();
const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 30;

function tooMany(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) {
    for (const [key, times] of hits) {
      if (!times.some(t => now - t < WINDOW_MS)) hits.delete(key);
    }
  }
  return recent.length > MAX_PER_WINDOW;
}

function reply(statusCode, obj) {
  return { statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) };
}

async function fetchWithTimeout(url, ms, options) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, Object.assign({}, options || {}, { signal: ctrl.signal }));
  } finally {
    clearTimeout(timer);
  }
}

async function loadAnnouncements() {
  try {
    const r = await fetchWithTimeout(`${FS_BASE}/announcements?pageSize=5&orderBy=postedAt%20desc`, 2500);
    if (!r.ok) return '';
    const data = await r.json();
    const lines = (data.documents || []).map(d => {
      const f = d.fields || {};
      const title = f.title && f.title.stringValue ? f.title.stringValue : '';
      const body = f.body && f.body.stringValue ? f.body.stringValue : '';
      const when = f.postedAt && f.postedAt.timestampValue ? f.postedAt.timestampValue.slice(0, 10) : '';
      if (!title) return '';
      return `- ${title}${when ? ' (posted ' + when + ')' : ''}: ${body}`.slice(0, 600);
    }).filter(Boolean);
    return lines.length ? 'LATEST ANNOUNCEMENTS POSTED IN THE APP (newest first):\n' + lines.join('\n') : '';
  } catch (e) {
    return '';
  }
}

async function loadRoster() {
  try {
    const r = await fetchWithTimeout(`${FS_BASE}/roster/current`, 2500);
    if (!r.ok) return '';
    const data = await r.json();
    const f = data.fields || {};
    const out = [];
    for (const [g, label] of GROUPS) {
      const people = Object.keys(ROLE_NAMES)
        .map(role => {
          const v = f[`${g}-${role}`] && f[`${g}-${role}`].stringValue ? f[`${g}-${role}`].stringValue.trim() : '';
          return v ? `${ROLE_NAMES[role]}: ${v}` : '';
        })
        .filter(Boolean);
      if (people.length) out.push(`${label}: ${people.join('; ')}`);
    }
    return out.length
      ? "THIS WEEK'S SERVING ROSTER (as set by the admin):\n" + out.join('\n')
      : "THIS WEEK'S SERVING ROSTER: it has not been filled in yet.";
  } catch (e) {
    return '';
  }
}

// Returns { text } on success or { error } on failure.
async function callGemini(model, key, systemText, question, useSearch, timeoutMs) {
  const body = {
    systemInstruction: { parts: [{ text: systemText }] },
    contents: [{ role: 'user', parts: [{ text: question }] }],
    generationConfig: { maxOutputTokens: 1024 }
  };
  if (useSearch) body.tools = [{ google_search: {} }];

  try {
    const resp = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      timeoutMs,
      { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body) }
    );
    if (!resp.ok) {
      const detail = (await resp.text()).slice(0, 300);
      console.error(`Gemini ${model}${useSearch ? ' +search' : ''} returned ${resp.status}: ${detail}`);
      return { error: resp.status };
    }
    const data = await resp.json();
    const parts = data.candidates && data.candidates[0] && data.candidates[0].content
      ? data.candidates[0].content.parts || []
      : [];
    return { text: parts.map(p => p.text || '').join('').trim() };
  } catch (err) {
    console.error(`Gemini ${model} request failed:`, String(err));
    return { error: 'network' };
  }
}

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return reply(405, { error: 'method_not_allowed' });

  const headers = event.headers || {};
  const ip = (headers['x-nf-client-connection-ip'] || (headers['x-forwarded-for'] || '').split(',')[0] || 'unknown').trim();
  if (tooMany(ip)) return reply(429, { error: 'rate_limited' });

  let question;
  try {
    question = JSON.parse(event.body || '{}').question;
  } catch (e) {
    return reply(400, { error: 'bad_request' });
  }
  if (typeof question !== 'string' || !question.trim() || question.length > 600) {
    return reply(400, { error: 'bad_question' });
  }
  question = question.trim();

  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    console.error('GEMINI_API_KEY is not set');
    return reply(500, { error: 'not_configured' });
  }

  const started = Date.now();
  const left = () => 9000 - (Date.now() - started); // stay inside Netlify's time limit

  // Gather what is current: today's date, latest announcements, and (only if asked) the roster.
  const [announcements, roster] = await Promise.all([
    loadAnnouncements(),
    ROSTER_Q.test(question) ? loadRoster() : Promise.resolve('')
  ]);
  const today = new Date().toLocaleDateString('en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos'
  });
  const systemText = [BASE_RULES, FORMAT_RULES, `Today's date in Port Harcourt is ${today}.`, PARISH_FACTS, announcements, roster]
    .filter(Boolean).join('\n\n');

  const wantSearch = FRESH_Q.test(question);

  for (const model of MODELS) {
    for (const useSearch of (wantSearch ? [true, false] : [false])) {
      if (left() < 1500) break;
      const timeoutMs = useSearch ? Math.min(5500, left() - 800) : Math.min(7000, left() - 300);
      const result = await callGemini(model, key, systemText, question, useSearch, timeoutMs);
      if (result.error === undefined) {
        return reply(200, {
          text: result.text || "I couldn't come up with an answer for that. Could you try asking in a different way?"
        });
      }
      if (result.error === 429) break; // this model is out of quota: go straight to the next model
    }
  }

  return reply(503, { error: 'busy' });
};
  // This runs on Netlify's servers, never in the visitor's browser —
// so the API key here stays private and can't be stolen from the app.
// Uses Google's Gemini API, which has a free tier (no card required).

const SYSTEM_SCOPE = `You are the assistant inside "Mass Servers", an app for the Catholic Altar Servers Association of Blessed Tansi Catholic Church, New Rumuokwurusi, Port Harcourt.
Only answer questions about: the Catholic Mass and liturgy, altar-serving duties/training/vestments, the sacraments (baptism, communion, confirmation etc.), church societies, general Catholic faith and devotion questions, and this association's schedule/membership process.
If someone asks about anything unrelated to the Catholic Church or Mass serving, politely say that's outside what you can help with here, and steer them back to church/serving topics.
Keep answers warm, concise (3-5 sentences unless more detail is genuinely needed), and pastoral in tone.`;

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  let question;
  try {
    question = JSON.parse(event.body || '{}').question;
  } catch (e) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Invalid request body' }) };
  }

  if (!question || typeof question !== 'string' || question.length > 2000) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Missing or invalid question' }) };
  }

  if (!process.env.GEMINI_API_KEY) {
    return { statusCode: 500, body: JSON.stringify({ error: 'Server is missing its API key setup' }) };
  }

  // Configurable via a Netlify env var in case Google renames/retires a model later —
  // change GEMINI_MODEL in Netlify's environment variables without touching this code.
  const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';

  try {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_SCOPE }] },
          contents: [{ role: 'user', parts: [{ text: question }] }],
          generationConfig: { maxOutputTokens: 600 }
        })
      }
    );

    if (!resp.ok) {
      const errBody = await resp.text();
      return { statusCode: 502, body: JSON.stringify({ error: 'Upstream error', detail: errBody }) };
    }

    const data = await resp.json();
    const parts = data.candidates && data.candidates[0] && data.candidates[0].content
      ? data.candidates[0].content.parts
      : [];
    const text = parts.map(p => p.text || '').join('');

    return {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: text || "I couldn't come up with an answer — please try asking again." })
    };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: 'Server error', detail: String(err) }) };
  }
};
  

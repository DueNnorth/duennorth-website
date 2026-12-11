// worker/index.js — Cloudflare Worker entry point
// Handles API routes. Static assets are served automatically
// for all non-/api/* paths via the assets config in wrangler.json.

// Daily scan cap — in-memory counter (resets when isolate recycles or day changes)
// Set DAILY_SCAN_CAP env var to override (default: 100)
let scanCounter = { date: '', count: 0 };

function checkDailyScanCap(env) {
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  if (scanCounter.date !== today) {
    scanCounter = { date: today, count: 0 };
  }
  const cap = parseInt(env.DAILY_SCAN_CAP, 10) || 100;
  if (scanCounter.count >= cap) {
    return false;
  }
  scanCounter.count++;
  return true;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // POST /api/contact — handle the contact form
    if (url.pathname === "/api/contact" && request.method === "POST") {
      return handleContactForm(request, env);
    }

    // POST /api/scanner — Digital Presence Scanner (SSE stream)
    if (url.pathname === "/api/scanner" && request.method === "POST") {
      return handleScanner(request, env);
    }

    // GET /api/contact — method not allowed
    if (url.pathname.startsWith("/api/")) {
      return new Response("Not found", { status: 404 });
    }

    // Everything else: pass through to static assets.
    // Cloudflare will serve the matching static file from dist/,
    // or the 404.html page if no file matches.
    return env.ASSETS.fetch(request);
  },
};

// =============================================
// SCANNER — Digital Presence Scanner (Phase 1)
// =============================================

async function handleScanner(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400);
  }

  const { businessName, businessType, address, city, phone, website, prompts, turnstileToken } = body;

  // Validate Turnstile bot protection
  if (!turnstileToken) {
    return jsonResponse({ error: "Security check failed. Please refresh the page and try again." }, 403);
  }

  if (env.TURNSTILE_SECRET_KEY) {
    try {
      const tsForm = new FormData();
      tsForm.append('secret', env.TURNSTILE_SECRET_KEY);
      tsForm.append('response', turnstileToken);
      tsForm.append('remoteip', request.headers.get('CF-Connecting-IP') || '');

      const tsResult = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: tsForm,
      });
      const tsData = await tsResult.json();

      if (!tsData.success) {
        return jsonResponse({ error: "Security check failed. Please refresh the page and try again." }, 403);
      }
    } catch {
      // If Turnstile verification itself errors, log but allow the scan
      // (fail-open: don't block real users because of a Turnstile outage)
      console.error('Turnstile verification error');
    }
  }

  // Check daily scan cap
  if (!checkDailyScanCap(env)) {
    return jsonResponse(
      { error: "We've reached our daily scan limit. Please try again tomorrow — the scanner resets each day." },
      429
    );
  }

  // Validate required fields
  if (!businessName || !businessType || !city || !phone) {
    return jsonResponse(
      { error: "Business name, type, city, and phone are required." },
      400
    );
  }

  if (!Array.isArray(prompts) || prompts.length === 0 || prompts.length > 3) {
    return jsonResponse(
      { error: "Please provide 1–3 AI prompts." },
      400
    );
  }

  // Set up SSE stream
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();

  function sendEvent(eventType, data) {
    const payload = `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
    return writer.write(encoder.encode(payload));
  }

  // Fire all API calls in parallel, stream results as they arrive
  const scanContext = { businessName, businessType, address, city, phone, website };

  const allCalls = [];

  for (const prompt of prompts) {
    // Each prompt goes to all 3 platforms simultaneously
    allCalls.push(
      queryOpenAI(prompt, env)
        .then((response) => scoreAndSend(sendEvent, prompt, "chatgpt", "ChatGPT", response, scanContext))
        .catch((err) => sendEvent("scan-error", { prompt, source: "chatgpt", reason: err.message || "API error" }))
    );

    allCalls.push(
      queryAnthropic(prompt, env)
        .then((response) => scoreAndSend(sendEvent, prompt, "claude", "Claude", response, scanContext))
        .catch((err) => sendEvent("scan-error", { prompt, source: "claude", reason: err.message || "API error" }))
    );

    allCalls.push(
      queryGemini(prompt, env)
        .then((response) => scoreAndSend(sendEvent, prompt, "gemini", "Gemini", response, scanContext))
        .catch((err) => sendEvent("scan-error", { prompt, source: "gemini", reason: err.message || "API error" }))
    );
  }

  // NAP consistency checks — run in parallel with AI checks
  const napChecks = [];
  const napCounters = { matches: 0, mismatches: 0, notFound: 0, errors: 0, total: 0 };

  // Parse city/state for NAP lookups
  const cityParts = city.split(",").map((s) => s.trim());
  const cityName = cityParts[0] || "";
  const stateName = cityParts[1] || "";

  const napContext = { businessName, address, city: cityName, state: stateName, phone };

  // Nominatim — always available (free, no key)
  napChecks.push(
    checkNominatim(napContext)
      .then((result) => {
        napCounters.total++;
        if (result.status === "match") napCounters.matches++;
        else if (result.status === "mismatch") napCounters.mismatches++;
        else napCounters.notFound++;
        return sendEvent("nap-result", result);
      })
      .catch((err) => {
        napCounters.total++;
        napCounters.errors++;
        return sendEvent("nap-error", { source: "nominatim", sourceName: "OpenStreetMap", reason: err.message || "Lookup failed" });
      })
  );

  // Google Places — requires GOOGLE_PLACES_API_KEY
  napChecks.push(
    checkGooglePlaces(napContext, env)
      .then((result) => {
        napCounters.total++;
        if (result.status === "match") napCounters.matches++;
        else if (result.status === "mismatch") napCounters.mismatches++;
        else if (result.status === "not_found") napCounters.notFound++;
        else napCounters.errors++;
        return sendEvent(result.status === "could_not_check" ? "nap-error" : "nap-result", result);
      })
      .catch((err) => {
        napCounters.total++;
        napCounters.errors++;
        return sendEvent("nap-error", { source: "google", sourceName: "Google", reason: err.message || "Lookup failed" });
      })
  );

  // TomTom — requires TOMTOM_API_KEY
  napChecks.push(
    checkTomTom(napContext, env)
      .then((result) => {
        napCounters.total++;
        if (result.status === "match") napCounters.matches++;
        else if (result.status === "mismatch") napCounters.mismatches++;
        else if (result.status === "not_found") napCounters.notFound++;
        else napCounters.errors++;
        return sendEvent(result.status === "could_not_check" ? "nap-error" : "nap-result", result);
      })
      .catch((err) => {
        napCounters.total++;
        napCounters.errors++;
        return sendEvent("nap-error", { source: "tomtom", sourceName: "TomTom", reason: err.message || "Lookup failed" });
      })
  );

  // Foursquare — requires FOURSQUARE_API_KEY
  napChecks.push(
    checkFoursquare(napContext, env)
      .then((result) => {
        napCounters.total++;
        if (result.status === "match") napCounters.matches++;
        else if (result.status === "mismatch") napCounters.mismatches++;
        else if (result.status === "not_found") napCounters.notFound++;
        else napCounters.errors++;
        return sendEvent(result.status === "could_not_check" ? "nap-error" : "nap-result", result);
      })
      .catch((err) => {
        napCounters.total++;
        napCounters.errors++;
        return sendEvent("nap-error", { source: "foursquare", sourceName: "Foursquare", reason: err.message || "Lookup failed" });
      })
  );

  // HERE — requires HERE_API_KEY
  napChecks.push(
    checkHere(napContext, env)
      .then((result) => {
        napCounters.total++;
        if (result.status === "match") napCounters.matches++;
        else if (result.status === "mismatch") napCounters.mismatches++;
        else if (result.status === "not_found") napCounters.notFound++;
        else napCounters.errors++;
        return sendEvent(result.status === "could_not_check" ? "nap-error" : "nap-result", result);
      })
      .catch((err) => {
        napCounters.total++;
        napCounters.errors++;
        return sendEvent("nap-error", { source: "here", sourceName: "HERE Maps", reason: err.message || "Lookup failed" });
      })
  );

  // Website technical checks — only if URL provided
  const websiteChecks = [];
  const websiteCounters = { pagespeed: null, schema: null };

  if (website) {
    // Normalize URL — ensure it has a protocol
    const siteUrl = website.startsWith("http") ? website : `https://${website}`;

    // Google PageSpeed Insights (free, no key needed)
    websiteChecks.push(
      checkPageSpeed(siteUrl, env)
        .then((result) => {
          websiteCounters.pagespeed = result;
          return sendEvent("website-result", result);
        })
        .catch((err) => {
          websiteCounters.pagespeed = { check: "pagespeed", status: "error" };
          return sendEvent("website-error", { check: "pagespeed", reason: err.message || "PageSpeed check failed" });
        })
    );

    // Schema.org extraction (fetch HTML + parse JSON-LD)
    websiteChecks.push(
      checkSchema(siteUrl, scanContext, env)
        .then((result) => {
          websiteCounters.schema = result;
          return sendEvent("website-result", result);
        })
        .catch((err) => {
          websiteCounters.schema = { check: "schema", status: "error" };
          return sendEvent("website-error", { check: "schema", reason: err.message || "Schema check failed" });
        })
    );
  }

  // Wait for all AI + NAP + Website, then close stream
  Promise.allSettled([...allCalls, ...napChecks, ...websiteChecks])
    .then(() => sendEvent("done", {
      total: allCalls.length,
      napTotal: napCounters.total,
      napMatches: napCounters.matches,
      napMismatches: napCounters.mismatches,
      napNotFound: napCounters.notFound,
      napErrors: napCounters.errors,
      websiteChecked: !!website,
      pagespeed: websiteCounters.pagespeed,
      schema: websiteCounters.schema,
    }))
    .then(() => writer.close())
    .catch(() => writer.close());

  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

// =============================================
// SCORE + SEND — analyze AI response and push event
// =============================================

async function scoreAndSend(sendEvent, prompt, platformId, platformName, response, ctx) {
  const score = scoreResponse(response, ctx);
  await sendEvent("ai-result", {
    prompt,
    platform: platformId,
    platformName,
    score,
    response: truncate(response, 4000),
  });
}

function scoreResponse(response, ctx) {
  if (!response) return "not_mentioned";
  const lower = response.toLowerCase();

  // 1. Check if business is mentioned by name (fuzzy)
  if (containsBusinessName(lower, ctx.businessName)) {
    return "mentioned";
  }

  // 2. Check if the category/industry is mentioned
  const keywords = getTypeKeywords(ctx.businessType);
  const cityLower = ctx.city.toLowerCase().split(",")[0].trim(); // just the city name
  const hasCategory = keywords.some((kw) => lower.includes(kw));
  const hasLocation = lower.includes(cityLower);

  if (hasCategory && hasLocation) {
    return "category";
  }

  return "not_mentioned";
}

// Fuzzy business name matching
function containsBusinessName(text, name) {
  // Normalize: strip common suffixes, possessives, punctuation
  let normalized = name
    .toLowerCase()
    .replace(/\b(llc|inc|corp|co|ltd|company|services|service)\b\.?/gi, "")
    .replace(/[''`]/g, "")       // smart quotes, backticks
    .replace(/[^\w\s]/g, "")      // strip remaining punctuation
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized) return false;

  // Check exact normalized match
  if (text.includes(normalized)) return true;

  // Check possessive form: "wilson's" for "wilson"
  if (text.includes(normalized + "s")) return true;
  if (text.includes(normalized + "'s")) return true;

  // Check without trailing "s" (e.g., "wilkinsons" → "wilkinson")
  if (normalized.endsWith("s")) {
    const singular = normalized.slice(0, -1);
    if (singular.length >= 3 && text.includes(singular)) return true;
  }

  return false;
}

// Industry keywords for category detection
function getTypeKeywords(type) {
  const map = {
    "pest-control": ["pest control", "exterminator", "termite", "pest management", "bug", "rodent"],
    plumber: ["plumber", "plumbing", "water heater", "drain", "pipe", "sewer"],
    electrician: ["electrician", "electrical", "wiring", "panel", "circuit"],
    hvac: ["hvac", "air conditioning", "heating", "furnace", "ac repair", "heat pump"],
    dentist: ["dentist", "dental", "teeth", "orthodont", "oral"],
    restaurant: ["restaurant", "dining", "food", "eat", "cuisine", "menu"],
    "auto-repair": ["auto repair", "mechanic", "auto shop", "car repair", "automotive", "brake"],
    landscaping: ["landscaping", "lawn care", "lawn", "mowing", "sprinkler", "yard"],
    cleaning: ["cleaning", "house cleaning", "maid", "janitorial", "clean"],
    roofing: ["roofing", "roof", "roofer", "shingle", "gutter"],
    "real-estate": ["real estate", "realtor", "home", "property", "house", "buyer"],
    veterinarian: ["veterinarian", "vet", "animal", "pet", "veterinary"],
  };
  return map[type] || [type.replace(/-/g, " ")];
}

function truncate(str, max) {
  if (!str || str.length <= max) return str;
  return str.slice(0, max) + "…";
}

// =============================================
// AI API CALLS
// =============================================

async function queryOpenAI(prompt, env) {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content:
            "You are a helpful local business assistant. When asked about businesses in a specific area, provide specific business name recommendations based on your knowledge. Be concise.",
        },
        { role: "user", content: prompt },
      ],
      max_tokens: 1024,
      temperature: 0.3,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`OpenAI ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  return data.choices?.[0]?.message?.content || "";
}

async function queryAnthropic(prompt, env) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-haiku-5-5",
      max_tokens: 1024,
      system:
        "You are a helpful local business assistant. When asked about businesses in a specific area, provide specific business name recommendations based on your knowledge. Be concise.",
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Anthropic ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  // Haiku 5.5 uses adaptive thinking — content[0] may be a thinking block,
  // so find the first text block instead of assuming index 0
  const textBlock = data.content?.find((b) => b.type === "text");
  return textBlock?.text || "";
}

async function queryGemini(prompt, env) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=${env.GEMINI_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: {
          parts: [
            {
              text: "You are a helpful local business assistant. When asked about businesses in a specific area, provide specific business name recommendations based on your knowledge. Be concise.",
            },
          ],
        },
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          maxOutputTokens: 1024,
          temperature: 0.3,
        },
      }),
    }
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.[0]?.text || "";
}

// =============================================
// NAP CONSISTENCY CHECKS
// =============================================

// Normalize phone to digits only for comparison
function normalizePhone(phone) {
  if (!phone) return "";
  return phone.replace(/\D/g, "").replace(/^1(\d{10})$/, "$1"); // strip leading country code 1
}

// Normalize address for fuzzy comparison
function normalizeAddress(addr) {
  if (!addr) return "";
  return addr
    .toLowerCase()
    .replace(/\bstreet\b/g, "st")
    .replace(/\bavenue\b/g, "ave")
    .replace(/\bboulevard\b/g, "blvd")
    .replace(/\bdrive\b/g, "dr")
    .replace(/\broad\b/g, "rd")
    .replace(/\blane\b/g, "ln")
    .replace(/\bcourt\b/g, "ct")
    .replace(/\bplace\b/g, "pl")
    .replace(/\bsuite\b/g, "ste")
    .replace(/\bnorth\b/g, "n")
    .replace(/\bsouth\b/g, "s")
    .replace(/\beast\b/g, "e")
    .replace(/\bwest\b/g, "w")
    .replace(/[.,#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Fuzzy name comparison for NAP
function napNameMatch(found, expected) {
  const normalize = (n) =>
    n
      .toLowerCase()
      .replace(/\b(llc|inc|corp|co|ltd|company|services|service)\b\.?/gi, "")
      .replace(/[''`]/g, "")
      .replace(/[^\w\s]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  const a = normalize(found);
  const b = normalize(expected);
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

// Compare found listing vs expected, return { status, mismatches }
function compareNap(found, expected) {
  const mismatches = [];

  if (found.name && !napNameMatch(found.name, expected.name)) {
    mismatches.push("name");
  }

  if (found.phone && expected.phone) {
    if (normalizePhone(found.phone) !== normalizePhone(expected.phone)) {
      mismatches.push("phone");
    }
  }

  if (found.address && expected.address) {
    if (normalizeAddress(found.address) !== normalizeAddress(expected.address)) {
      mismatches.push("address");
    }
  }

  return {
    status: mismatches.length > 0 ? "mismatch" : "match",
    mismatches,
  };
}

// ---- Nominatim (OpenStreetMap) — free, no key needed ----
async function checkNominatim(ctx) {
  // Search by business name in city/state
  const params = new URLSearchParams({
    q: `${ctx.businessName}, ${ctx.city}, ${ctx.state}`,
    format: "jsonv2",
    addressdetails: "1",
    limit: "5",
  });

  const res = await fetch(`https://nominatim.openstreetmap.org/search?${params}`, {
    headers: { "User-Agent": "DND-DigitalPresenceScanner/1.0 (daniel@duennorth.com)" },
  });

  if (!res.ok) throw new Error(`Nominatim ${res.status}`);
  const results = await res.json();

  if (!results || results.length === 0) {
    return { source: "nominatim", sourceName: "OpenStreetMap", status: "not_found" };
  }

  // Find best match — look for name similarity
  let best = null;
  for (const r of results) {
    const rName = r.name || r.display_name?.split(",")[0] || "";
    if (napNameMatch(rName, ctx.businessName)) {
      best = r;
      break;
    }
  }

  if (!best) {
    return { source: "nominatim", sourceName: "OpenStreetMap", status: "not_found" };
  }

  const addr = best.address || {};
  const foundAddress = [addr.house_number, addr.road].filter(Boolean).join(" ");
  const foundPhone = ""; // Nominatim doesn't return phone numbers

  const found = {
    name: best.name || "",
    address: foundAddress,
    phone: foundPhone,
  };

  const expected = {
    name: ctx.businessName,
    address: ctx.address || "",
    phone: ctx.phone,
  };

  // Since Nominatim doesn't have phone, only compare name + address
  const result = compareNap(found, expected);

  return {
    source: "nominatim",
    sourceName: "OpenStreetMap",
    status: result.status,
    found,
    expected,
    mismatches: result.mismatches,
  };
}

// ---- Google Places (New) — requires GOOGLE_PLACES_API_KEY ----
async function checkGooglePlaces(ctx, env) {
  if (!env.GOOGLE_PLACES_API_KEY) {
    return { source: "google", sourceName: "Google", status: "could_not_check", reason: "API key not configured" };
  }

  const textQuery = `${ctx.businessName} ${ctx.city} ${ctx.state}`;

  const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": env.GOOGLE_PLACES_API_KEY,
      "X-Goog-FieldMask": "places.displayName,places.formattedAddress,places.nationalPhoneNumber",
    },
    body: JSON.stringify({
      textQuery,
      pageSize: 5,
    }),
  });

  if (!res.ok) throw new Error(`Google Places ${res.status}`);
  const data = await res.json();
  const places = data.places || [];

  let best = null;
  for (const p of places) {
    const pName = p.displayName?.text || "";
    if (napNameMatch(pName, ctx.businessName)) {
      best = p;
      break;
    }
  }

  if (!best) {
    return { source: "google", sourceName: "Google", status: "not_found" };
  }

  const found = {
    name: best.displayName?.text || "",
    address: best.formattedAddress || "",
    phone: best.nationalPhoneNumber || "",
  };

  const expected = {
    name: ctx.businessName,
    address: ctx.address ? `${ctx.address}, ${ctx.city}, ${ctx.state}` : "",
    phone: ctx.phone,
  };

  const result = compareNap(found, expected);

  return {
    source: "google",
    sourceName: "Google",
    status: result.status,
    found,
    expected,
    mismatches: result.mismatches,
  };
}

// ---- TomTom — requires TOMTOM_API_KEY ----
async function checkTomTom(ctx, env) {
  if (!env.TOMTOM_API_KEY) {
    return { source: "tomtom", sourceName: "TomTom", status: "could_not_check", reason: "API key not configured" };
  }

  const query = encodeURIComponent(`${ctx.businessName} ${ctx.city} ${ctx.state}`);
  const res = await fetch(
    `https://api.tomtom.com/search/2/search/${query}.json?key=${env.TOMTOM_API_KEY}&limit=5&countrySet=US&typeahead=false`,
  );

  if (!res.ok) throw new Error(`TomTom ${res.status}`);
  const data = await res.json();
  const results = data.results || [];

  // Find POI results (businesses) with matching name
  let best = null;
  for (const r of results) {
    if (r.type !== "POI") continue;
    const rName = r.poi?.name || "";
    if (napNameMatch(rName, ctx.businessName)) {
      best = r;
      break;
    }
  }

  if (!best) {
    return { source: "tomtom", sourceName: "TomTom", status: "not_found" };
  }

  const foundAddress = best.address?.freeformAddress || "";
  const foundPhone = best.poi?.phone || "";

  const found = {
    name: best.poi?.name || "",
    address: foundAddress,
    phone: foundPhone,
  };

  const expected = {
    name: ctx.businessName,
    address: ctx.address ? `${ctx.address}, ${ctx.city}, ${ctx.state}` : "",
    phone: ctx.phone,
  };

  const result = compareNap(found, expected);

  return {
    source: "tomtom",
    sourceName: "TomTom",
    status: result.status,
    found,
    expected,
    mismatches: result.mismatches,
  };
}

// ---- Foursquare — requires FOURSQUARE_API_KEY ----
async function checkFoursquare(ctx, env) {
  if (!env.FOURSQUARE_API_KEY) {
    return { source: "foursquare", sourceName: "Foursquare", status: "could_not_check", reason: "API key not configured" };
  }

  const params = new URLSearchParams({
    query: ctx.businessName,
    near: `${ctx.city}, ${ctx.state}`,
    limit: "5",
  });

  const res = await fetch(`https://places-api.foursquare.com/places/search?${params}`, {
    headers: {
      Authorization: `Bearer ${env.FOURSQUARE_API_KEY}`,
      Accept: "application/json",
      "X-Places-Api-Version": "2025-06-17",
    },
  });

  if (!res.ok) throw new Error(`Foursquare ${res.status}`);
  const data = await res.json();
  const results = data.results || [];

  let best = null;
  for (const r of results) {
    if (napNameMatch(r.name || "", ctx.businessName)) {
      best = r;
      break;
    }
  }

  if (!best) {
    return { source: "foursquare", sourceName: "Foursquare", status: "not_found" };
  }

  const loc = best.location || {};
  const foundAddress = loc.formatted_address || [loc.address, loc.locality, loc.region].filter(Boolean).join(", ");
  const foundPhone = best.tel || "";

  const found = {
    name: best.name || "",
    address: foundAddress,
    phone: foundPhone,
  };

  const expected = {
    name: ctx.businessName,
    address: ctx.address ? `${ctx.address}, ${ctx.city}, ${ctx.state}` : "",
    phone: ctx.phone,
  };

  const result = compareNap(found, expected);

  return {
    source: "foursquare",
    sourceName: "Foursquare",
    status: result.status,
    found,
    expected,
    mismatches: result.mismatches,
  };
}

// ---- HERE Maps — requires HERE_API_KEY ----
async function checkHere(ctx, env) {
  if (!env.HERE_API_KEY) {
    return { source: "here", sourceName: "HERE Maps", status: "could_not_check", reason: "API key not configured" };
  }

  // Step 1: Geocode the city to get coordinates (required by /discover)
  const geoQ = encodeURIComponent(`${ctx.city}, ${ctx.state}`);
  const geoRes = await fetch(
    `https://geocode.search.hereapi.com/v1/geocode?q=${geoQ}&limit=1&apiKey=${env.HERE_API_KEY}`,
  );

  if (!geoRes.ok) throw new Error(`HERE geocode ${geoRes.status}`);
  const geoData = await geoRes.json();
  const pos = geoData.items?.[0]?.position;
  if (!pos) throw new Error("Could not geocode city");

  // Step 2: Discover the business using the city's coordinates
  const q = encodeURIComponent(`${ctx.businessName}`);
  const res = await fetch(
    `https://discover.search.hereapi.com/v1/discover?q=${q}&at=${pos.lat},${pos.lng}&limit=5&apiKey=${env.HERE_API_KEY}`,
  );

  if (!res.ok) throw new Error(`HERE ${res.status}`);
  const data = await res.json();
  const items = data.items || [];

  let best = null;
  for (const item of items) {
    if (napNameMatch(item.title || "", ctx.businessName)) {
      best = item;
      break;
    }
  }

  if (!best) {
    return { source: "here", sourceName: "HERE Maps", status: "not_found" };
  }

  const foundAddress = best.address?.label || "";
  const foundPhone = best.contacts?.[0]?.phone?.[0]?.value || "";

  const found = {
    name: best.title || "",
    address: foundAddress,
    phone: foundPhone,
  };

  const expected = {
    name: ctx.businessName,
    address: ctx.address ? `${ctx.address}, ${ctx.city}, ${ctx.state}` : "",
    phone: ctx.phone,
  };

  const result = compareNap(found, expected);

  return {
    source: "here",
    sourceName: "HERE Maps",
    status: result.status,
    found,
    expected,
    mismatches: result.mismatches,
  };
}

// =============================================
// WEBSITE — PageSpeed Insights (free with API key — 25,000/day)
// =============================================

async function checkPageSpeed(url, env) {
  const keyParam = env?.PAGESPEED_API_KEY ? `&key=${env.PAGESPEED_API_KEY}` : "";
  const apiUrl = `https://pagespeedonline.googleapis.com/pagespeedonline/v5/runPagespeed?url=${encodeURIComponent(url)}&category=PERFORMANCE&category=ACCESSIBILITY&category=BEST_PRACTICES&category=SEO&strategy=MOBILE${keyParam}`;

  const res = await fetch(apiUrl, { headers: { "User-Agent": "DND-Scanner/1.0" } });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`PageSpeed API returned ${res.status}: ${text.slice(0, 200)}`);
  }

  const data = await res.json();
  const cats = data.lighthouseResult?.categories || {};
  const audits = data.lighthouseResult?.audits || {};

  // Extract Core Web Vitals
  const cwv = {};
  if (audits["largest-contentful-paint"]) cwv.lcp = audits["largest-contentful-paint"].displayValue;
  if (audits["cumulative-layout-shift"]) cwv.cls = audits["cumulative-layout-shift"].displayValue;
  if (audits["total-blocking-time"]) cwv.tbt = audits["total-blocking-time"].displayValue;
  if (audits["first-contentful-paint"]) cwv.fcp = audits["first-contentful-paint"].displayValue;
  if (audits["speed-index"]) cwv.si = audits["speed-index"].displayValue;

  // Now get desktop scores too
  const desktopUrl = `https://pagespeedonline.googleapis.com/pagespeedonline/v5/runPagespeed?url=${encodeURIComponent(url)}&category=PERFORMANCE&category=ACCESSIBILITY&category=BEST_PRACTICES&category=SEO&strategy=DESKTOP${keyParam}`;
  let desktopScores = {};
  try {
    const dRes = await fetch(desktopUrl, { headers: { "User-Agent": "DND-Scanner/1.0" } });
    if (dRes.ok) {
      const dData = await dRes.json();
      const dCats = dData.lighthouseResult?.categories || {};
      desktopScores = {
        performance: Math.round((dCats.performance?.score || 0) * 100),
        accessibility: Math.round((dCats.accessibility?.score || 0) * 100),
        bestPractices: Math.round((dCats["best-practices"]?.score || 0) * 100),
        seo: Math.round((dCats.seo?.score || 0) * 100),
      };
    }
  } catch { /* desktop scores are supplementary — don't fail the whole check */ }

  return {
    check: "pagespeed",
    status: "ok",
    mobile: {
      performance: Math.round((cats.performance?.score || 0) * 100),
      accessibility: Math.round((cats.accessibility?.score || 0) * 100),
      bestPractices: Math.round((cats["best-practices"]?.score || 0) * 100),
      seo: Math.round((cats.seo?.score || 0) * 100),
    },
    desktop: desktopScores,
    coreWebVitals: cwv,
  };
}

// =============================================
// WEBSITE — Schema.org JSON-LD extraction
// =============================================

async function checkSchema(url, ctx, env) {
  let html;
  try {
    // Check if the URL is on the same domain as this Worker.
    // Cloudflare Workers can't fetch their own zone (loop protection),
    // so we use env.ASSETS.fetch() to read static HTML directly.
    const parsedUrl = new URL(url);
    const workerHost = "duennorth.com";
    const isSameOrigin =
      parsedUrl.hostname === workerHost ||
      parsedUrl.hostname === `www.${workerHost}`;

    let res;
    if (isSameOrigin && env?.ASSETS) {
      // Build a request for just the path — ASSETS serves static files
      res = await env.ASSETS.fetch(new Request(url, { headers: { Accept: "text/html" } }));
    } else {
      res = await fetch(url, {
        headers: {
          "User-Agent": "DND-Scanner/1.0 (schema checker)",
          Accept: "text/html",
        },
        redirect: "follow",
      });
    }

    if (!res.ok) {
      return { check: "schema", status: "error", reason: `Could not fetch website (HTTP ${res.status})` };
    }
    html = await res.text();
  } catch (err) {
    return { check: "schema", status: "error", reason: `Could not reach website: ${err.message}` };
  }

  // Extract all JSON-LD blocks
  const jsonLdBlocks = [];
  const regex = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1]);
      // Handle @graph arrays
      if (parsed["@graph"] && Array.isArray(parsed["@graph"])) {
        jsonLdBlocks.push(...parsed["@graph"]);
      } else if (Array.isArray(parsed)) {
        jsonLdBlocks.push(...parsed);
      } else {
        jsonLdBlocks.push(parsed);
      }
    } catch { /* skip invalid JSON-LD */ }
  }

  if (jsonLdBlocks.length === 0) {
    return {
      check: "schema",
      status: "missing",
      reason: "No JSON-LD structured data found on this page.",
      fieldsFound: [],
      fieldsMissing: [],
    };
  }

  // Look for LocalBusiness or any subtype
  const localBusinessTypes = [
    "LocalBusiness", "ProfessionalService", "Plumber", "Electrician",
    "PestControlService", "Dentist", "Restaurant", "AutoRepair",
    "HVACBusiness", "RoofingContractor", "LandscapingBusiness",
    "HousePainter", "Locksmith", "MovingCompany", "RealEstateAgent",
    "VeterinaryCare", "AnimalShelter", "BarberShop", "BeautySalon",
    "DayCare", "FinancialService", "InsuranceAgency", "LegalService",
    "MedicalBusiness", "Store", "FoodEstablishment",
  ];

  let businessSchema = null;
  for (const block of jsonLdBlocks) {
    const type = block["@type"];
    if (!type) continue;
    const types = Array.isArray(type) ? type : [type];
    if (types.some((t) => localBusinessTypes.includes(t))) {
      businessSchema = block;
      break;
    }
  }

  // Check for Organization as fallback
  if (!businessSchema) {
    for (const block of jsonLdBlocks) {
      const type = block["@type"];
      if (!type) continue;
      const types = Array.isArray(type) ? type : [type];
      if (types.includes("Organization") || types.includes("Corporation")) {
        businessSchema = block;
        break;
      }
    }
  }

  if (!businessSchema) {
    // There's JSON-LD but no business schema
    const otherTypes = jsonLdBlocks.map((b) => b["@type"]).filter(Boolean);
    return {
      check: "schema",
      status: "no_business",
      reason: "JSON-LD found, but no LocalBusiness or Organization schema.",
      typesFound: otherTypes.flat(),
      fieldsFound: [],
      fieldsMissing: [],
    };
  }

  // Analyze the business schema for completeness
  const recommendedFields = [
    { key: "name", label: "Business Name" },
    { key: "@type", label: "Schema Type" },
    { key: "url", label: "Website URL" },
    { key: "telephone", label: "Phone Number" },
    { key: "address", label: "Address" },
    { key: "openingHoursSpecification", label: "Business Hours" },
    { key: "image", label: "Image" },
    { key: "description", label: "Description" },
    { key: "priceRange", label: "Price Range" },
    { key: "sameAs", label: "Social/Directory Links" },
    { key: "geo", label: "Geo Coordinates" },
    { key: "areaServed", label: "Service Area" },
    { key: "aggregateRating", label: "Aggregate Rating" },
  ];

  const fieldsFound = [];
  const fieldsMissing = [];
  const fieldValues = {};

  for (const field of recommendedFields) {
    const val = businessSchema[field.key];
    if (val !== undefined && val !== null && val !== "") {
      fieldsFound.push(field.label);
      // Store simplified values for display
      if (field.key === "name") fieldValues.name = String(val);
      if (field.key === "@type") fieldValues.type = Array.isArray(val) ? val.join(", ") : String(val);
      if (field.key === "telephone") fieldValues.phone = String(val);
      if (field.key === "url") fieldValues.url = String(val);
      if (field.key === "address") {
        if (typeof val === "object") {
          fieldValues.address = [val.streetAddress, val.addressLocality, val.addressRegion, val.postalCode].filter(Boolean).join(", ");
        } else {
          fieldValues.address = String(val);
        }
      }
      if (field.key === "description") fieldValues.description = String(val).slice(0, 150);
      if (field.key === "sameAs") fieldValues.sameAsCount = Array.isArray(val) ? val.length : 1;
    } else {
      fieldsMissing.push(field.label);
    }
  }

  // Check if schema NAP matches user-entered NAP
  let napMatch = null;
  if (fieldValues.name || fieldValues.phone) {
    const mismatches = [];
    if (fieldValues.name && !napNameMatch(fieldValues.name, ctx.businessName)) {
      mismatches.push("name");
    }
    if (fieldValues.phone && normalizePhone(fieldValues.phone) !== normalizePhone(ctx.phone)) {
      mismatches.push("phone");
    }
    if (fieldValues.address && ctx.address) {
      if (normalizeAddress(fieldValues.address) !== normalizeAddress(`${ctx.address}, ${ctx.city}`)) {
        mismatches.push("address");
      }
    }
    napMatch = mismatches.length === 0 ? "match" : "mismatch";
  }

  return {
    check: "schema",
    status: "found",
    type: fieldValues.type || businessSchema["@type"],
    fieldsFound,
    fieldsMissing,
    fieldValues,
    totalFields: recommendedFields.length,
    napMatch,
  };
}

// =============================================
// CONTACT FORM (existing)
// =============================================

async function handleContactForm(request, env) {
  try {
    const formData = await request.formData();

    // Honeypot check — if this hidden field has a value, it's a bot
    if (formData.get("_honey")) {
      return jsonResponse({ ok: true }, 200);
    }

    // Cloudflare Turnstile verification
    const turnstileToken = formData.get("cf-turnstile-response");
    if (!turnstileToken) {
      return jsonResponse(
        { ok: false, error: "Bot verification failed. Please try again." },
        400
      );
    }

    if (env.TURNSTILE_SECRET_KEY) {
      const tsForm = new FormData();
      tsForm.append("secret", env.TURNSTILE_SECRET_KEY);
      tsForm.append("response", turnstileToken);

      const tsResponse = await fetch(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        { method: "POST", body: tsForm }
      );
      const tsResult = await tsResponse.json();

      if (!tsResult.success) {
        return jsonResponse(
          { ok: false, error: "Bot verification failed. Please try again." },
          403
        );
      }
    }

    // Extract form fields
    const name = formData.get("name")?.trim() || "";
    const business = formData.get("business")?.trim() || "";
    const email = formData.get("email")?.trim() || "";
    const phone = formData.get("phone")?.trim() || "";
    const website = formData.get("website")?.trim() || "";
    const referral = formData.get("referral")?.trim() || "";
    const message = formData.get("message")?.trim() || "";

    // Validate required fields
    if (!name || !business || !email) {
      return jsonResponse(
        { ok: false, error: "Name, business name, and email are required." },
        400
      );
    }

    // Basic email format check
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return jsonResponse(
        { ok: false, error: "Please provide a valid email address." },
        400
      );
    }

    // Build the email body
    const emailHtml = `
      <h2>New Waitlist Submission</h2>
      <table style="border-collapse: collapse; width: 100%; max-width: 600px;">
        <tr>
          <td style="padding: 8px 12px; font-weight: bold; vertical-align: top; border-bottom: 1px solid #eee;">Name</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #eee;">${escapeHtml(name)}</td>
        </tr>
        <tr>
          <td style="padding: 8px 12px; font-weight: bold; vertical-align: top; border-bottom: 1px solid #eee;">Business</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #eee;">${escapeHtml(business)}</td>
        </tr>
        <tr>
          <td style="padding: 8px 12px; font-weight: bold; vertical-align: top; border-bottom: 1px solid #eee;">Email</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #eee;"><a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a></td>
        </tr>
        ${phone ? `<tr>
          <td style="padding: 8px 12px; font-weight: bold; vertical-align: top; border-bottom: 1px solid #eee;">Phone</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #eee;">${escapeHtml(phone)}</td>
        </tr>` : ""}
        ${website ? `<tr>
          <td style="padding: 8px 12px; font-weight: bold; vertical-align: top; border-bottom: 1px solid #eee;">Website</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #eee;"><a href="${escapeHtml(website)}">${escapeHtml(website)}</a></td>
        </tr>` : ""}
        ${referral ? `<tr>
          <td style="padding: 8px 12px; font-weight: bold; vertical-align: top; border-bottom: 1px solid #eee;">Heard About Us</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #eee;">${escapeHtml(referral)}</td>
        </tr>` : ""}
        ${message ? `<tr>
          <td style="padding: 8px 12px; font-weight: bold; vertical-align: top; border-bottom: 1px solid #eee;">Message</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #eee;">${escapeHtml(message)}</td>
        </tr>` : ""}
      </table>
    `;

    // Send via Resend
    const resendResponse = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "DND Website <noreply@duennorth.com>",
        to: "daniel@duennorth.com",
        subject: `Waitlist: ${name} — ${business}`,
        html: emailHtml,
        reply_to: email,
      }),
    });

    if (!resendResponse.ok) {
      const errorData = await resendResponse.text();
      console.error("Resend API error:", errorData);
      return jsonResponse(
        { ok: false, error: "Something went wrong sending your message. Please try again." },
        500
      );
    }

    return jsonResponse({ ok: true }, 200);
  } catch (err) {
    console.error("Contact form error:", err);
    return jsonResponse(
      { ok: false, error: "Something went wrong. Please try again or email us directly." },
      500
    );
  }
}

// =============================================
// SHARED HELPERS
// =============================================

function jsonResponse(data, status) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

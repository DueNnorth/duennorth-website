// worker/index.js — Cloudflare Worker entry point
// Handles API routes. Static assets are served automatically
// for all non-/api/* paths via the assets config in wrangler.json.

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

  const { businessName, businessType, city, phone, website, prompts } = body;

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
  const scanContext = { businessName, businessType, city, phone, website };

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

  // Wait for all, then close stream
  Promise.allSettled(allCalls)
    .then(() => sendEvent("done", { total: allCalls.length }))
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
// CONTACT FORM (existing)
// =============================================

async function handleContactForm(request, env) {
  try {
    const formData = await request.formData();

    // Honeypot check — if this hidden field has a value, it's a bot
    if (formData.get("_honey")) {
      return jsonResponse({ ok: true }, 200);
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

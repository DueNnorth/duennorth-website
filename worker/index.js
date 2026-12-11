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

// functions/api/contact.js — Cloudflare Pages Function
// Receives contact/waitlist form submissions and emails them via Resend.

export async function onRequestPost(context) {
  try {
    const formData = await context.request.formData();

    // Honeypot check — if this hidden field has a value, it's a bot
    if (formData.get("_honey")) {
      // Return success to the bot so it thinks it worked
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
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
      return new Response(
        JSON.stringify({ ok: false, error: "Name, business name, and email are required." }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    // Basic email format check
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return new Response(
        JSON.stringify({ ok: false, error: "Please provide a valid email address." }),
        { status: 400, headers: { "Content-Type": "application/json" } }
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
        "Authorization": `Bearer ${context.env.RESEND_API_KEY}`,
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
      return new Response(
        JSON.stringify({ ok: false, error: "Something went wrong sending your message. Please try again." }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response(
      JSON.stringify({ ok: true }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (err) {
    console.error("Contact form error:", err);
    return new Response(
      JSON.stringify({ ok: false, error: "Something went wrong. Please try again or email us directly." }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
}

// Block GET and other methods
export async function onRequest() {
  return new Response("Method not allowed", { status: 405 });
}

// Prevent XSS in email body
function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

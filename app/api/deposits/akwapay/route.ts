import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { db } from "@/lib/supabase";
import { adapterFor, settledAmount } from "@/lib/gateways";
import { applyDepositCredit } from "@/lib/money";

export const dynamic = "force-dynamic";

/**
 * ShinobiPay (formerly AkwaPay) webhooks, at /api/deposits/akwapay.
 *
 * Register this URL on the ShinobiPay dashboard and put the whsec_ signing
 * secret it shows once into AKWAPAY_WEBHOOK_SECRET. The body is only a nudge:
 * the outcome is always read back from GET /v1/payment_intents/{id}, and the
 * credit is idempotent, so a retried or out-of-order event is harmless.
 */

/** Oldest signature timestamp we accept, in seconds, per their docs. */
const TOLERANCE_SECONDS = 300;

export async function POST(req: Request) {
  const raw = await req.text();

  if (!signed(raw, req.headers.get("x-akwapay-signature"))) {
    console.warn("[akwapay] rejected a webhook with a bad signature");
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  let event: { type?: unknown; data?: Record<string, unknown> };
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  const type = typeof event.type === "string" ? event.type : req.headers.get("x-akwapay-event-type") ?? "";
  if (!type.startsWith("payment_intent.")) return NextResponse.json({ ok: true, ignored: true });

  const data = event.data ?? {};
  const reference = typeof data.reference === "string" ? data.reference : "";
  const intentId = typeof data.intent_id === "string" ? data.intent_id : "";
  if (!reference) return NextResponse.json({ ok: true, ignored: true });

  const done = await settle(reference, intentId);
  // A succeeded event the intent does not confirm yet is worth their retry.
  if (!done && type === "payment_intent.succeeded") {
    return NextResponse.json({ ok: false }, { status: 503 });
  }
  return NextResponse.json({ ok: true });
}

/** X-AkwaPay-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of `${t}.${rawBody}`>. */
function signed(raw: string, header: string | null): boolean {
  const secret = process.env.AKWAPAY_WEBHOOK_SECRET?.trim();
  if (!secret || !header) return false;

  const parts = new Map<string, string[]>();
  for (const piece of header.split(",")) {
    const at = piece.indexOf("=");
    if (at < 0) continue;
    const k = piece.slice(0, at).trim();
    parts.set(k, [...(parts.get(k) ?? []), piece.slice(at + 1).trim()]);
  }

  const t = parts.get("t")?.[0];
  const sent = parts.get("v1") ?? [];
  if (!t || !/^\d+$/.test(t) || !sent.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_SECONDS) return false;

  const expected = Buffer.from(createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex"));
  return sent.some((v) => {
    const given = Buffer.from(v.toLowerCase());
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/**
 * Ask ShinobiPay how the intent ended up and act on it. True when settled
 * either way (or not ours); false while still pending, so a webhook retries.
 */
async function settle(reference: string, intentId: string): Promise<boolean> {
  const supabase = db();
  if (!supabase) return false;

  const { data: payment } = await supabase
    .from("payments")
    .select("reference, user_id, amount, currency, provider, status, metadata")
    .eq("reference", reference)
    .maybeSingle();

  if (!payment || payment.provider !== "akwapay") return true;
  if (payment.status !== "pending") return true;

  const metadata = { ...((payment.metadata ?? {}) as Record<string, unknown>) };
  // A start that timed out never learnt the intent id; the webhook carries it.
  if (!metadata.akwapayIntentId && intentId) {
    metadata.akwapayIntentId = intentId;
    await supabase.from("payments").update({ metadata }).eq("reference", reference);
  }

  try {
    const outcome = await adapterFor("akwapay").status(reference, metadata);

    if (outcome.status === "confirmed") {
      const credit = await applyDepositCredit({
        userId: payment.user_id,
        amount: settledAmount(outcome, Number(payment.amount), payment.currency),
        currency: payment.currency,
        reference,
        provider: payment.provider,
      });
      return credit.credited || credit.duplicate === true;
    }
    if (outcome.status === "failed") {
      await supabase
        .from("payments")
        .update({ status: "failed", resolved_at: new Date().toISOString() })
        .eq("reference", reference)
        .eq("status", "pending");
      return true;
    }
    return false;
  } catch (err) {
    console.error("[akwapay] could not settle", reference, err);
    return false;
  }
}

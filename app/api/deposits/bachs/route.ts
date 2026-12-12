import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { db } from "@/lib/supabase";
import { adapterFor, settledAmount } from "@/lib/gateways";
import { applyDepositCredit } from "@/lib/money";

export const dynamic = "force-dynamic";

/**
 * Bachs webhook and checkout return, at /api/deposits/bachs.
 *
 * POST is the signed webhook (checkout.completed, checkout.expired,
 * collection.*). GET is the player's browser back from checkout. Neither is
 * trusted for the outcome: both read the checkout session back from Bachs,
 * and the credit is idempotent, so they can all arrive at once.
 */

const TOLERANCE_SECONDS = 300;

/** Pull one query value, coping with Bachs appending "?checkout_id=" to a URL that already has a "?". */
function param(rawUrl: string, name: string): string {
  const at = rawUrl.indexOf("?");
  if (at < 0) return "";
  const query = rawUrl.slice(at + 1).replace(/\?|%3F/gi, "&");
  return (new URLSearchParams(query).get(name) ?? "").trim();
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const reference = param(req.url, "reference");
  const checkoutId = param(req.url, "checkout_id");
  const found = await findPayment(reference, checkoutId);
  if (found) await settle(found.reference);
  const ref = found?.reference ?? reference;
  const target = ref ? `/checkout/return?reference=${encodeURIComponent(ref)}` : "/account";
  return NextResponse.redirect(new URL(target, url.origin), 303);
}

export async function POST(req: Request) {
  const raw = await req.text();

  if (!signed(raw, req.headers)) {
    console.warn("[bachs] rejected a webhook with a bad signature");
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  let event: { type?: unknown; data?: Record<string, unknown> };
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  const type = typeof event.type === "string" ? event.type.toLowerCase() : "";
  if (!type.startsWith("checkout.") && !type.startsWith("collection.")) {
    return NextResponse.json({ ok: true, ignored: true });
  }

  const data = event.data ?? {};
  const reference = typeof data.reference === "string" ? data.reference : "";
  const checkoutId = typeof data.checkout_id === "string" ? data.checkout_id : "";
  const found = await findPayment(reference, checkoutId);
  if (!found) return NextResponse.json({ ok: true, ignored: true });

  const done = await settle(found.reference);
  // A success event that the session does not confirm yet is worth a retry.
  const success = type === "checkout.completed" || type === "collection.succeeded";
  if (!done && success) return NextResponse.json({ ok: false }, { status: 503 });
  return NextResponse.json({ ok: true });
}

/**
 * X-Bachs-Signature-V2: t=<unix>,v1=<hex>, or X-Bachs-Timestamp with
 * X-Bachs-Signature. Either way: hex HMAC-SHA256 of `${t}.${rawBody}`, keyed
 * with the endpoint's whsec_ signing secret.
 */
function signed(raw: string, headers: Headers): boolean {
  const secret = process.env.BACHS_WEBHOOK_SECRET?.trim();
  if (!secret) return false;

  let t = "";
  const sent: string[] = [];
  const v2 = headers.get("x-bachs-signature-v2");
  if (v2) {
    for (const piece of v2.split(",")) {
      const at = piece.indexOf("=");
      if (at < 0) continue;
      const k = piece.slice(0, at).trim();
      const v = piece.slice(at + 1).trim();
      if (k === "t") t = v;
      if (k === "v1") sent.push(v);
    }
  } else {
    t = (headers.get("x-bachs-timestamp") ?? "").trim();
    const v1 = (headers.get("x-bachs-signature") ?? "").trim();
    if (v1) sent.push(v1);
  }

  if (!/^\d+$/.test(t) || !sent.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_SECONDS) return false;

  const expected = Buffer.from(createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex"));
  return sent.some((v) => {
    const given = Buffer.from(v.toLowerCase());
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/** Our payment row, by our reference or failing that by the Bachs checkout id. */
async function findPayment(reference: string, checkoutId: string): Promise<{ reference: string } | null> {
  const supabase = db();
  if (!supabase) return null;
  if (reference) {
    const { data } = await supabase
      .from("payments")
      .select("reference")
      .eq("reference", reference)
      .eq("provider", "bachs")
      .maybeSingle();
    if (data) return data;
  }
  if (checkoutId) {
    const { data } = await supabase
      .from("payments")
      .select("reference")
      .eq("provider", "bachs")
      .eq("metadata->>bachs_checkout_id", checkoutId)
      .maybeSingle();
    if (data) return data;
  }
  return null;
}

/** True when settled either way; false while still pending, so a webhook retries. */
async function settle(reference: string): Promise<boolean> {
  const supabase = db();
  if (!supabase) return false;

  const { data: payment } = await supabase
    .from("payments")
    .select("reference, user_id, amount, currency, provider, status, metadata")
    .eq("reference", reference)
    .maybeSingle();

  if (!payment || payment.provider !== "bachs") return true;
  if (payment.status !== "pending") return true;

  try {
    const outcome = await adapterFor("bachs").status(
      reference,
      (payment.metadata ?? undefined) as Record<string, unknown> | undefined,
    );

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
    console.error("[bachs] could not settle", reference, err);
    return false;
  }
}

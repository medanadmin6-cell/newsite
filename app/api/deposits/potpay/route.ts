import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { db } from "@/lib/supabase";
import { adapterFor, potpayKey, settledAmount } from "@/lib/gateways";
import { applyDepositCredit } from "@/lib/money";

export const dynamic = "force-dynamic";

/**
 * PotPay callback and browser return, at /api/deposits/potpay.
 *
 * POST is the signed server-to-server callback (payment.succeeded). GET is the
 * player's browser, if a return ever lands here. Neither is trusted for the
 * outcome: both verify our saved reference with PotPay, and the credit is
 * idempotent, so the callback, the poll and the reconcile sweep can all arrive
 * at once without crediting twice.
 */

export async function GET(req: Request) {
  const url = new URL(req.url);
  const reference = (url.searchParams.get("reference") ?? "").trim();
  const found = reference ? await findPayment(reference) : null;
  if (found) await settle(found.reference);
  const target = found ? `/checkout/return?reference=${encodeURIComponent(found.reference)}` : "/account";
  return NextResponse.redirect(new URL(target, url.origin), 303);
}

export async function POST(req: Request) {
  const raw = await req.text();

  if (!signed(raw, req.headers.get("x-alphapay-signature") ?? req.headers.get("x-potpay-signature"))) {
    console.warn("[potpay] rejected a callback with a bad signature");
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  let event: { event?: unknown; data?: Record<string, unknown> };
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  const name = typeof event.event === "string" ? event.event.toLowerCase() : "";
  if (name !== "payment.succeeded") return NextResponse.json({ ok: true, ignored: true });

  const reference = typeof event.data?.reference === "string" ? event.data.reference.trim() : "";
  const found = reference ? await findPayment(reference) : null;
  // Not one of our orders: nothing to verify, and nothing to retry.
  if (!found) return NextResponse.json({ ok: true, ignored: true });

  const done = await settle(found.reference);
  if (!done) return NextResponse.json({ ok: false }, { status: 503 });
  return NextResponse.json({ ok: true });
}

/** Hex HMAC-SHA256 of the exact raw body, keyed with the merchant secret, compared in constant time. */
function signed(raw: string, header: string | null): boolean {
  const key = potpayKey();
  if (!key || !header) return false;
  const expected = Buffer.from(createHmac("sha256", key).update(raw).digest("hex"));
  const given = Buffer.from(header.trim().toLowerCase().replace(/^sha256=/, ""));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function findPayment(reference: string): Promise<{ reference: string } | null> {
  const supabase = db();
  if (!supabase) return null;
  const { data } = await supabase
    .from("payments")
    .select("reference")
    .eq("reference", reference)
    .eq("provider", "potpay")
    .maybeSingle();
  return data ?? null;
}

/** True when settled either way; false while still pending, so a callback retries. */
async function settle(reference: string): Promise<boolean> {
  const supabase = db();
  if (!supabase) return false;

  const { data: payment } = await supabase
    .from("payments")
    .select("reference, user_id, amount, currency, provider, status, metadata")
    .eq("reference", reference)
    .maybeSingle();

  if (!payment || payment.provider !== "potpay") return true;
  if (payment.status !== "pending") return true;

  try {
    const outcome = await adapterFor("potpay").status(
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
    console.error("[potpay] could not settle", reference, err);
    return false;
  }
}

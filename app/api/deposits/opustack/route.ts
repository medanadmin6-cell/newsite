import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { db } from "@/lib/supabase";
import { adapterFor, opustackKey, settledAmount } from "@/lib/gateways";
import { applyDepositCredit } from "@/lib/money";

export const dynamic = "force-dynamic";

/**
 * OpusTack Pay webhook and browser return, at /api/deposits/opustack.
 *
 * Set this URL as both the Webhook URL and the Callback URL on the OpusTack
 * dashboard. POST is the signed webhook (charge.success, charge.failed,
 * refund.processed, test.ping). GET is the player's browser coming back with
 * ?reference=…. Neither is trusted for the outcome: both ask OpusTack's verify
 * endpoint, and the credit is idempotent, so the webhook, the return and the
 * status poll can all arrive at once.
 */

/** The player coming back from checkout. Settle what can be settled, then show the result. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const reference = url.searchParams.get("reference") ?? url.searchParams.get("ref") ?? "";
  if (reference) await settle(reference);
  const target = reference ? `/checkout/return?reference=${encodeURIComponent(reference)}` : "/account";
  return NextResponse.redirect(new URL(target, url.origin), 303);
}

/** The signed webhook. */
export async function POST(req: Request) {
  const raw = await req.text();

  if (!signed(raw, req.headers.get("x-opustack-signature"))) {
    console.warn("[opustack] rejected a webhook with a bad signature");
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  let event: { event?: unknown; data?: Record<string, unknown> };
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  const name = typeof event.event === "string" ? event.event.toLowerCase() : "";
  if (name === "test.ping") return NextResponse.json({ ok: true });
  if (name !== "charge.success" && name !== "charge.failed") {
    return NextResponse.json({ ok: true, ignored: true });
  }

  const data = event.data ?? {};
  const metadata = (data.metadata && typeof data.metadata === "object" ? data.metadata : {}) as Record<string, unknown>;
  const reference =
    (typeof metadata.reference === "string" && metadata.reference) ||
    (typeof data.reference === "string" && data.reference) ||
    "";
  if (!reference) return NextResponse.json({ ok: true, ignored: true });

  const done = await settle(reference);
  // A charge.success that verify does not confirm yet is retried by OpusTack.
  if (!done && name === "charge.success") return NextResponse.json({ ok: false }, { status: 503 });
  return NextResponse.json({ ok: true });
}

/** HMAC-SHA512 of the raw body, hex, keyed with the secret key for this mode. */
function signed(raw: string, header: string | null): boolean {
  const key = opustackKey();
  if (!key || !header) return false;
  const expected = Buffer.from(createHmac("sha512", key).update(raw).digest("hex"));
  const given = Buffer.from(header.trim().toLowerCase());
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Ask OpusTack how the charge ended up and act on the answer. True when the
 * deposit is settled either way (or is not ours to settle); false when it is
 * still pending or the credit did not land, so a webhook should be retried.
 */
async function settle(reference: string): Promise<boolean> {
  const supabase = db();
  if (!supabase) return false;

  const { data: payment } = await supabase
    .from("payments")
    .select("reference, user_id, amount, currency, provider, status, metadata")
    .eq("reference", reference)
    .maybeSingle();

  if (!payment || payment.provider !== "opustack") return true;
  if (payment.status !== "pending") return true;

  try {
    const outcome = await adapterFor("opustack").status(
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
    console.error("[opustack] could not settle", reference, err);
    return false;
  }
}

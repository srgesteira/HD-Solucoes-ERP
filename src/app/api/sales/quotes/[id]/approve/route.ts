import { NextRequest } from "next/server";
import { createServerSupabaseClient } from "@/shared/db/supabase/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { assertMenuModuleAccess } from "@/modules/core/lib/module-access";
import { getCurrentTenantId, isCurrentUserTenantAdmin } from "@/modules/core/lib/tenant";
import { convertQuoteToSalesOrder } from "@/modules/vendas/lib/sales/quote-convert";
import { recordAuditEvent } from "@/modules/core/lib/audit/audit-log";
import { confirmarPedidoEfetivado } from "@/modules/vendas/lib/sales/confirm-sales-order";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** Só devolve número se o campo veio no body; senão `undefined` (usa o orçamento). */
function paymentIntOptional(
  raw: Record<string, unknown>,
  key: string
): number | undefined | { error: string } {
  if (raw[key] === undefined || raw[key] === null) return undefined;
  const v =
    typeof raw[key] === "number"
      ? raw[key]
      : parseInt(String(raw[key]), 10);
  if (!Number.isFinite(v) || v < 0) {
    return { error: `Campo ${key} inválido` };
  }
  return v;
}

export async function POST(request: NextRequest, { params }: Params) {
  const { id: quoteId } = await params;

  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return apiError("Não autenticado", 401);
  const access = await assertMenuModuleAccess("vendas");
  if (!access.ok) return access.response;

  const tenantId = await getCurrentTenantId();
  if (!tenantId) return apiError("Tenant não encontrado", 403);

  if (!(await isCurrentUserTenantAdmin())) {
    return apiError("Apenas administradores podem aprovar orçamentos", 403);
  }

  let body: Record<string, unknown> = {};
  try {
    const parsed = await request.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    /* body opcional */
  }

  const pi = paymentIntOptional(body, "payment_installments");
  const pd1 = paymentIntOptional(body, "payment_days_to_first_due");
  const pdb = paymentIntOptional(body, "payment_days_between_installments");
  for (const x of [pi, pd1, pdb]) {
    if (typeof x === "object" && x !== null && "error" in x) {
      return apiError((x as { error: string }).error, 400);
    }
  }

  const customerPoRaw =
    typeof body.customer_po_number === "string"
      ? body.customer_po_number.trim()
      : "";
  if (!customerPoRaw) {
    return apiError("Informe o n.º do pedido de compra do cliente.", 400);
  }
  if (customerPoRaw.length > 60) {
    return apiError("Pedido de compra do cliente: máximo 60 caracteres.", 400);
  }

  const admin = createSupabaseAdminClient();

  const { data: quote } = await admin
    .from("quotes")
    .select("id, status, converted_to_sale_id")
    .eq("id", quoteId)
    .eq("tenant_id", tenantId)
    .maybeSingle();

  if (!quote) return apiError("Orçamento não encontrado", 404);

  if (quote.converted_to_sale_id) {
    return apiOk({
      data: {
        sales_order_id: quote.converted_to_sale_id,
        already_converted: true,
      },
    });
  }

  if (quote.status !== "approved") {
    const allowed = ["draft", "sent"];
    if (!allowed.includes(quote.status)) {
      return apiError(
        "Orçamento não pode ser aprovado no estado actual",
        400
      );
    }
    const { error: stErr } = await admin
      .from("quotes")
      .update({ status: "approved" })
      .eq("id", quoteId)
      .eq("tenant_id", tenantId);
    if (stErr) {
      return apiError("Erro ao aprovar: " + stErr.message, 500);
    }
  }

  const result = await convertQuoteToSalesOrder(
    admin,
    tenantId,
    quoteId,
    user.id,
    {
      ...(typeof pi === "number" ? { payment_installments: pi } : {}),
      ...(typeof pd1 === "number" ? { payment_days_to_first_due: pd1 } : {}),
      ...(typeof pdb === "number"
        ? { payment_days_between_installments: pdb }
        : {}),
      customer_po_number: customerPoRaw,
    }
  );

  if (!result.ok) {
    return apiError(result.message, result.status);
  }

  const { data: order } = await admin
    .from("sales_orders")
    .select("id, order_number")
    .eq("id", result.salesOrderId)
    .eq("tenant_id", tenantId)
    .maybeSingle();

  await recordAuditEvent(admin, {
    tenantId,
    actorId: user.id,
    actorEmail: user.email ?? null,
    table: "quotes",
    recordId: quoteId,
    eventKind: "quote_approved_and_converted",
    payload: {
      sales_order_id: result.salesOrderId,
      order_number: order?.order_number ?? result.orderNumber,
    },
  });

  // Norma (04/12/2026): PV efetivado já nasce confirmado e com MRP rodado,
  // salvo pedido explícito para deixar pendente (body.manter_pendente = true).
  const confirmacao =
    body.manter_pendente === true
      ? null
      : await confirmarPedidoEfetivado(admin, tenantId, result.salesOrderId, user.id).catch((e) => ({
          confirmado: false,
          motivo: e instanceof Error ? e.message : String(e),
          avisos: [] as string[],
        }));

  return apiOk(
    {
      data: {
        sales_order_id: result.salesOrderId,
        order_number: order?.order_number ?? result.orderNumber,
        confirmacao,
      },
    },
    201
  );
}

// MRP automático na confirmação (Norma 04/12/2026) pode levar mais que o padrão.
export const maxDuration = 120;

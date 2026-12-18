import { NextRequest } from "next/server";
import { createServerSupabaseClient } from "@/shared/db/supabase/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { apiError, apiOk, supabaseErrorToHttp } from "@/modules/core/lib/http";
import { assertMenuModuleAccess } from "@/modules/core/lib/module-access";
import {
  getCurrentTenantId,
  isCurrentUserTenantAdmin,
} from "@/modules/core/lib/tenant";
import { finalizePurchaseOrderReceive } from "@/modules/compras/lib/purchasing/purchase-order-receive-finalize";

export const dynamic = "force-dynamic";
// Recebimento: a cascata de custo nas composições roda depois da resposta (after) dentro deste limite.
export const maxDuration = 300;

type Params = { params: Promise<{ id: string }> };

/** Recalcula custos (rateio de extras) e marca o pedido como recebido. */
export async function POST(request: NextRequest, { params }: Params) {
  const { id } = await params;

  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return apiError("Não autenticado", 401);
  const access = await assertMenuModuleAccess("compras");
  if (!access.ok) return access.response;

  if (!(await isCurrentUserTenantAdmin())) {
    return apiError("Acesso negado", 403);
  }

  const tenantId = await getCurrentTenantId();
  if (!tenantId) return apiError("Tenant não encontrado", 403);

  const admin = createSupabaseAdminClient();

  const { data: existing, error: fetchErr } = await admin
    .from("purchase_orders")
    .select(
      "id, status, po_number, order_date, expected_delivery, actual_delivery, supplier_id, is_suggestion, subtotal, discount, tax, total_icms, total_ipi, total_tax_base, freight_cost, insurance_cost, other_costs, total_tax_non_creditable, payment_installments, payment_days_to_first_due, payment_days_between_installments, payment_installment_amounts"
    )
    .eq("id", id)
    .eq("tenant_id", tenantId)
    .eq("is_suggestion", false)
    .maybeSingle();

  if (fetchErr) {
    return apiError(
      "Erro ao validar pedido: " + fetchErr.message,
      supabaseErrorToHttp(fetchErr.code)
    );
  }
  if (!existing) return apiError("Pedido não encontrado", 404);

  if (existing.status === "received") {
    return apiError("Pedido já foi recebido.", 409);
  }
  if (existing.status === "cancelled") {
    return apiError("Pedido cancelado não pode ser recebido.", 400);
  }

  // Norma v1.2 item 4: chegada física opcional no corpo { data_chegada_fisica: "AAAA-MM-DD" } (≠ data de registro).
  // Estágio da NF (07/12): { aguardando_nf: true } = material chegou sem nota (AP fica em previsão);
  // { nf_numero, nf_data, nf_valor? } = chegou com nota (AP real a partir da NF).
  let chegada: string | null = null;
  let aguardandoNf = false;
  let nfNumero: string | null = null;
  let nfData: string | null = null;
  let nfValor: number | null = null;
  try {
    const b = (await request.json().catch(() => null)) as {
      data_chegada_fisica?: unknown;
      aguardando_nf?: unknown;
      nf_numero?: unknown;
      nf_data?: unknown;
      nf_valor?: unknown;
    } | null;
    aguardandoNf = b?.aguardando_nf === true;
    if (b?.nf_numero) nfNumero = String(b.nf_numero).slice(0, 40);
    if (b?.nf_data) {
      const d = String(b.nf_data).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return apiError("nf_data inválida (AAAA-MM-DD)", 400);
      nfData = d;
    }
    if (b?.nf_valor !== undefined && b?.nf_valor !== null && b?.nf_valor !== "") {
      const v = Number(b.nf_valor);
      if (!Number.isFinite(v) || v < 0) return apiError("nf_valor inválido", 400);
      nfValor = v;
    }
    if (aguardandoNf && nfData) return apiError("Informe aguardando_nf OU os dados da NF, não os dois.", 400);
    if (b?.data_chegada_fisica) {
      const d = String(b.data_chegada_fisica).slice(0, 10);
      const hoje = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d > hoje || d < String(existing.order_date ?? "")) {
        return apiError("data_chegada_fisica inválida (AAAA-MM-DD, entre o pedido e hoje)", 400);
      }
      chegada = d;
    }
  } catch { /* corpo vazio: segue sem chegada física */ }

  try {
    const { order, receive, payablesBaseDate, payablesConfirmed } =
      await finalizePurchaseOrderReceive(admin, tenantId, id, {
        awaitingInvoice: aguardandoNf,
        materialArrivalDate: chegada ?? undefined,
        invoiceIssueDate: nfData ?? undefined,
        invoiceNumber: nfNumero,
        invoiceAmount: nfValor,
      });
    return apiOk({
      data: order,
      receive,
      data_chegada_fisica: chegada,
      nf_status: aguardandoNf ? "aguardando" : nfData ? "lancada" : null,
      payables: { baseDate: payablesBaseDate, confirmed: payablesConfirmed, forecast: aguardandoNf },
    });
  } catch (err) {
    return apiError(
      err instanceof Error ? err.message : "Erro ao processar recebimento.",
      500
    );
  }
}

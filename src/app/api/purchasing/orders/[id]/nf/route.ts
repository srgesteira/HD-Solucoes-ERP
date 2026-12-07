import { NextRequest } from "next/server";
import { createServerSupabaseClient } from "@/shared/db/supabase/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { assertMenuModuleAccess } from "@/modules/core/lib/module-access";
import {
  getCurrentTenantId,
  isCurrentUserTenantAdmin,
} from "@/modules/core/lib/tenant";
import {
  keepPurchaseOrderPayablesAsForecast,
  registerPurchaseOrderInvoice,
} from "@/modules/compras/lib/purchasing/purchase-payables";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Estágio fiscal do PC recebido (07/12/2026).
 *
 * POST { nf_numero, nf_data, nf_valor?, payment_days_to_first_due?, parcelas?: [{vencimento, valor}] }
 *   → "Faturado – NF lançada": grava a NF e transforma a previsão em conta real
 *     (vencimento a partir da NF ou exatamente as parcelas da fatura).
 *
 * POST { aguardando: true }
 *   → volta um PC já recebido para "Recebido – aguardando NF" (contas viram previsão).
 *     Só se nenhuma parcela tiver pagamento.
 */
export async function POST(request: NextRequest, { params }: Params) {
  const { id } = await params;

  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return apiError("Não autenticado", 401);
  const access = await assertMenuModuleAccess("compras");
  if (!access.ok) return access.response;
  if (!(await isCurrentUserTenantAdmin())) return apiError("Acesso negado", 403);

  const tenantId = await getCurrentTenantId();
  if (!tenantId) return apiError("Tenant não encontrado", 403);

  let b: Record<string, unknown>;
  try {
    b = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError("Body inválido", 400);
  }
  if (!b || typeof b !== "object") return apiError("Body inválido", 400);

  const admin = createSupabaseAdminClient();
  const { data: po, error } = await admin
    .from("purchase_orders")
    .select("id, po_number, status, nf_status" as "id")
    .eq("id", id)
    .eq("tenant_id", tenantId)
    .eq("is_suggestion", false)
    .maybeSingle();
  if (error) return apiError(error.message, 500);
  if (!po) return apiError("Pedido não encontrado", 404);
  const pc = po as unknown as { id: string; po_number: string; status: string; nf_status: string | null };

  if (pc.status !== "received") {
    return apiError("O PC precisa estar recebido. Para material sem nota use Receber › aguardando NF.", 409);
  }

  // ---- voltar para "aguardando NF" ----
  if (b.aguardando === true) {
    const { data: pagos, error: pe } = await admin
      .from("accounts_payable")
      .select("id, status, original_amount, current_amount")
      .eq("tenant_id", tenantId)
      .eq("purchase_order_id", id);
    if (pe) return apiError(pe.message, 500);
    const comPagamento = (pagos ?? []).some(
      (r) => r.status !== "pending" || Math.abs(Number(r.current_amount) - Number(r.original_amount)) > 0.001
    );
    if (comPagamento) return apiError("Há parcela paga neste PC — não dá para voltar para aguardando NF.", 409);

    const { error: ue } = await admin
      .from("purchase_orders")
      .update({ nf_status: "aguardando", nf_numero: null, nf_data: null, nf_valor: null, nf_lancada_em: null } as never)
      .eq("id", id)
      .eq("tenant_id", tenantId);
    if (ue) return apiError(ue.message, 500);
    // Destrava valores para o recálculo da previsão.
    await admin
      .from("accounts_payable")
      .update({ amount_locked: false })
      .eq("tenant_id", tenantId)
      .eq("purchase_order_id", id)
      .eq("status", "pending");
    try {
      const sync = await keepPurchaseOrderPayablesAsForecast(admin, tenantId, id);
      return apiOk({ data: { po_number: pc.po_number, nf_status: "aguardando" }, payables: sync });
    } catch (e) {
      return apiError(e instanceof Error ? e.message : "Erro ao recalcular previsão", 500);
    }
  }

  // ---- lançar NF ----
  const nfNumero = String(b.nf_numero ?? "").trim().slice(0, 40);
  const nfData = String(b.nf_data ?? "").slice(0, 10);
  if (!nfNumero) return apiError("Informe nf_numero.", 400);
  if (!ISO.test(nfData)) return apiError("nf_data inválida (AAAA-MM-DD).", 400);

  let nfValor: number | null = null;
  if (b.nf_valor !== undefined && b.nf_valor !== null && b.nf_valor !== "") {
    nfValor = Number(b.nf_valor);
    if (!Number.isFinite(nfValor) || nfValor < 0) return apiError("nf_valor inválido.", 400);
  }

  const intOpt = (k: string): number | undefined => {
    if (b[k] === undefined || b[k] === null || b[k] === "") return undefined;
    const n = Number(b[k]);
    return Number.isInteger(n) && n >= 0 ? n : NaN;
  };
  const dias = intOpt("payment_days_to_first_due");
  const entre = intOpt("payment_days_between_installments");
  const nParc = intOpt("payment_installments");
  if ([dias, entre, nParc].some((x) => Number.isNaN(x))) return apiError("Prazo/parcelas inválidos.", 400);

  let parcelas: Array<{ vencimento: string; valor: number }> | undefined;
  if (Array.isArray(b.parcelas) && b.parcelas.length) {
    parcelas = [];
    for (const raw of b.parcelas as Array<Record<string, unknown>>) {
      const venc = String(raw?.vencimento ?? "").slice(0, 10);
      const valor = Number(raw?.valor);
      if (!ISO.test(venc) || !Number.isFinite(valor) || valor <= 0) {
        return apiError("Parcela inválida: use {vencimento: AAAA-MM-DD, valor > 0}.", 400);
      }
      parcelas.push({ vencimento: venc, valor });
    }
  }

  try {
    const res = await registerPurchaseOrderInvoice(admin, tenantId, id, {
      nf_numero: nfNumero,
      nf_data: nfData,
      nf_valor: nfValor,
      payment_days_to_first_due: dias,
      payment_days_between_installments: entre,
      payment_installments: nParc,
      parcelas,
    });
    return apiOk({ data: { po_number: pc.po_number, nf_status: "lancada" }, payables: res });
  } catch (e) {
    return apiError(e instanceof Error ? e.message : "Erro ao lançar NF", 500);
  }
}

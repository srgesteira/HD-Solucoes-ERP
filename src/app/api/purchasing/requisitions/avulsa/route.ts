import { NextRequest } from "next/server";
import { createServerSupabaseClient } from "@/shared/db/supabase/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { asUntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { assertMenuModuleAccess } from "@/modules/core/lib/module-access";
import { getCurrentTenantId } from "@/modules/core/lib/tenant";
import { authenticateAgent, writeAuditLog } from "@/modules/agent/lib/governance";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/purchasing/requisitions/avulsa — requisição de compra avulsa (01/12/2026).
 *
 * Para compra que não sai do MRP (ex.: transformador para corrigir uma obra, material de consumo).
 * Entra na mesma fila de requisições do Comprador (trace_key `avulsa:...`), acende o alerta do menu
 * e vira evento do robô Comprador pelo /api/agent/pendencias-erp.
 *
 * Corpo: { descricao (obrigatório), quantidade?, unidade?, pv? ("30" ou "PV-2026-0030"),
 *          fornecedor_id?, produto_id?, precisa_em? (AAAA-MM-DD), observacao? }
 * Autorização: sessão (Compras) ou robô (Bearer).
 */
export async function POST(request: NextRequest) {
  let tenantId: string | null = null;
  let agentId: string | null = null;
  if ((request.headers.get("authorization") ?? "").trim()) {
    const auth = await authenticateAgent(request, "requisicao.avulsa", { skipWindow: true });
    if (!auth.ok) return auth.response;
    tenantId = auth.tenantId;
    agentId = auth.agent?.id ?? null;
  } else {
    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return apiError("Não autenticado", 401);
    const access = await assertMenuModuleAccess("compras");
    if (!access.ok) return access.response;
    tenantId = await getCurrentTenantId();
  }
  if (!tenantId) return apiError("Tenant não encontrado", 403);

  let b: Record<string, unknown>;
  try {
    b = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError("Corpo JSON inválido.", 400);
  }
  const txt = (v: unknown, max = 500) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const descricao = txt(b.descricao, 300);
  if (!descricao) return apiError("Informe a descrição do que comprar.", 400);
  const quantidade = Number(b.quantidade ?? 1);
  if (!Number.isFinite(quantidade) || quantidade <= 0) return apiError("Quantidade inválida.", 400);
  const unidade = txt(b.unidade, 10) || "UN";
  const precisaEm = txt(b.precisa_em, 10);
  if (precisaEm && !/^\d{4}-\d{2}-\d{2}$/.test(precisaEm)) return apiError("precisa_em deve ser AAAA-MM-DD.", 400);

  const admin = createSupabaseAdminClient();
  const db = asUntypedAdmin(admin);

  // PV (opcional): liga a requisição à 1ª linha do pedido para aparecer no PV e no PCP.
  let pvNumero: string | null = null;
  let salesOrderItemId: string | null = null;
  const pvRaw = txt(b.pv, 30);
  if (pvRaw) {
    const n = pvRaw.match(/(\d+)\s*$/)?.[1];
    if (!n) return apiError("PV inválido.", 400);
    const { data: so } = await db
      .from("sales_orders")
      .select("id, order_number")
      .eq("tenant_id", tenantId)
      .like("order_number", `%-${n.padStart(4, "0")}`)
      .maybeSingle();
    const pv = so as { id: string; order_number: string } | null;
    if (!pv) return apiError(`PV ${pvRaw} não encontrado.`, 404);
    pvNumero = pv.order_number;
    const { data: item } = await db
      .from("sales_order_items")
      .select("id")
      .eq("sales_order_id", pv.id)
      .order("line_number", { ascending: true })
      .limit(1)
      .maybeSingle();
    salesOrderItemId = (item as { id: string } | null)?.id ?? null;
  }

  const fornecedorId = txt(b.fornecedor_id, 40) || null;
  const produtoId = txt(b.produto_id, 40) || null;
  const obs = txt(b.observacao, 1000);
  const stamp = Date.now().toString(36);

  const linha = {
    tenant_id: tenantId,
    description: descricao,
    quantity: quantidade,
    unit: unidade,
    product_id: produtoId,
    suggested_supplier_id: fornecedorId,
    sales_order_item_id: salesOrderItemId,
    need_date: precisaEm || null,
    follow_up_date: precisaEm || null,
    item_notes: [pvNumero ? `Avulsa para ${pvNumero}` : "Avulsa", obs].filter(Boolean).join(" — "),
    status: "draft",
    is_suggestion: false,
    purchase_order_id: null,
    trace_key: `avulsa:${pvNumero ?? "sem-pv"}:${stamp}`,
  };

  const { data, error } = await db.from("purchase_order_items").insert(linha).select("id").single();
  if (error) return apiError("Erro ao criar a requisição: " + error.message, 500);

  await writeAuditLog(db, {
    tenantId,
    agentId,
    action: "requisicao.avulsa",
    outcome: "ok",
    actor: agentId ? "robo" : "claude",
    input: { descricao, quantidade, unidade, pv: pvNumero, fornecedor_id: fornecedorId },
    result: { id: (data as { id: string }).id },
  });

  return apiOk({ id: (data as { id: string }).id, pv: pvNumero, trace_key: linha.trace_key }, 201);
}

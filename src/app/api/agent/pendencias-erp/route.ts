import { NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/modules/core/types/database";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { asUntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { loadMenuAlerts, type MenuAlertDetail } from "@/modules/core/lib/navigation/menu-alerts";
import { authenticateAgent, writeAuditLog } from "@/modules/agent/lib/governance";
import { getCurrentTenantId } from "@/modules/core/lib/tenant";
import { assertFinanceOrReportsAccess } from "@/modules/core/lib/module-access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * /api/agent/pendencias-erp — o ERP é o coração (01/12/2026).
 *
 * Todo pontinho do menu (menu-alerts) vira um evento na fila única `eventos_hd`, com um robô dono.
 * Nada fica aceso no ERP sem alguém responsável:
 *  - abre evento novo para cada pendência (dedupe_key `erp:<id>` — um evento aberto por pendência);
 *  - quando o pontinho apaga no ERP, o evento é dado como resolvido sozinho;
 *  - críticos (PV atrasado, entregue sem NF, NF-e em erro…) seguem o fluxo normal da HD Central;
 *    médios aparecem no resumo das 8h; info fica só no log.
 *
 * Chamado pelo cron da Vercel (Bearer CRON_SECRET) em dias úteis, ou por robô/sessão (GET ?simular=1 só mostra).
 */

type Admin = SupabaseClient<Database>;

/** Dono e severidade de cada pendência do menu. */
const DONO: Record<string, { robo: string; severidade: "critico" | "medio" | "baixo"; acao: string }> = {
  "sales.orders.late": { robo: "pcp", severidade: "critico", acao: "Combinar novo prazo com o Helder e gravar no PV (prazo de entrega)." },
  "sales.orders.delivered-without-nf": { robo: "faturista", severidade: "critico", acao: "Conferir fiscal e preparar NF-e para OK do Helder." },
  "fiscal.nfe-error": { robo: "faturista", severidade: "critico", acao: "Ver o erro da NF-e e reemitir." },
  "fiscal.ready-without-review": { robo: "faturista", severidade: "critico", acao: "Conferir fiscal (PCP já liberou)." },
  "fiscal.review-required": { robo: "faturista", severidade: "medio", acao: "Rever fiscal do pedido." },
  "fiscal.pending-review": { robo: "faturista", severidade: "medio", acao: "Conferir frete, pagamento e dados da nota." },
  "fiscal.ready-for-invoice": { robo: "faturista", severidade: "medio", acao: "Emitir NF-e na expedição (com OK)." },
  "pcp.mrp-pending": { robo: "pcp", severidade: "medio", acao: "Rodar MRP e criar OP; prazo PCP 2 dias antes da entrega." },
  "engineering.products": { robo: "projetista", severidade: "medio", acao: "Liberar produto (composição/custo) ou tirar do ciclo." },
  "finance.credit-analysis": { robo: "financeiro", severidade: "medio", acao: "Fazer a análise de crédito do cliente." },
  "finance.payables.overdue": { robo: "financeiro", severidade: "critico", acao: "Conta vencida: cobrar comprovante do Helder e dar baixa." },
  "finance.payables.today": { robo: "cobrador", severidade: "medio", acao: "Conta vence hoje: cobrar comprovante." },
  "finance.receivables.overdue": { robo: "cobrador", severidade: "medio", acao: "Recebível vencido: conferir extrato e cobrar cliente (com OK)." },
  "finance.receivables.today": { robo: "financeiro", severidade: "baixo", acao: "Conferir entrada no extrato." },
  "purchasing.requisitions": { robo: "comprador", severidade: "medio", acao: "Transformar requisição em PC (perguntar fornecedor)." },
  "sales.quotes.finalize": { robo: "anotacoes", severidade: "medio", acao: "Finalizar orçamento (preço com o Helder)." },
  "data-health.blockers": { robo: "auditor", severidade: "medio", acao: "Corrigir cadastro em /data-health." },
  "data-health.warnings": { robo: "auditor", severidade: "baixo", acao: "Corrigir cadastro em /data-health." },
  "onboarding.recommended": { robo: "auditor", severidade: "baixo", acao: "Ver recomendação em /onboarding." },
  "onboarding.blockers": { robo: "auditor", severidade: "medio", acao: "Concluir passo obrigatório em /onboarding." },
};
const PADRAO = { robo: "auditor", severidade: "medio" as const, acao: "Ver no ERP." };

const ABERTOS = ["aberto", "em_atendimento", "aguardando_helder", "falha_hd_central"];

function isCron(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  return !!secret && request.headers.get("authorization") === `Bearer ${secret}`;
}

async function sincronizar(admin: Admin, tenantId: string, simular: boolean) {
  const db = asUntypedAdmin(admin);
  const { details } = await loadMenuAlerts(admin, tenantId, {
    compras: true,
    engenharia: true,
    faturamento: true,
    vendas: true,
    pcp: true,
  });

  const desejados = new Map<string, MenuAlertDetail>();
  for (const d of details) desejados.set(`erp:${d.id}`, d);

  const { data: abertosRows } = await db
    .from("eventos_hd")
    .select("id, dedupe_key, status")
    .eq("tenant_id", tenantId)
    .like("dedupe_key", "erp:%")
    .in("status", ABERTOS);
  const abertos = (abertosRows ?? []) as { id: number; dedupe_key: string; status: string }[];
  const jaAbertos = new Set(abertos.map((e) => e.dedupe_key));

  const abrir = [...desejados.entries()]
    .filter(([k]) => !jaAbertos.has(k))
    .map(([k, d]) => {
      const dono = DONO[d.id] ?? PADRAO;
      return {
        tenant_id: tenantId,
        robo: dono.robo,
        tipo: "pendencia_erp",
        severidade: dono.severidade,
        resumo: `ERP: ${d.label}`,
        dedupe_key: k,
        payload: { alerta: d.id, href: d.href, quantidade: d.count, nivel: d.level },
        acao_necessaria: `${dono.acao} (${d.href})`,
        origem: "/api/agent/pendencias-erp",
      };
    });
  const resolver = abertos.filter((e) => !desejados.has(e.dedupe_key));

  // Quantidade mudou num evento já aberto → atualiza o resumo (sem reabrir).
  const atualizar = abertos
    .filter((e) => desejados.has(e.dedupe_key))
    .map((e) => ({ id: e.id, d: desejados.get(e.dedupe_key)! }));

  if (!simular) {
    if (abrir.length) await db.from("eventos_hd").insert(abrir);
    for (const e of resolver) {
      await db
        .from("eventos_hd")
        .update({ status: "resolvido" })
        .eq("tenant_id", tenantId)
        .eq("id", e.id);
    }
    for (const { id, d } of atualizar) {
      await db
        .from("eventos_hd")
        .update({ resumo: `ERP: ${d.label}`, payload: { alerta: d.id, href: d.href, quantidade: d.count, nivel: d.level } })
        .eq("tenant_id", tenantId)
        .eq("id", id);
    }
    await writeAuditLog(db, {
      tenantId,
      agentId: null,
      action: "pendencias_erp.sincronizar",
      outcome: "ok",
      actor: "sistema",
      result: { abertos: abrir.length, resolvidos: resolver.length, ativos: desejados.size },
    });
  }

  return {
    pendencias: details.map((d) => ({ ...d, dono: (DONO[d.id] ?? PADRAO).robo, severidade: (DONO[d.id] ?? PADRAO).severidade })),
    abertos: abrir.map((a) => a.dedupe_key),
    resolvidos: resolver.map((r) => r.dedupe_key),
    simulado: simular,
  };
}

export async function GET(request: NextRequest) {
  const admin = createSupabaseAdminClient();
  const simular = request.nextUrl.searchParams.get("simular") === "1";

  if (isCron(request)) {
    const { data: tenants } = await admin.from("tenants").select("id");
    const out = [];
    for (const t of tenants ?? []) out.push(await sincronizar(admin, t.id, false));
    return apiOk({ tenants: out });
  }

  let tenantId: string | null = null;
  if ((request.headers.get("authorization") ?? "").trim()) {
    const auth = await authenticateAgent(request, "pendencias_erp.sincronizar", { skipWindow: true, skipRateLimit: true });
    if (!auth.ok) return auth.response;
    tenantId = auth.tenantId;
  } else {
    // Sessão do ERP no navegador (Claude/Helder).
    const gate = await assertFinanceOrReportsAccess();
    if (!gate.ok) return gate.response;
    tenantId = await getCurrentTenantId();
  }
  if (!tenantId) return apiError("Tenant não encontrado", 403);
  try {
    return apiOk(await sincronizar(admin, tenantId, simular));
  } catch (e) {
    return apiError("Falha ao sincronizar pendências: " + (e as Error).message, 500);
  }
}

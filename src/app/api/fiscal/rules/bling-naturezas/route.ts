import { createServerSupabaseClient } from "@/shared/db/supabase/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { getCurrentTenantId, isCurrentUserTenantAdmin } from "@/modules/core/lib/tenant";
import { blingGet } from "@/modules/fiscal/lib/bling/bling-client";

export const dynamic = "force-dynamic";

/**
 * GET /api/fiscal/rules/bling-naturezas — só leitura.
 * Traz as naturezas de operação do Bling (cadastradas pelo contador) com o detalhe de cada uma,
 * para servir de base às regras fiscais do ERP (fiscal_rules). Não grava nada.
 */
export async function GET(request: Request) {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return apiError("Não autenticado", 401);
  if (!(await isCurrentUserTenantAdmin())) return apiError("Apenas administradores.", 403);
  const tenantId = await getCurrentTenantId();
  if (!tenantId) return apiError("Tenant não encontrado", 403);

  const admin = createSupabaseAdminClient();
  // ?nfe=1 → últimas NF-e de saída do Bling com CFOP/CSOSN por item (o que o contador configurou na prática).
  if (new URL(request.url).searchParams.get("nfe") === "1") {
    try {
      const list = (await blingGet(admin, tenantId, "/nfe?tipo=1&limite=30")) as { data?: Record<string, unknown>[] };
      const rows = Array.isArray(list?.data) ? list.data : [];
      const notas = [];
      for (const row of rows.slice(0, 30)) {
        try {
          const d = ((await blingGet(admin, tenantId, `/nfe/${row.id}`)) as { data?: Record<string, unknown> })?.data ?? {};
          const itens = (Array.isArray(d.itens) ? d.itens : []) as Record<string, unknown>[];
          const contato = (d.contato ?? {}) as Record<string, unknown>;
          const end = (contato.endereco ?? {}) as Record<string, unknown>;
          notas.push({
            numero: d.numero,
            data: d.dataEmissao,
            situacao: d.situacao,
            natureza: (d.naturezaOperacao as Record<string, unknown> | undefined)?.id ?? null,
            cliente: contato.nome,
            uf: end.uf ?? null,
            ie: contato.ie ?? null,
            itens: itens.map((i) => ({ cfop: i.cfop, ncm: i.classificacaoFiscal ?? i.ncm, codigo: i.codigo, origem: i.origem, tributos: i.impostos ?? null })),
          });
        } catch (e) {
          notas.push({ id: row.id, erro: (e as Error).message });
        }
      }
      return apiOk({ notas });
    } catch (e) {
      return apiError("Falha ao ler NF-e no Bling: " + (e as Error).message, 502);
    }
  }
  try {
    const list = (await blingGet(admin, tenantId, "/naturezas-operacoes?limite=100")) as { data?: unknown[] };
    const rows = (Array.isArray(list?.data) ? list.data : []) as Record<string, unknown>[];
    const naturezas = [];
    for (const row of rows.slice(0, 40)) {
      let detalhe: unknown = null;
      try {
        detalhe = ((await blingGet(admin, tenantId, `/naturezas-operacoes/${row.id}`)) as { data?: unknown })?.data ?? null;
      } catch (e) {
        detalhe = { erro: (e as Error).message };
      }
      naturezas.push({ ...row, detalhe });
    }
    return apiOk({ total: rows.length, naturezas });
  } catch (e) {
    return apiError("Falha ao ler naturezas no Bling: " + (e as Error).message, 502);
  }
}

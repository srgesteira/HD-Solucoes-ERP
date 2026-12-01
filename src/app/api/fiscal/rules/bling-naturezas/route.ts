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
export async function GET() {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return apiError("Não autenticado", 401);
  if (!(await isCurrentUserTenantAdmin())) return apiError("Apenas administradores.", 403);
  const tenantId = await getCurrentTenantId();
  if (!tenantId) return apiError("Tenant não encontrado", 403);

  const admin = createSupabaseAdminClient();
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

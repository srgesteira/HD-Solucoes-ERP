import { NextRequest, NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/shared/db/supabase/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { assertComprasOrFaturamentoAccess } from "@/modules/core/lib/module-access";
import { getCurrentTenantId } from "@/modules/core/lib/tenant";
import { getBlingConnectionStatus } from "@/modules/fiscal/lib/bling/bling-client";
import { listNotasFiscais, notasAsText } from "@/modules/faturamento/lib/bling-nfe-list";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/faturamento/notas?tipo=saida|entrada|todas&dias=60[&formato=texto]
 * NF-e emitidas e recebidas, lidas do Bling (fonte da verdade fiscal).
 * `formato=texto` devolve uma linha por nota (para os robôs).
 */
export async function GET(request: NextRequest) {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return apiError("Não autenticado", 401);
  const access = await assertComprasOrFaturamentoAccess();
  if (!access.ok) return access.response;
  const tenantId = await getCurrentTenantId();
  if (!tenantId) return apiError("Tenant não encontrado", 403);

  const sp = request.nextUrl.searchParams;
  const tipoParam = (sp.get("tipo") ?? "todas").toLowerCase();
  const dias = Number(sp.get("dias") ?? "") || 60;
  const tipos: Array<"saida" | "entrada"> =
    tipoParam === "saida" ? ["saida"] : tipoParam === "entrada" ? ["entrada"] : ["saida", "entrada"];

  try {
    const admin = createSupabaseAdminClient();
    const st = await getBlingConnectionStatus(admin, tenantId);
    if (!st.connected) return apiError("Bling não conectado.", 400);
    const data = [];
    for (const tipo of tipos) data.push(...(await listNotasFiscais(admin, tenantId, { tipo, dias })));
    if (sp.get("formato") === "texto") {
      return new NextResponse(notasAsText(data) || "(nenhuma nota no período)", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return apiOk({ data });
  } catch (e) {
    return apiError(e instanceof Error ? e.message : "Erro ao ler notas do Bling", 500);
  }
}

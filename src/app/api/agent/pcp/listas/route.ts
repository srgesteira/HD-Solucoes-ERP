import { NextRequest } from "next/server";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { authenticateAgent } from "@/modules/agent/lib/governance";
import { listasPvPendentes } from "@/modules/agent/lib/listas-robos";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/agent/pcp/listas  (robô PCP; só leitura) — 07/12/2026, decisão do Helder.
 * PVs (confirmado / em produção) que já passaram pelo MRP e ainda NÃO tiveram a lista enviada
 * (nenhum evento com dedupe_key pcp:lista:<PV>). Para cada um: compras (requisições e PCs do PV) e produção (OPs),
 * com `texto` pronto. O PCP abre um evento crítico por PV na hora, independente da folga; o evento é a marca de "enviada".
 */
export async function GET(request: NextRequest) {
  const auth = await authenticateAgent(request, "pcp.listas", { skipWindow: true, skipRateLimit: true });
  if (!auth.ok) return auth.response;
  const hoje = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  try {
    const pendentes = await listasPvPendentes(auth.db, auth.tenantId);
    return apiOk({ hoje, total: pendentes.length, pendentes });
  } catch (e) {
    return apiError("Erro ao montar as listas: " + (e instanceof Error ? e.message : String(e)), 500);
  }
}

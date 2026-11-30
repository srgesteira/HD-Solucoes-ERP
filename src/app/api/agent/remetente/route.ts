import { NextRequest } from "next/server";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { authenticateAgent } from "@/modules/agent/lib/governance";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/agent/remetente?email=fulano@empresa.com.br  (robô; só leitura)
 * Revisão semanal 30/11, proposta 4: antes de escalar um e-mail "não sei", a Recepcionista
 * confere se o remetente já é cliente ou fornecedor no ERP.
 * → { conhecido: "cliente" | "fornecedor" | null, nome, por: "email" | "dominio" | null }
 * Confere o e-mail exato e, se não achar, o domínio (exceto provedores públicos).
 */

const PUBLICOS = /^(gmail|hotmail|outlook|live|yahoo|uol|bol|terra|icloud|msn|ig)\./i;

export async function GET(request: NextRequest) {
  const auth = await authenticateAgent(request, "remetente.ler", { skipWindow: true, skipRateLimit: true });
  if (!auth.ok) return auth.response;
  const raw = (request.nextUrl.searchParams.get("email") ?? "").toLowerCase();
  const email = (raw.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/) ?? [""])[0];
  if (!email) return apiError("Informe 'email'.", 400);
  const dominio = email.split("@")[1];
  const db = auth.db;

  for (const [tabela, tipo, cols] of [
    ["customers", "cliente", ["email", "invoice_email"]],
    ["suppliers", "fornecedor", ["email"]],
  ] as const) {
    for (const col of cols) {
      const r = await db.from(tabela).select("name").eq("tenant_id", auth.tenantId).ilike(col, `%${email}%`).limit(1);
      if (!r.error && r.data?.length) return apiOk({ conhecido: tipo, nome: (r.data[0] as { name: string }).name, por: "email" });
    }
  }
  if (!PUBLICOS.test(dominio)) {
    for (const [tabela, tipo] of [["customers", "cliente"], ["suppliers", "fornecedor"]] as const) {
      const r = await db.from(tabela).select("name").eq("tenant_id", auth.tenantId).ilike("email", `%@${dominio}`).limit(1);
      if (!r.error && r.data?.length) return apiOk({ conhecido: tipo, nome: (r.data[0] as { name: string }).name, por: "dominio" });
    }
  }
  return apiOk({ conhecido: null, nome: null, por: null });
}

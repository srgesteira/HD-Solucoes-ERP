import { NextRequest } from "next/server";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { authenticateAgent, writeAuditLog } from "@/modules/agent/lib/governance";
import { normalizarNumero } from "@/modules/agent/lib/whatsapp";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Lista de números com tratamento especial no WhatsApp (o Helder alimenta, via HD Central):
 *   GET    /api/agent/whatsapp/numeros[?categoria=equipe|ignorado]
 *   POST   /api/agent/whatsapp/numeros { numero, categoria: "equipe"|"ignorado", nome?, observacao? }  (cria ou atualiza)
 *   DELETE /api/agent/whatsapp/numeros?numero=5511999998888
 * equipe   = só contexto, sem caso.   ignorado = família/pessoal: grava e nunca aparece.
 * Ao entrar na lista, mensagens daquele número ainda sem evento também saem de /pendentes.
 */
const CATEGORIAS = new Set(["equipe", "ignorado"]);

export async function GET(request: NextRequest) {
  const auth = await authenticateAgent(request, "whatsapp.numeros", { skipWindow: true, skipRateLimit: true });
  if (!auth.ok) return auth.response;
  const cat = request.nextUrl.searchParams.get("categoria");
  let q = auth.db.from("whatsapp_numeros").select("numero, categoria, nome, observacao, criado_em").eq("tenant_id", auth.tenantId).order("categoria").order("nome");
  if (cat) q = q.eq("categoria", cat);
  const { data, error } = await q;
  if (error) return apiError("Erro ao ler a lista.", 500);
  return apiOk({ total: (data ?? []).length, numeros: data ?? [] });
}

export async function POST(request: NextRequest) {
  const auth = await authenticateAgent(request, "whatsapp.numeros", { skipWindow: true });
  if (!auth.ok) return auth.response;
  let b: Record<string, unknown>;
  try {
    b = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError("Corpo JSON inválido.", 400);
  }
  const numero = normalizarNumero(b.numero);
  const categoria = String(b.categoria ?? "");
  if (!numero) return apiError("Informe 'numero' (com DDD).", 400);
  if (!CATEGORIAS.has(categoria)) return apiError("categoria deve ser 'equipe' ou 'ignorado'.", 400);
  const linha = {
    tenant_id: auth.tenantId,
    numero,
    categoria,
    nome: b.nome ? String(b.nome).slice(0, 120) : null,
    observacao: b.observacao ? String(b.observacao).slice(0, 500) : null,
  };
  const { error } = await auth.db.from("whatsapp_numeros").upsert(linha, { onConflict: "tenant_id,numero" });
  if (error) return apiError("Erro ao gravar.", 500);
  await writeAuditLog(auth.db, {
    tenantId: auth.tenantId,
    agentId: auth.agent?.id ?? null,
    action: "whatsapp.numeros",
    outcome: "ok",
    // ignorado: sem nome no log
    input: categoria === "ignorado" ? { numero, categoria } : { numero, categoria, nome: linha.nome },
  });
  return apiOk({ ok: true, numero, categoria });
}

export async function DELETE(request: NextRequest) {
  const auth = await authenticateAgent(request, "whatsapp.numeros", { skipWindow: true });
  if (!auth.ok) return auth.response;
  const numero = normalizarNumero(request.nextUrl.searchParams.get("numero"));
  if (!numero) return apiError("Informe 'numero'.", 400);
  const { data, error } = await auth.db.from("whatsapp_numeros").delete().eq("tenant_id", auth.tenantId).eq("numero", numero).select("numero");
  if (error) return apiError("Erro ao remover.", 500);
  await writeAuditLog(auth.db, { tenantId: auth.tenantId, agentId: auth.agent?.id ?? null, action: "whatsapp.numeros", outcome: "ok", input: { numero, remover: true } });
  return apiOk({ ok: true, removido: (data ?? []).length > 0 });
}

import { NextRequest } from "next/server";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { authenticateAgent } from "@/modules/agent/lib/governance";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/agent/whatsapp/resumo[?horas=24]  (robô Auditor, resumo das 8h; só leitura)
 * Conta os números DESCONHECIDOS que escreveram sem assunto comercial (triagem "sem_assunto") na janela,
 * e devolve a linha pronta para o resumo. Ignorado e equipe nunca entram aqui.
 * Não devolve texto das mensagens: o detalhe fica em /api/agent/whatsapp/conversa?numero=...
 */
export async function GET(request: NextRequest) {
  const auth = await authenticateAgent(request, "whatsapp.resumo", { skipWindow: true, skipRateLimit: true });
  if (!auth.ok) return auth.response;
  const horas = Math.min(24 * 7, Math.max(1, Number(request.nextUrl.searchParams.get("horas")) || 24));
  const desde = new Date(Date.now() - horas * 60 * 60 * 1000).toISOString();

  const { data, error } = await auth.db
    .from("whatsapp_mensagens")
    .select("numero, nome_contato, enviado_em")
    .eq("tenant_id", auth.tenantId)
    .eq("direcao", "entrada")
    .eq("triagem", "sem_assunto")
    .gte("enviado_em", desde)
    .order("enviado_em", { ascending: false })
    .limit(1000);
  if (error) return apiError("Erro ao ler mensagens.", 500);

  const { data: lista } = await auth.db.from("whatsapp_numeros").select("numero").eq("tenant_id", auth.tenantId);
  const fora = new Set(((lista ?? []) as Array<{ numero: string }>).map((n) => n.numero));

  const contatos = new Map<string, { numero: string; nome: string | null; mensagens: number; ultima: string }>();
  for (const m of (data ?? []) as Array<{ numero: string; nome_contato: string | null; enviado_em: string }>) {
    if (fora.has(m.numero)) continue;
    const c = contatos.get(m.numero);
    if (c) c.mensagens++;
    else contatos.set(m.numero, { numero: m.numero, nome: m.nome_contato, mensagens: 1, ultima: m.enviado_em });
  }
  const n = contatos.size;
  return apiOk({
    horas,
    contatos_novos_sem_assunto: n,
    linha: n ? `📱 WhatsApp: ${n} contato(s) novo(s) sem assunto comercial` : null,
    contatos: [...contatos.values()],
  });
}

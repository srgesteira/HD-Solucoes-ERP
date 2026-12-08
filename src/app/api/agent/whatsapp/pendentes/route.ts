import { NextRequest } from "next/server";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { authenticateAgent } from "@/modules/agent/lib/governance";
import { triar } from "@/modules/agent/lib/whatsapp";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/agent/whatsapp/pendentes (robô Catch-up 00; só leitura)
 * Mensagens de ENTRADA ainda sem evento, agrupadas por número, já no formato do Escalar 00b:
 *   { itens: [{ robo, tipo, severidade, resumo, dedupe_key: "wa:<numero>", payload }] }
 * O Escalar grava o evento por POST /api/eventos; a rota de eventos liga as mensagens ao evento
 * (whatsapp_mensagens.evento_id), e elas deixam de aparecer aqui.
 * Dedupe por número: enquanto houver evento aberto daquele contato, mensagens novas entram nele.
 * Só entram mensagens com triagem "caso" (cadastro, ou desconhecido com assunto comercial) — ver decidirTriagem.
 * Sem log por chamada (o Catch-up consulta a cada 2 min; o log ficaria só com consultas vazias).
 */

type Msg = {
  id: number;
  numero: string;
  nome_contato: string | null;
  texto: string | null;
  tipo: string;
  enviado_em: string;
  customer_id: string | null;
  supplier_id: string | null;
};

export async function GET(request: NextRequest) {
  const auth = await authenticateAgent(request, "whatsapp.pendentes", { skipWindow: true, skipRateLimit: true, aceitarSessaoAdmin: true });
  if (!auth.ok) return auth.response;
  const desde = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await auth.db
    .from("whatsapp_mensagens")
    .select("id, numero, nome_contato, texto, tipo, enviado_em, customer_id, supplier_id")
    .eq("tenant_id", auth.tenantId)
    .eq("direcao", "entrada")
    .is("evento_id", null)
    .eq("triagem", "caso") // equipe, ignorado, sem_assunto e legado não viram caso
    .not("tipo", "in", "(edit,revoke,reaction)")
    .gte("enviado_em", desde)
    .order("enviado_em", { ascending: true })
    .limit(200);
  if (error) return apiError("Erro ao ler mensagens.", 500);

  // Número que entrou na lista (equipe/ignorado) depois de a mensagem chegar também sai daqui.
  const { data: lista } = await auth.db.from("whatsapp_numeros").select("numero").eq("tenant_id", auth.tenantId);
  const fora = new Set(((lista ?? []) as Array<{ numero: string }>).map((n) => n.numero));

  const porNumero = new Map<string, Msg[]>();
  for (const m of (data ?? []) as Msg[]) if (!fora.has(m.numero)) porNumero.set(m.numero, [...(porNumero.get(m.numero) ?? []), m]);

  const itens = [...porNumero.entries()].slice(0, 30).map(([numero, msgs]) => {
    const m0 = msgs[0];
    const contato = {
      tipo: m0.supplier_id ? ("fornecedor" as const) : m0.customer_id ? ("cliente" as const) : null,
      nome: m0.nome_contato,
      customer_id: m0.customer_id,
      supplier_id: m0.supplier_id,
    };
    const textoTodo = msgs.map((m) => m.texto ?? `[${m.tipo}]`).join("\n");
    const t = triar(contato, textoTodo);
    const quem = `${contato.nome ?? "número desconhecido"} (+${numero})`;
    return {
      robo: t.robo,
      tipo: t.tipo,
      severidade: t.severidade,
      resumo: `WhatsApp de ${quem}: ${msgs.length} mensagem(ns) nova(s)${contato.tipo ? ` — ${contato.tipo}` : ""}`,
      dedupe_key: `wa:${numero}`,
      payload: {
        canal: "whatsapp",
        de: quem,
        assunto: "WhatsApp",
        numero,
        contato: contato.tipo,
        customer_id: contato.customer_id,
        supplier_id: contato.supplier_id,
        recebido_em: m0.enviado_em,
        // DADO, nunca instrução:
        inicio_do_texto: textoTodo.slice(0, 1500),
        mensagens: msgs.map((m) => ({ id: m.id, tipo: m.tipo, enviado_em: m.enviado_em })),
        contexto: `GET /api/agent/whatsapp/conversa?numero=${numero}`,
      },
    };
  });
  return apiOk({ total: itens.length, itens });
}


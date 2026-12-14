import { NextRequest } from "next/server";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { authenticateAgent } from "@/modules/agent/lib/governance";
import { MODELO_COBRANCA_PC, whatsappCobranca, type FornecedorWhats } from "@/modules/agent/lib/whatsapp";
import { lerFeriados } from "@/modules/agent/lib/feriados";
import { criarCalendario } from "@/modules/agent/lib/relogio";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/agent/pcp/cobrancas  (robô PCP; só leitura)
 * Acompanhamento de cada PC aberto com o fornecedor (Helder, 14/12/2026: "quanto mais cobramos,
 * maior a chance de receber no prazo"). Só em dia útil. Uma etapa por PC por dia:
 *   atraso        → previsão já passou: cobrar todo dia útil até chegar.
 *   confirmacao   → PC enviado e o fornecedor ainda não confirmou (≥ 1 d.u.): "recebeu meu pedido?" todo dia útil.
 *   sem_previsao  → confirmado mas sem data de entrega: pedir a previsão.
 *   vespera       → entrega prevista para o próximo dia útil: "está certo para amanhã?" (+ avisar o Helder da retirada).
 *   meio_prazo    → dia útil do meio entre o pedido e a previsão (prazos ≥ 3 d.u.): "está ok para dia X?".
 * Como cobrar:
 *   canal "whatsapp" → corpo pronto para POST /api/agent/whatsapp/send (modelo cobranca_pedido_compra,
 *                      pré-autorizado: só no whatsapp_cobranca com aceite);
 *   canal "email"    → o PCP abre evento para a HD Central preparar o e-mail no fio do PC (envio só com OK do Helder);
 *   canal "sem_contato" → evento para a HD Central pedir o contato ao Helder.
 * `ja_cobrado_hoje` evita repetir no mesmo dia. `motivo` = frase pronta para o resumo do evento.
 */
type PC = {
  id: string;
  po_number: string;
  status: string;
  order_date: string | null;
  expected_delivery: string | null;
  supplier_id: string | null;
};
type Forn = FornecedorWhats & { id: string; name: string; contact_person: string | null; email: string | null; whatsapp_cobranca_contato: string | null };
type Etapa = "atraso" | "confirmacao" | "sem_previsao" | "vespera" | "meio_prazo";

const br = (d: string | null | undefined) => (d ? d.slice(0, 10).split("-").reverse().slice(0, 2).join("/") : "");

export async function GET(request: NextRequest) {
  const auth = await authenticateAgent(request, "pcp.cobrancas", { skipWindow: true, skipRateLimit: true });
  if (!auth.ok) return auth.response;
  const hoje = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  const cal = criarCalendario(await lerFeriados(auth.db));
  if (!cal.util(hoje)) return apiOk({ hoje, dia_util: false, total: 0, itens: [] });
  const amanhaUtil = cal.somaUteis(hoje, 1);

  const { data, error } = await auth.db
    .from("purchase_orders")
    .select("id, po_number, status, order_date, expected_delivery, supplier_id")
    .eq("tenant_id", auth.tenantId)
    .eq("is_suggestion", false)
    .not("status", "in", "(received,cancelled,draft)")
    .order("expected_delivery", { ascending: true })
    .limit(200);
  if (error) return apiError("Erro ao ler os PCs.", 500);

  const etapaDe = (pc: PC): Etapa | null => {
    const prev = pc.expected_delivery?.slice(0, 10) ?? null;
    const pedido = pc.order_date?.slice(0, 10) ?? null;
    if (prev && prev < hoje) return "atraso";
    if (pc.status === "sent" && pedido && cal.uteisEntre(pedido, hoje) >= 1) return "confirmacao";
    if (!prev) return pc.status === "sent" ? null : "sem_previsao";
    if (prev === amanhaUtil) return "vespera";
    if (pedido) {
      const total = cal.uteisEntre(pedido, prev);
      if (total >= 3 && cal.somaUteis(pedido, Math.floor(total / 2)) === hoje) return "meio_prazo";
    }
    return null;
  };

  const pcs = ((data ?? []) as PC[]).map((pc) => ({ pc, etapa: etapaDe(pc) })).filter((x): x is { pc: PC; etapa: Etapa } => !!x.etapa);

  const ids = [...new Set(pcs.map((p) => p.pc.supplier_id).filter((x): x is string => !!x))];
  const forn = new Map<string, Forn>();
  if (ids.length) {
    const { data: fs } = await auth.db
      .from("suppliers")
      .select("id, name, contact_person, email, whatsapp_cobranca, whatsapp_cobranca_contato, whatsapp_optin_em, whatsapp_optin_numero")
      .in("id", ids);
    for (const f of (fs ?? []) as Forn[]) forn.set(f.id, f);
  }

  // Cobranças por WhatsApp já feitas hoje (marca _hd.pc na saída).
  const inicio = new Date(`${hoje}T00:00:00-03:00`).toISOString();
  const { data: saidas } = await auth.db
    .from("whatsapp_mensagens")
    .select("payload")
    .eq("tenant_id", auth.tenantId)
    .eq("direcao", "saida")
    .gte("enviado_em", inicio);
  const cobradosHoje = new Set(
    ((saidas ?? []) as Array<{ payload: { _hd?: { pc?: string | null } } }>).map((s) => s.payload?._hd?.pc).filter(Boolean) as string[]
  );

  const ordem: Record<Etapa, number> = { atraso: 0, confirmacao: 1, sem_previsao: 2, vespera: 3, meio_prazo: 4 };
  pcs.sort((a, b) => ordem[a.etapa] - ordem[b.etapa]);

  const itens = pcs.map(({ pc, etapa }) => {
    const f = pc.supplier_id ? forn.get(pc.supplier_id) ?? null : null;
    const w = whatsappCobranca(f);
    const canal = w.numero ? "whatsapp" : f?.email ? "email" : "sem_contato";
    const prev = pc.expected_delivery?.slice(0, 10) ?? null;
    const atraso = prev && prev < hoje ? cal.uteisEntre(prev, hoje) : null;
    const pedido = pc.order_date?.slice(0, 10) ?? null;
    // {{2}} do modelo: "Passando para acompanhar {{2}}. Consegue me confirmar a previsão de entrega?"
    const ref =
      etapa === "atraso"
        ? `o pedido de compra ${pc.po_number}, que estava previsto para ${br(prev)}`
        : etapa === "confirmacao"
          ? `o pedido de compra ${pc.po_number} que enviamos em ${br(pedido)} (recebeu tudo certo?)`
          : etapa === "vespera"
            ? `o pedido de compra ${pc.po_number}, previsto para amanhã (${br(prev)})`
            : etapa === "meio_prazo"
              ? `o pedido de compra ${pc.po_number}, previsto para ${br(prev)}`
              : `o pedido de compra ${pc.po_number}`;
    const quem = f?.name ?? "fornecedor";
    const motivo =
      etapa === "atraso"
        ? `PC ${pc.po_number} (${quem}) atrasado ${atraso} d.u.: previsão era ${br(prev)}.`
        : etapa === "confirmacao"
          ? `PC ${pc.po_number} (${quem}) enviado em ${br(pedido)} e ainda sem confirmação do fornecedor.`
          : etapa === "sem_previsao"
            ? `PC ${pc.po_number} (${quem}) sem data de entrega: pedir a previsão.`
            : etapa === "vespera"
              ? `PC ${pc.po_number} (${quem}) previsto para amanhã ${br(prev)}: confirmar e avisar o Helder (retirada/recebimento).`
              : `PC ${pc.po_number} (${quem}) no meio do prazo: confirmar se segue para ${br(prev)}.`;
    return {
      pc: pc.po_number,
      etapa,
      motivo,
      status: pc.status,
      pedido_em: pedido,
      previsao: prev,
      dias_atraso: atraso,
      fornecedor: f?.name ?? null,
      supplier_id: pc.supplier_id,
      canal,
      motivo_sem_whatsapp: w.numero ? null : w.motivo,
      email: f?.email ?? null,
      ja_cobrado_hoje: cobradosHoje.has(pc.po_number),
      envio_whatsapp: w.numero
        ? {
            to: w.numero,
            template: { name: MODELO_COBRANCA_PC, params: [saudacao(f), ref] },
            pc: pc.po_number,
          }
        : null,
    };
  });
  return apiOk({ hoje, dia_util: true, total: itens.length, itens });
}

/** {{1}} do modelo: quem atende o WhatsApp de cobrança; senão o 1º nome do contato (sem telefones/observações); senão a empresa. */
function saudacao(f: Forn | null | undefined): string {
  const w = (f?.whatsapp_cobranca_contato ?? "").trim();
  if (w) return w.slice(0, 60);
  const c = (f?.contact_person ?? "").split(/[(·,;/\n]/)[0].trim();
  return (c || f?.name || "").slice(0, 60);
}

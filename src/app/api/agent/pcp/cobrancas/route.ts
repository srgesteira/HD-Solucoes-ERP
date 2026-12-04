import { NextRequest } from "next/server";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { authenticateAgent } from "@/modules/agent/lib/governance";
import { MODELO_COBRANCA_PC, whatsappCobranca, type FornecedorWhats } from "@/modules/agent/lib/whatsapp";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/agent/pcp/cobrancas  (robô PCP; só leitura)
 * PCs atrasados (não recebidos/cancelados, previsão < hoje) e como cobrar cada um:
 *   canal "whatsapp" → já vem o corpo pronto para POST /api/agent/whatsapp/send (modelo cobranca_pedido_compra,
 *                      pré-autorizado: 1 por PC por dia útil, só no whatsapp_cobranca com aceite);
 *   canal "email"    → o PCP abre evento para a HD Central preparar o e-mail no fio do PC (envio só com OK do Helder);
 *   canal "sem_contato" → evento para a HD Central pedir o contato ao Helder.
 * `ja_cobrado_hoje` evita repetir no mesmo dia.
 */
type PC = { id: string; po_number: string; status: string; expected_delivery: string | null; supplier_id: string | null };
type Forn = FornecedorWhats & { id: string; name: string; contact_person: string | null; email: string | null; whatsapp_cobranca_contato: string | null };

export async function GET(request: NextRequest) {
  const auth = await authenticateAgent(request, "pcp.cobrancas", { skipWindow: true, skipRateLimit: true });
  if (!auth.ok) return auth.response;
  const hoje = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });

  const { data, error } = await auth.db
    .from("purchase_orders")
    .select("id, po_number, status, expected_delivery, supplier_id")
    .eq("tenant_id", auth.tenantId)
    .not("status", "in", "(received,cancelled,draft)")
    .lt("expected_delivery", hoje)
    .order("expected_delivery", { ascending: true })
    .limit(100);
  if (error) return apiError("Erro ao ler os PCs.", 500);
  const pcs = (data ?? []) as PC[];

  const ids = [...new Set(pcs.map((p) => p.supplier_id).filter((x): x is string => !!x))];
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

  const dias = (d: string) => Math.round((Date.parse(hoje) - Date.parse(d)) / 86_400_000);
  const itens = pcs.map((pc) => {
    const f = pc.supplier_id ? forn.get(pc.supplier_id) ?? null : null;
    const w = whatsappCobranca(f);
    const canal = w.numero ? "whatsapp" : f?.email ? "email" : "sem_contato";
    return {
      pc: pc.po_number,
      status: pc.status,
      previsao: pc.expected_delivery,
      dias_atraso: pc.expected_delivery ? dias(pc.expected_delivery) : null,
      fornecedor: f?.name ?? null,
      supplier_id: pc.supplier_id,
      canal,
      motivo_sem_whatsapp: w.numero ? null : w.motivo,
      email: f?.email ?? null,
      ja_cobrado_hoje: cobradosHoje.has(pc.po_number),
      envio_whatsapp: w.numero
        ? {
            to: w.numero,
            template: { name: MODELO_COBRANCA_PC, params: [saudacao(f), `o pedido de compra ${pc.po_number}`] },
            pc: pc.po_number,
          }
        : null,
    };
  });
  return apiOk({ hoje, total: itens.length, itens });
}

/** {{1}} do modelo: quem atende o WhatsApp de cobrança; senão o 1º nome do contato (sem telefones/observações); senão a empresa. */
function saudacao(f: Forn | null | undefined): string {
  const w = (f?.whatsapp_cobranca_contato ?? "").trim();
  if (w) return w.slice(0, 60);
  const c = (f?.contact_person ?? "").split(/[(·,;/\n]/)[0].trim();
  return (c || f?.name || "").slice(0, 60);
}

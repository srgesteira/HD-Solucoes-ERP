import { NextRequest } from "next/server";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { authenticateAgent, comLogDoRobo } from "@/modules/agent/lib/governance";
import { normalizarNumero } from "@/modules/agent/lib/whatsapp";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * GET /api/agent/whatsapp/diagnostico[?numero=5511988795861]  (robô; só leitura)
 * Consulta a Telnyx e devolve o estado do número WhatsApp da HD:
 *   - GET /v2/whatsapp/phone_numbers/{+E164}  → status, coexistence_state, is_on_biz_app, sync_progress, quality_rating...
 *     (se der 404, procura na lista /v2/whatsapp/phone_numbers)
 *   - GET /v2/whatsapp/message_templates        → modelos e status de aprovação na Meta
 *   - GET /v2/messaging_profiles               → perfis e webhook de cada um. O message.echo (Helder respondendo
 *     pelo app) SÓ vai para o webhook do Messaging Profile do número; o webhook da WABA não recebe eco.
 * Nunca devolve a chave da Telnyx.
 */

const API = "https://api.telnyx.com/v2";
type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function telnyx(caminho: string, apiKey: string): Promise<{ http: number; corpo: J | null; erro?: string }> {
  try {
    const r = await fetch(`${API}${caminho}`, { headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" }, signal: AbortSignal.timeout(10_000), cache: "no-store" });
    const corpo = (await r.json().catch(() => null)) as J | null;
    const e0 = corpo?.errors?.[0];
    return { http: r.status, corpo, erro: r.ok ? undefined : `${e0?.code ?? r.status}: ${e0?.detail ?? e0?.title ?? "erro da Telnyx"}` };
  } catch (e) {
    return { http: 0, corpo: null, erro: e instanceof Error ? e.message : String(e) };
  }
}

const LEITURA: Record<string, string> = {
  pending_onboarding: "cadastro da coexistência ainda não concluído",
  sync_pending: "aguardando iniciar a sincronização com o app",
  syncing: "sincronizando contatos/histórico com o app",
  sync_complete: "sincronização concluída, ainda não ativo",
  active: "ativo: API e app funcionando juntos",
  history_declined: "histórico recusado no app",
  sync_deadline_expired: "prazo de sincronização venceu — refazer no app",
  offboarded: "desligado da coexistência",
  disconnected: "parceiro (Telnyx) removido no app",
};

async function getHandler(request: NextRequest) {
  const auth = await authenticateAgent(request, "whatsapp.diagnostico", { skipWindow: true, skipRateLimit: true });
  if (!auth.ok) return auth.response;

  const apiKey = (process.env.TELNYX_API_KEY ?? "").trim();
  if (!apiKey) return apiError("TELNYX_API_KEY não configurada neste ambiente.", 500);
  const numero =
    normalizarNumero(request.nextUrl.searchParams.get("numero")) ??
    normalizarNumero(process.env.TELNYX_WHATSAPP_FROM) ??
    "5511988795861";
  const e164 = `+${numero}`;

  let fonte = "retrieve";
  const um = await telnyx(`/whatsapp/phone_numbers/${encodeURIComponent(e164)}`, apiKey);
  let n: J | null = um.corpo?.data ?? null;
  let listaErro: string | undefined;
  if (!n) {
    fonte = "lista";
    const lista = await telnyx(`/whatsapp/phone_numbers?page[size]=250`, apiKey);
    listaErro = lista.erro;
    n = ((lista.corpo?.data ?? []) as J[]).find((x) => normalizarNumero(x.phone_number) === numero) ?? null;
  }

  const perfis = await telnyx(`/messaging_profiles?page[size]=250`, apiKey);
  const listaPerfis = ((perfis.corpo?.data ?? []) as J[]).map((p) => ({
    id: p.id,
    nome: p.name,
    ativo: p.enabled,
    webhook_url: p.webhook_url ?? null,
    webhook_failover_url: p.webhook_failover_url ?? null,
    whitelisted_destinations: p.whitelisted_destinations ?? null,
  }));

  // Modelos (Meta) da conta: status de aprovação (APPROVED, PENDING, REJECTED...) e motivo da recusa.
  const tpl = await telnyx(`/whatsapp/message_templates?page[size]=100`, apiKey);
  const modelos = ((tpl.corpo?.data ?? []) as J[]).map((m) => ({
    id: m.id ?? m.template_id ?? null,
    nome: m.name,
    idioma: m.language ?? null,
    categoria: m.category ?? null,
    status: m.status ?? null,
    motivo_recusa: m.rejection_reason ?? null,
  }));

  const estado = (n?.coexistence_state ?? null) as string | null;
  return apiOk({
    numero: e164,
    encontrado: !!n,
    fonte,
    telnyx: n
      ? {
          status: n.status ?? null,
          enabled: n.enabled ?? null,
          coexistence_state: estado,
          coexistence_leitura: estado ? (LEITURA[estado] ?? estado) : "null = número só da Cloud API (sem coexistência)",
          is_on_biz_app: n.is_on_biz_app ?? null,
          sync_deadline: n.sync_deadline ?? null,
          sync_progress: n.sync_progress ?? null,
          quality_rating: n.quality_rating ?? null,
          display_name: n.display_name ?? null,
          phone_number_id: n.phone_number_id ?? null,
          waba_id: n.waba_id ?? null,
          calling_enabled: n.calling_enabled ?? null,
          created_at: n.created_at ?? null,
        }
      : null,
    erros: { retrieve: um.erro ?? null, lista: listaErro ?? null, messaging_profiles: perfis.erro ?? null, modelos: tpl.erro ?? null },
    modelos,
    messaging_profiles: listaPerfis,
    eco_do_celular:
      "message.echo só chega no webhook do Messaging Profile atribuído ao número (não no webhook da WABA). " +
      (listaPerfis.length ? "Conferir se o número está atribuído a um destes perfis e se o webhook_url aponta para /api/whatsapp/webhook." : "Não há Messaging Profile na conta: sem perfil, o eco não chega."),
  });
}

export const GET = comLogDoRobo("whatsapp", "hd_central", getHandler);

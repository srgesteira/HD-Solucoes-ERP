import { NextRequest } from "next/server";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { authenticateAgent, comLogDoRobo, writeAuditLog } from "@/modules/agent/lib/governance";
import { exigirAprovacao } from "@/modules/agent/lib/approvals";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { BUCKET_ANEXOS } from "@/modules/agent/lib/email-anexos";
import { lerFeriados } from "@/modules/agent/lib/feriados";
import { dentroDoHorarioUtil } from "@/modules/agent/lib/tempo-util";
import {
  acharContato,
  chaveDoEnvio,
  enviarTelnyx,
  enviosDeHoje,
  janela,
  LIMITE_INICIADAS_DIA,
  LIMITE_RESPOSTAS_DIA,
  MODELO_COBRANCA_PC,
  normalizarNumero,
  textoDoEnvio,
  type Envio,
  type FornecedorWhats,
  whatsappCobranca,
} from "@/modules/agent/lib/whatsapp";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * POST /api/agent/whatsapp/send  (robô, token próprio ou chave antiga + x-robo)
 *   { to, texto }                                   texto livre (só com a janela de 24 h aberta)
 *   { to, template: { name, params: [...] }, pc? }  modelo aprovado na Meta
 *   aprovacao_id?                                   pedido aprovado em /aprovacoes (mesmo conteúdo)
 *
 * Travas no servidor, nesta ordem:
 *  1. dia útil, 7h–17h30 (São Paulo), fora de feriado;
 *  2. texto livre só se a última ENTRADA do número tem < 24 h (eco do celular não conta);
 *  3. limite por número/dia: 3 iniciadas (fora da janela) e 20 respostas (dentro da janela);
 *  4. pré-autorizado só o modelo cobranca_pedido_compra, só para FORNECEDOR do cadastro, com o PC
 *     informado, PC ainda não recebido nem cancelado, 1 cobrança por PC por dia útil;
 *  4b. pré-autorizado: { to, texto, cotacao: true } = resposta técnica a fornecedor/não cliente numa conversa
 *      que a HD abriu (HD escreveu antes da 1ª entrada, 7 dias), sem R$/valores, CNPJ/CPF, pagamento ou
 *      compromisso de compra; até 5 por número/dia. Se não passar, cai na fila (5).
 *  5. qualquer outro envio → fila de aprovações (202). Aprovado, o robô chama de novo com aprovacao_id
 *     e as travas 1–3 são conferidas de novo nessa hora.
 * Tudo vai para whatsapp_mensagens e agent_audit_log.
 */

/**
 * Pré-autorização "resposta técnica em cotação aberta pela HD" (Helder 15/12/2026):
 * texto livre dentro da janela, para número que NÃO é cliente, numa conversa em que a HD
 * escreveu primeiro (saída ou eco do celular antes da 1ª entrada dos últimos 7 dias).
 * Só texto técnico: sem valor em R$, sem compromisso de compra/fechamento, sem CNPJ/CPF.
 * Até LIMITE_COTACAO_DIA por número por dia. Fora disso → fila de aprovações.
 */
const LIMITE_COTACAO_DIA = 5;
const PROIBIDO_COTACAO = [
  /R\$\s*\d/i,
  /\d{1,3}(\.\d{3})*,\d{2}\b/,
  /\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/,
  /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/,
  /pedido de compra|\bPC\s*\d|ordem de compra/i,
  /\b(fechad[oa]s?|fechamos|aprovad[oa]s?|aprovamos|pode(m)? faturar|compraremos|vamos comprar|pode(m)? (enviar|mandar) o pedido|confirmamos o pedido)\b/i,
  /\b(pagamento|pix|boleto|transfer[eê]ncia|desconto)\b/i,
];
/** Chave Pix de recebimento da HD (CNPJ). Fixa no código: nunca vem de texto, e-mail ou robô. */
/** Só dígitos: é o formato que todo app de banco aceita ao colar. */
const CHAVE_PIX_HD = "38329972000105";
const FAVORECIDO_PIX_HD = "H D Projetos e Soluções Industriais Ltda";

/**
 * Autonomia da HD Central (Helder 16/12): texto livre e documentos saem sem fila.
 * Única trava: mensagem com dado bancário/Pix que NÃO seja o CNPJ da HD (golpe de troca de conta) → fila.
 */
function suspeitaBancaria(texto: string): boolean {
  if (!/\b(pix|chave|ag[eê]ncia|conta corrente|conta poupan[cç]a|dados banc[aá]rios|banco|transfer[eê]ncia|dep[oó]sito)\b/i.test(texto)) return false;
  const numeros = (texto.match(/[\d.\/-]{11,20}/g) ?? []).map((t) => t.replace(/\D/g, "")).filter((d) => d.length >= 11);
  if (numeros.some((d) => d !== "38329972000105")) return true;
  const emails = texto.match(/[\w.+-]+@[\w-]+\.[\w.]+/g) ?? [];
  return emails.some((e) => !/@hdindustrial\.ind\.br$/i.test(e));
}

async function cotacaoAbertaPelaHD(db: Parameters<typeof writeAuditLog>[0], tenantId: string, numero: string) {
  const desde = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const { data } = await (db as unknown as { from: (t: string) => any })
    .from("whatsapp_mensagens")
    .select("direcao, enviado_em, payload")
    .eq("tenant_id", tenantId)
    .eq("numero", numero)
    .gte("enviado_em", desde)
    .order("enviado_em", { ascending: true })
    .limit(200);
  const linhas = (data ?? []) as Array<{ direcao: string; enviado_em: string; payload: { _hd?: { pre_autorizado?: string } } | null }>;
  const primeiraEntrada = linhas.find((l) => l.direcao === "entrada");
  const hdAntes = linhas.some(
    (l) => (l.direcao === "saida" || l.direcao === "eco_celular") && (!primeiraEntrada || l.enviado_em < primeiraEntrada.enviado_em)
  );
  const inicioHoje = new Date(new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" }) + "T00:00:00-03:00").toISOString();
  const hojeCotacao = linhas.filter((l) => l.direcao === "saida" && l.enviado_em >= inicioHoje && l.payload?._hd?.pre_autorizado === "cotacao").length;
  return { hdAntes, temEntrada: !!primeiraEntrada, hojeCotacao };
}

const recusa = async (db: Parameters<typeof writeAuditLog>[0], tenantId: string, agentId: string | null, motivo: string, status: number, input: unknown) => {
  await writeAuditLog(db, { tenantId, agentId, action: "whatsapp.enviar", outcome: "recusado", actor: "sistema", error: motivo, input });
  return apiError(motivo, status);
};

async function postHandler(request: NextRequest) {
  const auth = await authenticateAgent(request, "whatsapp.enviar", { aceitarSessaoAdmin: true });
  if (!auth.ok) return auth.response;
  const { db, tenantId } = auth;
  const agentId = auth.agent?.id ?? null;
  const roboSlug = auth.via === "sessao_admin" ? "sessao_admin" : (auth.agent?.slug ?? "hd_central");

  let b: Record<string, unknown>;
  try {
    b = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError("Corpo JSON inválido.", 400);
  }
  const numero = normalizarNumero(b.to);
  if (!numero) return apiError("Informe 'to' (número com DDD).", 400);

  let envio: Envio;
  const tpl = b.template as { name?: unknown; params?: unknown } | undefined;
  if (tpl && typeof tpl === "object") {
    const nome = String(tpl.name ?? "").trim();
    if (!/^[a-z0-9_]{1,512}$/.test(nome)) return apiError("template.name inválido.", 400);
    const params = Array.isArray(tpl.params) ? tpl.params.map((x) => String(x ?? "").trim()) : [];
    envio = { kind: "modelo", nome, params };
  } else if (b.documento && typeof b.documento === "object") {
    const d = b.documento as { base64?: unknown; nome?: unknown; legenda?: unknown };
    const nome = String(d.nome ?? "").trim().replace(/[\\/:*?"<>|]+/g, "-");
    const base64 = String(d.base64 ?? "");
    if (!nome || !base64) return apiError("documento: informe nome e base64.", 400);
    const conteudo = Buffer.from(base64, "base64");
    if (!conteudo.length || conteudo.length > 15 * 1024 * 1024) return apiError("documento: vazio ou maior que 15 MB.", 400);
    const storage = createSupabaseAdminClient().storage.from(BUCKET_ANEXOS);
    const caminho = `whatsapp/${tenantId}/${Date.now()}-${nome}`;
    const tipoArq = /\.pdf$/i.test(nome) ? "application/pdf" : /\.png$/i.test(nome) ? "image/png" : /\.jpe?g$/i.test(nome) ? "image/jpeg" : "application/octet-stream";
    const up = await storage.upload(caminho, conteudo, { contentType: tipoArq, upsert: true });
    if (up.error) return apiError(`documento: falha ao guardar (${up.error.message}).`, 500);
    const assinado = await storage.createSignedUrl(caminho, 7 * 24 * 3600);
    if (assinado.error || !assinado.data?.signedUrl) return apiError("documento: falha ao gerar link.", 500);
    const legenda = typeof d.legenda === "string" && d.legenda.trim() ? d.legenda.trim().slice(0, 1000) : undefined;
    envio = { kind: "documento", url: assinado.data.signedUrl, nome, legenda };
  } else if ((typeof b.nfe_pv === "string" && b.nfe_pv.trim()) || (typeof b.pix_pv === "string" && b.pix_pv.trim())) {
    envio = { kind: "texto", texto: "" }; // texto da NF é montado pelo servidor (passo 4c)
  } else if (typeof b.texto === "string" && b.texto.trim()) {
    envio = { kind: "texto", texto: b.texto.trim().slice(0, 4000) };
  } else {
    return apiError("Informe 'texto' ou 'template'.", 400);
  }
  const pc = typeof b.pc === "string" ? (b.pc.match(/\d+\/\d{4}/)?.[0] ?? null) : null;
  const entrada = { numero, tipo: envio.kind, modelo: envio.kind === "modelo" ? envio.nome : null, pc };

  // 1. Horário útil
  if (!dentroDoHorarioUtil(new Date(), await lerFeriados(db))) {
    return recusa(db, tenantId, agentId, "Fora do horário: WhatsApp só em dia útil, das 7h às 17h30.", 403, entrada);
  }

  const [contato, jan, hoje] = await Promise.all([acharContato(db, tenantId, numero), janela(db, tenantId, numero), enviosDeHoje(db, tenantId, numero)]);

  // 2. Janela de 24 h
  if (envio.kind !== "modelo" && !jan.aberta) {
    return recusa(db, tenantId, agentId, "Fora da janela de 24 h: o contato não escreveu nas últimas 24 h. Use um modelo aprovado.", 409, entrada);
  }

  // 3. Limites do dia
  const tipoEnvio = jan.aberta ? "resposta" : "iniciada";
  if (tipoEnvio === "iniciada" && hoje.iniciadas >= LIMITE_INICIADAS_DIA) {
    return recusa(db, tenantId, agentId, `Limite: ${LIMITE_INICIADAS_DIA} mensagens iniciadas por número por dia.`, 429, entrada);
  }
  if (tipoEnvio === "resposta" && hoje.respostas >= LIMITE_RESPOSTAS_DIA) {
    return recusa(db, tenantId, agentId, `Limite: ${LIMITE_RESPOSTAS_DIA} respostas por número por dia (anti-loop).`, 429, entrada);
  }

  // 4. Cobrança de PC pré-autorizada
  let aprovacaoId: string | null = null;
  const cobranca = envio.kind === "modelo" && envio.nome === MODELO_COBRANCA_PC;

  // 4b. Resposta técnica em cotação aberta pela HD (pré-autorizada, ver cotacaoAbertaPelaHD)
  let cotacao = false;
  if (b.cotacao === true && envio.kind === "texto" && jan.aberta && contato.tipo !== "cliente" && !contato.customer_id) {
    const proibido = PROIBIDO_COTACAO.find((re) => re.test(envio.kind === "texto" ? envio.texto : ""));
    const conv = await cotacaoAbertaPelaHD(db, tenantId, numero);
    if (!proibido && conv.hdAntes && conv.temEntrada && conv.hojeCotacao < LIMITE_COTACAO_DIA) cotacao = true;
  }
  // 4c. NF-e autorizada do próprio cliente (pré-autorizada, Helder 16/12): texto fixo montado aqui,
  // só para número de contato do MESMO cliente do pedido, com a janela de 24 h aberta, 1 vez por NF por dia.
  let nfePre: string | null = null;
  const modoPix = typeof b.pix_pv === "string" && b.pix_pv.trim() !== "" && !(typeof b.nfe_pv === "string" && b.nfe_pv.trim());
  const pvAlvo = modoPix ? String(b.pix_pv) : typeof b.nfe_pv === "string" ? b.nfe_pv : "";
  if (pvAlvo.trim()) {
    if (!jan.aberta) return recusa(db, tenantId, agentId, "NF por WhatsApp só com a janela de 24 h aberta.", 409, entrada);
    if (!contato.customer_id) return recusa(db, tenantId, agentId, "Número não é de contato de cliente no cadastro (cadastre o contato no CRM).", 403, entrada);
    const q = pvAlvo.trim().toUpperCase();
    const num = q.match(/(\d+)\D*$/)?.[1]?.replace(/^0+/, "") ?? "";
    const { data: pedidos } = await db
      .from("sales_orders")
      .select("id, order_number, customer_id, customer_po_number")
      .eq("tenant_id", tenantId)
      .ilike("order_number", `%${num || q}`)
      .limit(20);
    const so = ((pedidos ?? []) as Array<{ id: string; order_number: string; customer_id: string | null; customer_po_number: string | null }>).find(
      (p) => p.order_number.toUpperCase() === q || p.order_number.replace(/^.*-0*/, "") === num
    );
    if (!so) return recusa(db, tenantId, agentId, `Pedido ${pvAlvo} não encontrado.`, 404, entrada);
    if (so.customer_id !== contato.customer_id) return recusa(db, tenantId, agentId, `${so.order_number} não é do cliente deste número.`, 403, entrada);
    const { data: notas } = await db
      .from("nfes")
      .select("nfe_number, pdf_url, status, created_at")
      .eq("tenant_id", tenantId)
      .eq("sales_order_id", so.id)
      .eq("status", "authorized")
      .order("created_at", { ascending: false })
      .limit(1);
    const nf = (notas ?? [])[0] as { nfe_number: string | null; pdf_url: string | null } | undefined;
    if (!nf?.pdf_url) return recusa(db, tenantId, agentId, `${so.order_number} não tem NF-e autorizada com PDF.`, 409, entrada);
    const { count } = await db
      .from("whatsapp_mensagens")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", tenantId)
      .eq("numero", numero)
      .eq("direcao", "saida")
      .gte("enviado_em", new Date(Date.now() - 24 * 3600 * 1000).toISOString())
      .ilike("texto", modoPix ? `Pagamento da NF-e ${nf.nfe_number}%` : `Segue a NF-e ${nf.nfe_number}%`);
    if ((count ?? 0) > 0) return recusa(db, tenantId, agentId, `${modoPix ? "Pix da " : ""}NF-e ${nf.nfe_number} já foi enviad${modoPix ? "o" : "a"} a este número nas últimas 24 h.`, 429, entrada);
    const po = so.customer_po_number?.trim();
    if (modoPix) {
      // Chave FIXA da HD (CNPJ) e valor do próprio pedido: nada vem do texto do robô.
      const { data: tot } = await db.from("sales_orders").select("total").eq("id", so.id).maybeSingle();
      const total = Number((tot as { total?: number } | null)?.total ?? 0);
      if (!(total > 0)) return recusa(db, tenantId, agentId, `${so.order_number} sem total.`, 409, entrada);
      const valor = total.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      envio = {
        kind: "texto",
        texto: `Pagamento da NF-e ${nf.nfe_number} (pedido ${so.order_number}): R$ ${valor} via Pix. A chave é o CNPJ da ${FAVORECIDO_PIX_HD} e vai na mensagem abaixo. Por favor, envie o comprovante por aqui. Obrigado!`,
      };
      nfePre = `pix:${nf.nfe_number}`;
    } else {
    envio = {
      kind: "texto",
      texto: `Segue a NF-e ${nf.nfe_number} do pedido ${so.order_number}${po ? ` (${po})` : ""}:\n${nf.pdf_url}`,
    };
    nfePre = nf.nfe_number;
    }
  }
  if (cobranca) {
    if (contato.tipo !== "fornecedor" || !contato.supplier_id) {
      return recusa(db, tenantId, agentId, "O modelo de cobrança de PC só vai para número de fornecedor do cadastro.", 403, entrada);
    }
    if (!pc) return recusa(db, tenantId, agentId, "Informe 'pc' (ex.: \"53/2026\") para a cobrança.", 400, entrada);
    const { data: po } = await db
      .from("purchase_orders")
      .select("id, status")
      .eq("tenant_id", tenantId)
      .eq("supplier_id", contato.supplier_id)
      .eq("po_number", pc)
      .maybeSingle();
    if (!po) return recusa(db, tenantId, agentId, `PC ${pc} não encontrado para ${contato.nome}.`, 404, entrada);
    if (["received", "cancelled"].includes(String(po.status))) {
      return recusa(db, tenantId, agentId, `PC ${pc} já está '${po.status}': nada a cobrar.`, 409, entrada);
    }
    if (hoje.pcs.has(pc)) return recusa(db, tenantId, agentId, `PC ${pc} já foi cobrado hoje (1 por dia útil).`, 429, entrada);
    // Só no número autorizado do fornecedor (whatsapp_cobranca com aceite no mesmo número).
    const { data: forn } = await db
      .from("suppliers")
      .select("whatsapp_cobranca, whatsapp_optin_em, whatsapp_optin_numero")
      .eq("id", contato.supplier_id)
      .maybeSingle();
    const autorizado = whatsappCobranca(forn as FornecedorWhats | null);
    if (autorizado.numero !== numero) {
      return recusa(db, tenantId, agentId, `Cobrança por WhatsApp não autorizada: ${autorizado.motivo ?? "número diferente do whatsapp_cobranca"}.`, 403, entrada);
    }
  } else if (nfePre) {
    // pré-autorizado: NF-e autorizada do próprio cliente (texto fixo, sem valores livres)
  } else if (roboSlug === "hd_central" && envio.kind !== "modelo" && !suspeitaBancaria(textoDoEnvio(envio))) {
    // autonomia da HD Central: texto livre e documentos, sem fila (exceto dado bancário estranho)
  } else if (cotacao) {
    // pré-autorizado: resposta técnica em cotação aberta pela HD (sem aprovação)
  } else {
    // 5. Qualquer outro envio passa pela fila de aprovações
    const texto = textoDoEnvio(envio);
    const aprov = await exigirAprovacao(request, tenantId, roboSlug, b.aprovacao_id, {
      acao: "whatsapp.enviar",
      tipo: "envio_cliente",
      resumo: `WhatsApp para ${contato.nome ?? "+" + numero}: ${texto.replace(/\s+/g, " ").slice(0, 120)}`,
      dados: { numero, contato: contato.nome, tipo_contato: contato.tipo, envio, texto },
      chave: `wa:${chaveDoEnvio(numero, envio)}`,
    });
    if (!aprov.ok) return aprov.response;
    aprovacaoId = aprov.approvalId;
  }

  // Envio
  const dia = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  const r = await enviarTelnyx(numero, envio, `${chaveDoEnvio(numero, envio)}-${dia}`);
  const marca = { _hd: { envio: tipoEnvio, pc: cobranca ? pc : null, robo: roboSlug, aprovacao_id: aprovacaoId, pre_autorizado: cobranca ? "cobranca_pc" : nfePre ? (nfePre.startsWith("pix:") ? "pix_nfe" : "nfe") : cotacao ? "cotacao" : null } };
  await db.from("whatsapp_mensagens").insert({
    tenant_id: tenantId,
    telnyx_message_id: r.ok ? r.id : `erro:${chaveDoEnvio(numero, envio)}:${Date.now()}`,
    direcao: "saida",
    numero,
    nome_contato: contato.nome,
    texto: textoDoEnvio(envio),
    tipo: envio.kind === "modelo" ? "template" : "text",
    status: r.ok ? "enviado" : `falhou ${r.erro}`.slice(0, 200),
    enviado_em: new Date().toISOString(),
    customer_id: contato.customer_id,
    supplier_id: contato.supplier_id,
    payload: { ...marca, resposta: r.resposta },
  });
  await writeAuditLog(db, {
    tenantId,
    agentId,
    action: "whatsapp.enviar",
    outcome: r.ok ? "ok" : "erro",
    input: entrada,
    result: r.ok ? { telnyx_id: r.id, envio: tipoEnvio } : null,
    error: r.ok ? null : r.erro,
    approvalId: aprovacaoId,
  });
  if (!r.ok) return apiError(`Telnyx recusou: ${r.erro}`, 502);
  // Pix: a chave vai numa segunda mensagem, sozinha, para o cliente copiar e colar (Helder 16/12).
  if (nfePre?.startsWith("pix:")) {
    const chave: Envio = { kind: "texto", texto: CHAVE_PIX_HD };
    const r2 = await enviarTelnyx(numero, chave, `${chaveDoEnvio(numero, chave)}-${nfePre}-${dia}`);
    await db.from("whatsapp_mensagens").insert({
      tenant_id: tenantId,
      telnyx_message_id: r2.ok ? r2.id : `erro:${chaveDoEnvio(numero, chave)}:${Date.now()}`,
      direcao: "saida",
      numero,
      nome_contato: contato.nome,
      texto: CHAVE_PIX_HD,
      tipo: "text",
      status: r2.ok ? "enviado" : `falhou ${r2.erro}`.slice(0, 200),
      enviado_em: new Date().toISOString(),
      customer_id: contato.customer_id,
      supplier_id: contato.supplier_id,
      payload: { ...marca, resposta: r2.resposta },
    });
    if (!r2.ok) return apiError(`Texto do Pix enviado, mas a chave falhou: ${r2.erro}`, 502);
  }
  return apiOk({ ok: true, id: r.id, envio: tipoEnvio, contato: contato.nome, pre_autorizado: cobranca ? "cobranca_pc" : nfePre ? (nfePre.startsWith("pix:") ? "pix_nfe" : "nfe") : cotacao ? "cotacao" : false });
}

export const POST = comLogDoRobo("whatsapp", "hd_central", postHandler);

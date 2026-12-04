/**
 * Modelos de follow-up de orçamento (Plano SOL, regra do relógio).
 * O robô só envia quando MODELOS_APROVADOS = true (Helder aprovou A, B e C em 04/12/2026) e só para
 * orçamentos enviados a partir de FOLLOWUP_INICIO (env, ou o padrão abaixo); os antigos ficam com o Helder.
 * Cadência: toque 1 em +5 d.u. do envio, toque 2 em +10 d.u.; depois "frio" (retomar em 30 dias).
 * Sempre no fio do orçamento (resposta ao e-mail enviado), sem assinatura manual (o ERP põe a da HD).
 */

export const MODELOS_APROVADOS = true;

/** Início do follow-up automático (orçamentos enviados a partir desta data). Env FOLLOWUP_INICIO sobrepõe. */
export const FOLLOWUP_INICIO_PADRAO = "2026-12-05";
export const followupInicio = () => (process.env.FOLLOWUP_INICIO ?? "").trim() || FOLLOWUP_INICIO_PADRAO;

export type Toque = 1 | 2;

type Dados = { nome: string | null; orcamento: string; enviado_em: string };

const saudacao = (nome: string | null) => (nome ? `Olá, ${nome}, tudo bem?` : "Olá, tudo bem?");
const br = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

export const MODELOS: Record<Toque, { id: string; texto: (d: Dados) => string }> = {
  1: {
    id: "followup_orc_1",
    texto: (d) =>
      `${saudacao(d.nome)}

Passando para saber se o orçamento ${d.orcamento}, enviado em ${br(d.enviado_em)}, atendeu ao que vocês precisam.

Se quiser ajustar quantidade, medida ou prazo, é só me dizer que eu reviso.

Abraço,`,
  },
  2: {
    id: "followup_orc_2",
    texto: (d) =>
      `${saudacao(d.nome)}

Retomo o orçamento ${d.orcamento}. Ele segue válido e consigo manter as condições.

Vocês já têm uma previsão de decisão? Se o projeto mudou ou foi adiado, me avise que eu deixo anotado e volto a falar mais para frente.

Abraço,`,
  },
};

/** Texto do contato após 30 dias "frio" — não é enviado pelo robô; vai como sugestão ao Helder. */
export const MODELO_RETOMADA = (d: Dados) =>
  `${saudacao(d.nome)}

Faz um tempo que conversamos sobre o orçamento ${d.orcamento}. O projeto continua de pé?

Se precisar, atualizo os valores e o prazo sem compromisso.

Abraço,`;

export function primeiroNome(s: string | null | undefined): string | null {
  const w = String(s ?? "").trim().split(/\s+/)[0] ?? "";
  if (!w || w.includes("@") || w.length < 2) return null;
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
}

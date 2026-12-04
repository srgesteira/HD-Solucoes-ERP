-- Regra do relógio (Plano SOL, fase "ciclo fechado", OK do Helder 04/12/2026)
-- 1) products.gera_requisicao: false = mão de obra interna / consumível de estoque não controlado
--    (o MRP não cria requisição de compra para esses itens).
-- 2) relogio_itens: dono + próximo passo + vence_em registrados à mão (HD Central/Helder) para
--    qualquer item aberto do ciclo. Sem registro, o ERP aplica o prazo padrão da etapa e o item
--    conta como "sem relógio".
-- 3) orcamento_followups: toques automáticos de follow-up enviados no fio do orçamento.

alter table public.products
  add column if not exists gera_requisicao boolean not null default true;

comment on column public.products.gera_requisicao is
  'false = MRP não cria requisição de compra (mão de obra interna, consumível sem controle de estoque). Relógio 05/12/2026.';

create table if not exists public.relogio_itens (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  tipo text not null check (tipo in ('cotacao','orcamento','pv','pc','requisicao','producao','expedicao','nf','receber','pagar','evento')),
  ref text not null,
  dono text not null,
  proximo_passo text not null,
  vence_em date not null,
  obs text,
  atualizado_por text,
  criado_em timestamptz not null default now(),
  atualizado_em timestamptz not null default now(),
  unique (tenant_id, tipo, ref)
);

alter table public.relogio_itens enable row level security;
-- Sem policy: só o service role (rotas /api/agent/*) lê e escreve.

create table if not exists public.orcamento_followups (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  quote_id uuid not null references public.quotes(id) on delete cascade,
  toque smallint not null check (toque between 1 and 2),
  modelo text not null,
  para text[] not null default '{}',
  message_id text,
  enviado_em timestamptz not null default now(),
  unique (quote_id, toque)
);

alter table public.orcamento_followups enable row level security;

create index if not exists orcamento_followups_tenant_idx on public.orcamento_followups (tenant_id, enviado_em desc);

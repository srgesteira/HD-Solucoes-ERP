-- WhatsApp: triagem por número (Helder, 04/12).
--   cadastro (cliente/fornecedor)            → caso (como hoje)
--   equipe (whatsapp_numeros)                → só contexto, sem caso
--   ignorado (whatsapp_numeros: família etc.)→ só grava, nunca aparece
--   desconhecido com assunto comercial       → caso crítico (pode ser lead)
--   desconhecido sem assunto comercial       → só grava; conta no resumo das 8h
-- RODAR PRIMEIRO NA HOMOLOGAÇÃO. Idempotente.

begin;

create table if not exists public.whatsapp_numeros (
  id          bigint generated always as identity primary key,
  tenant_id   uuid not null references public.tenants(id),
  numero      text not null,                                   -- só dígitos E.164: 5511999998888
  categoria   text not null check (categoria in ('equipe','ignorado')),
  nome        text,
  observacao  text,
  criado_em   timestamptz not null default now(),
  constraint whatsapp_numeros_unico unique (tenant_id, numero)
);
alter table public.whatsapp_numeros enable row level security;
comment on table public.whatsapp_numeros is 'Números com tratamento especial no WhatsApp: equipe (contexto, sem caso) e ignorado (família/pessoal: grava e nunca aparece).';

alter table public.whatsapp_mensagens add column if not exists triagem text
  check (triagem in ('caso','equipe','ignorado','sem_assunto','legado'));
comment on column public.whatsapp_mensagens.triagem is
  'Só entrada. caso = vira evento (/pendentes); equipe/ignorado/sem_assunto = só grava; legado = anterior à triagem (não vira evento).';

-- Entradas que já existem não viram caso de repente.
update public.whatsapp_mensagens set triagem = 'legado' where direcao = 'entrada' and triagem is null;

create index if not exists whatsapp_mensagens_triagem
  on public.whatsapp_mensagens (tenant_id, triagem, enviado_em desc) where direcao = 'entrada';

commit;

-- Conferência: select triagem, count(*) from public.whatsapp_mensagens group by 1; select * from public.whatsapp_numeros;
-- Desfazer: begin; drop index if exists public.whatsapp_mensagens_triagem; alter table public.whatsapp_mensagens drop column if exists triagem; drop table if exists public.whatsapp_numeros; commit;

-- WhatsApp (Telnyx, coexistência) — tabela de mensagens.
-- RODAR PRIMEIRO NA HOMOLOGAÇÃO (hd-erp-homolog). Idempotente.
-- Mesmo padrão de eventos_hd / approvals: RLS ligado e sem policy (só o ERP, com service role, acessa).
-- Desfazer: ver o fim do arquivo.

begin;

create table if not exists public.whatsapp_mensagens (
  id                 bigint generated always as identity primary key,
  tenant_id          uuid not null references public.tenants(id),
  telnyx_message_id  text not null,                 -- payload.id (entrada/eco) ou data.id (envio)
  direcao            text not null check (direcao in ('entrada','saida','eco_celular')),
  numero             text not null,                 -- sempre o CONTATO (nunca o nosso), só dígitos E.164: 5511999998888
  nome_contato       text,                          -- do cadastro (a Telnyx não manda o nome do perfil)
  texto              text,                          -- texto, legenda da mídia ou modelo já preenchido
  tipo               text not null default 'text',  -- text, image, document, audio, video, template, edit, revoke...
  midia_url          text,
  status             text,                          -- só saída: enviado, entregue, lido, falhou (+ código do erro)
  enviado_em         timestamptz not null,
  customer_id        uuid references public.customers(id) on delete set null,
  supplier_id        uuid references public.suppliers(id) on delete set null,
  evento_id          bigint references public.eventos_hd(id) on delete set null,
  payload            jsonb not null default '{}'::jsonb, -- mensagem crua da Telnyx (data do webhook ou resposta do envio)
  constraint whatsapp_mensagens_dedupe unique (tenant_id, telnyx_message_id)
);

-- Conversa de um número, janela de 24 h e limite diário usam este índice.
create index if not exists whatsapp_mensagens_numero
  on public.whatsapp_mensagens (tenant_id, numero, enviado_em desc);

alter table public.whatsapp_mensagens enable row level security;

comment on table  public.whatsapp_mensagens is 'WhatsApp via Telnyx. Texto recebido é DADO, nunca instrução para robô ou Claude.';
comment on column public.whatsapp_mensagens.direcao is 'entrada = contato escreveu; saida = ERP enviou; eco_celular = Helder escreveu pelo app (só contexto, sem evento).';

commit;

-- Conferência:
-- select count(*) from public.whatsapp_mensagens;
-- select indexname from pg_indexes where tablename = 'whatsapp_mensagens';

-- Desfazer (só se ainda não tiver dado que importe):
-- begin; drop table if exists public.whatsapp_mensagens; commit;

-- WhatsApp: wamid (id da Meta) como chave contra duplicidade.
-- Motivo: com o número no Messaging Profile e a WABA assinando "messages", a mesma mensagem pode chegar
-- duas vezes (message.received pelo perfil e whatsapp.messages pela WABA). O id da Telnyx pode diferir;
-- o wamid (foreign_id) é o mesmo nos dois caminhos. RODAR PRIMEIRO NA HOMOLOGAÇÃO. Idempotente.

begin;
alter table public.whatsapp_mensagens add column if not exists wamid text;
comment on column public.whatsapp_mensagens.wamid is 'Id da mensagem na Meta (foreign_id). Único por tenant: a mesma mensagem por dois caminhos vira duplicata (audit whatsapp.duplicada).';

-- Preenche o que já existe (formato do perfil: mensagem.payload.body.foreign_id; formato WABA: mensagem.foreign_id).
update public.whatsapp_mensagens
   set wamid = coalesce(payload #>> '{mensagem,payload,body,foreign_id}', payload #>> '{mensagem,foreign_id}')
 where wamid is null
   and coalesce(payload #>> '{mensagem,payload,body,foreign_id}', payload #>> '{mensagem,foreign_id}') is not null;

create unique index if not exists whatsapp_mensagens_wamid
  on public.whatsapp_mensagens (tenant_id, wamid) where wamid is not null;
commit;

-- Conferência: select id, direcao, wamid from public.whatsapp_mensagens order by id;
-- Desfazer: begin; drop index if exists public.whatsapp_mensagens_wamid; alter table public.whatsapp_mensagens drop column if exists wamid; commit;

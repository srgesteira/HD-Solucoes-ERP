-- WhatsApp: guardar cru o que o webhook não reconhece (direcao/tipo "desconhecido").
-- Motivo: teste de 04/12 — a Telnyx manda "whatsapp.messages" (corpo Meta) e o webhook respondia 200 sem gravar nada.
-- RODAR PRIMEIRO NA HOMOLOGAÇÃO. Idempotente. /pendentes só lê direcao = 'entrada', então "desconhecido" não vira evento.

begin;
alter table public.whatsapp_mensagens drop constraint if exists whatsapp_mensagens_direcao_check;
alter table public.whatsapp_mensagens
  add constraint whatsapp_mensagens_direcao_check check (direcao in ('entrada','saida','eco_celular','desconhecido'));
comment on column public.whatsapp_mensagens.direcao is
  'entrada = contato escreveu; saida = ERP enviou; eco_celular = Helder escreveu pelo app (só contexto, sem evento); desconhecido = webhook que o ERP não reconheceu (payload cru, para ajuste).';
commit;

-- Conferência: select direcao, count(*) from public.whatsapp_mensagens group by 1;
-- Desfazer (só sem linhas 'desconhecido'):
-- begin; alter table public.whatsapp_mensagens drop constraint whatsapp_mensagens_direcao_check;
-- alter table public.whatsapp_mensagens add constraint whatsapp_mensagens_direcao_check check (direcao in ('entrada','saida','eco_celular')); commit;

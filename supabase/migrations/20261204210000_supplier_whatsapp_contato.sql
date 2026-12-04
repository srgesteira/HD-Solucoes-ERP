-- Nome de quem atende o WhatsApp de cobrança (vai no {{1}} do modelo cobranca_pedido_compra).
alter table public.suppliers add column if not exists whatsapp_cobranca_contato text;
comment on column public.suppliers.whatsapp_cobranca_contato is 'Nome do contato do whatsapp_cobranca (saudação do modelo de cobrança de PC).';

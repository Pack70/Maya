# MAYA: assistente de IA com assinaturas e afiliados

Node 22 sem dependências, banco Postgres (Supabase). As regras de dinheiro ficam em `db/schema.sql`.

## Colocar no ar
1. **Supabase:** o projeto `maya` já existe e tem o banco aplicado (`SUPABASE_URL=https://gajfnlffprxqlwsodtuy.supabase.co`). Copie a chave `service_role` em Project Settings > API Keys. Em outro projeto, rode `db/schema.sql` uma vez.
2. **GitHub:** suba esta pasta num repositório **privado**.
3. **Render:** New > Blueprint, escolha o repositório e preencha as variáveis de `.env.example`.
4. Entre com `ADMIN_EMAIL` e `ADMIN_PASSWORD`. Depois remova `ADMIN_PASSWORD` do Render.
5. **Administração > Gateways:** cole as credenciais (comece pelas de teste) e ative.

## Cakto (gateway padrão)
1. Na Cakto, crie um produto do tipo **assinatura**, com oferta mensal do mesmo preço do plano (R$ 49,90).
2. Crie uma chave de API com os escopos `read`, `write`, `offers`, `orders`, `subscriptions`.
3. Na MAYA: **Gateways > Cakto**, cole Client ID, Client secret e o segredo do webhook. Em **Planos**, informe o ID da oferta.
4. Na Cakto, crie o webhook para `SUA_URL/webhooks/cakto`, ligado a esse produto, com os eventos `purchase_approved`,
   `purchase_refused`, `refund`, `chargeback`, `subscription_renewed`, `subscription_renewal_refused`,
   `subscription_canceled`, `subscription_paused`, `subscription_late`.
5. **Não ative a afiliação da própria Cakto** nesse produto: você pagaria comissão duas vezes.

A documentação consultada não mostra como a Cakto informa estorno parcial; a MAYA trata apenas estorno total.

## Webhooks dos outros gateways
- **Mercado Pago** (Suas integrações > Webhooks): `SUA_URL/webhooks/mercadopago`, eventos *Planos e assinaturas* e *Pagamentos*.
  Copie a assinatura secreta para o campo "Segredo do webhook".
- **Stripe:** `SUA_URL/webhooks/stripe`, eventos `invoice.paid`, `invoice.payment_failed`, `charge.refunded`,
  `charge.dispute.created`, `charge.dispute.closed`, `customer.subscription.deleted`.

## Antes de cobrar de verdade (ambiente de teste)
- [ ] Assinar por um link de afiliado e ver a assinatura ficar ativa e a comissão pendente
- [ ] Simular o webhook no painel do provedor: deve responder 200
- [ ] Estornar a cobrança e ver a reversão no extrato
- [ ] Cancelar pela MAYA e conferir o cancelamento no provedor
- [ ] Enviar uma mensagem no chat

## Como funciona
- Comissão só nasce de cobrança aprovada, lida na API do gateway. Repetir um aviso não duplica.
- Comissão pendente = data de liberação no futuro. Não precisa de tarefa agendada.
- Razão e auditoria não aceitam alteração nem exclusão; correções são novos lançamentos.
- Autoindicação é bloqueada por e-mail, navegador e (opcional) IP. Não é infalível: confira os indicados antes de pagar.

## Limites desta versão
- O saque é pago por você (PIX ou banco) e registrado no painel; não há envio automático de PIX.
- A assinatura recorrente é por cartão ou saldo Mercado Pago. PIX recorrente não está incluído.
- Não há recuperação de senha, confirmação de e-mail nem reativação de assinatura suspensa.
- O limite de tentativas fica em memória: vale para uma instância do servidor.
- Plano gratuito do Render hiberna e atrasa webhooks; para produção use um plano sempre ligado.
- Não houve teste de carga.

## Testes
`npm test` (requer um Postgres local; ajuste `TEST_PG_URL`).

## Novo gateway
Veja o contrato em `src/gateways/index.js`.

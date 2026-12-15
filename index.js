// Contrato de um gateway. Para adicionar outro provedor: crie um arquivo com estes itens,
// registre aqui e insira uma linha na tabela "gateways". Assinaturas e comissões não mudam.
//   fields, methods                                   -> o que o admin configura
//   checkout(creds, { sub, email, backUrl, notifyUrl }) -> { providerId?, url }
//   cancel(creds, providerId) · suspend(creds, providerId)
//   verify(creds, { headers, query, raw })            -> true se a assinatura do webhook confere
//   events(creds, { query, body })                    -> lista de eventos normalizados (lidos da API do provedor):
//        { type:'payment', ref:{id}|{providerId}|{paymentId}, providerPaymentId, status, amountCents, refundedCents, paidAt }
//        { type:'subscription', ref, status:'canceled'|'suspended'|'past_due', providerId? }
//   ackFirst (opcional)                               -> true se o provedor não reenvia: o aviso vai para a fila
//   sync(creds, providerId)                           -> eventos, para recuperar avisos perdidos
import cakto from './cakto.js';
import mercadopago from './mercadopago.js';
import stripe from './stripe.js';
export const GATEWAYS = { cakto, mercadopago, stripe };

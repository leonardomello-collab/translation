# Project memory

## Product intent & audience

- Projeto Node.js/Vite + React inicial (vite-react) com Supabase Edge Functions (`supabase/functions/processar-noticia` e `supabase/functions/traduzir-documento`) para processamento/tradução de conteúdo.

## Brand personality & voice

- (nada inferido além do definido em `.bolt/prompt`)

## Visual design & UX direction

- Stack UI: JSX + Tailwind CSS, React hooks, lucide-react para ícones/logos (ver `.bolt/prompt`; não duplicar pacotes de UI/ícones).

## Decisions, constraints & rationale

- Funções esperadas usarem Anthropic (`ANTHROPIC_API_KEY` + `npm:@anthropic-ai/sdk@1.22.0`) e **não** Tess.
- Estado real (verificado nesta sessão): ambos os arquivos ainda usam `TESS_API_KEY` (linha 13 em processar-noticia, linha 23 em traduzir-documento); nem `ANTHROPIC_API_KEY` nem o import do SDK Anthropic existem. Migração para Anthropic **não ocorreu**.
- Devido à falha na verificação, nenhuma edição ou deploy foi feito; o usuário prefere PARAR em vez de corrigir por conta própria.
- Regras do usuário para deploys: alterações mínimas/cosméticas, não tocar em outros arquivos, preservar `verify_jwt` como está em cada função.
- Autenticação via chaves de API referenciadas em código; segredos devem ficar em armazenamento seguro — nunca registrar valores de chaves/tokens aqui.

## Open questions & assumptions

- Como/onde a migração Tess → Anthropic deveria ter acontecido? Falta definir responsável e plano para migrar as duas funções.
- Deploy das funções segue pendente até a verificação bater.
- Pressuposto: usuário deseja consistência exata dos arquivos antes de qualquer redeploy.